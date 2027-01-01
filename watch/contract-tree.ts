import { copyFileSync, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { caip10Of } from "../src/contract-code.ts";
import { PROXY_SOURCE_DIR, SOURCE_DIR, UNREAD_REASONS, contractIdOf } from "../src/contract-facts.ts";
import { readJson } from "../src/source.ts";
import type { SourceEvaluation } from "../src/types.ts";
import { validateSource } from "../src/validate.ts";
import type { Config } from "./config.ts";
import { filable, readContractFacts } from "./contract-input.ts";
import type { ContractFacts } from "./contract-input.ts";
import { gateContract } from "./contract-gate.ts";
import { checkProofs } from "./contract-proof.ts";
import type { ProofOutcome } from "./contract-proof.ts";
import { readContractTemplate, readRepairTemplate, renderContractPrompt, renderRepairPrompt } from "./contract-judge.ts";
import { mergeContractEvaluation, needsJudge, serialiseContractEvaluation, unjudgedEvaluation } from "./contract-merge.ts";
import type { JudgeableFacts, MergeOptions } from "./contract-merge.ts";
import type { ContractDone, ContractEntry, ContractEnv, ContractOutcome } from "./contract-run.ts";
import { readState } from "./contract-state.ts";
import { validateContractVerdict } from "./contract-verdict.ts";
import type { ContractVerdict } from "./contract-verdict.ts";
import { JobFailure, JudgeUnavailable, withoutSecrets } from "./failure.ts";
import type { CommitInput } from "./git.ts";
import type { JudgeRun } from "./judge.ts";
import { clip, log } from "./log.ts";
import { createJob, writeSrtSettings } from "./sandbox.ts";
import type { Job } from "./sandbox.ts";
import { contractStanding, shouldSkipContract } from "./state.ts";
import type { ContractRecord, ContractWhat } from "./state.ts";
import { shortContract } from "./telegram.ts";
import type { ContractMessage } from "./telegram.ts";
import { findSecrets } from "./verdict.ts";

// One listed contract and what it relies on (provider/README.md, section How Attila judges a contract, subsection What it relies on
// caps it). Each contract goes through the same stages: its facts, a verdict from the judge when there is verified source to read (or
// Level 1 with no model), the proofs of powers nobody holds checked on two nodes, and the gate. After a verdict, each contract
// it names is walked the same way, and the contract takes the lowest level of its own and theirs.

/** How far below a listed contract the walk goes: what it relies on, and what that relies on. */
export const MAX_DEPTH = 2;
/** How many contracts below one listed contract the walk judges. */
export const MAX_DEPENDENCIES = 8;

/** What the walk knows of a contract once it has been through the stages. */
export type Standing =
  /** Filed, now or by an earlier run, at this level (the one its evaluation has, after what it relies on capped it). */
  | { kind: "level"; id: string; name: string; level: number }
  /** Not a contract to judge here (no code), or a cycle: it caps nothing. */
  | { kind: "skip" }
  /** Could not be read or judged now: the contracts that rely on it wait for a later run. */
  | { kind: "wait"; why: string };

/** What a run knows across the contracts it lists: each contract is filed once, whoever relies on it. */
export interface TreeRun {
  memo: Map<string, Standing | "busy">;
  /** The file names taken so far, and by whom. */
  slugs: Map<string, string>;
}

export function newTreeRun(entries: readonly ContractEntry[]): TreeRun {
  return { memo: new Map(), slugs: new Map(entries.flatMap((e) => (e.slug === undefined ? [] : [[e.slug, e.id]]))) };
}

type Report = (outcome: ContractOutcome) => Promise<void>;

interface Walk {
  env: ContractEnv;
  run: TreeRun;
  now: Date;
  report: Report;
  /** The contracts below the listed one that this walk has reached, for the limit. */
  reached: Set<string>;
  /** The judge could not be used: nothing more is read or judged. */
  unavailable?: string;
}

interface Node {
  id: string;
  /** A listed contract's file name; a contract below one has its own made from its name and address. */
  slug?: string;
  own: boolean;
}

/** Copies regular files only: whatever else a tree holds (a link) is not handed to the judge. */
function copyTree(from: string, to: string): void {
  mkdirSync(to, { recursive: true });
  for (const item of readdirSync(from, { withFileTypes: true })) {
    if (item.isDirectory()) copyTree(path.join(from, item.name), path.join(to, item.name));
    else if (item.isFile()) copyFileSync(path.join(from, item.name), path.join(to, item.name));
  }
}

/** The facts as the judge reads them: the folders of the sources are the ones in its own working directory. */
function factsForJudge(facts: JudgeableFacts): JudgeableFacts {
  const out: JudgeableFacts = { ...facts, source: { ...facts.source, dir: SOURCE_DIR } };
  if (facts.proxySource?.verified === true) out.proxySource = { ...facts.proxySource, dir: PROXY_SOURCE_DIR };
  return out;
}

/** The job folder the judge reads and nothing else: rules.md, facts.json, source/ and, for a proxy the watch verified, proxy-source/. */
async function prepareJob(config: Config, slug: string, facts: JudgeableFacts, now: Date): Promise<Job> {
  const job = await createJob(config, slug, now);
  writeSrtSettings(job);
  copyFileSync(path.join(config.repoDir, "provider", "README.md"), path.join(job.input, "rules.md"));
  copyTree(facts.source.dir, path.join(job.input, SOURCE_DIR));
  if (facts.proxySource?.verified === true) copyTree(facts.proxySource.dir, path.join(job.input, PROXY_SOURCE_DIR));
  writeFileSync(path.join(job.input, "facts.json"), `${JSON.stringify(factsForJudge(facts), null, 2)}\n`);
  return job;
}

function loadPrevious(file: string): SourceEvaluation | undefined {
  if (!existsSync(file)) return undefined;
  const read = readJson(file);
  if (read.issue) throw new JobFailure("the contract's evaluation file could not be read");
  const checked = validateSource(read.value, file, "operation");
  if (!checked.evaluation) throw new JobFailure(`the contract's evaluation file no longer passes check: ${clip(checked.issues.slice(0, 2).map((i) => `${i.path}: ${i.message}`).join("; "), 150)}`);
  return checked.evaluation;
}

interface Verdict {
  verdict: ContractVerdict;
  turns?: number;
  costUsd?: number;
  /** The first answer failed validation and this one is the judge's second, after the problems were listed. */
  repaired?: true;
}

/** How many problems the judge is shown, and how long each may be, when its answer is sent back. */
const MAX_LISTED = 40;
const MAX_LISTED_LENGTH = 400;

const sum = (a: number | undefined, b: number | undefined): number | undefined => (a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0));

