import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Config } from "./config.ts";
import { writeFileAtomic } from "./fsutil.ts";
import { clip } from "./log.ts";
import { run } from "./proc.ts";

// The Claude subscriptions the judge may use. Each is a long-lived token that `attila-login` stored; the watch asks the
// one with the most room left, and moves to the next when one reaches its limit, so it stops only when none is usable.

/** One signed-in Claude subscription. The token never leaves this process except as the judge's environment. */
export interface Account {
  slug: string;
  label: string;
  token: string;
  addedAt?: string;
}

/**
 * - `ready`: answered, with room left;
 * - `limit`: at a usage limit until `resetsAt`;
 * - `sign-in`: the token is refused, so the account must be signed in again;
 * - `error`: could not be asked for another reason (network, overload);
 * - `unknown`: not asked yet.
 */
export type AccountState = "ready" | "limit" | "sign-in" | "error" | "unknown";

/** How much of one usage window is spent, 0 to 1, and when it starts over (ISO). */
export interface UsageWindow {
  used: number;
  resetsAt: string;
}

/** What the watch knows of an account, kept between runs and shown in the panel. It holds no token. */
export interface AccountInfo {
  state: AccountState;
  checkedAt?: string;
  /** When the limit ends; only with `limit`. */
  resetsAt?: string;
  /** `five_hour`, `seven_day` and any other window Claude Code names. */
  windows: Record<string, UsageWindow>;
  message?: string;
  lastUsedAt?: string;
  /** Judgements made with it since it was added. */
  judged: number;
}

export type AccountInfos = Record<string, AccountInfo>;

const SLUG = /^[a-z0-9][a-z0-9._@+-]{0,80}$/;
const TOKEN = /^sk-ant-[A-Za-z0-9_-]{20,}$/;
const HOUR_MS = 60 * 60 * 1000;
/** A limit Claude Code gave no end for is asked about again after this long. */
const LIMIT_WITHOUT_END_MS = HOUR_MS;
const SIGN_IN_RETRY_MS = 6 * HOUR_MS;
/** An account not asked for this long is asked again at the start of a run, so a broken sign-in is known before it is needed. */
const STALE_MS = 2.5 * HOUR_MS;

export const unknownAccount = (): AccountInfo => ({ state: "unknown", windows: {}, judged: 0 });

/** The accounts in `ACCOUNTS_DIR`, one JSON file each; with none there, the single token of `CLAUDE_CODE_OAUTH_TOKEN`. */
export function loadAccounts(config: Pick<Config, "accountsDir" | "oauthToken">): Account[] {
  let files: string[] = [];
  try {
    files = readdirSync(config.accountsDir).filter((f) => f.endsWith(".json")).sort();
  } catch {
    // no folder yet: only the single token
  }
  const accounts: Account[] = [];
  for (const file of files) {
    const slug = file.slice(0, -".json".length);
    try {
      const raw = JSON.parse(readFileSync(path.join(config.accountsDir, file), "utf8")) as Record<string, unknown>;
      if (!SLUG.test(slug) || typeof raw.token !== "string" || !TOKEN.test(raw.token)) continue;
      if (accounts.some((a) => a.token === raw.token)) continue;
      accounts.push({
        slug,
        label: typeof raw.label === "string" && raw.label !== "" ? clip(raw.label, 80) : slug,
        token: raw.token,
        ...(typeof raw.addedAt === "string" ? { addedAt: raw.addedAt } : {}),
      });
    } catch {
      // an unreadable file is no account; the others still work
    }
  }
  if (accounts.length === 0 && config.oauthToken !== undefined) accounts.push({ slug: "default", label: "default", token: config.oauthToken });
  return accounts;
}

const infosFile = (stateDir: string): string => path.join(stateDir, "accounts.json");

/** What earlier runs learned; a missing or damaged file is an empty one. */
export function loadAccountInfos(stateDir: string): AccountInfos {
  try {
    const raw = JSON.parse(readFileSync(infosFile(stateDir), "utf8")) as AccountInfos;
    const out: AccountInfos = {};
    for (const [slug, info] of Object.entries(raw)) {
      if (!SLUG.test(slug) || typeof info !== "object" || info === null) continue;
      out[slug] = { ...unknownAccount(), ...info, windows: typeof info.windows === "object" && info.windows !== null ? info.windows : {} };
    }
    return out;
  } catch {
    return {};
  }
}

