// Remote control (athena rc, /rc): the address a conversation is opened at
// from another device. That's the website Athena is reached at
// (server.publicOrigin); without one, its address on this network.

import os from "node:os";
import { loadConfig } from "@athena/core";
import { DEFAULT_PORT } from "@athena/server";

export async function sessionLink(id: string): Promise<{ url: string; onlyHere: boolean }> {
  const config = await loadConfig();
  const origin = config.server?.publicOrigin?.replace(/\/$/, "");
  if (origin) return { url: `${origin}/s/${id}`, onlyHere: false };
  const port = config.server?.port ?? DEFAULT_PORT;
  const host = config.server?.host ?? "127.0.0.1";
  // Listening on every address: give the one other devices on this network can use.
  const lan = Object.values(os.networkInterfaces())
    .flat()
    .find((i) => i && i.family === "IPv4" && !i.internal)?.address;
  const where = host === "0.0.0.0" && lan ? lan : host === "0.0.0.0" ? "127.0.0.1" : host;
  return { url: `http://${where}:${port}/s/${id}`, onlyHere: true };
}