/** One run of the judge on the job: a refusal or no answer is a failure of this contract. The raw answer is kept as it came, before it is validated. */
async function askJudge(env: ContractEnv, job: Job, prompt: string, slug: string, rawFile: string, spent: number | undefined): Promise<JudgeRun> {
  const { secrets } = env;
  const judged = await env.judge(job, prompt);
  const cost = sum(spent, judged.costUsd);
  const leaked = findSecrets(judged.stdout, secrets);
  if (!judged.ok || leaked) {
    if (!leaked && judged.stderr !== "" && !findSecrets(judged.stderr, secrets)) log(`judge stderr: ${clip(judged.stderr, 300)}`);
    if (!leaked && judged.unavailable) throw new JudgeUnavailable(judged.error ?? "the judge is unavailable");
    throw new JobFailure(leaked ? "the answer contained a secret" : (judged.error ?? "the judge failed"), cost);
  }
  writeFileSync(path.join(job.dir, rawFile), `${judged.stdout}\n`);
  return judged;
}

/** The problems of a refused answer, as the judge reads them: one on each line, at most forty, each cut to a length. */
function issuesText(issues: readonly string[]): string {
  const lines = issues.slice(0, MAX_LISTED).map((issue) => `- ${issue.length > MAX_LISTED_LENGTH ? `${issue.slice(0, MAX_LISTED_LENGTH - 3)}...` : issue}`);
  if (issues.length > MAX_LISTED) lines.push(`- (and ${issues.length - MAX_LISTED} more)`);
  return `# What the watch refused in your previous answer\n\n${lines.join("\n")}\n`;
}

/**
 * The judge's reading of verified source, with the state of the chain at the block of the facts beside it. An answer that fails
 * validation is sent back once: the same job with the problems listed in `issues.md` and the answer in `previous-answer.json`, and a
 * second failure fails the contract. A refusal, no answer, or an answer holding a secret is never sent back.
 */
