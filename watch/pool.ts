import { accountsToTry, checkAccount, describeAccount, isStale, loadAccountInfos, loadAccounts, mergeInfo, saveAccountInfos, unknownAccount } from "./accounts.ts";
import type { Account, AccountInfo, AccountInfos } from "./accounts.ts";
import type { Config } from "./config.ts";
import { runJudge } from "./judge.ts";
import type { JudgePaths, JudgeRun } from "./judge.ts";
import { log } from "./log.ts";

// Every judgement goes through here. It asks the account with the most room left and, when that one reaches a limit or is refused,
// gives the same job to the next, so the watch stops only when no account can be used.

type Checked = Omit<AccountInfo, "judged" | "lastUsedAt">;

/** What the pool reaches outside itself, for a test to replace. */
export interface PoolParts {
  judge?: (config: Config, job: JudgePaths, prompt: string, schema: string) => Promise<JudgeRun>;
  check?: (config: Config, account: Account, now: Date) => Promise<Checked>;
  now?: () => Date;
}

export class Pool {
  accounts: Account[];
  infos: AccountInfos;
  /** The account a judgement is running on. */
  inUse: string | undefined;
  /** The account the last answer came from. */
  lastUsed: string | undefined;
  /** Told whenever what is known of an account changed. */
  onChange: () => void = () => {};
  /** Told the token of an account signed in while the run was going, which must not be shown anywhere either. */
  onToken: (token: string) => void = () => {};
  /** Told when an account that worked is refused: the owner must sign it in again. */
  onSignIn: (account: Account, info: AccountInfo) => Promise<void> = async () => {};
  private readonly config: Config;
  private readonly parts: Required<PoolParts>;

  constructor(config: Config, parts: PoolParts = {}) {
    this.config = config;
    this.parts = { judge: parts.judge ?? runJudge, check: parts.check ?? checkAccount, now: parts.now ?? (() => new Date()) };
    this.accounts = loadAccounts(config);
    const kept = loadAccountInfos(config.stateDir);
    this.infos = Object.fromEntries(this.accounts.map((a) => [a.slug, this.knownFor(a, kept[a.slug])]));
  }

  /** An account signed in again since it was last asked is a new one: what its old token answered says nothing. */
  private knownFor(account: Account, kept: AccountInfo | undefined): AccountInfo {
    if (kept === undefined) return unknownAccount();
    const renewed = account.addedAt !== undefined && kept.checkedAt !== undefined && Date.parse(account.addedAt) > Date.parse(kept.checkedAt);
    return renewed ? { ...unknownAccount(), judged: kept.judged, ...(kept.lastUsedAt === undefined ? {} : { lastUsedAt: kept.lastUsedAt }) } : kept;
  }

  /** Reads the accounts again: one signed in, or signed in again, since the run began can be used at once. Returns whether there is any. */
  private reload(): boolean {
    const before = new Map(this.accounts.map((a) => [a.slug, a.token]));
    const now = loadAccounts(this.config);
    const fresh = now.filter((a) => before.get(a.slug) !== a.token);
    if (fresh.length === 0) return false;
    this.accounts = now;
    for (const account of fresh) {
      const old = this.infos[account.slug];
      this.infos[account.slug] = { ...unknownAccount(), judged: old?.judged ?? 0 };
      this.onToken(account.token);
      log(`account ${account.label} was signed in`);
    }
    return true;
  }

  tokens(): string[] {
    return this.accounts.map((a) => a.token);
  }

  private save(): void {
    if (!this.config.dryRun) saveAccountInfos(this.config.stateDir, this.infos);
    this.onChange();
  }

  private async ask(account: Account): Promise<AccountInfo> {
    const now = this.parts.now();
    const before = this.infos[account.slug];
    const info = mergeInfo(before, await this.parts.check(this.config, account, now), now);
    this.infos[account.slug] = info;
    this.save();
    if (info.state !== "ready") log(`account ${describeAccount(account, info)}`);
    if (info.state === "sign-in" && before?.state !== "sign-in") await this.onSignIn(account, info);
    return info;
  }

  /** Asks each account whose answer is missing or old, side by side; one at a limit is left until the limit ends. */
  async refresh(): Promise<void> {
    const now = this.parts.now();
    await Promise.all(this.accounts.filter((a) => isStale(this.infos[a.slug] ?? unknownAccount(), now)).map((a) => this.ask(a)));
  }

  /** One judgement, on the first account that can make it. A failure that is the job's own is returned from the account it happened on. */
  async judge(job: JudgePaths, prompt: string, schema: string): Promise<JudgeRun> {
    const tried = new Set<string>();
    let last: JudgeRun | undefined;
    for (;;) {
      const account = accountsToTry(this.accounts, this.infos, this.parts.now()).find((a) => !tried.has(a.slug));
      if (account === undefined) {
        if (!this.reload()) break;
        tried.clear();
        continue;
      }
      tried.add(account.slug);
      for (let attempt = 1; attempt <= 2; attempt++) {
        this.inUse = account.slug;
        this.onChange();
        let run: JudgeRun;
        try {
          run = await this.parts.judge({ ...this.config, oauthToken: account.token }, job, prompt, schema);
        } finally {
          this.inUse = undefined;
        }
        if (run.unavailable !== true) {
          const info = this.infos[account.slug] ?? unknownAccount();
          this.infos[account.slug] = { ...info, lastUsedAt: this.parts.now().toISOString(), judged: info.judged + (run.ok ? 1 : 0) };
          this.lastUsed = account.slug;
          this.save();
          return run;
        }
        last = run;
        log(`account ${account.label}: ${run.error ?? "the judge is unavailable"}`);
        // The judge's words do not say when a limit ends, or whether it was only an overload: one short request does.
        if ((await this.ask(account)).state !== "ready") break;
        // The account answers and this job still fails on it: the fault is the job's, which then uses a try and lets the others be judged.
        if (attempt === 2) return { ...run, unavailable: false, error: `Claude would not read it (${(run.error ?? "no reason given").replace(/^the judge is unavailable /, "")})` };
      }
    }
    return { stdout: "", stderr: "", ...last, ok: false, unavailable: true, error: this.whyNone() };
  }

  /** Why no account can be used now, in words for the owner. */
  whyNone(): string {
    if (this.accounts.length === 0) return "no Claude account is signed in";
    return `no Claude account can be used now. ${this.accounts.map((a) => describeAccount(a, this.infos[a.slug] ?? unknownAccount())).join("; ")}`;
  }

  /** Whether any account could be tried now. */
  usable(): boolean {
    const any = (): boolean => accountsToTry(this.accounts, this.infos, this.parts.now()).length > 0;
    return any() || (this.reload() && any());
  }
}
