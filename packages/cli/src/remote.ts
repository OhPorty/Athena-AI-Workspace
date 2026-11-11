// Reaching Athena from anywhere, privately: Tailscale puts this computer and
// your phone on one private network, and `tailscale serve` gives Athena an
// https address on it (with a real certificate). Nothing is exposed to the
// internet and no router ports are opened.
//
//   athena remote        state, address, and a QR code for your phone
//   athena remote on     serve Athena on your tailnet
//   athena remote off    stop serving it there

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { applyPatch, loadConfig, readRawConfig, writeRawConfig } from "@athena/core";
import QRCode from "qrcode";

const run = promisify(execFile);

async function ts(args: string[]): Promise<{ ok: boolean; out: string }> {
  try {
    const { stdout, stderr } = await run("tailscale", args, { timeout: 20_000 });
    return { ok: true, out: (stdout || stderr).trim() };
  } catch (e) {
    const err = e as { code?: string; stdout?: string; stderr?: string; message: string };
    if (err.code === "ENOENT") return { ok: false, out: "not installed" };
    return { ok: false, out: (err.stderr || err.stdout || err.message).trim() };
  }
}

export interface RemoteState {
  installed: boolean;
  loggedIn: boolean;
  /** e.g. laptop.tail1234.ts.net */
  dnsName?: string;
  /** Athena is being served on the tailnet. */
  serving: boolean;
  url?: string;
  problem?: string;
}

export async function remoteState(port: number): Promise<RemoteState> {
  const status = await ts(["status", "--json"]);
  if (status.out === "not installed") return { installed: false, loggedIn: false, serving: false };
  let self: { DNSName?: string; Online?: boolean } | undefined;
  let backend = "";
  try {
    const j = JSON.parse(status.out) as { BackendState?: string; Self?: { DNSName?: string; Online?: boolean } };
    self = j.Self;
    backend = j.BackendState ?? "";
  } catch {
    return { installed: true, loggedIn: false, serving: false, problem: status.out.split("\n")[0] };
  }
  const dnsName = self?.DNSName?.replace(/\.$/, "");
  const loggedIn = backend === "Running";
  const serve = await ts(["serve", "status", "--json"]);
  const serving = serve.ok && serve.out.includes(`127.0.0.1:${port}`);
  return { installed: true, loggedIn, dnsName, serving, url: serving && dnsName ? `https://${dnsName}` : undefined };
}

const HOW_TO_INSTALL = `Tailscale isn't installed. To set it up (once):
  1. curl -fsSL https://tailscale.com/install.sh | sh
  2. sudo tailscale up                         (sign in in the browser it opens)
  3. sudo tailscale set --operator=$USER       (lets Athena manage serving without sudo)
  4. In the Tailscale admin console (DNS page), turn on MagicDNS and HTTPS certificates.
  5. Install the Tailscale app on your phone and sign in with the same account.
Then run: athena remote on`;

async function setOrigin(url: string | null) {
  const raw = await readRawConfig();
  await writeRawConfig(applyPatch(raw, { server: { publicOrigin: url } }));
}

export async function remoteCommand(args: string[], port: number, print: (s: string) => void): Promise<number> {
  const action = args[0] ?? "status";
  let state = await remoteState(port);
  if (!state.installed) {
    print(HOW_TO_INSTALL);
    return action === "status" ? 0 : 1;
  }
  if (!state.loggedIn) {
    print("Tailscale is installed but not signed in. Run: sudo tailscale up\nThen: athena remote on");
    return action === "status" ? 0 : 1;
  }
  if (action === "on") {
    if (!state.serving) {
      const r = await ts(["serve", "--bg", "--https=443", `http://127.0.0.1:${port}`]);
      if (!r.ok) {
        if (/access denied|permission|operator/i.test(r.out)) print(`Tailscale needs to let your user manage serving. Run once: sudo tailscale set --operator=$USER\nThen: athena remote on`);
        else if (/HTTPS|cert/i.test(r.out)) print(`Turn on HTTPS certificates for your tailnet (Tailscale admin console → DNS → HTTPS Certificates), then run athena remote on again.\n(${r.out.split("\n")[0]})`);
        else print(`Tailscale couldn't serve Athena: ${r.out.split("\n")[0]}`);
        return 1;
      }
      state = await remoteState(port);
    }
    if (state.url) await setOrigin(state.url);
    print(`Athena is on your tailnet: ${state.url}\nOnly your Tailscale devices can reach it; sign in with your Athena account and code.`);
    print(await QRCode.toString(state.url ?? "", { type: "terminal", small: true }));
    return 0;
  }
  if (action === "off") {
    await ts(["serve", "--https=443", "off"]);
    await setOrigin(null);
    print("Athena is no longer served on your tailnet.");
    return 0;
  }
  // status
  if (state.serving && state.url) {
    print(`Remote: on · ${state.url}`);
    print(await QRCode.toString(state.url, { type: "terminal", small: true }));
  } else print(`Remote: off${state.dnsName ? ` (this computer is ${state.dnsName} on your tailnet)` : ""}. Turn it on with: athena remote on`);
  return 0;
}

/** The address to open a conversation from another device, when Athena is reachable from elsewhere. */
export async function sessionLink(id: string): Promise<string | undefined> {
  const origin = (await loadConfig()).server?.publicOrigin?.replace(/\/$/, "");
  return origin ? `${origin}/s/${id}` : undefined;
}
