import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { BlobStore } from "../src/memory/blobs.ts";
import { ConversationMemory, POLICIES } from "../src/memory/memory.ts";
import { MemoryStore } from "../src/memory/store.ts";
import { OllamaProvider } from "../src/providers/ollama.ts";

const png = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex").toString("base64");

describe("images in a conversation", () => {
  const setup = () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "athena-img-"));
    const store = new MemoryStore(path.join(dir, "a.db"));
    const blobs = new BlobStore(path.join(dir, "blobs"));
    const sessionId = store.createSession(dir, "fake:m").id;
    const make = () => new ConversationMemory({ systemPrompt: "sys", policy: POLICIES.standard, contextWindow: 32768, store, sessionId, blobs });
    return { store, blobs, sessionId, make };
  };

  it("are stored once by hash, sent while recent, and become a note after a couple of turns", () => {
    const { blobs, make } = setup();
    const mem = make();
    mem.beginTurn("what is in this?", [{ mediaType: "image/png", data: png, name: "shot.png" }]);
    // History keeps only the reference.
    const ref = (mem.messages[1] as any).images[0].ref as string;
    expect(ref).toMatch(/^[0-9a-f]{64}\.png$/);
    expect((mem.messages[1] as any).images[0].data).toBeUndefined();
    expect(blobs.base64(ref)).toBe(png);
    // The model gets the bytes this turn and the next.
    expect((mem.context().find((m) => m.role === "user") as any).images[0].data).toBe(png);
    mem.add({ role: "assistant", content: "a header" });
    mem.beginTurn("and now?");
    expect((mem.context().find((m) => m.role === "user") as any).images[0].data).toBe(png);
    mem.add({ role: "assistant", content: "ok" });
    mem.beginTurn("third");
    const first = mem.context().find((m) => m.role === "user")!;
    expect((first as any).images).toBeUndefined();
    expect(first.content).toContain("An image was attached here (shot.png)");
  });

  it("survive reopening the conversation", () => {
    const { make } = setup();
    const mem = make();
    mem.beginTurn("look", [{ mediaType: "image/png", data: png }]);
    const again = make();
    expect((again.context().find((m) => m.role === "user") as any).images[0].data).toBe(png);
  });

  it("only accept image types and refuse paths outside the store", () => {
    const { blobs } = setup();
    expect(() => blobs.put(Buffer.from("x"), "text/html")).toThrow("PNG, JPEG");
    expect(blobs.file("../../etc/passwd")).toBeUndefined();
  });

  it("come with tool results and reminders too, kept by reference, also after a restart, and go when the result is cleared", () => {
    const { store, blobs, sessionId, make } = setup();
    const mem = make();
    mem.beginTurn("run it");
    for (let i = 0; i < 12; i++) {
      mem.add({ role: "assistant", content: "", toolCalls: [{ id: `c${i}`, name: "run_page", args: {} }], thinking: "hm" });
      mem.add({ role: "tool", toolCallId: `c${i}`, toolName: "run_page", content: `${i} `.repeat(12_000), images: [{ mediaType: "image/png", data: png, name: "screen" }] });
      if (i === 0) {
        const shown = mem.context().find((m) => m.role === "tool") as any;
        expect(shown.images[0].data).toBe(png);
        expect((mem.messages.find((m) => m.role === "tool") as any).images[0]).toEqual({ mediaType: "image/png", ref: expect.any(String), name: "screen" });
      }
    }
    const results = mem.context().filter((m) => m.role === "tool") as any[];
    expect(results[0].images).toBeUndefined(); // cleared
    expect(results.at(-1).images[0].data).toBe(png);
    expect((store.load(sessionId).messages.find((e) => e.message.role === "tool")!.message as any).images[0].ref).toBeTruthy();
    const later = new ConversationMemory({ systemPrompt: "s", policy: POLICIES.standard, contextWindow: 32768, blobs });
    later.beginTurn("x");
    later.add({ role: "assistant", content: "done", thinking: "hm" });
    later.remind("look", true, [{ mediaType: "image/png", data: png }]);
    expect((later.context().at(-1) as any)).toMatchObject({ role: "tool", images: [{ data: png }] });
    later.beginTurn("y");
    later.add({ role: "assistant", content: "done" });
    later.remind("look", false, [{ mediaType: "image/png", data: png }]);
    expect((later.context().at(-1) as any)).toMatchObject({ role: "user", images: [{ data: png }] });
  });

  it("in a tool result reach Ollama", async () => {
    let body: any;
    const server = createServer((req, res) => {
      let t = "";
      req.on("data", (d) => (t += d));
      req.on("end", () => {
        body = JSON.parse(t);
        res.end('{"message":{"role":"assistant","content":"ok"},"done":true,"done_reason":"stop"}\n');
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const p = new OllamaProvider({ baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}` });
    for await (const _ of p.chat({ model: "m", messages: [{ role: "user", content: "x" }, { role: "assistant", content: "", toolCalls: [{ id: "a", name: "run_page", args: {} }] }, { role: "tool", toolCallId: "a", toolName: "run_page", content: "ok", images: [{ mediaType: "image/png", data: png }] }] }));
    server.close();
    expect(body.messages.at(-1)).toMatchObject({ role: "tool", images: [png] });
  });
});

describe("pictures the model is given", () => {
  it("are told to clients with their stored reference: with a tool's result or from Athena, never the person's own", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "athena-looked-"));
    const blobs = new BlobStore(path.join(dir, "blobs"));
    const mem = new ConversationMemory({ systemPrompt: "sys", policy: POLICIES.standard, contextWindow: 32768, blobs });
    const png = Buffer.from("not really a png").toString("base64");
    mem.beginTurn("look at mine", [{ mediaType: "image/png", data: png, name: "mine.png" }]);
    expect(mem.takeShown()).toEqual([]);
    mem.add({ role: "assistant", content: "", toolCalls: [{ id: "r1", name: "run_page", args: {} }] });
    mem.add({ role: "tool", toolCallId: "r1", toolName: "run_page", content: "It ran.", images: [{ mediaType: "image/jpeg", data: png }] });
    mem.remind("[Before you finish: the picture is what the page looks like now.]", false, [{ mediaType: "image/jpeg", data: png }]);
    const shown = mem.takeShown();
    expect(shown.map((s) => s.from)).toEqual(["run_page", "reminder"]);
    for (const s of shown) expect(s.images).toEqual([{ ref: expect.stringMatching(/\.jpg$/), mediaType: "image/jpeg" }]);
    expect(blobs.base64(shown[0]!.images[0]!.ref)).toBe(png);
    expect(mem.takeShown()).toEqual([]); // told once
  });
});
