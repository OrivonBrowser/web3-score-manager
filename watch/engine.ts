import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { contractFacts, contractIdOf, networkFactsDeps } from "../src/contract-facts.ts";
import { inPool } from "../src/declared-names.ts";
import { latestOf } from "../src/moved.ts";
import type { Resolve } from "../src/moved.ts";
import { DEFAULT_NODES, fetchPost, rpcCaller } from "../src/name-call-chain.ts";
import { loadProvider } from "../src/source.ts";
import type { LoadedEvaluation } from "../src/source.ts";
import { formatIssue } from "../src/types.ts";
import type { SourceEvaluation, Subject } from "../src/types.ts";
import { isWatchedName } from "../src/validate.ts";
import { secretsOf } from "./config.ts";
import type { Config } from "./config.ts";
import { readContractSchema } from "./contract-judge.ts";
import { loadIntake, runContracts } from "./contract-run.ts";
import type { ContractEntry, ContractEnv } from "./contract-run.ts";
import { appendEvent, eventsFromHistory, hasEvents, loadEvents, writeEvents } from "./events.ts";
import { JobFailure, JudgeUnavailable, withoutSecrets } from "./failure.ts";
import { writeFileAtomic } from "./fsutil.ts";
import { commitEvaluation, commitFiles, git, headSha, pushBranch, pushMain, resetToOrigin, syncClone } from "./git.ts";
import type { CommitInput } from "./git.ts";
import { openPullRequest } from "./github.ts";
import { offeredBy, orivonSource } from "./integration-input.ts";
import { integrationSlug, judgeIntegration, readIntegrationSchema } from "./integration-judge.ts";
import type { IntegrationSubject } from "./integration-judge.ts";
import { readSchema } from "./judge.ts";
import type { JudgePaths, JudgeRun } from "./judge.ts";
import { applyToList, dropFile, loadList, readRequests, saveList } from "./list.ts";
import type { FollowList, Request } from "./list.ts";
import { clip, log } from "./log.ts";
import { serialiseEvaluation } from "./merge.ts";
import { loadNames, plainReason, saveNames, watchResolver } from "./names.ts";
import type { NamesCache } from "./names.ts";
import { Pool } from "./pool.ts";
import type { PoolParts } from "./pool.ts";
import { publish } from "./publish.ts";
import { approve, discard, fetchProposals, withName, withoutTarget } from "./review.ts";
import type { Proposal } from "./review.ts";
import { createJob, pruneJobs } from "./sandbox.ts";
import type { Job } from "./sandbox.ts";
import { fetchBuild, judgeSite, retryOnce, siteStat, titleOf } from "./site-run.ts";
import type { Group, SiteEnv, SiteResult } from "./site-run.ts";
import { loadState, markNotified, recordDone, recordFailure, runErrorDue, saveState, skips } from "./state.ts";
import type { IntegrationState, SiteState, State } from "./state.ts";
import { formatContractJudged, formatFailure, formatIntegrationJudged, formatJudged, formatJudgeUnavailable, formatNotice, formatPublishFailure } from "./telegram.ts";
import type { Telegram } from "./telegram.ts";
import { findSecrets } from "./verdict.ts";
import { buildView, nextSweep, plainFailure } from "./view-build.ts";
import type { Step, View, ViewEvent } from "./view.ts";

// One run of the watch: what the owner asked for in the panel, what every followed name serves now, and the judging of whatever has no
// score yet, in that order. Requests are taken again between two jobs, so a press of a button never waits for the whole run.

/** What a run reaches beyond its own files and its git remote; a test passes stand-ins for the parts it cannot run. */
export interface RunParts {
  facts?: ContractEnv["facts"];
  call?: ContractEnv["call"];
  /** The judge of every type, instead of the pool's accounts. */
  judge?: (job: Job, prompt: string) => Promise<JudgeRun>;
  pool?: PoolParts;
  openPullRequest?: typeof openPullRequest;
  publish?: typeof publish;
  telegram?: Telegram;
  resolve?: Resolve;
  site?: (env: SiteEnv, group: Group, now: Date) => Promise<SiteResult>;
  /** Puts a build's files in `dest`. */
  fetchSite?: (cid: string, dest: string) => Promise<void>;
  source?: typeof orivonSource;
}

type Work =
  | { kind: "site"; keys: string[]; group: Group }
  /** The name serves a version another evaluation already covers: it is listed there, with no judge. */
  | { kind: "list-name"; keys: string[]; name: string; item: LoadedEvaluation }
  | { kind: "offers"; keys: string[]; site: string; cid: string }
  | { kind: "builtin"; keys: string[]; row: string }
  | { kind: "contract"; keys: string[]; entry: ContractEntry };

