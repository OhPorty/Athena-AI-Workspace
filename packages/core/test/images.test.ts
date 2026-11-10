import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { BlobStore } from "../src/memory/blobs.ts";
import { ConversationMemory, POLICIES } from "../src/memory/memory.ts";
import { MemoryStore } from "../src/memory/store.ts";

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
});
