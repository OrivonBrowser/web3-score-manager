import { chmodSync, closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadProvider, readJson } from "../src/source.ts";
import type { LoadedEvaluation } from "../src/source.ts";
import { describePlan, holdReasons } from "../src/declared-names.ts";
import { checkNames, gatewayResolver } from "../src/moved.ts";
import type { NameState } from "../src/moved.ts";
import type { SourceEvaluation } from "../src/types.ts";
import { formatIssue } from "../src/types.ts";
import { validateSource } from "../src/validate.ts";
import { contractFacts, contractIdOf, networkFactsDeps } from "../src/contract-facts.ts";
import { DEFAULT_NODES, fetchPost, rpcCaller } from "../src/name-call-chain.ts";
import { loadConfig, secretsOf } from "./config.ts";
import type { Config } from "./config.ts";
import { loadIntake, runContracts } from "./contract-run.ts";
import type { AppliedContract, ContractEnv } from "./contract-run.ts";
import { buildFacts, loadBuildRecord, renderFactsMd, saveBuildRecord } from "./facts.ts";
import { declaredNamesOf } from "./declared-names.ts";
import { JobFailure, JudgeUnavailable, withoutSecrets } from "./failure.ts";
import { readRegularFile } from "./fsutil.ts";
import { commitEvaluation, headSha, pushBranch, pushMain, resetToOrigin, syncClone } from "./git.ts";
import { openPullRequest } from "./github.ts";
import { readContractSchema } from "./contract-judge.ts";
import { readSchema, readTemplate, renderPrompt, runJudge } from "./judge.ts";
import { clip, log } from "./log.ts";
import { decide, mergeEvaluation, newEvaluationFile, serialiseEvaluation, startsNewFile } from "./merge.ts";
import { attachNameCalls } from "./name-calls.ts";
import { parseProbe } from "./probe-result.ts";
import type { ProbeSummary } from "./probe-result.ts";
import { failed, run } from "./proc.ts";
import { publish } from "./publish.ts";
import { createJob, fetchCommand, probeCommand, pruneJobs, removeTree, writeSrtSettings } from "./sandbox.ts";
import type { Job } from "./sandbox.ts";
import { loadState, markNotified, recordDone, recordFailure, runErrorDue, saveState, shouldSkip } from "./state.ts";
import type { State } from "./state.ts";
import { formatContractJudged, formatFailure, formatJudged, formatJudgeUnavailable, formatPublishFailure, formatRunError, telegramSender } from "./telegram.ts";
import type { JudgedMessage, Telegram } from "./telegram.ts";
import { findSecrets, validateVerdict } from "./verdict.ts";

const RETRY_DELAY_MS = 30_000;
const CONNECTION_ERROR = /connect|reach|refused|reset|EOF|unreachable|daemon|no such host/i;

interface Group {
  file: string;
  names: string[];
  /** The build the names serve now, as `cid:<bare>`. */
  id: string;
}

type Result =
  | { kind: "done"; group: Group; message: JudgedMessage; levelBefore: number; levelAfter: number; branch?: string }
  | { kind: "rejected"; group: Group; reason: string };

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function retryOnce<T>(attempt: () => Promise<T>): Promise<T> {
  try {
    return await attempt();
  } catch (e) {
    if (!(e instanceof Error) || !CONNECTION_ERROR.test(e.message)) throw e;
    log(`retrying in ${RETRY_DELAY_MS / 1000} s: ${clip(e.message)}`);
    await sleep(RETRY_DELAY_MS);
    return attempt();
  }
}

interface SiteStat {
  size: number;
  /** `directory` for a site folder; `file` when the name's root is one file, which the gateway serves as the page. */
  type: string;
}

async function siteStat(config: Config, cid: string): Promise<SiteStat> {
  const url = `${config.ipfsApi}/api/v0/files/stat?arg=/ipfs/${cid}`;
  let response: Response;
  try {
    response = await fetch(url, { method: "POST", signal: AbortSignal.timeout(config.statTimeoutS * 1000) });
  } catch (e) {
    const cause = (e as Error & { cause?: { message?: string } }).cause?.message ?? (e as Error).message;
    throw new Error(`the IPFS node could not be reached to size the build: ${cause}`);
  }
  if (!response.ok) throw new JobFailure(`the IPFS node could not size the build (HTTP ${response.status})`);
  const body = (await response.json()) as { CumulativeSize?: unknown; Type?: unknown };
  if (typeof body.CumulativeSize !== "number") throw new JobFailure("the IPFS node gave no size for the build");
  return { size: body.CumulativeSize, type: typeof body.Type === "string" ? body.Type : "directory" };
}

