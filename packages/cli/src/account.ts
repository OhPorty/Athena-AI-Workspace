// `athena account`: create and manage the owner account in the terminal.
// Only someone on this computer can do this, which is the point: a fresh
// server reachable from the internet can't be claimed through the web page.

import readline from "node:readline";
import { loadConfig, storePath } from "@athena/core";
import { Accounts, checkPassword, newTotpSecret, otpauthUri, verifyTotp } from "@athena/server";
import chalk from "chalk";
import QRCode from "qrcode";
import { theme } from "./theme.ts";

const gold = chalk.hex(theme.gold);
const dim = chalk.hex(theme.dim);
const bad = chalk.hex(theme.error);

function ask(question: string, hidden = false): Promise<string> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (hidden) {
      // Hide what's typed: print the question, then swallow echo.
      const out = rl as unknown as { _writeToOutput: (s: string) => void; output: NodeJS.WriteStream };
      out._writeToOutput = (s: string) => {
        if (s.includes(question)) out.output.write(s);
      };
    }
    rl.question(question, (answer) => {
      if (hidden) process.stdout.write("\n");
      rl.close();
      resolve(answer.trim());
    });
  });
}

async function askPassword(username: string): Promise<string> {
  while (true) {
    const pw = await ask("Password (12+ characters): ", true);
    const check = checkPassword(pw, username);
    if (!check.ok) {
      console.log(bad(check.reason));
      continue;
    }
    if ((await ask("Same password again: ", true)) !== pw) {
      console.log(bad("Those didn't match. Try again."));
      continue;
    }
    return pw;
  }
}

/** Show the authenticator QR and require one working code before anything is saved. */
async function enrollTotp(username: string): Promise<string> {
  const secret = newTotpSecret();
  const uri = otpauthUri(secret, username);
  console.log(`\nScan this with an authenticator app (Aegis, Google Authenticator, 1Password, ...):\n`);
  console.log(await QRCode.toString(uri, { type: "terminal", small: true }));
  console.log(dim(`Can't scan? Enter this key by hand: ${secret.match(/.{1,4}/g)!.join(" ")}\n`));
  while (true) {
    const code = await ask("Type the 6-digit code it shows: ");
    if (verifyTotp(secret, code) >= 0) return secret;
    console.log(bad("That code didn't match. Check the app and try the current code."));
  }
}

export async function accountCommand(argv: string[]) {
  const sub = argv[0] ?? "help";
  if (!process.stdin.isTTY) {
    console.error(bad("Run this in a terminal: it asks for a password."));
    process.exit(2);
  }
  const accounts = new Accounts(storePath(await loadConfig()));
  const owner = accounts.owner();

  if (sub === "setup") {
    if (owner) {
      console.log(`The owner account ${gold(owner.username)} already exists. Use ${gold("athena account password")} or ${gold("athena account 2fa")} to change it.`);
      return;
    }
    console.log(`${gold.bold("Create the owner account")} ${dim("(for logging in to the web app)")}`);
    let username = "";
    while (!/^[A-Za-z0-9_.-]{2,40}$/.test(username)) {
      username = await ask("Username: ");
      if (!/^[A-Za-z0-9_.-]{2,40}$/.test(username)) console.log(bad("Use 2-40 letters, digits, dots, dashes or underscores."));
    }
    const password = await askPassword(username);
    const secret = await enrollTotp(username);
    await accounts.create(username, password, secret, "owner");
    console.log(chalk.hex(theme.ok)(`\nCreated ${username}. Log in to the web app with this username, password and a code from the app.`));
    return;
  }
  if (!owner) {
    console.log(`No account yet. Create one with ${gold("athena account setup")}.`);
    return;
  }
  if (sub === "password") {
    await accounts.setPassword(owner.id, await askPassword(owner.username));
    console.log(chalk.hex(theme.ok)("Password changed. Every browser was signed out."));
    return;
  }
  if (sub === "2fa") {
    accounts.setTotp(owner.id, await enrollTotp(owner.username));
    console.log(chalk.hex(theme.ok)("Authenticator replaced. Every browser was signed out."));
    return;
  }
  if (sub === "logout-all") {
    accounts.logoutAll(owner.id);
    console.log("Every browser was signed out.");
    return;
  }
  console.log(`athena account setup        create the owner account (username, password, authenticator)
athena account password     change the password
athena account 2fa          set up a new authenticator (e.g. a new phone)
athena account logout-all   sign out every browser`);
}
