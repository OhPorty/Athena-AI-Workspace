import { ProviderError } from "./types.ts";

export async function postStream(
  url: string,
  body: unknown,
  headers: Record<string, string>,
  signal?: AbortSignal,
): Promise<ReadableStream<Uint8Array>> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
    signal,
  });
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
