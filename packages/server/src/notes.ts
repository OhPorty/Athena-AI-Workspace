// The notes API: each account's notes and the ones shared with it, sharing
// (view or edit per account), conflict-checked saves, and files for notes
// (pasted images, attachments).

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, promises as fs } from "node:fs";
import type http from "node:http";
import path from "node:path";
import { NoteConflict, type NoteStore } from "@athena/core";
import type { Accounts } from "./accounts.ts";

type Send = (status: number, body: unknown) => void;

export function notesRoute(store: NoteStore, accounts: Accounts, me: string | undefined, method: string, id: string | undefined, sub: string | undefined, body: unknown, send: Send) {
  const named = (accountId?: string) => (accountId ? (accounts.get(accountId)?.username ?? "someone") : undefined);
  if (!id) {
    if (method === "GET") return send(200, { notes: store.list(me).map((n) => ({ ...n, owner: n.access === "owner" ? undefined : named(n.ownerId) })) });
    if (method === "POST") {
      const b = body as { title?: string; html?: string };
      return send(200, store.create(me, String(b.title ?? ""), String(b.html ?? "")));
    }
    return send(405, { error: "Method not allowed." });
  }
  const note = store.get(id);
  const access = note && store.access(note, me);
  if (!note || !access) return send(404, { error: "No such note." });

  if (sub === "shares") {
    if (access !== "owner") return send(403, { error: "Only the note's owner can change who it's shared with." });
    if (method === "GET") return send(200, { shares: store.shares(id).map((s) => ({ ...s, username: named(s.accountId) })) });
    if (method === "PUT") {
      const wanted: { accountId: string; canEdit: boolean }[] = [];
      try {
        wanted.push(...((body as { shares?: { accountId?: string; username?: string; canEdit?: boolean }[] }).shares ?? []).map((s) => {
        const acc = s.accountId ? accounts.get(s.accountId) : accounts.list().find((a) => a.username.toLowerCase() === String(s.username ?? "").toLowerCase());
        if (!acc) throw new Error(`No account ${s.username ?? s.accountId}.`);
        return { accountId: acc.id, canEdit: !!s.canEdit };
      }));
      } catch (e) {
        return send(400, { error: (e as Error).message });
      }
      store.setShares(id, wanted.filter((s) => s.accountId !== me));
      return send(200, { shares: store.shares(id).map((s) => ({ ...s, username: named(s.accountId) })) });
    }
    return send(405, { error: "Method not allowed." });
  }

  if (method === "GET") return send(200, { ...note, access, updatedByName: named(note.updatedBy), owner: named(note.ownerId) });
  if (method === "PATCH") {
    if (access === "view") return send(403, { error: "This note is shared with you view-only." });
    const b = body as { title?: string; html?: string; baseVersion?: number; force?: boolean };
    try {
      const saved = store.update(id, { title: b.title, html: b.html }, me, b.force ? undefined : b.baseVersion);
      return send(200, { ...saved, access });
    } catch (e) {
      if (e instanceof NoteConflict) return send(409, { error: e.message, current: { ...e.current, access, updatedByName: named(e.current.updatedBy) } });
      throw e;
    }
  }
  if (method === "DELETE") {
    if (access !== "owner") return send(403, { error: "Only the note's owner can delete it." });
    store.delete(id);
    return send(200, { deleted: true });
  }
  return send(405, { error: "Method not allowed." });
}

const MAX_FILE = 25 * 1024 * 1024;
/** Shown in the page; everything else downloads. */
const INLINE = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

/** Files put into notes, stored once by content hash, with their name and type beside them. */
export class NoteFiles {
  constructor(private dir: string) {
    mkdirSync(dir, { recursive: true });
  }

  async upload(req: http.IncomingMessage, owner: string | undefined): Promise<[number, unknown]> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of req as AsyncIterable<Buffer>) {
      size += c.length;
      if (size > MAX_FILE) return [413, { error: "Files in notes must be under 25 MB." }];
      chunks.push(c);
    }
    if (!size) return [400, { error: "The file was empty." }];
    const data = Buffer.concat(chunks);
    const hash = createHash("sha256").update(data).digest("hex");
    const type = String(req.headers["content-type"] ?? "application/octet-stream").split(";")[0]!.trim().toLowerCase();
    const name = decodeURIComponent(String(req.headers["x-file-name"] ?? "file")).replace(/[\\/\0]/g, "_").slice(0, 200) || "file";
    const file = path.join(this.dir, hash);
    if (!existsSync(file)) await fs.writeFile(file, data, { mode: 0o600 });
    await fs.writeFile(`${file}.json`, JSON.stringify({ name, type: /^[\w.+-]+\/[\w.+-]+$/.test(type) ? type : "application/octet-stream", size, owner }));
    return [200, { url: `/api/note-files/${hash}`, name, type, size }];
  }

  async serve(hash: string, res: http.ServerResponse, send: Send) {
    const file = path.join(this.dir, hash);
    const meta = await fs.readFile(`${file}.json`, "utf8").then((t) => JSON.parse(t) as { name: string; type: string }).catch(() => undefined);
    if (!meta || !existsSync(file)) return send(404, { error: "No such file." });
    const inline = INLINE.has(meta.type);
    res.writeHead(200, {
      "content-type": inline ? meta.type : "application/octet-stream",
      "content-disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(meta.name)}`,
      "cache-control": "private, max-age=31536000, immutable",
      "x-content-type-options": "nosniff",
      "content-security-policy": "sandbox; default-src 'none'; img-src 'self'",
    });
    res.end(await fs.readFile(file));
  }
}
