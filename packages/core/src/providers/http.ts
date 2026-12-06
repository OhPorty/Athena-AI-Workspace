import http from "node:http";
import https from "node:https";
import { ProviderError } from "./types.ts";

/**
 * Stream a model's reply. Uses Node's own http rather than fetch: fetch gives up when a stream sends nothing for five
 * minutes, and a model on a slow machine can be silent that long while it writes a big tool call (Ollama sends a
 * tool call only once it's complete). Stopping still works: the signal cancels the request at once.
 */
export async function postStream(url: string, body: unknown, headers: Record<string, string>, signal?: AbortSignal): Promise<ReadableStream<Uint8Array>> {
  // Something replaced fetch (tests' stand-in servers): go through it, as the rest of Athena's requests do.
  if (globalThis.fetch !== NATIVE_FETCH) return postStreamWithFetch(url, body, headers, signal);
  const target = new URL(url);
  const lib = target.protocol === "https:" ? https : http;
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = lib.request(target, { method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(payload), ...headers }, signal }, (res) => {
      const status = res.statusCode ?? 0;
      if (status < 200 || status >= 300) {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          if (text.length < 2000) text += chunk;
        });
        res.on("end", () => reject(new ProviderError(`${status} ${res.statusMessage ?? ""}: ${text.slice(0, 1000)}`, status)));
        res.on("error", () => reject(new ProviderError(`${status} ${res.statusMessage ?? ""}`, status)));
        return;
      }
      // Cut off before the end (the server stopped or the network dropped): say so plainly, unless it was stopped here.
      const dropped = () => (signal?.aborted ? (signal.reason ?? new Error("Stopped.")) : new ProviderError(`The connection to the model server (${target.host}) dropped in the middle of the reply.`));
      let settled = false;
      resolve(
        new ReadableStream<Uint8Array>({
          start(controller) {
            res.on("data", (chunk: Buffer) => controller.enqueue(new Uint8Array(chunk)));
            res.on("end", () => {
              settled = true;
              controller.close();
            });
            const fail = () => {
              if (settled) return;
              settled = true;
              controller.error(dropped());
            };
            res.on("error", fail);
            res.on("close", () => {
              if (!res.complete) fail();
            });
          },
          cancel() {
            settled = true;
            res.destroy();
          },
        }),
      );
    });
    req.on("error", (err) => reject(signal?.aborted ? err : new ProviderError(`Couldn't reach the model server at ${target.origin}: ${err.message}`)));
    req.end(payload);
  });
}

const NATIVE_FETCH = globalThis.fetch;

async function postStreamWithFetch(url: string, body: unknown, headers: Record<string, string>, signal?: AbortSignal): Promise<ReadableStream<Uint8Array>> {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body), signal });
  if (!res.ok || !res.body) {
    const text = await res.text().catch(() => "");
    throw new ProviderError(`${res.status} ${res.statusText}: ${text.slice(0, 1000)}`, res.status);
  }
  return res.body;
}

export async function getJson<T>(url: string, headers: Record<string, string> = {}, timeoutMs = 5000): Promise<T> {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new ProviderError(`${res.status} ${res.statusText}`, res.status);
  return (await res.json()) as T;
}

export async function postJson<T>(url: string, body: unknown, headers: Record<string, string> = {}, timeoutMs = 5000): Promise<T> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new ProviderError(`${res.status} ${res.statusText}`, res.status);
  return (await res.json()) as T;
}

/** Split a byte stream into lines. */
export async function* lines(stream: ReadableStream<Uint8Array>): AsyncIterable<string> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of stream as unknown as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(chunk, { stream: true });
    let idx: number;
    while ((idx = buffer.indexOf("\n")) >= 0) {
      yield buffer.slice(0, idx).replace(/\r$/, "");
      buffer = buffer.slice(idx + 1);
    }
  }
  buffer += decoder.decode();
  if (buffer.length > 0) yield buffer;
}

/** Server-sent events: yields each event's joined data payload. */
export async function* sseData(stream: ReadableStream<Uint8Array>): AsyncIterable<string> {
  let data: string[] = [];
  for await (const line of lines(stream)) {
    if (line === "") {
      if (data.length) yield data.join("\n");
      data = [];
    } else if (line.startsWith("data:")) {
      data.push(line.slice(5).replace(/^ /, ""));
    }
  }
  if (data.length) yield data.join("\n");
}
