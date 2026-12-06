// /api/settings: each person's own settings, and (for the owner) the server's:
// providers and keys, models, defaults, MCP servers, hooks, skills, commands
// and accounts.
//
// Security:
// - Server settings are the owner's only, and changing them needs the
//   password confirmed in the last 10 minutes (on this computer, the token
//   counts). Hooks and MCP servers run programs, so they're server settings too.
// - Secrets are never sent to the browser, and can only be entered over HTTPS
//   or from this computer, so a key never crosses the network in the clear.
// - The config file is written atomically, readable by its owner only.

import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import QRCode from "qrcode";
import {
  applyPatch,
  BUILTIN_SKILLS,
  checkPersonal,
  CONFIG_DIR,
  findSkills,
  importSkills,
  loadConfig,
  loadSkills,
  mcpTools,
  parseFrontMatter,
  readRawConfig,
  redactConfig,
  touchesSecrets,
  writeRawConfig,
  type AthenaConfig,
  type PersonalSettings,
} from "@athena/core";
import type { Accounts } from "./accounts.ts";
import { newTotpSecret, otpauthUri } from "./totp.ts";
import type { Viewer } from "./sessions.ts";

type Send = (status: number, body: unknown) => void;

export interface SettingsContext {
  viewer: Viewer;
  /** The signed-in account (cookie logins). */
  accountId?: string;
  via: "token" | "cookie";
  /** The login token (cookie logins), for step-up confirmation. */
  loginToken?: string;
  /** HTTPS, or from this computer. */
  secure: boolean;
}

const ELEVATED_MS = 10 * 60_000;
const NAME = /^[\w.-]{1,60}$/;

export class SettingsService {
  private elevated = new Map<string, number>();
  private confirmFailures = new Map<string, { count: number; until: number }>();
  private pendingTotp = new Map<string, string>();

  constructor(
    private accounts: Accounts,
    /** The live config object: replaced in place after a change, so new conversations use it. */
    private config: AthenaConfig,
    private configPath: string,
    private userDir = CONFIG_DIR,
    /** Restart the server (only when systemd will bring it back). */
    private restart?: () => void,
  ) {}

  /** The port the server listens on, once it does. */
  port?: number;
  /** The folders a paired computer is connected with right now. */
  connections?: (deviceId: string) => { folder: string; session: string }[];
  /** A paired computer was removed: end its open connections. */
  onDeviceRemoved?: (deviceId: string) => void;

  /** Whose personal settings apply: the account, or the owner for this computer's own clients. */
  personalFor(accountId: string | undefined): PersonalSettings {
    return this.accounts.personal(accountId ?? this.accounts.owner()?.id) as PersonalSettings;
  }

  private key = (t: string) => createHash("sha256").update(t).digest("hex");
  private isElevated(c: SettingsContext) {
    if (c.via === "token") return true;
    return !!c.loginToken && (this.elevated.get(this.key(c.loginToken)) ?? 0) > Date.now();
  }
  private isOwner(c: SettingsContext) {
    return c.viewer.owner;
  }

  private async reload() {
    const fresh = await loadConfig(this.configPath);
    const keep = { dbPath: this.config.dbPath };
    for (const k of Object.keys(this.config)) delete (this.config as unknown as Record<string, unknown>)[k];
    Object.assign(this.config, fresh, keep.dbPath ? keep : {});
  }

  private async listSkills() {
    const builtin = await loadSkills("/nonexistent", path.join(this.userDir, "__none__"), { builtin: true });
    const user = await loadSkills("/nonexistent", this.userDir);
    const off = this.config.disabledSkills ?? [];
    return [...user, ...builtin.filter((b) => !user.some((u) => u.name === b.name))].map((s) => ({
      name: s.name,
      // Its folder, which the edit and delete routes go by (an imported skill's name and folder can differ).
      folder: path.basename(s.dir),
      description: s.description,
      scope: s.scope,
      enabled: !off.includes(s.name),
      ...(s.source ? { source: { url: s.source.url, repo: `${s.source.owner}/${s.source.repo}`, path: s.source.path, importedAt: s.source.importedAt } } : {}),
    }));
  }

  private async listCommands() {
    const dir = path.join(this.userDir, "commands");
    const files = (await fs.readdir(dir).catch(() => [])).filter((f) => f.endsWith(".md"));
    const off = this.config.disabledCommands ?? [];
    return Promise.all(
      files.map(async (f) => {
        const { meta, body } = parseFrontMatter(await fs.readFile(path.join(dir, f), "utf8"));
        const name = f.slice(0, -3);
        return { name, description: meta.description || body.trim().split("\n")[0]!.slice(0, 120), enabled: !off.includes(name) };
      }),
    );
  }

