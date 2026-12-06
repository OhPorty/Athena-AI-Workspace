// Create a demo login (for UI work with dev/fake-server.ts). Uses ATHENA_DB.
//   ATHENA_DB=/tmp/demo.db npx tsx packages/cli/dev/demo-account.ts > secret.txt
import { loadConfig, storePath } from "@athena/core";
import { Accounts, newTotpSecret } from "@athena/server";

const accounts = new Accounts(storePath(await loadConfig()));
const secret = newTotpSecret();
await accounts.create("demo", "teal and gold harbor lights", secret, "owner");
process.stdout.write(secret);