/** Fetches a build into `dest`; a build that is one file lands as `dest/index.html`, the page a gateway would show. */
async function fetchBuild(config: Config, cid: string, dest: string, timeoutS: number, type = "directory"): Promise<void> {
  let target = dest;
  if (type === "file") {
    mkdirSync(dest, { recursive: true });
    chmodSync(dest, 0o2770);
    target = path.join(dest, "index.html");
  }
  const { command, args } = fetchCommand(config, cid, target, timeoutS);
  const result = await run(command, args, { timeoutMs: (timeoutS + 30) * 1000, maxStderr: 16 * 1024 });
  if (failed(result)) {
    await removeTree(config, dest);
    throw new Error(result.timedOut ? "ipfs get ran out of time" : `ipfs get failed: ${clip(result.stderr, 150)}`);
  }
}

function isDirectory(p: string): boolean {
  try {
    const st = lstatSync(p);
    return st.isDirectory();
  } catch {
    return false;
  }
}

function slugOf(file: string): string {
  return path.basename(file, ".json");
}

function loadOne(file: string): SourceEvaluation {
  const read = readJson(file);
  if (read.issue) throw new JobFailure("the evaluation file could not be read");
  const checked = validateSource(read.value, file, "website");
  if (!checked.evaluation) throw new JobFailure("the evaluation file no longer passes check");
  return checked.evaluation;
}

