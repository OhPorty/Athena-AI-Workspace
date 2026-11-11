// Accounts and browser logins. The owner account is created in the terminal
// (`athena account setup`), never through the web page, so whoever reaches a
// fresh server first can't claim it. Passwords are hashed with scrypt; 2FA
// (an authenticator app) is required; browser logins are random tokens stored
// only as hashes. Repeated failures lock that username and address out for a
// while.

import { createHash, randomBytes, scrypt as scryptCb, timingSafeEqual } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { DatabaseSync as DB } from "node:sqlite";
import { verifyTotp } from "./totp.ts";

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, len: number, opts: object) => Promise<Buffer>;
const { DatabaseSync } = await import("node:sqlite");

const SCRYPT = { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
export const LOGIN_DAYS = 30;
const MAX_FAILURES = 5;
const LOCK_MS = 15 * 60_000;

export interface Account {
  id: string;
  username: string;
  role: "owner" | "member";
  createdAt: number;
}

export interface PasswordProblem {
  ok: false;
  reason: string;
}

/** 12+ characters and not trivially guessable. Kept short and specific so the reason is actionable. */
export function checkPassword(password: string, username: string): PasswordProblem | { ok: true } {
  if (password.length < 12) return { ok: false, reason: "Use at least 12 characters." };
  if (password.toLowerCase().includes(username.toLowerCase())) return { ok: false, reason: "Don't include your username." };
  if (/^(.)\1+$/.test(password) || /^(?:password|123456|qwerty|letmein|athena)/i.test(password)) {
    return { ok: false, reason: "That password is too easy to guess." };
  }
  if (new Set(password).size < 6) return { ok: false, reason: "Use a wider mix of characters." };
  return { ok: true };
}

async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scrypt(password, salt, 32, SCRYPT);
  return `scrypt$${salt.toString("base64")}$${key.toString("base64")}`;
}