export function saveAccountInfos(stateDir: string, infos: AccountInfos): void {
  writeFileAtomic(infosFile(stateDir), `${JSON.stringify(infos, null, 2)}\n`);
}

const age = (iso: string | undefined, now: Date): number => {
  const at = iso === undefined ? Number.NaN : Date.parse(iso);
  return Number.isNaN(at) ? Number.POSITIVE_INFINITY : now.getTime() - at;
};

/** Whether the account may be tried now: not while its limit lasts, and a refused token only every few hours. */
export function isUsable(info: AccountInfo, now: Date): boolean {
  switch (info.state) {
    case "limit":
      return info.resetsAt === undefined ? age(info.checkedAt, now) >= LIMIT_WITHOUT_END_MS : Date.parse(info.resetsAt) <= now.getTime();
    case "sign-in":
      return age(info.checkedAt, now) >= SIGN_IN_RETRY_MS;
    default:
      return true;
  }
}

/** The fullest window that has not started over since it was read: the one that will stop the account first. */
function spent(info: AccountInfo, now: Date): number {
  const live = Object.values(info.windows).filter((w) => Date.parse(w.resetsAt) > now.getTime());
  return Math.max(0, ...live.map((w) => w.used));
}

/** The usable accounts, the one with the most room first; those whose last answer was good come before the others. */
export function accountsToTry(accounts: readonly Account[], infos: AccountInfos, now: Date): Account[] {
  const rank = (info: AccountInfo): number => (info.state === "ready" ? 0 : info.state === "sign-in" ? 2 : 1);
  return accounts
    .map((account) => ({ account, info: infos[account.slug] ?? unknownAccount() }))
    .filter(({ info }) => isUsable(info, now))
    .sort((a, b) => rank(a.info) - rank(b.info) || spent(a.info, now) - spent(b.info, now))
    .map(({ account }) => account);
}

/** Whether what is known of the account is too old to show, or no longer true. */
export function isStale(info: AccountInfo, now: Date): boolean {
  if (info.state === "unknown") return true;
  if (!isUsable(info, now)) return false;
  return info.state !== "ready" || age(info.checkedAt, now) >= STALE_MS;
}

const SIGN_IN_TEXT = /authenticat|not logged in|\/login|oauth token|invalid (api key|bearer|token|x-api-key)|revoked|expired|disabled|does not have access|subscription|API Error: 40[13]/i;
const LIMIT_TEXT = /usage limit|limit reached|hit your .*limit|out of (credits|usage)/i;

interface RateLimitInfo {
  status?: unknown;
  resetsAt?: unknown;
  unifiedWindows?: Record<string, { utilization?: unknown; resetsAt?: unknown } | undefined>;
}

const iso = (seconds: unknown): string | undefined => (typeof seconds === "number" && seconds > 0 ? new Date(seconds * 1000).toISOString() : undefined);

/**
 * Reads the answer to the one-word request `checkAccount` makes: the `rate_limit_event` Claude Code prints, and its result.
 * Only Claude Code's own words are read: no site has any part in this request.
 */
