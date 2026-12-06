// Model replies stream over Node's own http: no limit on quiet stretches, a plain error when the server drops, and stopping works.
import http from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { postStream } from "../src/providers/http.ts";

let server: http.Server | undefined;
afterEach(() => new Promise<void>((r) => (server ? server.close(() => r()) : r())));

function serve(handler: http.RequestListener): Promise<string> {
  server = http.createServer(handler);
  return new Promise((r) => server!.listen(0, "127.0.0.1", () => r(`http://127.0.0.1:${(server!.address() as { port: number }).port}`)));
}

async function readAll(stream: ReadableStream<Uint8Array>): Promise<string> {
  let out = "";
  for await (const chunk of stream as unknown as AsyncIterable<Uint8Array>) out += Buffer.from(chunk).toString();
  return out;
}

describe("streaming a model's reply", () => {
  it("takes a reply with a quiet stretch in the middle", async () => {
    const url = await serve((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/x-ndjson" });
        res.write(`{"got":${JSON.stringify(JSON.parse(body).model)}}\n`);
        setTimeout(() => res.end('{"done":true}\n'), 300);
      });
    });
    expect(await readAll(await postStream(`${url}/api/chat`, { model: "m" }, {}))).toBe('{"got":"m"}\n{"done":true}\n');
  });

  it("says plainly when the server drops in the middle of the reply", async () => {
    const url = await serve((_req, res) => {
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      res.write('{"part":1}\n');
      setTimeout(() => res.socket?.destroy(), 50);
    });
    const err = await readAll(await postStream(`${url}/api/chat`, {}, {})).catch((e: Error) => e);
    expect(String(err)).toMatch(/dropped in the middle of the reply/);
  });

  it("reports the server's error, and an unreachable server, in words", async () => {
    const url = await serve((_req, res) => {
      res.writeHead(404);
      res.end('{"error":"model not found"}');
    });
    expect(String(await postStream(`${url}/api/chat`, {}, {}).catch((e: Error) => e))).toMatch(/404.*model not found/);
    expect(String(await postStream("http://127.0.0.1:1/api/chat", {}, {}).catch((e: Error) => e))).toMatch(/Couldn't reach the model server/);
  });

  it("stops at once when the reply is stopped", async () => {
    const url = await serve((_req, res) => {
      res.writeHead(200);
      res.write("{}\n"); // and then nothing, for a long time
    });
    const stop = new AbortController();
    const stream = await postStream(`${url}/api/chat`, {}, {}, stop.signal);
    setTimeout(() => stop.abort(), 50);
    const started = Date.now();
    await readAll(stream).catch(() => undefined);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});