async function passwordMatches(password: string, stored: string): Promise<boolean> {
  const [, salt, key] = stored.split("$");
  if (!salt || !key) return false;
  const want = Buffer.from(key, "base64");
  const got = await scrypt(password, Buffer.from(salt, "base64"), want.length, SCRYPT);
  return timingSafeEqual(want, got);
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

export class Accounts {
  private db: DB;
  private failures = new Map<string, { count: number; until: number }>();
  /** Last TOTP step used per account: a code can't be replayed. */
  private usedStep = new Map<string, number>();

  constructor(file: string) {
    if (file !== ":memory:") mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS accounts (
        id TEXT PRIMARY KEY,
        username TEXT NOT NULL UNIQUE COLLATE NOCASE,
        password TEXT NOT NULL,
        totp_secret TEXT NOT NULL,
        role TEXT NOT NULL,
        created_at REAL NOT NULL
      );
      CREATE TABLE IF NOT EXISTS devices (id TEXT PRIMARY KEY, account_id TEXT NOT NULL, name TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, created_at REAL NOT NULL, last_seen REAL);
      CREATE TABLE IF NOT EXISTS personal_settings (account_id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS logins (
        token_hash TEXT PRIMARY KEY,
        account_id TEXT NOT NULL REFERENCES accounts(id),
        created_at REAL NOT NULL,
        expires_at REAL NOT NULL,
        user_agent TEXT
      );
    `);
  }

  owner(): Account | undefined {
    const r = this.db.prepare("SELECT * FROM accounts WHERE role = 'owner' LIMIT 1").get() as Record<string, any> | undefined;
    return r ? toAccount(r) : undefined;
  }

  list(): Account[] {
    return (this.db.prepare("SELECT * FROM accounts ORDER BY username").all() as Record<string, any>[]).map(toAccount);
  }

  get(id: string): Account | undefined {
    const r = this.db.prepare("SELECT * FROM accounts WHERE id = ?").get(id) as Record<string, any> | undefined;
    return r ? toAccount(r) : undefined;
  }

  async create(username: string, password: string, totpSecret: string, role: "owner" | "member" = "owner"): Promise<Account> {
    const u = username.trim();
    if (!/^[A-Za-z0-9_.-]{2,40}$/.test(u)) throw new Error("Usernames are 2-40 letters, digits, dots, dashes or underscores.");
    const check = checkPassword(password, u);
    if (!check.ok) throw new Error(check.reason);
    if (role === "owner" && this.owner()) throw new Error("An owner account already exists.");
    const id = randomBytes(12).toString("hex");
    this.db
      .prepare("INSERT INTO accounts (id, username, password, totp_secret, role, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(id, u, await hashPassword(password), totpSecret, role, Date.now());
    return this.get(id)!;
  }

  async setPassword(id: string, password: string) {
    const acct = this.get(id);
    if (!acct) throw new Error("No such account.");
    const check = checkPassword(password, acct.username);
    if (!check.ok) throw new Error(check.reason);
    this.db.prepare("UPDATE accounts SET password = ? WHERE id = ?").run(await hashPassword(password), id);
    this.logoutAll(id);
  }

  setTotp(id: string, secret: string) {
    this.db.prepare("UPDATE accounts SET totp_secret = ? WHERE id = ?").run(secret, id);
    this.logoutAll(id);
  }

  /** Check a login. Returns a fresh login token, or the reason it failed. */
  async login(username: string, password: string, code: string, from: string, userAgent?: string): Promise<{ token: string; account: Account } | { error: string; retryAfter?: number }> {
    const v = await this.verify(username, password, code, from);
    if ("error" in v) return v;
    const now = Date.now();
    const token = randomBytes(32).toString("base64url");
    this.db
      .prepare("INSERT INTO logins (token_hash, account_id, created_at, expires_at, user_agent) VALUES (?, ?, ?, ?, ?)")
      .run(sha256(token), v.account.id, now, now + LOGIN_DAYS * 86_400_000, userAgent?.slice(0, 200) ?? null);
    return { token, account: v.account };
  }

  /** Check username, password and code, with the same lockout as logins. */
  async verify(username: string, password: string, code: string, from: string): Promise<{ account: Account } | { error: string; retryAfter?: number }> {
    const keys = [`u:${username.toLowerCase()}`, `ip:${from}`];
    const now = Date.now();
    for (const k of keys) {
      const f = this.failures.get(k);
      if (f && f.until > now) return { error: "Too many failed attempts. Try again later.", retryAfter: Math.ceil((f.until - now) / 1000) };
    }
    const row = this.db.prepare("SELECT * FROM accounts WHERE username = ?").get(username.trim()) as Record<string, any> | undefined;
    // Always run the password hash, even for unknown users, so timing doesn't reveal which usernames exist.
    const pwOk = await passwordMatches(password, row?.password ?? "scrypt$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=");
    const step = row ? verifyTotp(row.totp_secret, code) : -1;
    const replay = row && step >= 0 && (this.usedStep.get(row.id) ?? -1) >= step;
    if (!row || !pwOk || step < 0 || replay) {
      for (const k of keys) {
        const f = this.failures.get(k);
        const count = f && f.until <= now && f.count >= MAX_FAILURES ? 1 : (f?.count ?? 0) + 1;
        this.failures.set(k, { count, until: count >= MAX_FAILURES ? now + LOCK_MS : 0 });
      }
      return { error: "Wrong username, password or code." };
    }
    for (const k of keys) this.failures.delete(k);
    this.usedStep.set(row.id, step);
    return { account: toAccount(row) };
  }

  // --- computers paired with athena-connect ------------------------------

  /** Pair a computer: returns its key (shown once; only its hash is kept). */
  addDevice(accountId: string, name: string): { id: string; token: string } {
    const id = randomBytes(8).toString("hex");
    const token = `ac_${randomBytes(32).toString("base64url")}`;
    this.db.prepare("INSERT INTO devices (id, account_id, name, token_hash, created_at) VALUES (?, ?, ?, ?, ?)").run(id, accountId, name.slice(0, 80) || "computer", sha256(token), Date.now());
    return { id, token };
  }

  /** The paired computer and its account for a key, if it's still valid. */
  checkDevice(token: string | undefined): { id: string; name: string; account: Account } | undefined {
    if (!token) return undefined;
    const r = this.db.prepare("SELECT id, account_id, name FROM devices WHERE token_hash = ?").get(sha256(token)) as { id: string; account_id: string; name: string } | undefined;
    const account = r && this.get(r.account_id);
    if (!r || !account) return undefined;
    this.db.prepare("UPDATE devices SET last_seen = ? WHERE id = ?").run(Date.now(), r.id);
    return { id: r.id, name: r.name, account };
  }

  devices(accountId: string): { id: string; name: string; createdAt: number; lastSeen?: number }[] {
    return (this.db.prepare("SELECT id, name, created_at, last_seen FROM devices WHERE account_id = ? ORDER BY created_at").all(accountId) as { id: string; name: string; created_at: number; last_seen: number | null }[]).map((r) => ({
      id: r.id,
      name: r.name,
      createdAt: r.created_at,
      lastSeen: r.last_seen ?? undefined,
    }));
  }

  removeDevice(accountId: string, id: string): boolean {
    return Number(this.db.prepare("DELETE FROM devices WHERE id = ? AND account_id = ?").run(id, accountId).changes) > 0;
  }

  /** The account a login token belongs to; extends it while it's in use. */
  check(token: string | undefined): Account | undefined {
    if (!token) return undefined;
    const now = Date.now();
    const r = this.db.prepare("SELECT account_id, expires_at FROM logins WHERE token_hash = ?").get(sha256(token)) as { account_id: string; expires_at: number } | undefined;
    if (!r || r.expires_at < now) return undefined;
    if (r.expires_at - now < (LOGIN_DAYS - 1) * 86_400_000) {
      this.db.prepare("UPDATE logins SET expires_at = ? WHERE token_hash = ?").run(now + LOGIN_DAYS * 86_400_000, sha256(token));
    }
    return this.get(r.account_id);
  }

  logout(token: string) {
    this.db.prepare("DELETE FROM logins WHERE token_hash = ?").run(sha256(token));
  }

  logoutAll(accountId: string) {
    this.db.prepare("DELETE FROM logins WHERE account_id = ?").run(accountId);
  }

  /** Sign out every other device of this account, keeping this login. */
  logoutOthers(accountId: string, keepToken: string) {
    this.db.prepare("DELETE FROM logins WHERE account_id = ? AND token_hash != ?").run(accountId, sha256(keepToken));
  }

  async passwordOk(id: string, password: string): Promise<boolean> {
    const r = this.db.prepare("SELECT password FROM accounts WHERE id = ?").get(id) as { password: string } | undefined;
    return !!r && (await passwordMatches(password, r.password));
  }

  totpOk(id: string, code: string): boolean {
    const r = this.db.prepare("SELECT totp_secret FROM accounts WHERE id = ?").get(id) as { totp_secret: string } | undefined;
    return !!r && verifyTotp(r.totp_secret, code) >= 0;
  }

  delete(id: string) {
    this.logoutAll(id);
    this.db.prepare("DELETE FROM devices WHERE account_id = ?").run(id);
    this.db.prepare("DELETE FROM personal_settings WHERE account_id = ?").run(id);
    this.db.prepare("DELETE FROM accounts WHERE id = ?").run(id);
  }

  /** Each person's own settings ("local" for this computer when there is no owner account). */
  personal(id: string | undefined): Record<string, unknown> {
    const r = this.db.prepare("SELECT data FROM personal_settings WHERE account_id = ?").get(id ?? "local") as { data: string } | undefined;
    return r ? (JSON.parse(r.data) as Record<string, unknown>) : {};
  }

  setPersonal(id: string | undefined, data: Record<string, unknown>) {
    this.db
      .prepare("INSERT INTO personal_settings (account_id, data) VALUES (?, ?) ON CONFLICT(account_id) DO UPDATE SET data = excluded.data")
      .run(id ?? "local", JSON.stringify(data));
  }
}

function toAccount(r: Record<string, any>): Account {
  return { id: r.id, username: r.username, role: r.role, createdAt: r.created_at };
}