async function readVerdict(env: ContractEnv, slug: string, facts: JudgeableFacts, today: string, now: Date): Promise<Verdict> {
  const { config, secrets } = env;
  const state = await readState(env.call, facts);
  log(`${slug}: ${state === undefined ? "no state of its views was read" : `${state.reads.length} of its views read at block ${facts.block}`}`);
  const job = await prepareJob(config, slug, state === undefined ? facts : { ...facts, stateAtBlock: state }, now);
  const params = { id: facts.id, today };
  const template = readContractTemplate(config.appDir);
  const first = await askJudge(env, job, renderContractPrompt(template, params), slug, "judge-raw.json", undefined);
  let checked = validateContractVerdict(first.answer, facts, secrets);
  if (checked.verdict !== undefined) return { verdict: checked.verdict, turns: first.turns, costUsd: first.costUsd };

  // The answer is the judge's own, so nothing in the problems is new to it; one that quotes a secret is not sent back.
  const refused = checked.issues;
  if (refused.some((issue) => issue.startsWith("(answer):"))) throw new JobFailure(`the answer did not pass validation: ${refused.slice(0, 3).join("; ")}`, first.costUsd);
  log(`${slug}: the answer did not pass validation (${refused.length} problem${refused.length === 1 ? "" : "s"}: ${clip(refused.slice(0, 3).join("; "), 300)}); asking the judge once more`);
  writeFileSync(path.join(job.input, "issues.md"), issuesText(refused));
  writeFileSync(path.join(job.input, "previous-answer.json"), `${JSON.stringify(first.answer, null, 2)}\n`);
  const prompt = renderRepairPrompt(template, readRepairTemplate(config.appDir), params);
  const second = await askJudge(env, job, prompt, slug, "judge-raw-repair.json", first.costUsd);
  const cost = sum(first.costUsd, second.costUsd);
  const turns = sum(first.turns, second.turns);
  checked = validateContractVerdict(second.answer, facts, secrets);
  if (checked.verdict === undefined) throw new JobFailure(`the answer did not pass validation, after one repair: ${checked.issues.slice(0, 3).join("; ")}`, cost);
  log(`${slug}: the repaired answer passes validation`);
  return { verdict: checked.verdict, turns, costUsd: cost, repaired: true };
}

const MAX_BASE = 40;

/** `userregistry-dd1dece5`: the contract's name in lower case, then the first digits of its address. A name another contract has takes more of them. */
function slugFor(run: TreeRun, id: string, facts: ContractFacts): string {
  const name = facts.verified ? facts.source.contractName : "";
  const base = name.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, MAX_BASE).replace(/-+$/, "") || "contract";
  const hex = contractIdOf(id).address.slice(2);
  const short = `${base}-${hex.slice(0, 8)}`;
  const slug = run.slugs.has(short) && run.slugs.get(short) !== id ? `${base}-${hex.slice(0, 22)}` : short;
  run.slugs.set(slug, id);
  return slug;
}

/** What the contracts a contract relies on were when it was filed: a different one files it again. */
const viaOf = (levels: readonly Standing[]): string =>
  levels
    .flatMap((s) => (s.kind === "level" ? [`${s.id}@${s.level}`] : []))
    .sort()
    .join(",");

/** The lowest level among them; the first of the ones that share it. */
function lowestOf(levels: readonly Standing[]): Extract<Standing, { kind: "level" }> | undefined {
  let lowest: Extract<Standing, { kind: "level" }> | undefined;
  for (const s of levels) if (s.kind === "level" && (lowest === undefined || s.level < lowest.level)) lowest = s;
  return lowest;
}

/**
 * Each contract of `ids` that `parentId` relies on, through the same stages, in order. A contract that was filed in this run stands
 * as it was filed; a cycle and what goes past the limits of the walk are skipped and caps nothing.
 */
