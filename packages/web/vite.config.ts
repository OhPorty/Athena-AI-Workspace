import react from "@vitejs/plugin-react";
import { readdirSync, statSync } from "node:fs";
import path from "node:path";
import { defineConfig } from "vite";

/** Same measure as core/src/version.ts: the newest change in the engine, server and terminal code this page was built against. */
function newest(dir: string): number {
  let t = 0;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === "node_modules" || e.name === "dist" || e.name.startsWith(".")) continue;
    const p = path.join(dir, e.name);
    t = Math.max(t, e.isDirectory() ? newest(p) : statSync(p).mtimeMs);
  }
  return t;
}
const codeVersion = Math.floor(Math.max(...["core", "server", "cli"].map((p) => newest(path.resolve(__dirname, "..", p, "src")))));

// In development, the Athena server answers /api (run `athena serve` or let `athena` start it).
const server = `http://127.0.0.1:${process.env.ATHENA_PORT ?? 9500}`;

export default defineConfig({
  plugins: [react()],
  define: { __CODE_VERSION__: JSON.stringify(codeVersion) },
  server: { proxy: { "/api": { target: server, ws: true } } },
  build: { outDir: "dist", emptyOutDir: true, sourcemap: false },
});