async function judgeGroup(config: Config, group: Group, secrets: string[], now: Date): Promise<Result> {
  const cid = group.id.slice(4);
  const names = group.names.join(", ");
  const today = now.toISOString().slice(0, 10);
  const old = loadOne(group.file);
  const slug = slugOf(group.file);
  log(`judging ${names}: ${cid}`);

  const { size, type } = await retryOnce(() => siteStat(config, cid));
  if (size > config.siteMaxBytes) throw new JobFailure(`the build is too large (${Math.round(size / 1e6)} MB, the limit is ${Math.round(config.siteMaxBytes / 1e6)} MB)`);

  const job: Job = await createJob(config, slug, now);
  writeSrtSettings(job);
  const siteDir = path.join(job.input, "site");
  const previousDir = path.join(job.input, "previous");

  try {
    await retryOnce(() => fetchBuild(config, cid, siteDir, config.fetchTimeoutS, type));
  } catch (e) {
    throw new JobFailure(`the new build could not be fetched: ${clip((e as Error).message, 150)}`);
  }
  if (!isDirectory(siteDir)) throw new JobFailure("the new build is not a directory of files");

  const previousId = [...old.ids].reverse().find((id) => id.startsWith("cid:"));
  const previousCid = previousId?.slice(4) ?? null;
  let fetchedPrevious = false;
  if (previousCid !== null) {
    try {
      const previousType = await siteStat(config, previousCid).then((s) => s.type, () => "directory");
      await fetchBuild(config, previousCid, previousDir, config.previousFetchTimeoutS, previousType);
      fetchedPrevious = isDirectory(previousDir);
    } catch (e) {
      log(`the previous build could not be fetched: ${clip((e as Error).message, 150)}`);
    }
  }

  const { facts, record } = buildFacts({
    cid,
    siteDir,
    previousCid,
    previousDir: fetchedPrevious ? previousDir : null,
    previousRecord: previousCid === null ? null : loadBuildRecord(config.stateDir, previousCid),
    savedAt: now.toISOString(),
  });
  if (facts.fileCount === 0) throw new JobFailure("the new build holds no files");
  try {
    saveBuildRecord(config.stateDir, record);
  } catch (e) {
    log(`the facts of the build could not be kept: ${clip((e as Error).message)}`);
  }
  writeFileSync(path.join(job.input, "facts.json"), `${JSON.stringify(facts, null, 2)}\n`);
  writeFileSync(path.join(job.input, "facts.md"), renderFactsMd(facts));

  const { command: probeBin, args: probeArgs } = probeCommand(config, job, cid);
  const probed = await run(probeBin, probeArgs, { timeoutMs: config.probeTimeoutS * 1000, maxStderr: 16 * 1024 });
  if (failed(probed)) {
    throw new JobFailure(probed.timedOut ? "the browser probe ran out of time" : `the browser probe failed: ${clip(withoutSecrets(probed.stderr, secrets), 150)}`);
  }
  const probeJson = readRegularFile(path.join(job.output, "probe.json"), 5 * 1024 * 1024);
  if (!probeJson) throw new JobFailure("the browser probe wrote no usable probe.json");
  const probe: ProbeSummary | null = parseProbe(probeJson.toString("utf8"));
  if (!probe) throw new JobFailure("the browser probe wrote a probe.json the watch cannot read");
  writeFileSync(path.join(job.input, "probe.json"), probeJson);
  const shot = readRegularFile(path.join(job.output, "screenshot.png"), 10 * 1024 * 1024);
  if (shot && shot.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    writeFileSync(path.join(job.input, "screenshot.png"), shot);
  } else log("the probe left no usable screenshot");

  copyFileSync(path.join(config.repoDir, "provider", "README.md"), path.join(job.input, "rules.md"));
  copyFileSync(group.file, path.join(job.input, "previous-evaluation.json"));

  const prompt = renderPrompt(readTemplate(config.appDir), { name: names, cid, today });
  const judged = await runJudge(config, { dir: job.dir, input: job.input }, prompt, readSchema(config.appDir));
  const leaked = findSecrets(judged.stdout, secrets);
  if (!judged.ok || leaked) {
    if (!leaked && judged.stderr !== "" && !findSecrets(judged.stderr, secrets)) log(`judge stderr: ${clip(judged.stderr, 300)}`);
    if (!leaked && judged.unavailable) throw new JudgeUnavailable(judged.error ?? "the judge is unavailable");
    throw new JobFailure(leaked ? "the answer contained a secret" : (judged.error ?? "the judge failed"));
  }
  writeFileSync(path.join(job.dir, "judge-raw.json"), `${judged.stdout}\n`);
  const checked = validateVerdict(judged.answer);
  if (!checked.verdict) throw new JobFailure(`the answer did not pass validation: ${checked.issues.slice(0, 3).join("; ")}`);
  const verdict = checked.verdict;

  const merged = mergeEvaluation(old, verdict, cid, today);
  const target = startsNewFile(old, group.id) ? newEvaluationFile(group.file, existsSync) : group.file;
  // The names the build declares join the evaluation when each resolves to this build; one that reads as a reserved word waits for the owner.
  const declared = verdict.renders
    ? await declaredNamesOf(siteDir, old.names ?? [], group.id, gatewayResolver(config.resolver, fetch, undefined, config.dnslinkResolver))
    : undefined;
  if (declared !== undefined && declared.added.length > 0) merged.names = declared.names;
  const decision = decide(old, merged, verdict, probe, declared === undefined ? [] : holdReasons(declared));
  if (decision.action === "reject") {
    return { kind: "rejected", group, reason: `${decision.reasons.join("; ")}${verdict.changes ? `. ${clip(verdict.changes, 300)}` : ""}` };
  }

  const subject = `Judge ${names}'s new build ${cid.slice(0, 12)}…`;
  const nameLines = declared === undefined ? [] : describePlan(declared).map((line) => withoutSecrets(line, secrets));
  const body = [
    `Level ${old.trustlessity.level} -> ${merged.trustlessity.level}${merged.trustlessity.privacy ? " with privacy" : ""}.`,
    ...(decision.action === "hold" ? ["", `Held for review: ${decision.reasons.join("; ")}.`] : []),
    ...(nameLines.length > 0 ? ["", "Names the build declares, read by the watch:", ...nameLines.map((line) => `- ${line}`)] : []),
    "",
    `Judged by the Attila watch with ${config.model}.`,
  ].join("\n");
  const attached = await attachNameCalls(config, siteDir, today, { file: target, content: serialiseEvaluation(merged), subject, body });
  const input = attached.input;
  const message: JudgedMessage = {
    name: names,
    cid,
    oldEval: old,
    newEval: merged,
    verdict,
    action: decision.action,
    reasons: decision.reasons,
    model: config.model,
    costUsd: judged.costUsd,
    turns: judged.turns,
    dryRun: config.dryRun,
    nameLines,
    nameCalls: attached.lines,
  };
  const result: Result = { kind: "done", group, message, levelBefore: old.trustlessity.level, levelAfter: merged.trustlessity.level };
  if (decision.action === "apply") {
    try {
      let sha = await commitEvaluation(config, input);
      if (!config.dryRun) sha = await pushMain(config);
      message.commitUrl = `https://github.com/${config.githubRepo}/commit/${sha}`;
    } catch (e) {
      if (!config.dryRun) await resetToOrigin(config).catch(() => {});
      throw e;
    }
  } else {
    const branch = `attila-watch/${slugOf(target)}-${cid.slice(0, 12)}`;
    await pushBranch(config, branch, input, !config.dryRun);
    result.branch = branch;
    if (!config.dryRun) {
      const reasons = decision.reasons.map((r) => `- ${r}`).join("\n");
      const prBody = `${input.body}\n\nThe Attila watch holds this judgement for review:\n\n${reasons}\n\nWhat changed, as the judge sees it: ${verdict.changes}`;
      const pr = await openPullRequest(config, branch, subject, withoutSecrets(prBody, secrets));
      message.compareUrl = pr ?? `https://github.com/${config.githubRepo}/compare/main...${branch}?expand=1`;
    }
  }
  return result;
}