async function relyOn(w: Walk, parentId: string, label: string, depth: number, ids: readonly string[]): Promise<Standing[]> {
  const out: Standing[] = [];
  if (ids.length > 0 && depth >= MAX_DEPTH) {
    log(`${label}: what it relies on is ${MAX_DEPTH} steps down: ${ids.length} contract(s) it names are not judged`);
    return out;
  }
  // What it names is claimed before any of it is walked, so a contract it relies on directly is not left out for one further down.
  const taken: string[] = [];
  for (const id of ids) {
    if (id === parentId) continue;
    if (w.run.memo.get(id) === "busy") {
      log(`${label}: relies on ${shortContract(id)}, which relies on it: a cycle, skipped`);
      continue;
    }
    if (!w.reached.has(id) && w.reached.size >= MAX_DEPENDENCIES) {
      log(`${label}: ${shortContract(id)} is past the ${MAX_DEPENDENCIES} contracts judged under one contract: not judged`);
      continue;
    }
    w.reached.add(id);
    taken.push(id);
  }
  for (const id of taken) {
    if (w.unavailable !== undefined) break;
    const known = w.run.memo.get(id);
    if (known !== "busy") out.push(known ?? (await visit(w, { id, own: false }, depth + 1)));
  }
  return out;
}

async function visit(w: Walk, node: Node, depth: number): Promise<Standing> {
  w.run.memo.set(node.id, "busy");
  let standing: Standing = { kind: "wait", why: "it was not finished" };
  try {
    standing = await stages(w, node, depth);
  } finally {
    w.run.memo.set(node.id, standing);
  }
  return standing;
}

