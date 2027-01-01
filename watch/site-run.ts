import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describePlan, holdReasons } from "../src/declared-names.ts";
import type { Resolve } from "../src/moved.ts";
import { readJson } from "../src/source.ts";
import type { SourceEvaluation } from "../src/types.ts";
import { validateSource } from "../src/validate.ts";
import type { Config } from "./config.ts";
import { declaredNamesOf } from "./declared-names.ts";
import { buildFacts, loadBuildRecord, renderFactsMd, saveBuildRecord } from "./facts.ts";
import { JobFailure, JudgeUnavailable, withoutSecrets } from "./failure.ts";
import { readRegularFile } from "./fsutil.ts";
import { commitEvaluation, pushBranch, pushMain, resetToOrigin } from "./git.ts";
import { openPullRequest } from "./github.ts";
import { readTemplate, renderPrompt } from "./judge.ts";
import type { JudgeRun } from "./judge.ts";
import { clip, log } from "./log.ts";
import { decide, firstEvaluation, firstFile, mergeEvaluation, newEvaluationFile, serialiseEvaluation, startsNewFile } from "./merge.ts";
import { attachNameCalls } from "./name-calls.ts";
import { parseProbe } from "./probe-result.ts";
import type { ProbeSummary } from "./probe-result.ts";
import { failed, run } from "./proc.ts";
import { repositoriesNamed } from "./repositories.ts";
import { createJob, fetchCommand, probeCommand, removeTree, writeSrtSettings } from "./sandbox.ts";
import type { Job } from "./sandbox.ts";
import type { JudgedMessage } from "./telegram.ts";
import { findSecrets, validateVerdict } from "./verdict.ts";
import type { Step } from "./view.ts";

const RETRY_DELAY_MS = 30_000;
const CONNECTION_ERROR = /connect|reach|refused|reset|EOF|unreachable|daemon|no such host/i;

/** One build to judge, at the names that serve it. */
export interface Group {
  /** The evaluation the build joins; absent for a site never judged. */
  file?: string;
  /** Empty for one fixed version, asked for by its address. */
  names: string[];
  /** The build the names serve now, as `cid:<bare>`. */
  id: string;
}

export type SiteResult =
  | { kind: "done"; group: Group; message: JudgedMessage; levelBefore: number; levelAfter: number; branch?: string }
  | { kind: "rejected"; group: Group; reason: string };

/** What the step reaches outside itself. */
export interface SiteEnv {
  config: Config;
  secrets: string[];
  judge: (job: Job, prompt: string) => Promise<JudgeRun>;
  resolve: Resolve;
  onStep: (step: Step) => void;
}

/** How a group is called where its names would be: a fixed version has only its address. */
export const titleOf = (group: Group): string => (group.names.length > 0 ? group.names.join(", ") : `ipfs://${group.id.slice(4)}`);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function retryOnce<T>(attempt: () => Promise<T>): Promise<T> {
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

export async function siteStat(config: Config, cid: string): Promise<SiteStat> {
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
export async function fetchBuild(config: Config, cid: string, dest: string, timeoutS: number, type = "directory"): Promise<void> {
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

export function isDirectory(p: string): boolean {
  try {
    const st = lstatSync(p);
    return st.isDirectory();
  } catch {
    return false;
  }
}

const slugOf = (file: string): string => path.basename(file, ".json");

function loadOne(file: string): SourceEvaluation {
  const read = readJson(file);
  if (read.issue) throw new JobFailure("the evaluation file could not be read");
  const checked = validateSource(read.value, file, "website");
  if (!checked.evaluation) throw new JobFailure("the evaluation file no longer passes check");
  return checked.evaluation;
}

/**
 * Fetches a build, opens it with no network, has the judge read it, and puts the verdict on main or on a branch for the owner.
 * A site never judged goes the same way, with nothing to compare it with.
 */
export async function judgeSite(env: SiteEnv, group: Group, now: Date): Promise<SiteResult> {
  const { config, secrets } = env;
  const cid = group.id.slice(4);
  const names = titleOf(group);
  const today = now.toISOString().slice(0, 10);
  const first = group.file === undefined;
  const old = group.file === undefined ? firstEvaluation(group.names, today) : loadOne(group.file);
  const websites = path.join(config.repoDir, "provider", "scores", "website");
  const filed = group.file ?? firstFile(websites, group.names[0] ?? `ipfs-${cid.slice(0, 16)}`, existsSync);
  const slug = slugOf(filed);
  log(`judging ${names}: ${cid}`);

  env.onStep("download");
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

  env.onStep("open");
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
  if (group.file !== undefined) copyFileSync(group.file, path.join(job.input, "previous-evaluation.json"));
  else writeFileSync(path.join(job.input, "repositories.json"), `${JSON.stringify(await repositoriesNamed(siteDir), null, 2)}\n`);

  const prompt = renderPrompt(readTemplate(config.appDir), { name: names, cid, today, first });
  env.onStep("judge");
  const judged = await env.judge(job, prompt);
  env.onStep("save");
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
  const target = startsNewFile(old, group.id) ? newEvaluationFile(filed, existsSync) : filed;
  // The names the build declares join the evaluation when each resolves to this build; one that reads as a reserved word waits for the owner.
  const declared = verdict.renders
    ? await declaredNamesOf(siteDir, old.names ?? [], group.id, env.resolve)
    : undefined;
  if (declared !== undefined && declared.added.length > 0) merged.names = declared.names;
  const decision = decide(old, merged, verdict, probe, declared === undefined ? [] : holdReasons(declared));
  if (decision.action === "reject") {
    return { kind: "rejected", group, reason: `${decision.reasons.join("; ")}${verdict.changes ? `. ${clip(verdict.changes, 300)}` : ""}` };
  }

  const subject = first ? `Judge ${names} for the first time, build ${cid.slice(0, 12)}…` : `Judge ${names}'s new build ${cid.slice(0, 12)}…`;
  const nameLines = declared === undefined ? [] : describePlan(declared).map((line) => withoutSecrets(line, secrets));
  const body = [
    `Level ${first ? "" : `${old.trustlessity.level} -> `}${merged.trustlessity.level}${merged.trustlessity.privacy ? " with privacy" : ""}.`,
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
    ...(first ? { first: true } : {}),
    action: decision.action,
    reasons: decision.reasons,
    model: config.model,
    costUsd: judged.costUsd,
    turns: judged.turns,
    dryRun: config.dryRun,
    nameLines,
    nameCalls: attached.lines,
  };
  const result: SiteResult = { kind: "done", group, message, levelBefore: old.trustlessity.level, levelAfter: merged.trustlessity.level };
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
