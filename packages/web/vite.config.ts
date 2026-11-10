import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// In development, the Athena server answers /api (run `athena serve` or let `athena` start it).
const server = `http://127.0.0.1:${process.env.ATHENA_PORT ?? 9500}`;

export default defineConfig({
  plugins: [react()],
  server: { proxy: { "/api": { target: server, ws: true } } },
  build: { outDir: "dist", emptyOutDir: true, sourcemap: false },
});