export function readCheck(stdout: string, now: Date): Omit<AccountInfo, "judged" | "lastUsedAt"> {
  let limit: RateLimitInfo | undefined;
  let result: { is_error?: unknown; result?: unknown } | undefined;
  for (const line of stdout.split("\n")) {
    if (!line.startsWith("{")) continue;
    try {
      const event = JSON.parse(line) as { type?: unknown; rate_limit_info?: RateLimitInfo; is_error?: unknown; result?: unknown };
      if (event.type === "rate_limit_event") limit = event.rate_limit_info;
      if (event.type === "result") result = event;
    } catch {
      // a line that is not JSON says nothing
    }
  }
  const windows: Record<string, UsageWindow> = {};
  for (const [name, window] of Object.entries(limit?.unifiedWindows ?? {})) {
    const resetsAt = iso(window?.resetsAt);
    if (typeof window?.utilization === "number" && resetsAt !== undefined && /^[a-z0-9_]{1,40}$/.test(name)) windows[name] = { used: window.utilization, resetsAt };
  }
  const base = { checkedAt: now.toISOString(), windows };
  if (result !== undefined && result.is_error !== true) return { state: "ready", ...base };
  const message = typeof result?.result === "string" && result.result !== "" ? clip(result.result, 200) : undefined;
  const said = message === undefined ? {} : { message };
  if (limit?.status === "rejected" || (message !== undefined && LIMIT_TEXT.test(message))) {
    const resetsAt = iso(limit?.resetsAt);
    return { state: "limit", ...base, ...(resetsAt === undefined ? {} : { resetsAt }), ...said };
  }
  if (message !== undefined && SIGN_IN_TEXT.test(message)) return { state: "sign-in", ...base, ...said };
  return { state: "error", ...base, message: message ?? "Claude Code gave no answer" };
}

/**
 * Asks the account for one word with the judge's own model, which is how Claude Code tells what is left of each window.
 * It runs outside the sandbox and holds nothing from a site. With `debug`, Claude Code also prints
 * the headers of Claude's answers, and `debug` is given all it printed.
 */
export async function checkAccount(config: Config, account: Account, now: Date = new Date(), debug?: (printed: string) => void): Promise<Omit<AccountInfo, "judged" | "lastUsedAt">> {
  const dir = mkdtempSync(path.join(tmpdir(), "attila-account-"));
  try {
    const args = ["-p", "--model", config.model, "--tools", "", "--max-turns", "1", "--no-session-persistence", "--output-format", "stream-json", "--verbose"];
    const result = await run(config.claudeBin, args, {
      cwd: dir,
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: dir,
        CLAUDE_CONFIG_DIR: path.join(dir, ".claude"),
        CLAUDE_CODE_OAUTH_TOKEN: account.token,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        DISABLE_AUTOUPDATER: "1",
        DISABLE_TELEMETRY: "1",
        DISABLE_ERROR_REPORTING: "1",
        ...(debug === undefined ? {} : { ANTHROPIC_LOG: "debug" }),
      },
      stdin: "Reply with the single word OK.",
      timeoutMs: config.accountCheckTimeoutS * 1000,
    });
    if (result.spawnError !== undefined) return { state: "error", checkedAt: now.toISOString(), windows: {}, message: "Claude Code could not be started" };
    debug?.(`${result.stdout}\n${result.stderr}`);
    return readCheck(result.stdout, now);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Puts a new answer over what was known; the windows an answer leaves out are kept until they start over. */
export function mergeInfo(before: AccountInfo | undefined, answer: Omit<AccountInfo, "judged" | "lastUsedAt">, now: Date): AccountInfo {
  const old = before ?? unknownAccount();
  const kept = Object.fromEntries(Object.entries(old.windows).filter(([, w]) => Date.parse(w.resetsAt) > now.getTime()));
  return {
    ...answer,
    windows: { ...kept, ...answer.windows },
    judged: old.judged,
    ...(old.lastUsedAt === undefined ? {} : { lastUsedAt: old.lastUsedAt }),
  };
}

const WINDOW_WORDS: Record<string, string> = { five_hour: "5-hour", seven_day: "weekly" };

/** One line for the owner on why an account is not used now. */
export function describeAccount(account: Pick<Account, "label">, info: AccountInfo): string {
  const end = info.resetsAt === undefined ? "" : `, free again ${info.resetsAt.slice(0, 16).replace("T", " ")} UTC`;
  switch (info.state) {
    case "limit": {
      const full = Object.entries(info.windows).find(([, w]) => w.resetsAt === info.resetsAt)?.[0];
      return `${account.label}: at its ${full === undefined ? "usage" : (WINDOW_WORDS[full] ?? "usage")} limit${end}`;
    }
    case "sign-in":
      return `${account.label}: must be signed in again${info.message === undefined ? "" : ` (${info.message})`}`;
    case "error":
      return `${account.label}: did not answer${info.message === undefined ? "" : ` (${info.message})`}`;
    default:
      return `${account.label}: ${info.state}`;
  }
}
