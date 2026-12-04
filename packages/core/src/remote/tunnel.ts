// A server a folder's commands run on another computer, reachable from this one for Athena's browser: a socket here
// (mounted into the browser's jail as its only way out) whose every connection is carried by the connector to that
// server, with ordinary requests (tcp_open, tcp_write, tcp_read, tcp_close). The connector opens only servers the
// folder's own commands run.

import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import type { RemoteHost } from "./host.ts";

export interface Tunnel {
  /** The socket here. */
  socket: string;
  close(): void;
}

/** Open `port` (where the server listens on the other computer) as a socket here. */
export async function openTunnel(host: RemoteHost, port: number): Promise<Tunnel> {
  // The connector says up front whether it's one of the folder's servers (and listening), before the browser starts.
  const probe = await host.request<{ stream: string }>("tcp_open", { port });
  await host.request("tcp_close", { stream: probe.stream }).catch(() => undefined);

  const dir = mkdtempSync(path.join(os.tmpdir(), "athena-tunnel-"));
  const socket = path.join(dir, "s");
  const conns = new Set<net.Socket>();
  const server = net.createServer((local) => {
    conns.add(local);
    void carry(host, port, local).finally(() => conns.delete(local));
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(socket, () => resolve()));
  return {
    socket,
    close() {
      for (const c of conns) c.destroy();
      server.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** One browser connection, both ways, until either side ends. */
async function carry(host: RemoteHost, port: number, local: net.Socket): Promise<void> {
  let stream: string;
  try {
    stream = (await host.request<{ stream: string }>("tcp_open", { port })).stream;
  } catch {
    local.destroy();
    return;
  }
  let open = true;
  const end = () => {
    if (!open) return;
    open = false;
    local.destroy();
    void host.request("tcp_close", { stream }).catch(() => undefined);
  };
  // Browser → server, in order.
  let writing = Promise.resolve();
  local.on("data", (d: Buffer) => {
    writing = writing.then(() => (open ? host.request("tcp_write", { stream, data: d.toString("base64") }).then(() => undefined, end) : undefined));
  });
  local.on("close", end).on("error", end);
  // Server → browser.
  while (open && host.connected) {
    const r = await host.request<{ data: string; closed: boolean }>("tcp_read", { stream, waitMs: 10_000 }, 30_000).catch(() => ({ data: "", closed: true }));
    if (r.data) local.write(Buffer.from(r.data, "base64"));
    if (r.closed) {
      await writing;
      local.end();
      open = false;
      void host.request("tcp_close", { stream }).catch(() => undefined);
    }
  }
}
