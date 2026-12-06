// Files attached to conversations (images, for now), stored once by content
// hash. Conversations keep only the reference, so history stays small and the
// same screenshot sent twice is stored once.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

const EXT: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" };
export const IMAGE_TYPES = Object.keys(EXT);
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

export class BlobStore {
  constructor(readonly dir: string) {
    mkdirSync(dir, { recursive: true });
  }

  /** Store bytes; returns the reference (hash plus extension). */
  put(data: Buffer, mediaType: string): string {
    const ext = EXT[mediaType];
    if (!ext) throw new Error(`Images must be PNG, JPEG, WebP or GIF (got ${mediaType}).`);
    if (data.length > MAX_IMAGE_BYTES) throw new Error("Images must be under 10 MB.");
    const ref = `${createHash("sha256").update(data).digest("hex")}.${ext}`;
    const file = path.join(this.dir, ref);
    if (!existsSync(file)) writeFileSync(file, data, { mode: 0o600 });
    return ref;
  }

  /** The file for a reference, or undefined if the reference isn't one of ours. */
  file(ref: string): string | undefined {
    if (!/^[0-9a-f]{64}\.(png|jpg|webp|gif)$/.test(ref)) return undefined;
    const f = path.join(this.dir, ref);
    return existsSync(f) ? f : undefined;
  }

  /** Remove a stored file (when nothing refers to it any more). */
  remove(ref: string) {
    const f = this.file(ref);
    if (f) rmSync(f, { force: true });
  }

  base64(ref: string): string | undefined {
    const f = this.file(ref);
    return f ? readFileSync(f).toString("base64") : undefined;
  }
}
