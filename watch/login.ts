import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkAccount, describeAccount, loadAccounts } from "./accounts.ts";
import type { Account, AccountInfo } from "./accounts.ts";
import { loadConfig } from "./config.ts";
import type { Config } from "./config.ts";

// Signs a Claude subscription in for the watch. Run it in a terminal on the server, once for each account:
//
//   attila-login [account]      sign one in, or sign it in again
//   attila-login --list         what each one can do now
//   attila-login --remove <account>
//   attila-login --import       take over the single token of an install from before accounts
//
// `claude setup-token` makes a token that lasts a year and can only ask the model. The browser decides whose token it is, so the
// account is told from the answer of a first request, never from what was typed.

const SECRETS = process.env.ATTILA_WATCH_SECRETS ?? "/etc/attila-watch/secrets.env";
const TOKEN = /sk-ant-oat[0-9]{2}-[A-Za-z0-9_-]{60,}/g;

/** The token in what the terminal showed: escape sequences are taken out, and the last one printed is the new one. */
export function tokenIn(typescript: string): string | undefined {
  const plain = typescript.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "").replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
  return [...plain.matchAll(TOKEN)].at(-1)?.[0];
}

/** What tells two accounts apart: a hash of the organization Claude answered for, from what Claude Code prints of one request. */
export function organizationIn(printed: string): string | undefined {
  const id = /anthropic-organization-id["']?\s*[:=]\s*["']?([0-9a-f]{8}-[0-9a-f-]{27})/.exec(printed)?.[1];
  return id === undefined ? undefined : createHash("sha256").update(id).digest("hex");
}

export const slugOfLabel = (label: string): string => label.toLowerCase().replace(/[^a-z0-9._@+-]+/g, "-").replace(/^[^a-z0-9]+/, "").slice(0, 80);

interface Stored {
  label: string;
  token: string;
  addedAt: string;
  organization?: string;
}

function read<T>(file: string): T | undefined {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return undefined;
  }
}

const say = (text: string): void => void process.stdout.write(`${text}\n`);

function sudo(args: string[], what: string): void {
  const done = spawnSync("sudo", args, { stdio: ["ignore", "ignore", "inherit"] });
  if (done.status !== 0) throw new Error(`could not ${what}`);
}

