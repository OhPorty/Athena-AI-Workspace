import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { resolveModel, type ProviderConfig } from "../src/providers/index.ts";

// Engines on the loopback interface listing the models they have, as llama-server (/models) and Ollama (/api/tags) do.
const servers: Server[] = [];
async function engine(models: string[]): Promise<string> {
  const server = createServer((req, res) => {
    if (req.url?.startsWith("/api/tags")) return res.end(JSON.stringify({ models: models.map((name) => ({ name })) }));
    if (req.url?.startsWith("/models")) return res.end(JSON.stringify({ data: models.map((id) => ({ id })) }));
    res.statusCode = 404;
    res.end("{}");
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}
afterEach(() => servers.splice(0).forEach((s) => s.close()));

const nowhere = "http://127.0.0.1:9"; // nothing listens there: an engine that isn't running

describe("resolveModel", () => {
  it("takes a configured provider in front as the engine", async () => {
    const providers: Record<string, ProviderConfig> = { Apollo: { type: "openai-compat", baseUrl: nowhere } };
    expect(await resolveModel("Apollo:unsloth/Qwen4-35B-A3B-GGUF:Q4_K_M", providers)).toEqual({ providerName: "Apollo", model: "unsloth/Qwen4-35B-A3B-GGUF:Q4_K_M" });
  });

  it("finds the engine that has a model named without one", async () => {
    const providers: Record<string, ProviderConfig> = {
      ollama: { type: "ollama", baseUrl: nowhere },
      Apollo: { type: "openai-compat", baseUrl: await engine(["unsloth/Qwen4-35B-A3B-GGUF:Q4_K_M"]) },
    };
    expect(await resolveModel("unsloth/Qwen4-35B-A3B-GGUF:Q4_K_M", providers)).toEqual({ providerName: "Apollo", model: "unsloth/Qwen4-35B-A3B-GGUF:Q4_K_M" });
  });

  it("refuses a name more than one engine has, or none", async () => {
    const a = await engine(["shared"]);
    const b = await engine(["shared"]);
    const providers: Record<string, ProviderConfig> = { one: { type: "openai-compat", baseUrl: a }, two: { type: "openai-compat", baseUrl: b } };
    await expect(resolveModel("shared", providers)).rejects.toThrow(/more than one engine \(one, two\)/);
    await expect(resolveModel("missing", providers)).rejects.toThrow(/No running engine has a model "missing"/);
  });
});