const NAMES_AT_ONCE = 4;
const MINUTE_MS = 60_000;
const siteKey = (name: string): string => `website:${name}`;
/** A name a site gave itself, in the first line of a commit: without the signs GitHub acts on (`#3`, `@someone`, links). */
const inSubject = (name: string): string => name.replace(/[#@<>[\]()`*_~\\]/g, "").replace(/\s+/g, " ").trim().slice(0, 80) || "an unnamed one";

export class Watch {
  readonly config: Config;
  readonly state: State;
  private readonly parts: RunParts;
  private readonly pool: Pool;
  private readonly secrets: string[];
  private readonly telegram: Telegram | null;
  private readonly resolve: Resolve;
  private list: FollowList;
  private names: NamesCache;
  private evaluations: readonly LoadedEvaluation[] = [];
  private providerName = "Attila";
  private proposals = new Map<string, Proposal>();
  private contracts: ContractEntry[] = [];
  private events: ViewEvent[];
  private readonly startedAt = new Date();
  /** Keys finished in this run: one that failed waits for the next. */
  private readonly done = new Set<string>();
  private queue: Work[] = [];
  private current: { keys: string[]; title: string; step: Step; since: string } | undefined;
  private doing: string | undefined;
  private active = true;
  private stopped: string | undefined;
  private lastFinishedAt: string | undefined;
  private sweepAsked = false;
  /** Scores changed on main since the last publication, and what to tell the owner once they are live. */
  private changed: { summaries: string[]; then: ((cid: string | undefined) => Promise<void>)[] } = { summaries: [], then: [] };

  constructor(config: Config, parts: RunParts, telegram: Telegram | null) {
    this.config = config;
    this.parts = parts;
    this.telegram = telegram;
    this.state = loadState(config.stateDir);
    this.list = loadList(config.stateDir);
    this.names = loadNames(config.stateDir);
    this.events = loadEvents(config.stateDir);
    try {
      this.lastFinishedAt = (JSON.parse(readFileSync(path.join(config.viewDir, "view.json"), "utf8")) as View).run.lastFinishedAt;
    } catch {
      // no run wrote a view yet
    }
    this.resolve = parts.resolve ?? watchResolver(config);
    this.pool = new Pool(config, parts.pool);
    this.pool.onChange = () => this.show();
    this.pool.onSignIn = async (account, info) => {
      await this.say(formatNotice("A Claude account must be signed in again", `${account.label} was refused${info.message === undefined ? "" : `: ${info.message}`}. The bot goes on with the others.`));
    };
    this.secrets = [...secretsOf(config), ...this.pool.tokens()];
    this.pool.onToken = (token) => void this.secrets.push(token);
  }

  // ---- what is kept and shown

  say = async (message: string): Promise<boolean> => {
    if (this.telegram === null) {
      log("telegram is not configured: a message was not sent");
      return false;
    }
    return this.telegram.send(findSecrets(message, this.secrets) ? "A message was withheld because it held something shaped like a secret." : message);
  };

  persist = (): void => {
    if (this.config.dryRun) return;
    saveState(this.config.stateDir, this.state);
  };

  private tell(event: Omit<ViewEvent, "at">): void {
    const full: ViewEvent = { at: new Date().toISOString(), ...event, text: withoutSecrets(clip(event.text, 400), this.secrets) };
    this.events.unshift(full);
    if (!this.config.dryRun) appendEvent(this.config.stateDir, full);
  }

  view(): View {
    const current = this.current;
    let cid: string | undefined;
    let publishedAt: string | undefined;
    try {
      cid = readFileSync(this.config.cidFile, "utf8").trim();
      publishedAt = statSync(this.config.cidFile).mtime.toISOString();
    } catch {
      // never published from here
    }
    return buildView({
      config: this.config,
      state: this.state,
      list: this.list,
      names: this.names,
      evaluations: this.evaluations,
      proposals: this.proposals,
      accounts: this.pool.accounts,
      infos: this.pool.infos,
      accountInUse: this.pool.inUse,
      queue: this.queue.flatMap((w) => w.keys),
      current: current?.keys ?? [],
      contracts: this.contracts,
      events: this.events.slice(0, 400),
      providerName: this.providerName,
      ...(cid === undefined || cid === "" ? {} : { cid }),
      ...(publishedAt === undefined ? {} : { publishedAt }),
      run: {
        active: this.active,
        startedAt: this.startedAt.toISOString(),
        ...(current === undefined
          ? {}
          : {
              current: {
                key: current.keys[0]!,
                title: current.title,
                type: current.keys[0]!.slice(0, current.keys[0]!.indexOf(":")) as Subject,
                step: current.step,
                since: current.since,
                ...(this.pool.inUse === undefined ? {} : { account: this.pool.accounts.find((a) => a.slug === this.pool.inUse)?.label ?? this.pool.inUse }),
              },
            }),
        ...(this.doing === undefined ? {} : { doing: this.doing }),
        ...(this.lastFinishedAt === undefined ? {} : { lastFinishedAt: this.lastFinishedAt }),
        ...(this.names.sweptAt === undefined ? {} : { lastSweepAt: this.names.sweptAt }),
        nextSweepAt: nextSweep(new Date(), this.config.sweepHours, this.config.sweepMinute),
        ...(this.stopped === undefined ? {} : { stopped: this.stopped }),
      },
    });
  }

  /** Writes what the panel shows. A panel that is not installed, or a full disk, never stops a judgement. */
  show(): void {
    if (this.config.dryRun || !existsSync(this.config.viewDir) || this.evaluations.length === 0) return;
    try {
      writeFileAtomic(path.join(this.config.viewDir, "view.json"), JSON.stringify(this.view()));
    } catch (e) {
      log(`the panel's view could not be written: ${clip((e as Error).message)}`);
    }
  }

  private during(doing: string | undefined): void {
    this.doing = doing;
    this.show();
  }

  private reload(): void {
    const loaded = loadProvider(path.join(this.config.repoDir, "provider"));
    if (loaded.issues.length > 0) throw new Error(`the provider does not pass check: ${loaded.issues.slice(0, 3).map(formatIssue).join("; ")}`);
    this.evaluations = loaded.evaluations;
    this.providerName = loaded.provider?.name ?? this.providerName;
  }

  private of(type: Subject): LoadedEvaluation[] {
    return this.evaluations.filter((e) => e.subject === type);
  }

  // ---- what the owner asked for

  private async takeRequests(): Promise<void> {
    // A dry run changes nothing, and what the owner asked is for the real one.
    if (this.config.dryRun) return;
    const { waiting, bad } = readRequests(this.config.requestsDir);
    for (const { file, problem } of bad) {
      log(`a request was refused: ${problem}`);
      if (!dropFile(file)) log("it could not be taken off the folder");
    }
    if (waiting.length === 0) return;
    for (const { file, request } of waiting) {
      log(`asked: ${request.action}${request.target === undefined ? "" : ` ${request.type}:${clip(request.target, 120)}`}`);
      try {
        await this.handle(request);
      } catch (e) {
        const text = withoutSecrets(clip((e as Error).message, 300), this.secrets);
        log(`a request failed: ${text}`);
        this.tell({ kind: "failed", ...this.about(request), text: request.target === undefined ? `The full check did not start: ${text}` : `${COULD_NOT[request.action]}: ${text}` });
      }
      if (!this.config.dryRun) saveList(this.config.stateDir, this.list);
      this.persist();
      // Taken off whatever came of it, once what it changed is kept: a request left behind would start the watch again and again.
      dropFile(file);
    }
    this.plan();
    this.show();
  }

  private about(request: Request): { key?: string; type?: Subject; title?: string } {
    if (request.type === undefined || request.target === undefined) return {};
    const key = `${request.type}:${request.target}`;
    return { key, type: request.type, title: this.titleFor(key) };
  }

  private titleFor(key: string): string {
    const target = key.slice(key.indexOf(":") + 1);
    if (key.startsWith("website:")) {
      const items = this.of("website").filter((e) => e.evaluation.names?.includes(target) || e.evaluation.ids.includes(target));
      return items.length > 0 ? latestOf(items).evaluation.name : target.replace(/^ipns:\/\//, "").replace(/^cid:/, "ipfs://");
    }
    if (key.startsWith("integration:")) return this.state.integrations[target]?.name ?? this.of("integration").find((e) => e.evaluation.ids.includes(`integration:${target}`) || e.evaluation.ids.includes(target))?.evaluation.name ?? target;
    return this.state.contracts[target]?.name ?? this.of("operation").find((e) => e.evaluation.ids.includes(target))?.evaluation.name ?? target;
  }

  private stateOf(key: string): SiteState | undefined {
    const target = key.slice(key.indexOf(":") + 1);
    if (key.startsWith("website:")) return this.state.sites[target];
    if (key.startsWith("integration:")) return this.state.integrations[target];
    const contract = this.state.contracts[target];
    return contract === undefined ? undefined : { ...contract, cid: contract.identifier };
  }

  private async handle(request: Request): Promise<void> {
    if (request.action === "sweep") {
      this.sweepAsked = true;
      return;
    }
    const key = `${request.type}:${request.target}`;
    const about = this.about(request);
    const target = request.target!;
    switch (request.action) {
      case "add":
      case "check": {
        if (request.action === "add") this.list = applyToList(this.list, request);
        this.askFor(key);
        this.tell({ kind: "added", ...about, text: request.action === "add" ? "was added." : "will be verified now: you asked for it." });
        return;
      }
      case "pause":
      case "resume":
        this.list = applyToList(this.list, request);
        this.tell({ kind: request.action === "pause" ? "paused" : "resumed", ...about, text: request.action === "pause" ? "is no longer scored by itself." : "is scored by itself again." });
        return;
      case "remove": {
        if (request.deleteScore === true) await this.deleteScore(key, target);
        this.list = applyToList(this.list, request, this.suppliedElsewhere(key));
        this.state.asked = this.state.asked.filter((k) => k !== key);
        this.tell({ kind: "removed", ...about, text: request.deleteScore === true ? "was removed, with its score." : "was removed. Its published score stays." });
        return;
      }
      case "approve":
      case "discard": {
        const held = this.stateOf(key);
        const branch = held?.status === "held" ? held.branch : undefined;
        if (branch === undefined) throw new Error("nothing of it waits for you");
        const proposal = this.proposals.get(branch);
        if (request.action === "discard") {
          await discard(this.config, branch);
          this.settle(branch, "declined");
          this.proposals.delete(branch);
          this.tell({ kind: "discarded", ...about, text: "had its new score discarded." });
          return;
        }
        if (proposal === undefined) throw new Error("its judgement is no longer on GitHub");
        const sha = await approve(this.config, proposal);
        this.landed();
        this.settle(branch, "applied", proposal.file);
        this.proposals.delete(branch);
        this.reload();
        this.changed.summaries.push(`${proposal.evaluation.name} (Level ${proposal.evaluation.trustlessity.level}, approved by the owner)`);
        this.tell({ kind: "approved", ...about, text: "had its new score approved.", levelAfter: proposal.evaluation.trustlessity.level, url: this.commitUrl(sha) });
      }
    }
  }

  /** Whether something other than the owner's own entry brings `key` back: the followed site that offers an integration, or the repository's list of contracts. */
  private suppliedElsewhere(key: string): boolean {
    const site = key.startsWith("integration:") && key.includes("#") ? key.slice(0, key.indexOf("#")) : undefined;
    return (site !== undefined && this.list.added.some((a) => a.type === "integration" && site === `integration:${a.target}`)) || this.contracts.some((c) => key === `operation:${c.id}`);
  }

  private commitUrl(sha: string): string {
    return `https://github.com/${this.config.githubRepo}/commit/${sha}`;
  }

  private askFor(key: string): void {
    this.done.delete(key);
    if (!this.state.asked.includes(key)) this.state.asked.push(key);
    // A name that could not be read before is asked again, never answered with the old failure.
    const name = this.nameBehind(key);
    if (name !== undefined && this.names.names[name]?.reason !== undefined) delete this.names.names[name];
    // A contract is skipped by what was last judged, which is forgotten; its file is found again by its name.
    if (key.startsWith("operation:")) {
      const entry = this.state.contracts[key.slice("operation:".length)];
      if (entry !== undefined) entry.basis = "asked again";
    }
  }

  /** The name that must be read before `key` can be worked on; undefined for what is not behind a name. */
  private nameBehind(key: string): string | undefined {
    const target = key.slice(key.indexOf(":") + 1);
    if (key.startsWith("website:")) return isWatchedName(target) ? target : undefined;
    if (!key.startsWith("integration:")) return undefined;
    const site = target.split("#")[0]!;
    return isWatchedName(site) ? site : undefined;
  }

  /** Every name, integration or contract whose judgement was on `branch`; `file` is where an approved one was filed. */
  private settle(branch: string, status: "applied" | "declined", file?: string): void {
    for (const map of [this.state.sites, this.state.integrations, this.state.contracts] as Record<string, { status: string; branch?: string }>[]) {
      for (const entry of Object.values(map)) {
        if (entry.branch !== branch) continue;
        entry.status = status;
        delete entry.branch;
        if (file !== undefined && Object.values(this.state.integrations).includes(entry as IntegrationState)) (entry as IntegrationState).slug = path.basename(file, ".json");
      }
    }
  }

  private async deleteScore(key: string, target: string): Promise<void> {
    const type = key.slice(0, key.indexOf(":")) as Subject;
    const read = (file: string): string => readFileSync(file, "utf8");
    const byName = type === "website" && !target.startsWith("cid:") && !/^(?:sha256|arw|btmh|btih):/.test(target);
    const slug = type === "integration" ? this.state.integrations[target]?.slug : type === "operation" ? this.state.contracts[target]?.slug : undefined;
    const changes =
      slug !== undefined && this.of(type).some((e) => e.slug === slug)
        ? [{ file: this.of(type).find((e) => e.slug === slug)!.file, content: null }]
        : withoutTarget(this.of(type), byName ? { name: target } : { id: type === "integration" && target.startsWith("builtin:") ? `integration:${target}` : target }, read);
    if (changes.length > 0) {
      const title = this.titleFor(key);
      await this.toMain(() => commitFiles(this.config, changes, [`Take back the score of ${inSubject(title)}`, "Asked for by Attila's owner."]));
      this.changed.summaries.push(`${title} (removed by the owner)`);
    }
    delete this.state.sites[target];
    delete this.state.integrations[target];
    delete this.state.offers[target];
    delete this.state.contracts[target];
  }

  // ---- git

  /** Main holds something Attila does not publish yet: kept at once, so a run that dies now leaves it to the next. */
  private landed(): void {
    if (this.config.dryRun) return;
    this.state.pendingPublish = true;
    this.persist();
  }

  /** Runs `commit`, pushes main and reads the scores again; on a failure the clone is put back where GitHub has it. */
  private async toMain(commit: () => Promise<string>): Promise<string> {
    try {
      let sha = await commit();
      if (!this.config.dryRun) sha = await pushMain(this.config);
      this.landed();
      this.reload();
      return sha;
    } catch (e) {
      if (!this.config.dryRun) await resetToOrigin(this.config).catch(() => {});
      throw e;
    }
  }

  private land = async (input: CommitInput): Promise<string> => this.commitUrl(await this.toMain(() => commitEvaluation(this.config, input)));

  private hold = async (branch: string, input: CommitInput, prBody: string): Promise<string | undefined> => {
    await pushBranch(this.config, branch, input, !this.config.dryRun);
    if (this.config.dryRun) return undefined;
    const url = await (this.parts.openPullRequest ?? openPullRequest)(this.config, branch, input.subject, prBody);
    return url ?? `https://github.com/${this.config.githubRepo}/compare/main...${branch}?expand=1`;
  };

  private judgeWith =
    (schema: string) =>
    (job: JudgePaths & Partial<Job>, prompt: string): Promise<JudgeRun> =>
      this.parts.judge === undefined ? this.pool.judge({ dir: job.dir, input: job.input }, prompt, schema) : this.parts.judge(job as Job, prompt);

  // ---- what is to verify

  private websiteNames(): string[] {
    const { only } = this.config;
    const all = new Set([...this.of("website").flatMap((e) => e.evaluation.names ?? []), ...this.list.added.filter((a) => a.type === "website" && !a.target.startsWith("cid:")).map((a) => a.target)]);
    return [...all].filter((n) => only === undefined || only.includes(n));
  }

  /** Sites followed for what they offer, when no website entry asks the same name. */
  private offerSites(): string[] {
    return this.list.added.filter((a) => a.type === "integration" && !a.target.startsWith("builtin:")).map((a) => a.target);
  }

  private isPaused(key: string): boolean {
    return this.list.paused.includes(key) && !this.state.asked.includes(key);
  }

  private async ask(names: readonly string[]): Promise<void> {
    let asked = 0;
    await inPool(names, NAMES_AT_ONCE, async (name) => {
      const at = new Date().toISOString();
      try {
        this.names.names[name] = { now: await this.resolve(name), at };
      } catch (e) {
        this.names.names[name] = { reason: clip((e as Error).message, 300), at };
      }
      if (++asked % 25 === 0) this.during(`Asking what each site serves now: ${asked} of ${names.length}`);
    });
    if (!this.config.dryRun) saveNames(this.config.stateDir, this.names);
  }

  private sweepDue(): boolean {
    const last = this.names.sweptAt === undefined ? Number.NaN : Date.parse(this.names.sweptAt);
    return this.sweepAsked || this.config.dryRun || Number.isNaN(last) || Date.now() - last >= this.config.sweepEveryMin * MINUTE_MS;
  }

  private async sweep(): Promise<void> {
    this.sweepAsked = false;
    const names = [...new Set([...this.websiteNames(), ...this.offerSites().filter((s) => !s.startsWith("cid:"))])].filter((n) => !this.isPaused(siteKey(n)) || !this.isPaused(`integration:${n}`));
    this.during(`Asking what each site serves now: 0 of ${names.length}`);
    await this.ask(names);
    this.names.sweptAt = new Date().toISOString();
    if (!this.config.dryRun) saveNames(this.config.stateDir, this.names);
    for (const name of Object.keys(this.names.names)) if (!names.includes(name) && !name.startsWith("caip10:") && !this.list.paused.includes(siteKey(name))) delete this.names.names[name];
    const moved = this.plan();
    log(`${names.length} names watched: ${moved} moved, ${names.filter((n) => this.names.names[n]?.reason !== undefined).length} unresolved`);
    this.during(undefined);
  }

  /** Works out everything that has no score yet, what the owner asked for first, and returns how many names moved. */
  plan(): number {
    const asked: Work[] = [];
    const due: Work[] = [];
    const groups = new Map<string, Group>();
    const websites = this.of("website");
    let moved = 0;
    const isAsked = (key: string): boolean => this.state.asked.includes(key);
    const add = (work: Work, wasAsked: boolean): void => void (wasAsked ? asked : due).push(work);

    for (const name of this.websiteNames()) {
      const key = siteKey(name);
      const now = this.names.names[name]?.now;
      if (now === undefined || this.isPaused(key)) continue;
      const items = websites.filter((e) => e.evaluation.names?.includes(name) === true);
      const covers = items.find((e) => e.evaluation.ids.includes(now));
      if (covers === undefined) moved++;
      if (this.done.has(key)) continue;
      const want = isAsked(key);
      if (covers !== undefined && !want) continue;
      const elsewhere = covers ?? websites.find((e) => e.evaluation.ids.includes(now));
      if (covers === undefined && elsewhere !== undefined) {
        add({ kind: "list-name", keys: [key], name, item: elsewhere }, want);
        continue;
      }
      if (!want && skips(this.state.sites[name], now, this.config.maxAttempts)) continue;
      const joins = covers ?? (items.length > 0 ? latestOf(items) : undefined);
      // Two names of one score may move to a version at different times: what waits for the owner, or was discarded, for one of them is so for both.
      if (!want && joins?.evaluation.names?.some((n) => this.state.sites[n]?.cid === now && ["held", "declined"].includes(this.state.sites[n].status)) === true) continue;
      const file = joins?.file;
      const id = `${file ?? ""}\0${now}`;
      const group = groups.get(id);
      if (group === undefined) {
        const fresh: Group = { ...(file === undefined ? {} : { file }), names: [name], id: now };
        groups.set(id, fresh);
        add({ kind: "site", keys: [key], group: fresh }, want);
      } else {
        group.names.push(name);
        [...asked, ...due].find((w) => w.kind === "site" && w.group === group)!.keys.push(key);
      }
    }

    // One fixed version: from the list when it has no score yet, and any the owner asked for.
    for (const key of new Set([...this.list.added.filter((a) => a.type === "website" && a.target.startsWith("cid:")).map((a) => siteKey(a.target)), ...this.state.asked.filter((k) => k.startsWith("website:cid:"))])) {
      const id = key.slice("website:".length);
      const item = websites.find((e) => e.evaluation.ids.includes(id));
      const want = isAsked(key);
      if (this.done.has(key) || this.isPaused(key) || (!want && (item !== undefined || skips(this.state.sites[id], id, this.config.maxAttempts)))) continue;
      add({ kind: "site", keys: [key], group: { ...(item === undefined ? {} : { file: item.file }), names: [], id } }, want);
    }

    const integrations = this.of("integration");
    for (const site of this.offerSites()) {
      const key = `integration:${site}`;
      const now = site.startsWith("cid:") ? site : this.names.names[site]?.now;
      const offer = this.state.offers[site];
      const items = (offer?.targets ?? []).map((t) => `integration:${t}`);
      const want = isAsked(key) || items.some(isAsked);
      if (now === undefined || this.isPaused(key) || this.done.has(key)) continue;
      const settled = offer?.cid === now && (offer.problem !== undefined ? offer.attempts >= this.config.maxAttempts : offer.targets.every((t) => this.integrationSettled(t)));
      if (settled && !want) continue;
      add({ kind: "offers", keys: [key, ...items.filter(isAsked)], site, cid: now }, want);
    }
    for (const key of new Set([...this.list.added.filter((a) => a.type === "integration" && a.target.startsWith("builtin:")).map((a) => `integration:${a.target}`), ...this.state.asked.filter((k) => k.startsWith("integration:builtin:"))])) {
      const row = key.slice("integration:".length);
      const want = isAsked(key);
      const scored = integrations.some((e) => e.evaluation.ids.includes(key));
      if (this.done.has(key) || this.isPaused(key) || (!want && (scored || skips(this.state.integrations[row], key, this.config.maxAttempts)))) continue;
      add({ kind: "builtin", keys: [key], row }, want);
    }

    // A contract is read from the chain at each full check; between two, only one that was never read or that the owner asked for.
    for (const entry of this.contractEntries()) {
      const key = `operation:${entry.id}`;
      const want = isAsked(key);
      if (this.done.has(key) || this.isPaused(key)) continue;
      if (!want && !this.sweeping && this.state.contracts[entry.id] !== undefined) continue;
      add({ kind: "contract", keys: [key], entry }, want);
    }

    const order = (w: Work): number => Math.min(...w.keys.map((k) => this.state.asked.indexOf(k)).filter((i) => i >= 0));
    asked.sort((a, b) => order(a) - order(b));
    // What was asked for and cannot be worked on is not left to be asked for ever.
    const working = new Set(asked.flatMap((w) => w.keys));
    for (const key of this.state.asked) {
      if (working.has(key)) continue;
      const target = key.slice(key.indexOf(":") + 1);
      const reason = this.names.names[this.nameBehind(key) ?? target]?.reason;
      const name = this.nameBehind(key);
      if (name !== undefined && this.names.names[name] === undefined && !this.isPaused(key)) continue;
      this.tell({ kind: "failed", key, title: this.titleFor(key), type: key.slice(0, key.indexOf(":")) as Subject, text: reason === undefined ? "could not be verified: the bot has no way to read it again by itself." : `could not be verified. ${plainReason(target, reason)}` });
      this.state.asked = this.state.asked.filter((k) => k !== key);
    }
    this.queue = [...asked, ...due];
    return moved;
  }

  /** Whether contracts are read in this run whatever they were: true for a run that asked every name. */
  private sweeping = false;

  private contractEntries(): ContractEntry[] {
    const own = new Set(this.contracts.map((c) => c.id));
    const added = this.list.added.filter((a) => a.type === "operation" && !own.has(a.target)).map((a) => ({ id: a.target }));
    const all: ContractEntry[] = [...this.contracts, ...added];
    // One the owner asks for that another contract relies on, or that was filed by hand.
    for (const key of this.state.asked) {
      const id = key.startsWith("operation:caip10:") ? key.slice("operation:".length) : undefined;
      if (id !== undefined && !all.some((c) => c.id === id)) all.push({ id });
    }
    const { only } = this.config;
    return only === undefined ? all : all.filter((e) => only.includes(e.id) || (e.slug !== undefined && only.includes(e.slug)));
  }

  private integrationSettled(target: string): boolean {
    const s = this.state.integrations[target];
    return this.isPaused(`integration:${target}`) || (s !== undefined && (s.status === "applied" || skips(s, s.cid, this.config.maxAttempts)));
  }

  // ---- judging

  private begin(work: Work, title: string): void {
    this.current = { keys: work.keys, title, step: "download", since: new Date().toISOString() };
    this.show();
  }

  private step = (step: Step): void => {
    if (this.current !== undefined) this.current = { ...this.current, step };
    this.show();
  };

  private finish(work: Work): void {
    for (const key of work.keys) this.done.add(key);
    this.state.asked = this.state.asked.filter((k) => !work.keys.includes(k));
    this.current = undefined;
    this.persist();
    this.plan();
    this.show();
  }

  /** What a job threw, for the owner. */
  private reasonOf(e: unknown): string {
    return withoutSecrets(e instanceof JobFailure ? e.message : `unexpected error: ${clip((e as Error).message)}`, this.secrets);
  }

  private async failed(map: { sites: Record<string, SiteState> }, names: string[], id: string, type: Subject, title: string, status: "failed" | "rejected", reason: string): Promise<void> {
    let notify = false;
    let attempts = 0;
    let givingUp = false;
    for (const name of names) {
      const out = recordFailure(map, name, id, status, reason, new Date().toISOString(), this.config.maxAttempts);
      notify ||= out.notify;
      attempts = out.attempts;
      givingUp ||= out.givingUp;
    }
    this.persist();
    log(`${title}: ${status === "rejected" ? "not judged" : "failed"}: ${clip(reason)}`);
    this.tell({ kind: "failed", key: `${type}:${names[0]}`, title, type, text: `could not be verified. ${plainFailure(reason)}${givingUp ? " It is not tried again until it changes or you ask." : ""}` });
    if (notify && (await this.say(formatFailure({ name: title, cid: id, reason, attempts, givingUp, dryRun: this.config.dryRun })))) {
      names.forEach((n) => markNotified(map, n));
      this.persist();
    }
  }

  private async doSite(work: Extract<Work, { kind: "site" }>): Promise<void> {
    const { group } = work;
    const title = titleOf(group);
    const names = group.names.length > 0 ? group.names : [group.id];
    this.begin(work, title);
    const env: SiteEnv = { config: this.config, secrets: this.secrets, judge: this.judgeWith(this.parts.judge === undefined ? readSchema(this.config.appDir) : ""), resolve: this.resolve, onStep: this.step };
    let result: SiteResult;
    try {
      result = await (this.parts.site ?? judgeSite)(env, group, new Date());
    } catch (e) {
      if (this.config.dryRun) await resetToOrigin(this.config).catch(() => {});
      if (e instanceof JudgeUnavailable) throw e;
      await this.failed(this.state, names, group.id, "website", title, "failed", this.reasonOf(e));
      return;
    }
    if (result.kind === "rejected") {
      await this.failed(this.state, names, group.id, "website", title, "rejected", withoutSecrets(result.reason, this.secrets));
      return;
    }
    const { message, levelBefore, levelAfter } = result;
    const held = message.action === "hold";
    for (const name of names) recordDone(this.state, name, group.id, held ? "held" : "applied", new Date().toISOString(), result.branch);
    const levels = { ...(message.first === true ? {} : { levelBefore }), levelAfter };
    const account = this.pool.lastUsed === undefined ? {} : { account: this.pool.accounts.find((a) => a.slug === this.pool.lastUsed)?.label ?? this.pool.lastUsed };
    const about = { key: work.keys[0]!, title: message.newEval.name, type: "website" as const, ...levels, ...account };
    if (held) {
      await this.readProposals();
      this.tell({ kind: "review", ...about, text: `waits for you: ${message.reasons.join("; ")}.`, ...(message.compareUrl === undefined ? {} : { url: message.compareUrl }) });
      const sent = await this.say(formatJudged(message));
      log(`${title}: held for review${sent ? "" : " (message not sent)"}`);
      return;
    }
    if (!this.config.dryRun) this.reload();
    this.landed();
    this.tell({ kind: "scored", ...about, text: message.first === true ? "was scored for the first time." : "was scored again.", ...(message.commitUrl === undefined ? {} : { url: message.commitUrl }) });
    this.changed.summaries.push(`${title} (Level ${levelAfter}, ${message.first === true ? "first verdict" : levelAfter === levelBefore ? "unchanged" : `was ${levelBefore}`})`);
    this.changed.then.push(async (cid) => {
      if (cid !== undefined) message.publishedCid = cid;
      await this.say(formatJudged(message));
    });
  }

  private async doListName(work: Extract<Work, { kind: "list-name" }>): Promise<void> {
    const { name, item } = work;
    this.begin(work, name);
    this.step("save");
    const about = { key: siteKey(name), title: item.evaluation.name, type: "website" as const };
    const now = this.names.names[name]!.now!;
    try {
      const change = withName(item, name, (file) => readFileSync(file, "utf8"));
      const sha = await this.toMain(() => commitFiles(this.config, [change], [`List ${name} with the version it serves`, `It serves a version that is already judged, at Level ${item.evaluation.trustlessity.level}.`]));
      recordDone(this.state, name, now, "applied", new Date().toISOString());
      this.changed.summaries.push(`${name} (Level ${item.evaluation.trustlessity.level}, a version already judged)`);
      this.tell({ kind: "scored", ...about, levelAfter: item.evaluation.trustlessity.level, text: "serves a version that was already scored.", url: this.commitUrl(sha) });
    } catch (e) {
      await this.failed(this.state, [name], now, "website", name, "failed", this.reasonOf(e));
    }
  }

  private async judgeOne(subject: IntegrationSubject, target: string, id: string, type: string | undefined): Promise<void> {
    const key = `integration:${target}`;
    const before = this.state.integrations[target];
    const existing = this.of("integration").find((e) => e.slug === before?.slug || e.evaluation.ids.includes(id));
    const dir = path.join(this.config.repoDir, "provider", "scores", "integration");
    const slug = existing?.slug ?? integrationSlug(subject, (s) => existsSync(path.join(dir, `${s}.json`)));
    // The file is kept only once it is on main: before that, another integration of the same name may take it.
    const keep = (name: string, filed = existing !== undefined): void => {
      const entry = this.state.integrations[target];
      if (entry !== undefined) Object.assign(entry, { name, ...(filed ? { slug } : {}), ...(type === undefined ? {} : { type }) });
    };
    const label = subject.kind === "offered" ? subject.integration.name : target;
    if (this.current !== undefined) this.current = { ...this.current, keys: [key, ...this.current.keys.filter((k) => k !== key)], title: label };
    this.step("judge");
    try {
      const judged = await judgeIntegration({ config: this.config, secrets: this.secrets, judge: this.judgeWith(this.parts.judge === undefined ? readIntegrationSchema(this.config.appDir) : "") }, subject, existing?.evaluation, slug, new Date());
      this.step("save");
      const merged: SourceEvaluation = { ...judged.evaluation, ids: [...(existing?.evaluation.ids ?? []).filter((i) => i !== id), id].slice(-8) };
      const level = merged.trustlessity.level;
      const build = id.slice(-24).replace(/[^a-z0-9]/g, "");
      const input: CommitInput = {
        file: path.join(dir, `${slug}.json`),
        content: serialiseEvaluation(merged),
        subject: `Judge the integration ${inSubject(merged.name)}`,
        body: [
          `Level ${existing === undefined ? "" : `${existing.evaluation.trustlessity.level} -> `}${level}${merged.trustlessity.privacy ? " with privacy" : ""}.`,
          ...(judged.decision.action === "hold" ? ["", `Held for review: ${judged.decision.reasons.join("; ")}.`] : []),
          "",
          `Judged by the Attila watch with ${this.config.model}.`,
        ].join("\n"),
      };
      const about = { key, title: merged.name, type: "integration" as const, ...(existing === undefined ? {} : { levelBefore: existing.evaluation.trustlessity.level }), levelAfter: level };
      const message = { name: merged.name, level, privacy: merged.trustlessity.privacy, summary: merged.summary ?? "", ...(existing === undefined ? {} : { before: existing.evaluation.trustlessity.level }), reasons: judged.decision.reasons };
      if (judged.decision.action === "hold") {
        const branch = `attila-watch/integration-${slug.slice(0, 40)}-${build}`;
        const url = await this.hold(branch, input, withoutSecrets(`${input.body}\n\n${judged.verdict.changes}`, this.secrets));
        recordDone(this.state, target, id, "held", new Date().toISOString(), branch, this.state.integrations);
        keep(merged.name);
        await this.readProposals();
        this.tell({ kind: "review", ...about, text: `waits for you: ${judged.decision.reasons.join("; ")}.`, ...(url === undefined ? {} : { url }) });
        await this.say(formatIntegrationJudged({ ...message, held: true, ...(url === undefined ? {} : { url }) }));
        return;
      }
      const url = await this.land(input);
      recordDone(this.state, target, id, "applied", new Date().toISOString(), undefined, this.state.integrations);
      keep(merged.name, true);
      this.tell({ kind: "scored", ...about, text: existing === undefined ? "was scored for the first time." : "was scored again.", url });
      this.changed.summaries.push(`integration ${merged.name} (Level ${level})`);
      this.changed.then.push(async () => void (await this.say(formatIntegrationJudged({ ...message, held: false, url }))));
    } catch (e) {
      if (e instanceof JudgeUnavailable) throw e;
      await this.failed({ sites: this.state.integrations }, [target], id, "integration", label, "failed", this.reasonOf(e));
      keep(label);
    }
  }

  private async doOffers(work: Extract<Work, { kind: "offers" }>): Promise<void> {
    const { site, cid } = work;
    this.begin(work, `Integrations of ${site.replace(/^(?:ipns:\/\/|cid:)/, "")}`);
    const before = this.state.offers[site];
    const attempts = before?.cid === cid ? before.attempts + 1 : 1;
    const at = new Date().toISOString();
    const wantAll = this.state.asked.includes(`integration:${site}`);
    const wanted = new Set(this.state.asked);
    const refuse = (problem: string): void => {
      this.state.offers[site] = { cid, at, targets: before?.cid === cid ? before.targets : [], problem, attempts };
      this.tell({ kind: "failed", key: `integration:${site}`, title: this.current?.title ?? site, type: "integration", text: `could not be read. ${plainFailure(problem)}` });
      this.persist();
    };
    const job = await createJob(this.config, `offers-${site.replace(/[^a-z0-9]+/gi, "-").slice(0, 40)}`, new Date());
    const siteDir = path.join(job.input, "site");
    try {
      if (this.parts.fetchSite !== undefined) await this.parts.fetchSite(cid.slice(4), siteDir);
      else {
        const { size, type } = await retryOnce(() => siteStat(this.config, cid.slice(4)));
        if (size > this.config.siteMaxBytes) throw new JobFailure(`the build is too large (${Math.round(size / 1e6)} MB, the limit is ${Math.round(this.config.siteMaxBytes / 1e6)} MB)`);
        await retryOnce(() => fetchBuild(this.config, cid.slice(4), siteDir, this.config.fetchTimeoutS, type));
      }
    } catch (e) {
      return refuse(this.reasonOf(e));
    }
    const offers = offeredBy(siteDir);
    if ("problem" in offers) return refuse(offers.problem);
    this.state.offers[site] = { cid, at, targets: offers.offered.map((o) => `${site}#${o.declarationId}`), attempts: 0 };
    this.persist();
    for (const integration of offers.offered) {
      if (this.overBudget()) break;
      const target = `${site}#${integration.declarationId}`;
      const key = `integration:${target}`;
      const known = this.state.integrations[target];
      const filed = this.of("integration").find((e) => e.evaluation.ids.includes(integration.id));
      const want = wantAll || wanted.has(key);
      if (this.isPaused(key)) continue;
      if (!want && filed !== undefined) {
        recordDone(this.state, target, integration.id, "applied", at, undefined, this.state.integrations);
        Object.assign(this.state.integrations[target]!, { slug: filed.slug, name: filed.evaluation.name, type: integration.type });
        continue;
      }
      if (!want && skips(known, integration.id, this.config.maxAttempts)) continue;
      await this.judgeOne({ kind: "offered", integration, siteDir, site }, target, integration.id, integration.type);
      this.state.asked = this.state.asked.filter((k) => k !== key);
      this.persist();
    }
  }

  private async doBuiltin(work: Extract<Work, { kind: "builtin" }>): Promise<void> {
    this.begin(work, this.titleFor(work.keys[0]!));
    let source: { tag: string; dir: string };
    try {
      source = await (this.parts.source ?? orivonSource)(this.config);
    } catch (e) {
      await this.failed({ sites: this.state.integrations }, [work.row], work.keys[0]!, "integration", work.row, "failed", this.reasonOf(e));
      return;
    }
    await this.judgeOne({ kind: "builtin", row: work.row, source }, work.row, `integration:${work.row}`, undefined);
  }

  private async doContract(work: Extract<Work, { kind: "contract" }>, judgesLeft: { count: number }): Promise<void> {
    const { config } = this;
    this.begin(work, this.titleFor(work.keys[0]!));
    const env: ContractEnv = {
      config,
      state: this.state,
      secrets: this.secrets,
      facts: this.parts.facts ?? ((id, dir) => contractFacts(id, networkFactsDeps(contractIdOf(id).chain, { cacheDir: path.join(config.stateDir, "solc"), etherscanKey: config.etherscanApiKey, log }), dir)),
      call: this.parts.call ?? rpcCaller(DEFAULT_NODES, fetchPost()),
      judge: async (job, prompt) => {
        this.step("judge");
        return this.judgeWith(this.parts.judge === undefined ? readContractSchema(config.appDir) : "")(job, prompt);
      },
      land: this.land,
      hold: this.hold,
      judgesLeft,
    };
    const before = JSON.stringify(this.state.contracts);
    delete this.names.names[work.entry.id];
    const ran = await runContracts(env, [work.entry], {
      say: this.say,
      persist: this.persist,
      tell: (event) => this.tell({ type: "operation", ...event }),
      idle: (id, why) => void (this.names.names[id] = { reason: why, at: new Date().toISOString() }),
    });
    for (const { message, summary } of ran.applied) {
      this.changed.summaries.push(summary);
      this.changed.then.push(async (cid) => {
        if (cid !== undefined) message.publishedCid = cid;
        await this.say(formatContractJudged(message));
      });
    }
    if (!config.dryRun) saveNames(config.stateDir, this.names);
    if (JSON.stringify(this.state.contracts) !== before) await this.readProposals();
    if (ran.unavailable !== undefined) throw new JudgeUnavailable(ran.unavailable);
  }

  // ---- publishing

  private async readProposals(): Promise<void> {
    if (this.config.dryRun) return;
    try {
      this.proposals = await fetchProposals(this.config);
    } catch (e) {
      log(`the held judgements could not be read: ${clip((e as Error).message)}`);
    }
  }

  private async publishChanges(): Promise<void> {
    const { summaries, then } = this.changed;
    if (this.config.dryRun || (summaries.length === 0 && this.state.pendingPublish !== true)) {
      for (const tell of then) await tell(undefined);
      this.changed = { summaries: [], then: [] };
      return;
    }
    this.changed = { summaries: [], then: [] };
    this.during("Publishing the new scores");
    let cid: string | undefined;
    try {
      const sha7 = (await headSha(this.config)).slice(0, 7);
      const published = await (this.parts.publish ?? publish)(this.config, summaries, sha7, this.startedAt.toISOString().slice(0, 10));
      cid = published.cid;
      this.state.pendingPublish = false;
      if (published.changed) this.tell({ kind: "published", text: summaries.length === 0 ? "The scores were published again." : `New scores are live in Orivon: ${summaries.join(", ")}.` });
      log(`published: ${cid}`);
    } catch (e) {
      this.state.pendingPublish = true;
      const text = withoutSecrets(clip((e as Error).message, 300), this.secrets);
      log(`publishing failed: ${text}`);
      this.tell({ kind: "failed", text: `The new scores are saved but not published yet: ${text}` });
      const now = new Date();
      if (runErrorDue(this.state, now) && (await this.say(formatPublishFailure(text)))) this.state.lastRunError = { at: now.toISOString(), message: text };
    }
    this.persist();
    for (const tell of then) await tell(cid);
    this.during(undefined);
  }

  // ---- the run

  private async backfill(): Promise<void> {
    if (this.config.dryRun || hasEvents(this.config.stateDir)) return;
    try {
      const history = await git(this.config, ["log", "-n", "600", "--format=%x1e%H%x1f%aI%x1f%s%x1f%b", "--", "provider/scores"]);
      this.events = eventsFromHistory(history, this.config.githubRepo);
      writeEvents(this.config.stateDir, this.events);
    } catch (e) {
      log(`the history could not be read: ${clip((e as Error).message)}`);
    }
  }

  async run(): Promise<void> {
    await pruneJobs(this.config);
    await syncClone(this.config);
    this.reload();
    const intake = loadIntake(this.config.repoDir);
    for (const issue of intake.issues) log(`watch/contracts.json: ${issue}`);
    this.contracts = intake.entries;
    await this.backfill();
    await this.readProposals();
    this.show();
    await this.takeRequests();
    await Promise.all([this.pool.refresh(), this.names.sweptAt === undefined || this.sweepDue() ? this.fullCheck() : this.quickCheck()]);

    const contractJudges = { count: this.config.maxSitesPerRun };
    let own = 0;
    for (;;) {
      await this.takeRequests();
      if (this.sweepAsked) await this.fullCheck();
      const unread = new Set(this.state.asked.flatMap((k) => this.nameBehind(k) ?? []).filter((n) => this.names.names[n] === undefined));
      if (unread.size > 0) {
        await this.ask([...unread]);
        this.plan();
      }
      const isAsked = (w: Work): boolean => w.keys.some((k) => this.state.asked.includes(k));
      const next = this.queue.find((w) => isAsked(w) || w.kind === "contract" || w.kind === "list-name" || own < this.config.maxSitesPerRun);
      if (next === undefined) break;
      if (!isAsked(next) && this.changed.summaries.length > 0 && this.askedLanded) await this.publishChanges();
      if (this.overBudget()) {
        log("the time of this run is used up; what is left waits for the next");
        break;
      }
      const asked = isAsked(next);
      if (asked && (await this.again(next))) continue;
      if (!asked && next.kind !== "contract" && next.kind !== "list-name") own++;
      await pruneJobs(this.config);
      try {
        if (this.parts.judge === undefined && next.kind !== "contract" && next.kind !== "list-name" && !this.pool.usable()) throw new JudgeUnavailable(this.pool.whyNone());
        switch (next.kind) {
          case "site":
            await this.doSite(next);
            break;
          case "list-name":
            await this.doListName(next);
            break;
          case "offers":
            await this.doOffers(next);
            break;
          case "builtin":
            await this.doBuiltin(next);
            break;
          case "contract":
            await this.doContract(next, asked ? { count: 10 } : contractJudges);
        }
      } catch (e) {
        this.current = undefined;
        if (!(e instanceof JudgeUnavailable)) {
          // What nobody foresaw belongs to this one job: it is said, and the others go on.
          const text = this.reasonOf(e);
          log(`${next.keys[0]}: ${text}`);
          this.tell({ kind: "failed", key: next.keys[0]!, title: this.titleFor(next.keys[0]!), type: next.keys[0]!.slice(0, next.keys[0]!.indexOf(":")) as Subject, text: `could not be verified. ${text}` });
          await resetToOrigin(this.config).catch(() => {});
          this.finish(next);
          continue;
        }
        this.stopped = this.reasonOf(e);
        break;
      }
      this.askedLanded = asked;
      this.finish(next);
    }

    await this.publishChanges();
    if (this.stopped !== undefined) {
      log(`stopped: ${this.stopped}; what is still waiting keeps its tries and is judged on a later run`);
      const now = new Date();
      if (this.events.find((e) => e.kind !== "added")?.kind !== "stopped") this.tell({ kind: "stopped", text: this.stopped });
      if (runErrorDue(this.state, now) && (await this.say(formatJudgeUnavailable(this.stopped)))) this.state.lastRunError = { at: now.toISOString(), message: this.stopped };
    }
    if (intake.issues.length > 0) await this.reportIntake(intake.issues);
    if (this.config.dryRun) await resetToOrigin(this.config).catch(() => {});
  }

  private overBudget(): boolean {
    return Date.now() - this.startedAt.getTime() >= this.config.runBudgetMin * MINUTE_MS;
  }

  /** The last job was one the owner asked for: its score is published before the watch goes on with its own. */
  private askedLanded = false;

  /** A name asked for again is read again first: what it served at the last full check may be hours old. Returns whether it changed, so what to do is worked out again. */
  private async again(work: Work): Promise<boolean> {
    const name = work.kind === "site" ? work.group.names[0] : work.kind === "offers" && !work.site.startsWith("cid:") ? work.site : undefined;
    const last = name === undefined ? undefined : this.names.names[name];
    if (name === undefined || last === undefined || Date.now() - Date.parse(last.at) < 5 * MINUTE_MS) return false;
    await this.ask([name]);
    if (this.names.names[name]?.now === last.now) return false;
    this.plan();
    return true;
  }

  private async fullCheck(): Promise<void> {
    this.sweeping = true;
    await this.sweep();
  }

  private async quickCheck(): Promise<void> {
    this.plan();
    this.show();
  }

  private async reportIntake(issues: string[]): Promise<void> {
    const now = new Date();
    const message = `watch/contracts.json is not valid, so none of its contracts is judged: ${clip(issues.slice(0, 3).join("; "), 250)}`;
    if (runErrorDue(this.state, now) && (await this.say(formatNotice("The list of contracts cannot be read", message)))) this.state.lastRunError = { at: now.toISOString(), message };
  }

  /** The last view of a run, whether it ended or crashed. */
  end(problem?: string): void {
    this.active = false;
    this.current = undefined;
    this.doing = undefined;
    this.lastFinishedAt = new Date().toISOString();
    if (problem !== undefined) {
      this.stopped = problem;
      this.tell({ kind: "stopped", text: problem });
    }
    this.persist();
    this.show();
  }

  redact(text: string): string {
    return withoutSecrets(text, this.secrets);
  }
}

/** What the history says of a request that failed, after the name it was about. */
const COULD_NOT: Record<Request["action"], string> = {
  add: "could not be added",
  check: "could not be verified",
  pause: "could not be stopped",
  resume: "could not be started again",
  remove: "could not be removed",
  approve: "could not be approved",
  discard: "could not be discarded",
  sweep: "could not be checked",
};