/** Written beside by this user, then put in place by root, readable by the watch and nobody else. */
function store(config: Config, account: Stored): void {
  const dir = mkdtempSync(path.join(tmpdir(), "attila-login-"));
  try {
    const file = path.join(dir, "account.json");
    writeFileSync(file, `${JSON.stringify(account, null, 2)}\n`, { mode: 0o600 });
    const group = spawnSync("stat", ["-c", "%G", path.dirname(config.accountsDir)], { encoding: "utf8" }).stdout.trim();
    sudo(["install", "-o", "root", "-g", group, "-m", "0640", file, path.join(config.accountsDir, `${slugOfLabel(account.label)}.json`)], "save the account");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function identify(config: Config, token: string): Promise<{ info: Omit<AccountInfo, "judged" | "lastUsedAt">; organization?: string }> {
  let printed = "";
  const info = await checkAccount(config, { slug: "new", label: "new", token }, new Date(), (text) => void (printed = text));
  const organization = organizationIn(printed);
  return { info, ...(organization === undefined ? {} : { organization }) };
}

const storedFile = (config: Config, slug: string): Stored | undefined => read<Stored>(path.join(config.accountsDir, `${slug}.json`));

/** The name to keep an account under: the one it is known by, then the one asked for, then the first free `account-N`. */
export function labelFor(asked: string | undefined, organization: string | undefined, known: Record<string, string>, stored: readonly Stored[]): string {
  const same = organization === undefined ? undefined : (stored.find((s) => s.organization === organization)?.label ?? known[organization]);
  if (same !== undefined) return same;
  // Claude did not say whose token it is: what was typed is all there is to go by.
  if (organization === undefined && asked !== undefined) return asked;
  const names = new Set([...stored.map((s) => s.label), ...Object.values(known)]);
  if (asked !== undefined && !names.has(asked)) return asked;
  for (let n = 1; ; n++) if (!names.has(`account-${n}`)) return `account-${n}`;
}

async function list(config: Config, accounts: Account[]): Promise<void> {
  const infos = await Promise.all(accounts.map((a) => checkAccount(config, a)));
  say("");
  say(accounts.length === 0 ? "No Claude account is connected yet." : "Connected Claude accounts:");
  accounts.forEach((account, i) => {
    const info = infos[i]!;
    const left = Object.values(info.windows).map((w) => w.used);
    say(`  ${info.state === "ready" ? "ok " : "-- "} ${info.state === "ready" ? `${account.label}: ready${left.length > 0 ? `, ${Math.round(Math.max(...left) * 100)}% used` : ""}` : describeAccount(account, { ...info, judged: 0 })}`);
  });
  const missing = Object.values(read<Record<string, string>>(path.join(config.accountsDir, "..", "known-accounts.json")) ?? {}).filter((label) => !accounts.some((a) => a.label === label));
  if (missing.length > 0) say(`Not connected yet: ${missing.join(", ")}`);
}

async function add(config: Config, token: string, asked: string | undefined): Promise<void> {
  say("Checking it with one short request...");
  const { info, organization } = await identify(config, token);
  if (info.state === "sign-in" || (info.state === "error" && organization === undefined)) throw new Error(`Claude did not accept it, so nothing changed: ${info.message ?? "no answer"}`);
  const known = read<Record<string, string>>(path.join(config.accountsDir, "..", "known-accounts.json")) ?? {};
  const stored = loadAccounts({ accountsDir: config.accountsDir, oauthToken: undefined }).flatMap((a) => storedFile(config, a.slug) ?? []);
  const label = labelFor(asked, organization, known, stored);
  store(config, { label, token, addedAt: new Date().toISOString(), ...(organization === undefined ? {} : { organization }) });
  say("");
  say(`Connected: ${label}`);
  if (asked !== undefined && asked !== label) {
    say(`You asked for ${asked}, but the browser was signed in to ${label}.`);
    say(`To connect ${asked}: in the browser, go to claude.ai and switch to that account, then run the same command again.`);
  }
}

/** The token by hand, for a Claude Code that shows it in a form `tokenIn` does not read. Nothing shows while it is pasted. */
function pasted(): string | undefined {
  say("Paste the token shown above (it starts with sk-ant-), then press Enter. Nothing shows while you paste.");
  const typed = spawnSync("bash", ["-c", 'IFS= read -rs token; printf %s "$token"'], { stdio: ["inherit", "pipe", "inherit"], encoding: "utf8" });
  return tokenIn(typed.stdout.replace(/\s+/g, ""));
}

async function main(args: string[]): Promise<number> {
  const config = loadConfig();
  const [first, second] = args;
  if (first === "--remove") {
    if (second === undefined || storedFile(config, slugOfLabel(second)) === undefined) throw new Error("name one of the connected accounts");
    sudo(["rm", "-f", path.join(config.accountsDir, `${slugOfLabel(second)}.json`)], "remove the account");
  } else if (first === "--import") {
    const token = /^CLAUDE_CODE_OAUTH_TOKEN=(sk-ant-\S+)$/m.exec(readFileSync(SECRETS, "utf8"))?.[1];
    if (token === undefined) say("There is no single token to take over.");
    else {
      await add(config, token, second);
      sudo(["sed", "-i", "s/^CLAUDE_CODE_OAUTH_TOKEN=.*/CLAUDE_CODE_OAUTH_TOKEN=/", SECRETS], "empty the old place of the token");
    }
  } else if (first !== "--list") {
    if (first?.startsWith("-") === true) throw new Error("use: attila-login [account] | --list | --remove <account>");
    if (!process.stdin.isTTY) throw new Error("run this in a terminal: ssh -t <user>@<server> attila-login");
    say(`Claude shows a link. Open it in the browser where you are signed in to ${first ?? "the account to connect"}, press Authorize,`);
    say("then paste the code it gives you back here.");
    say("");
    const dir = mkdtempSync(path.join(tmpdir(), "attila-login-"));
    try {
      const typescript = path.join(dir, "terminal");
      // `script` keeps a copy of what the terminal shows; the wide line keeps the token in one piece in it.
      const done = spawnSync("script", ["-qefc", `stty cols 400; exec '${config.claudeBin}' setup-token`, typescript], {
        stdio: "inherit",
        cwd: dir,
        env: { ...process.env, CLAUDE_CONFIG_DIR: path.join(dir, "claude"), DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" },
      });
      const token = tokenIn(readFileSync(typescript, "utf8")) ?? (done.status === 0 ? pasted() : undefined);
      if (token === undefined) throw new Error(`the sign-in did not finish${done.status === 0 ? "" : ` (code ${done.status})`}, so nothing changed. Run the command again.`);
      say("");
      await add(config, token, first);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  await list(config, loadAccounts({ accountsDir: config.accountsDir, oauthToken: undefined }));
  // A bot that stopped for want of an account goes on now, not at its next hour.
  if (first !== "--list") spawnSync("sudo", ["-n", "systemctl", "start", "--no-block", "attila-watch.service"], { stdio: "ignore" });
  return 0;
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (e) {
    say(`\nattila-login: ${(e as Error).message}`);
    process.exitCode = 1;
  }
}