function groupMoved(states: NameState[]): Group[] {
  const groups = new Map<string, Group>();
  for (const s of states) {
    if (s.kind !== "moved") continue;
    const key = `${s.file}\0${s.now}`;
    const group = groups.get(key) ?? { file: s.file, names: [], id: s.now };
    group.names.push(s.name);
    groups.set(key, group);
  }
  return [...groups.values()];
}

function restrictTo(evaluations: LoadedEvaluation[], only: string[] | undefined): LoadedEvaluation[] {
  if (only === undefined) return evaluations;
  return evaluations
    .map((item) => ({ ...item, evaluation: { ...item.evaluation, names: (item.evaluation.names ?? []).filter((n) => only.includes(n)) } }))
    .filter((item) => item.evaluation.names.length > 0);
}

/**
 * What a run reaches beyond its own files and its git remote: the chain and the source services, the judge, the pull request, the
 * publication and Telegram. A run passes none and uses the real ones; the end-to-end test passes stand-ins for the parts it cannot run.
 */
export interface RunParts {
  facts?: ContractEnv["facts"];
  call?: ContractEnv["call"];
  judge?: ContractEnv["judge"];
  openPullRequest?: typeof openPullRequest;
  publish?: typeof publish;
  telegram?: Telegram;
}

/** The contracts of the data clone's `watch/contracts.json`: the network, the judge and git as the run has them. */
function contractEnv(config: Config, state: State, secrets: string[], parts: RunParts = {}): ContractEnv {
  const pull = parts.openPullRequest ?? openPullRequest;
  return {
    config,
    state,
    secrets,
    facts: parts.facts ?? ((id, dir) => contractFacts(id, networkFactsDeps(contractIdOf(id).chain, { cacheDir: path.join(config.stateDir, "solc"), etherscanKey: config.etherscanApiKey, log }), dir)),
    call: parts.call ?? rpcCaller(DEFAULT_NODES, fetchPost()),
    judge: parts.judge ?? ((job, prompt) => runJudge(config, { dir: job.dir, input: job.input }, prompt, readContractSchema(config.appDir))),
    async land(input) {
      try {
        let sha = await commitEvaluation(config, input);
        if (!config.dryRun) sha = await pushMain(config);
        return `https://github.com/${config.githubRepo}/commit/${sha}`;
      } catch (e) {
        if (!config.dryRun) await resetToOrigin(config).catch(() => {});
        throw e;
      }
    },
    async hold(branch, input, prBody) {
      await pushBranch(config, branch, input, !config.dryRun);
      if (config.dryRun) return undefined;
      return (await pull(config, branch, input.subject, prBody)) ?? `https://github.com/${config.githubRepo}/compare/main...${branch}?expand=1`;
    },
    judgesLeft: { count: config.maxSitesPerRun },
  };
}