  async handle(c: SettingsContext, method: string, rest: string[], body: unknown, send: Send): Promise<void> {
    const b = (body ?? {}) as Record<string, any>;
    const [section, name] = rest;
    const owner = this.isOwner(c);
    const me = c.accountId ? this.accounts.get(c.accountId) : undefined;
    /** True (and the refusal sent) when this isn't the owner. */
    const needOwner = () => {
      if (owner) return false;
      send(403, { error: "Only the owner can change server settings." });
      return true;
    };
    const needElevated = () => {
      if (this.isElevated(c)) return false;
      send(401, { error: "Confirm your password to change server settings.", confirm: true });
      return true;
    };

    try {
      // Everything the page shows.
      if (!section && method === "GET") {
        const raw = owner ? await readRawConfig(this.configPath) : undefined;
        return send(200, {
          me: me ? { id: me.id, username: me.username, role: me.role } : { username: "this computer", role: "owner", local: true },
          isOwner: owner,
          elevated: this.isElevated(c),
          secure: c.secure,
          personal: this.personalFor(c.accountId),
          network: {
            // Where links point when no website address is set: this computer on its network.
            localAddress: localAddress(this.config, this.port),
            canRestart: !!this.restart,
          },
          defaults: {
            defaultModel: this.config.defaultModel,
            defaultMode: this.config.defaultMode ?? "ask",
            longTermMemory: this.config.longTermMemory !== false,
            autoPages: this.config.autoPages !== false,
            researchInBackground: !!this.config.research?.inBackground,
            codeMode: this.config.codeMode === true,
          },
          ...(owner
            ? {
                server: redactConfig(raw!),
                configPath: this.configPath,
                skills: await this.listSkills(),
                commands: await this.listCommands(),
                accounts: this.accounts.list().map((a) => ({ id: a.id, username: a.username, role: a.role, createdAt: a.createdAt })),
              }
            : {}),
        });
      }

      if (section === "personal" && method === "PATCH") {
        const next = { ...this.personalFor(c.accountId), ...b } as Record<string, unknown>;
        for (const k of Object.keys(next)) if (next[k] === null) delete next[k];
        this.accounts.setPersonal(c.accountId ?? this.accounts.owner()?.id, checkPersonal(next) as Record<string, unknown>);
        return send(200, { personal: this.personalFor(c.accountId) });
      }

      // Step-up: confirm the password to change server settings for the next 10 minutes.
      if (section === "confirm" && method === "POST") {
        if (c.via === "token") return send(200, { elevated: true });
        if (!c.accountId || !c.loginToken) return send(401, { error: "Not logged in." });
        const f = this.confirmFailures.get(c.accountId);
        if (f && f.until > Date.now()) return send(429, { error: "Too many wrong passwords. Try again in a few minutes." });
        if (!(await this.accounts.passwordOk(c.accountId, String(b.password ?? "")))) {
          const count = (f && f.until === 0 ? f.count : 0) + 1;
          this.confirmFailures.set(c.accountId, { count, until: count >= 5 ? Date.now() + 15 * 60_000 : 0 });
          return send(403, { error: "That password isn't right." });
        }
        this.confirmFailures.delete(c.accountId);
        this.elevated.set(this.key(c.loginToken), Date.now() + ELEVATED_MS);
        return send(200, { elevated: true });
      }

      // Your own account.
      if (section === "password" && method === "POST") {
        if (!c.accountId) return send(400, { error: "There's no login on this computer's own connection." });
        if (!(await this.accounts.passwordOk(c.accountId, String(b.current ?? "")))) return send(403, { error: "Your current password isn't right." });
        await this.accounts.setPassword(c.accountId, String(b.next ?? ""));
        return send(200, { ok: true, signedOut: true });
      }
      if (section === "2fa" && name === "start" && method === "POST") {
        if (!c.accountId || !me) return send(400, { error: "There's no login on this computer's own connection." });
        if (!(await this.accounts.passwordOk(c.accountId, String(b.password ?? "")))) return send(403, { error: "That password isn't right." });
        const secret = newTotpSecret();
        this.pendingTotp.set(c.accountId, secret);
        const uri = otpauthUri(secret, me.username);
        return send(200, { secret, uri, qr: await QRCode.toString(uri, { type: "svg", margin: 1 }) });
      }
      if (section === "2fa" && name === "confirm" && method === "POST") {
        const secret = c.accountId ? this.pendingTotp.get(c.accountId) : undefined;
        if (!secret || !c.accountId) return send(400, { error: "Start again: there's no new code waiting to be confirmed." });
        const { verifyTotp } = await import("./totp.ts");
        if (verifyTotp(secret, String(b.code ?? "")) < 0) return send(400, { error: "That code doesn't match. Check the time on your phone and try the newest code." });
        this.accounts.setTotp(c.accountId, secret);
        this.pendingTotp.delete(c.accountId);
        return send(200, { ok: true, signedOut: true });
      }
      // Computers paired with athena-connect.
      if (section === "devices") {
        const owner = c.accountId ?? this.accounts.owner()?.id;
        if (!owner) return send(400, { error: "There's no account to pair computers with." });
        if (method === "GET") return send(200, { devices: this.accounts.devices(owner).map((d) => ({ ...d, connected: this.connections?.(d.id) ?? [] })) });
        if (method === "DELETE" && name) {
          if (!this.accounts.removeDevice(owner, name)) return send(404, { error: "There's no such computer." });
          this.onDeviceRemoved?.(name);
          return send(200, { removed: true });
        }
      }
      if (section === "signout-others" && method === "POST") {
        if (!c.accountId || !c.loginToken) return send(400, { error: "There's no login on this computer's own connection." });
        this.accounts.logoutOthers(c.accountId, c.loginToken);
        return send(200, { ok: true });
      }

      // From here on: the server's settings.
      if (needOwner()) return;

      if (section === "server" && method === "PATCH") {
        if (needElevated()) return;
        if (touchesSecrets(b) && !c.secure) return send(400, { error: "Enter API keys and other secrets over HTTPS or on this computer, so they don't cross the network unencrypted." });
        const raw = await readRawConfig(this.configPath);
        const next = applyPatch(raw, b);
        await writeRawConfig(next, this.configPath);
        await this.reload();
        return send(200, { server: redactConfig(next), note: "Saved. New conversations use it; open ones keep what they started with." });
      }

      if (section === "restart" && method === "POST") {
        if (needElevated()) return;
        if (!this.restart) return send(400, { error: "Athena isn't running as a service here, so restart it with athena stop and athena serve." });
        send(200, { restarting: true });
        setTimeout(() => this.restart!(), 200);
        return;
      }

      if (section === "mcp-test" && method === "POST") {
        const cfg = this.config.mcpServers?.[String(b.name)];
        if (!cfg) return send(404, { error: "No such MCP server." });
        const { status } = await mcpTools({ [String(b.name)]: { ...cfg, disabled: false } });
        return send(200, status[0]);
      }

      // Skills from GitHub: what a repository or folder holds (nothing changes), then installing the chosen ones.
      if (section === "skills-find" && method === "POST") {
        return send(200, await findSkills(String(b.source ?? ""), { userDir: this.userDir }));
      }
      if (section === "skills-import" && method === "POST") {
        if (needElevated()) return;
        const names = Array.isArray(b.names) ? b.names.map(String) : undefined;
        return send(200, await importSkills(String(b.source ?? ""), { userDir: this.userDir, names, replace: b.replace === true }));
      }

      if ((section === "skills" || section === "commands") && name) {
        if (!NAME.test(name)) return send(400, { error: "Names are letters, digits, dots, dashes and underscores." });
        const file = section === "skills" ? path.join(this.userDir, "skills", name, "SKILL.md") : path.join(this.userDir, "commands", `${name}.md`);
        if (method === "GET") {
          const builtin = section === "skills" ? path.join(BUILTIN_SKILLS, name, "SKILL.md") : undefined;
          const text = await fs.readFile(file, "utf8").catch(async () => (builtin ? fs.readFile(builtin, "utf8").catch(() => undefined) : undefined));
          if (text === undefined) return send(404, { error: "Not found." });
          return send(200, { name, text, builtin: !(await fs.stat(file).catch(() => undefined)) });
        }
        if (needElevated()) return;
        if (method === "PUT") {
          const text = String(b.text ?? "");
          if (!text.trim()) return send(400, { error: "It's empty." });
          if (text.length > 200_000) return send(400, { error: "That's too long." });
          await fs.mkdir(path.dirname(file), { recursive: true });
          await fs.writeFile(file, text);
          return send(200, { ok: true });
        }
        if (method === "DELETE") {
          await fs.rm(section === "skills" ? path.dirname(file) : file, { recursive: true, force: true });
          return send(200, { ok: true });
        }
      }

      if (section === "accounts") {
        if (needElevated()) return;
        if (method === "POST" && !name) {
          const secret = newTotpSecret();
          const acct = await this.accounts.create(String(b.username ?? ""), String(b.password ?? ""), secret, "member");
          const uri = otpauthUri(secret, acct.username);
          return send(200, { account: { id: acct.id, username: acct.username, role: acct.role }, secret, uri, qr: await QRCode.toString(uri, { type: "svg", margin: 1 }) });
        }
        if (method === "DELETE" && name) {
          const acct = this.accounts.get(name);
          if (!acct) return send(404, { error: "No such account." });
          if (acct.role === "owner") return send(400, { error: "The owner account can't be deleted here." });
          this.accounts.delete(name);
          return send(200, { deleted: true });
        }
      }
      return send(404, { error: "Not found." });
    } catch (e) {
      return send(400, { error: (e as Error).message });
    }
  }
}

/** This computer's address for other devices on its network (or this computer only, when Athena listens only here). */
/** This computer's address on its network. `port`: the one the server really listens on (it can differ from the config's, e.g. --port). */
export function localAddress(config: AthenaConfig, listening?: number): string {
  const port = listening ?? config.server?.port ?? 9500;
  const host = config.server?.host ?? "127.0.0.1";
  if (host !== "0.0.0.0" && host !== "::") return `http://${host === "localhost" ? "127.0.0.1" : host}:${port}`;
  const lan = Object.values(os.networkInterfaces())
    .flat()
    .find((i) => i && i.family === "IPv4" && !i.internal)?.address;
  return `http://${lan ?? "127.0.0.1"}:${port}`;
}
