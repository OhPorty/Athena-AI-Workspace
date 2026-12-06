import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["packages/*/test/**/*.test.ts", "packages/*/test/**/*.test.tsx"],
    // Tests never install language servers (and never touch ~/.athena/lsp).
    env: { ATHENA_LSP_NO_INSTALL: "1", ...(process.env.ATHENA_LSP_DIR ? {} : { ATHENA_LSP_DIR: "/nonexistent/athena-lsp" }) },
  },
});