function summaryName(name: string, before: number, after: number): string {
  return `${name} (Level ${after}, ${after === before ? "unchanged" : `was ${before}`})`;
}

function lock(stateDir: string): (() => void) | null {
  mkdirSync(stateDir, { recursive: true });
  const file = path.join(stateDir, "run.lock");
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(file, "wx");
      writeFileSync(fd, String(process.pid));
      closeSync(fd);
      return () => rmSync(file, { force: true });
    } catch {
      let pid = 0;
      try {
        pid = Number(readFileSync(file, "utf8"));
      } catch {
        // the other run just finished
      }
      let alive = false;
      try {
        process.kill(pid, 0);
        alive = pid > 0;
      } catch {
        alive = false;
      }
      if (alive) return null;
      rmSync(file, { force: true });
    }
  }
  return null;
}

async function execute(config: Config, state: State, say: (message: string) => Promise<boolean>, secrets: string[], parts: RunParts): Promise<void> {
  const persist = () => {
    if (!config.dryRun) saveState(config.stateDir, state);
  };
  await pruneJobs(config);
  await syncClone(config);

  const publication = parts.publish ?? publish;
  if (state.pendingPublish && !config.dryRun) {
    try {
      const sha7 = (await headSha(config)).slice(0, 7);
      const published = await publication(config, [], sha7, new Date().toISOString().slice(0, 10));
      state.pendingPublish = false;
      log(`published the earlier judgements: ${published.cid}`);
      persist();
    } catch (e) {
      log(`publishing again failed: ${clip((e as Error).message)}`);
    }
  }

  const intake = loadIntake(config.repoDir);
  for (const issue of intake.issues) log(`watch/contracts.json: ${issue}`);
  const loaded = loadProvider(path.join(config.repoDir, "provider"));
  if (loaded.issues.length > 0) throw new Error(`the provider does not pass check: ${loaded.issues.slice(0, 3).map(formatIssue).join("; ")}`);
  const states = await checkNames(restrictTo(loaded.evaluations, config.only), gatewayResolver(config.resolver, fetch, undefined, config.dnslinkResolver));
  const unresolved = states.filter((s) => s.kind === "unresolved").length;
  const groups = groupMoved(states);
  log(`${states.length} names watched: ${groups.reduce((n, g) => n + g.names.length, 0)} moved, ${unresolved} unresolved`);

  const due = groups.filter((g) => !g.names.every((n) => shouldSkip(state, n, g.id, config.maxAttempts))).slice(0, config.maxSitesPerRun);
  const applied: Extract<Result, { kind: "done" }>[] = [];
  const startedAt = new Date();
  let unavailable: string | undefined;

  for (const group of due) {
    await pruneJobs(config);
    const now = new Date();
    const names = group.names.join(", ");
    const stamp = now.toISOString();
    let result: Result | undefined;
    let reason = "";
    try {
      result = await judgeGroup(config, group, secrets, now);
    } catch (e) {
      reason = withoutSecrets(e instanceof JobFailure ? e.message : `unexpected error: ${clip((e as Error).message)}`, secrets);
      if (config.dryRun) await resetToOrigin(config).catch(() => {});
      if (e instanceof JudgeUnavailable) {
        unavailable = reason;
        break;
      }
    }
    if (result?.kind === "rejected") reason = result.reason;
    if (result?.kind === "done") {
      for (const name of group.names) recordDone(state, name, group.id, result.message.action === "apply" ? "applied" : "held", stamp, result.branch);
      persist();
      if (result.message.action === "apply") applied.push(result);
      else {
        const sent = await say(formatJudged(result.message));
        log(`${names}: held for review${sent ? "" : " (message not sent)"}`);
      }
      continue;
    }
    let notify = false;
    let attempts = 0;
    let givingUp = false;
    for (const name of group.names) {
      const out = recordFailure(state, name, group.id, result ? "rejected" : "failed", reason, stamp, config.maxAttempts);
      notify ||= out.notify;
      attempts = out.attempts;
      givingUp ||= out.givingUp;
    }
    persist();
    log(`${names}: ${result ? "not judged" : "failed"}: ${clip(reason)}`);
    if (notify && (await say(formatFailure({ name: names, cid: group.id.slice(4), reason, attempts, givingUp, dryRun: config.dryRun })))) {
      group.names.forEach((n) => markNotified(state, n));
      persist();
    }
  }

  let appliedContracts: AppliedContract[] = [];
  if (intake.issues.length > 0) {
    const now = new Date();
    const message = `watch/contracts.json is not valid, so no contract is judged: ${clip(intake.issues.slice(0, 3).join("; "), 250)}`;
    if (runErrorDue(state, now) && (await say(formatRunError(message)))) {
      state.lastRunError = { at: now.toISOString(), message };
      persist();
    }
  } else if (unavailable === undefined) {
    const listed = config.only === undefined ? intake.entries : intake.entries.filter((e) => config.only?.includes(e.slug) || config.only?.includes(e.id));
    const ran = await runContracts(contractEnv(config, state, secrets, parts), listed, { say, persist });
    appliedContracts = ran.applied;
    unavailable = ran.unavailable;
  }

  let publishedCid: string | undefined;
  if ((applied.length > 0 || appliedContracts.length > 0) && !config.dryRun) {
    try {
      const sha7 = (await headSha(config)).slice(0, 7);
      const list = [...applied.map((r) => summaryName(r.group.names.join(", "), r.levelBefore, r.levelAfter)), ...appliedContracts.map((c) => c.summary)];
      const published = await publication(config, list, sha7, startedAt.toISOString().slice(0, 10));
      publishedCid = published.cid;
      state.pendingPublish = false;
    } catch (e) {
      state.pendingPublish = true;
      log(`publishing failed: ${clip((e as Error).message)}`);
      await say(formatPublishFailure(withoutSecrets(clip((e as Error).message, 300), secrets)));
    }
    persist();
  }
  for (const r of applied) {
    if (publishedCid !== undefined) r.message.publishedCid = publishedCid;
    await say(formatJudged(r.message));
  }
  for (const c of appliedContracts) {
    if (publishedCid !== undefined) c.message.publishedCid = publishedCid;
    await say(formatContractJudged(c.message));
  }
  if (unavailable !== undefined) {
    log(`stopped: ${unavailable}; the builds still waiting keep their tries and are judged on a later run`);
    const now = new Date();
    if (runErrorDue(state, now) && (await say(formatJudgeUnavailable(unavailable)))) {
      state.lastRunError = { at: now.toISOString(), message: unavailable };
      persist();
    }
  }
  if (config.dryRun) await resetToOrigin(config).catch(() => {});
}