/** The stages of one contract; what it relies on is walked inside them, and each contract that is filed or fails is reported as it happens. */
async function stages(w: Walk, node: Node, depth: number): Promise<Standing> {
  const { env, now, report } = w;
  const { config, secrets, state } = env;
  const { chain, address } = contractIdOf(node.id);
  const today = now.toISOString().slice(0, 10);
  const before = state.contracts[node.id];
  let label = node.slug ?? before?.slug ?? `${shortContract(node.id)}`;
  const idle = (why: string, quiet = false) => report({ kind: "idle", id: node.id, slug: label, why, quiet });
  const waits = async (why: string, quiet = false): Promise<Standing> => {
    await idle(why, quiet);
    return { kind: "wait", why };
  };

  let found: unknown;
  try {
    found = await env.facts(node.id, path.join(config.stateDir, "contracts", node.slug ?? `dependency-${chain}-${address}`));
  } catch (e) {
    return waits(`its facts could not be read: ${clip(withoutSecrets((e as Error).message, secrets))}; read again next run`);
  }
  const read = readContractFacts(found);
  if (read.facts === undefined) return waits(`its facts did not pass the reader: ${clip(read.issues.slice(0, 3).join("; "), 300)}`);
  const facts: ContractFacts = read.facts;
  if (read.unreadable.length > 0) log(`${label}: ${read.unreadable.length} function(s) Orivon's reader would skip are left out: ${clip(read.unreadable.join(", "), 150)}`);
  if (!facts.verified && (UNREAD_REASONS as readonly string[]).includes(facts.reason)) return waits(`not read (${facts.reason}); read again next run`);
  if (!facts.verified && facts.reason === "no-code") {
    await idle("has no code at this address");
    return { kind: "skip" };
  }
  if (!filable(facts)) return waits(`not read to the code (${facts.reason}); read again next run`);

  const slug = node.slug ?? before?.slug ?? slugFor(w.run, node.id, facts);
  label = slug;
  const what: ContractWhat = { identifier: facts.identifier, codeHash: facts.codeHash, basis: facts.verified ? "verified" : facts.reason };
  const given = shouldSkipContract(state, node.id, what, config.maxAttempts);
  if (given && before?.status === "declined") return waits("the owner discarded its verdict, which is not made again for this code", true);
  if (given && before?.status === "failed") return waits("unchanged since its last verdict", true);

  // A verdict that stands is still looked at again: the reads of its proofs, and what it relies on, may have changed.
  let stands = given ? contractStanding(state, node.id, what, config.maxAttempts) : undefined;
  let walked: Standing[] | undefined;
  if (stands !== undefined && facts.verified && stands.proofs !== undefined && stands.proofs.length > 0) {
    const was = stands.proofs;
    const again = await checkProofs(env.call, { chain, address, block: facts.block }, was);
    const unread = again.findIndex((o, i) => !o.held && o.unread === true && was[i]?.held === true);
    if (unread >= 0) return waits(`a proof of its ${was[unread]?.power} could not be read: ${(again[unread] as { why: string }).why}; read again next run`);
    const changed = again.findIndex((o, i) => o.held !== was[i]?.held);
    if (changed >= 0) {
      const now = again[changed] as ProofOutcome;
      log(`${label}: its proof of ${was[changed]?.power} now gives another answer${now.held ? "" : ` (${now.why})`}: judged again`);
      stands = undefined;
    }
  }
  if (stands !== undefined) {
    walked = await relyOn(w, node.id, label, depth, stands.relies);
    if (w.unavailable !== undefined) return waits("the judge is unavailable");
    const blocked = walked.find((s) => s.kind === "wait");
    if (blocked?.kind === "wait") return waits(`what it relies on could not be read: ${blocked.why}`);
    if (viaOf(walked) === stands.via) {
      await idle("unchanged since its last verdict", true);
      return { kind: "level", id: node.id, name: stands.name, level: stands.level };
    }
    log(`${label}: what it relies on is no longer what it was (${stands.via === "" ? "nothing" : stands.via} -> ${viaOf(walked) === "" ? "nothing" : viaOf(walked)}): judged again`);
  } else if (before?.status === "failed" && before.relies !== undefined && before.relies.length > 0 && before.identifier === what.identifier && before.codeHash === what.codeHash && before.basis === what.basis) {
    // Its last verdict waited for what it relies on: the judge is not asked again until all of that can be read.
    const known = await relyOn(w, node.id, label, depth, before.relies);
    if (w.unavailable !== undefined) return waits("the judge is unavailable");
    const blocked = known.find((s) => s.kind === "wait");
    if (blocked?.kind === "wait") return waits(`what it relies on could not be read: ${blocked.why}; read again next run`, true);
  }

  if (needsJudge(facts)) {
    if (env.judgesLeft.count <= 0) return waits("waits for a later run: this run has judged as many contracts as it may", true);
    env.judgesLeft.count -= 1;
  }

  const fail = async (e: unknown, relies?: string[]): Promise<Standing> => {
    const reason = withoutSecrets(e instanceof JobFailure ? e.message : `unexpected error: ${clip((e as Error).message)}`, secrets);
    const unavailable = e instanceof JudgeUnavailable;
    if (unavailable) w.unavailable = reason;
    const costUsd = e instanceof JobFailure ? e.costUsd : undefined;
    await report({ kind: "failed", id: node.id, slug, what, reason, ...(unavailable ? { unavailable: true } : {}), ...(relies === undefined ? {} : { relies }), ...(costUsd === undefined ? {} : { costUsd }) });
    return { kind: "wait", why: reason };
  };

  let previous: SourceEvaluation | undefined;
  let judged: Verdict | undefined;
  let proofs: ContractRecord["proofs"];
  const unproven: string[] = [];
  const file = path.join(config.repoDir, "provider", "scores", "operation", `${slug}.json`);
  try {
    previous = loadPrevious(file);
    log(`judging the contract ${slug}: ${facts.identifier}`);
    if (needsJudge(facts)) {
      judged = await readVerdict(env, slug, facts, today, now);
      const named = judged.verdict.proofs;
      if (named !== undefined) {
        const outcomes = await checkProofs(env.call, { chain, address, block: facts.block }, named);
        proofs = named.map((proof, i) => ({ ...proof, held: outcomes[i]?.held === true }));
        outcomes.forEach((outcome, i) => {
          const power = (named[i] as { power: string }).power;
          log(`${slug}: ${outcome.held ? `nobody holds ${power}: its proof holds on two nodes` : `its proof of ${power} does not hold: ${outcome.why}`}`);
          if (!outcome.held) unproven.push(`${power} (${outcome.why})`);
        });
      }
    }
  } catch (e) {
    return fail(e);
  }
  const verdict = judged?.verdict;

  // A contract that is Level 1 whatever it relies on is not walked: nothing below it could lower it. A proxy's own implementation and
  // delegate are part of what it is judged for, and an upgradeable implementation holds its own address as an immutable.
  const own = new Set([node.id, ...[facts.implementation, facts.delegate].flatMap((a) => (a === undefined ? [] : [caip10Of(chain, a)]))]);
  const relies = verdict === undefined || verdict.unpinnable || verdict.injectionSuspected ? [] : [...new Set(verdict.reliesOn.map((r) => caip10Of(chain, r.address)))].filter((id) => !own.has(id));
  const below = walked ?? (await relyOn(w, node.id, label, depth, relies));
  if (w.unavailable !== undefined) return waits("the judge is unavailable");
  const blocked = below.find((s) => s.kind === "wait");
  if (blocked?.kind === "wait") return fail(new JobFailure(`waits for what it relies on: ${blocked.why}`), relies);

  let done: ContractDone;
  let standing: Standing;
  try {
    const lowest = lowestOf(below);
    const options: MergeOptions = { today, publisherOwn: node.own, ...(proofs === undefined ? {} : { proofs: proofs.map(({ power, held }) => ({ power, held })) }), ...(lowest === undefined ? {} : { reliedOn: { id: lowest.id, name: lowest.name, level: lowest.level } }) };
    // A contract that no longer verifies keeps the name it was judged under, so its file does not turn into a short address.
    const merged: SourceEvaluation = verdict !== undefined && needsJudge(facts) ? mergeContractEvaluation(facts, verdict, options) : unjudgedEvaluation(facts, { ...options, ...(previous === undefined ? {} : { name: previous.name }) });
    const decision = gateContract(previous, merged);
    const explained = merged.functions?.length ?? 0;
    const subject = `Judge contract ${merged.name} (${shortContract(node.id)})`;
    const body = [
      previous === undefined ? `First verdict: Level ${merged.trustlessity.level}.` : `Level ${previous.trustlessity.level} -> ${merged.trustlessity.level}.`,
      ...(decision.action === "hold" ? ["", `Held for review: ${decision.reasons.join("; ")}.`] : []),
      "",
      needsJudge(facts) ? `Judged by the Attila watch with ${config.model}.` : "Filed by the Attila watch with no model: there is no verified source to read.",
    ].join("\n");
    const input: CommitInput = { file, content: serialiseContractEvaluation(merged), subject, body };
    const message: ContractMessage = {
      name: merged.name,
      id: node.id,
      ...(previous === undefined ? {} : { oldEval: previous }),
      newEval: merged,
      judged: needsJudge(facts),
      concerns: [verdict?.concerns ?? "", ...(unproven.length === 0 ? [] : [`Not proven: ${unproven.join("; ")}.`])].filter((part) => part !== "").join(" "),
      explained,
      refused: facts.verified ? facts.functions.length - explained : 0,
      action: decision.action,
      reasons: decision.reasons,
      model: config.model,
      costUsd: judged?.costUsd,
      turns: judged?.turns,
      ...(judged?.repaired === true ? { repaired: true } : {}),
      dryRun: config.dryRun,
    };
    const record: ContractRecord = { slug, name: merged.name, level: merged.trustlessity.level, relies, via: viaOf(below), ...(proofs === undefined ? {} : { proofs }) };
    done = { kind: "done", id: node.id, slug, what, message, record };
    if (decision.action === "apply") message.commitUrl = await env.land(input);
    else {
      done.branch = `attila-watch/${slug}-${facts.codeHash.slice(2, 14)}`;
      const reasons = decision.reasons.map((r) => `- ${r}`).join("\n");
      const concerns = verdict === undefined || verdict.concerns === "" ? "" : `\n\nWhat the judge was unsure of: ${verdict.concerns}`;
      message.compareUrl = await env.hold(done.branch, input, withoutSecrets(`${body}\n\nThe Attila watch holds this verdict for review:\n\n${reasons}${concerns}`, secrets));
    }
    standing = { kind: "level", id: node.id, name: merged.name, level: merged.trustlessity.level };
  } catch (e) {
    return fail(e);
  }
  await report(done);
  return standing;
}

/**
 * One listed contract and what it relies on, each through the stages. The contracts below it are reported before it, as each is
 * filed or fails; a contract this run already filed under another is not walked again. `unavailable` says the judge could not be used.
 */
export async function judgeTree(env: ContractEnv, run: TreeRun, entry: ContractEntry, now: Date, report: Report): Promise<{ unavailable?: string }> {
  const known = run.memo.get(entry.id);
  if (known !== undefined && known !== "busy") return {};
  const walk: Walk = { env, run, now, report, reached: new Set() };
  await visit(walk, { id: entry.id, ...(entry.slug === undefined ? {} : { slug: entry.slug }), own: entry.own === true }, 0);
  return walk.unavailable === undefined ? {} : { unavailable: walk.unavailable };
}