export async function main(env: Record<string, string | undefined> = process.env, parts: RunParts = {}): Promise<number> {
  const config = loadConfig(env);
  const secrets = secretsOf(config);
  const sender =
    parts.telegram ??
    (config.telegramBotToken !== undefined && config.telegramChatId !== undefined ? telegramSender(config.telegramBotToken, config.telegramChatId, log) : null);
  const say = async (message: string): Promise<boolean> => {
    if (!sender) {
      log("telegram is not configured: a message was not sent");
      return false;
    }
    return sender.send(findSecrets(message, secrets) ? "A message was withheld because it held something shaped like a secret." : message);
  };
  const unlock = lock(config.stateDir);
  if (!unlock) {
    log("another run is in progress");
    return 0;
  }
  const state = loadState(config.stateDir);
  try {
    log(`run starts${config.dryRun ? " (dry run)" : ""}`);
    await execute(config, state, say, secrets, parts);
    log("run finished");
    return 0;
  } catch (e) {
    const message = withoutSecrets(clip(e instanceof Error ? e.message : String(e), 300), secrets);
    log(`run crashed: ${message}`);
    const now = new Date();
    if (runErrorDue(state, now)) {
      if (await say(formatRunError(message))) state.lastRunError = { at: now.toISOString(), message };
    }
    if (!config.dryRun) saveState(config.stateDir, state);
    return 1;
  } finally {
    unlock();
  }
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  process.exitCode = await main();
}
