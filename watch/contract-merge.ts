import type { FunctionExplanation, SourceEvaluation } from "../src/types.ts";
import { formatIssue } from "../src/types.ts";
import { validateSource } from "../src/validate.ts";
import { filable } from "./contract-input.ts";
import type { ContractFacts, ContractKind, FilableFacts, SourceService, VerifiedFacts } from "./contract-input.ts";
import { UPGRADE } from "./contract-proof.ts";
import type { ContractVerdict, ExplainedFunction } from "./contract-verdict.ts";

/** The sentences the watch adds to a summary, in the words of provider/README.md: the judge never writes them. */
export const NOTES = {
  upgradeable: "Level capped at 2: whoever holds the upgrade can change every function.",
  injection: "Level 1, no functions: the source holds text aimed at the judge.",
  unpinnable: "Level 1: it runs an address it reads at run time, which cannot be pinned.",
  delegating: "It runs an address it reads at run time, so what it runs cannot be pinned. Level 1, and no function is explained.",
  publisher: "Judged here by its publisher.",
} as const;

/** `Held by nobody, read on two nodes at block 26448445: upgrade, unregister.`: the powers a verdict's proofs showed to have no holder. */
export function provenNote(powers: readonly string[], block: number): string {
  return `Held by nobody, read on two nodes at block ${block}: ${powers.join(", ")}.`;
}

/** What the watch says of a source it could not verify, by the fixed reason it recorded. A reason it does not know is never repeated. */
const SERVICE_NAMES: Record<SourceService, string> = { sourcify: "Sourcify", etherscan: "Etherscan" };

/** Which service gave the source and whether the metadata trailer matched too: what the README and the browser's format page ask the summary to say. */
export function sourceNote(service: SourceService, match: "exact" | "partial"): string {
  const tail = match === "exact" ? "metadata trailer included." : "its metadata trailer differs.";
  return `Source from ${SERVICE_NAMES[service]}, compiled here to the code on chain${match === "exact" ? ", " : "; "}${tail}`;
}

const REASONS = new Map([
  ["no-source", "no verified source was found"],
  ["compile-failed", "the source did not compile"],
  ["code-mismatch", "the source does not compile to the code on chain"],
  ["rpc-disagree", "two public nodes did not agree on the code"],
  ["etherscan-no-key", "Sourcify holds none and Etherscan was not asked"],
]);
const UNKNOWN_REASON = "the watch could not confirm it";

/** What an evaluation's summary may hold (src/validate.ts). */
const SUMMARY_LIMIT = 600;
const MAX_EVIDENCE = 10;
const CONTRACT_NAME = /^[A-Za-z_$][A-Za-z0-9_$]{0,79}$/;

export interface MergeOptions {
  /** `YYYY-MM-DD`. */
  today: string;
  /** The intake's name for the contract; without it the compiler's contract name, or a short address. */
  name?: string;
  /** The intake marks the contract as Orivon's own: the summary then ends "Judged here by its publisher." */
  publisherOwn?: boolean;
  /**
   * What `checkProofs` found for each proof of the verdict, by its power: `held` says the reads gave what the judge said on two nodes, so
   * nobody holds that power. A proof with no entry here was not checked, and counts as a power that is held. When every proof holds the
   * contract keeps the level the judge gave and is filed under its address (an ERC-1967 proxy only when its `upgrade` holds, since only
   * then can its code no longer change); when one does not, it takes `levelIfHeld`, and a proxy is capped at 2 under its code.
   */
  proofs?: readonly { power: string; held: boolean }[];
  /** The contract it relies on that has the lowest level: this one is no higher, and its summary names that one. */
  reliedOn?: { id: string; name: string; level: number };
}

/** Verified code that does not delegate to an address it reads at run time: the only facts a judge has anything to read in. */
export type JudgeableFacts = VerifiedFacts & { kind: Exclude<ContractKind, "delegating"> };

/** Whether a judge has anything to read. Anything else is Level 1 with no functions and no run at all (`unjudgedEvaluation`). */
export function needsJudge(facts: ContractFacts): facts is JudgeableFacts {
  return facts.verified && facts.kind !== "delegating";
}

const addressOf = (id: string): string => id.slice(id.lastIndexOf(":") + 1);

/** The longest a dependency's name is in the sentence that names it, so the summary keeps room for it (the 600 of an evaluation's summary). */
const MAX_NAME_IN_NOTE = 24;

/** `Level capped at 2 by UserRegistry (0xdd1d...ed20).` */
function cappedBy(by: NonNullable<MergeOptions["reliedOn"]>): string {
  const name = by.name.length > MAX_NAME_IN_NOTE ? `${by.name.slice(0, MAX_NAME_IN_NOTE - 3)}...` : by.name;
  const address = addressOf(by.id);
  return `Level capped at ${by.level} by ${name} (${address.slice(0, 6)}...${address.slice(-4)}).`;
}

function nameOf(facts: ContractFacts, options: MergeOptions): string {
  if (options.name !== undefined) return options.name;
  const contract = facts.verified ? facts.source.contractName : undefined;
  if (contract !== undefined && CONTRACT_NAME.test(contract)) return contract;
  const address = addressOf(facts.id);
  return `Contract ${address.slice(0, 10)}...${address.slice(-4)}`;
}

/** The page of a source service for one address: what a reader opens to see the source the code was checked against. */
function serviceAddress(service: SourceService, chain: number, address: string): string {
  if (service === "sourcify") return `https://sourcify.dev/server/v2/contract/${chain}/${address}`;
  if (chain === 1) return `https://etherscan.io/address/${address}#code`;
  return `https://api.etherscan.io/v2/api?chainid=${chain}&module=contract&action=getsourcecode&address=${address}`;
}

/** The service's address for the source (a proxy's implementation), then for the proxy's own (a minimal proxy's delegate), then what the judge found. */
function evidenceOf(facts: VerifiedFacts, judged: readonly string[]): string[] {
  const proxy = facts.kind === "eip1167" || facts.kind === "erc1967";
  const own = [serviceAddress(facts.source.service, facts.chain, proxy ? (facts.implementation ?? addressOf(facts.id)) : addressOf(facts.id))];
  if (proxy && facts.proxySource?.verified === true) own.push(serviceAddress(facts.proxySource.service, facts.chain, facts.delegate ?? addressOf(facts.id)));
  return [...new Set([...own, ...judged])].slice(0, MAX_EVIDENCE);
}

function sentence(text: string): string {
  return /[.!?]$/.test(text) ? text : `${text}.`;
}

function explanation(facts: VerifiedFacts, verdict: ContractVerdict): FunctionExplanation[] {
  const answers = new Map(verdict.functions.flatMap((f): [string, ExplainedFunction][] => ("does" in f ? [[f.selector, f]] : [])));
  const out: FunctionExplanation[] = [];
  for (const f of facts.functions) {
    const answer = answers.get(f.selector);
    if (answer === undefined) continue;
    const entry: FunctionExplanation = { selector: f.selector, signature: f.signature, params: f.params, does: answer.does, movesValue: answer.movesValue, grantsPower: answer.grantsPower };
    if (answer.note !== undefined) entry.note = answer.note;
    if (answer.calls !== undefined) entry.calls = answer.calls;
    if (answer.show !== undefined) entry.show = answer.show;
    out.push(entry);
  }
  return out;
}

function orderedFunction(f: FunctionExplanation): Record<string, unknown> {
  const out: Record<string, unknown> = { selector: f.selector, signature: f.signature, params: f.params, does: f.does };
  if (f.note !== undefined) out.note = f.note;
  if (f.calls !== undefined) out.calls = f.calls;
  if (f.show !== undefined) out.show = f.show;
  out.movesValue = f.movesValue;
  out.grantsPower = f.grantsPower;
  return out;
}

/** The file as the repository keeps an operation evaluation: fixed key order, the level alone, two-space indent, a final newline. */
export function serialiseContractEvaluation(e: SourceEvaluation): string {
  const out: Record<string, unknown> = { subject: e.subject, ids: e.ids, name: e.name, evaluated: e.evaluated };
  out.trustlessity = e.trustlessity.privacy ? { level: e.trustlessity.level, privacy: true } : { level: e.trustlessity.level };
  if (e.summary !== undefined) out.summary = e.summary;
  if (e.evidence !== undefined) out.evidence = e.evidence;
  if (e.functions !== undefined) out.functions = e.functions.map(orderedFunction);
  if (e.codeHash !== undefined) out.codeHash = e.codeHash;
  return `${JSON.stringify(out, null, 2)}\n`;
}

/** The evaluation as validate reads it back, or an error naming every rule it breaks: nothing the repository would refuse is returned. */
function checked(e: SourceEvaluation): SourceEvaluation {
  const got = validateSource(JSON.parse(serialiseContractEvaluation(e)), "(merged evaluation)", "operation");
  if (got.evaluation === undefined) throw new Error(`the merged evaluation does not pass validate: ${got.issues.map(formatIssue).join("; ")}`);
  return got.evaluation;
}

const length = (text: string): number => Array.from(text).length;

/** The judge's text, cut at a word to `room` characters and ended with `...`: what is left after the watch's own sentences take theirs. */
function cut(text: string, room: number): string {
  if (room < 4) return "";
  const head = Array.from(text).slice(0, room - 3).join("");
  const at = head.lastIndexOf(" ");
  return `${(at > room * 0.6 ? head.slice(0, at) : head).replace(/[\s,;:.]+$/, "")}...`;
}

/** The summary: the judge's text first, cut when needed, then the watch's sentences, which are never cut. */
function summaryOf(judged: string | undefined, notes: readonly string[]): string {
  const tail = notes.join(" ");
  if (judged === undefined) return tail;
  const room = SUMMARY_LIMIT - length(tail) - 1;
  const text = length(judged) <= room ? judged : cut(judged, room);
  return text === "" ? tail : `${text} ${tail}`;
}

function evaluation(facts: FilableFacts, options: MergeOptions, parts: { ids: string; level: number; judged?: string; notes: string[]; evidence?: string[]; functions?: FunctionExplanation[] }): SourceEvaluation {
  const summary = summaryOf(parts.judged, [...parts.notes, ...(options.publisherOwn === true ? [NOTES.publisher] : [])]);
  const e: SourceEvaluation = {
    subject: "operation",
    ids: [parts.ids],
    name: nameOf(facts, options),
    evaluated: options.today,
    trustlessity: { level: parts.level, privacy: false },
    summary,
  };
  if (parts.evidence !== undefined && parts.evidence.length > 0) e.evidence = parts.evidence;
  if (parts.functions !== undefined && parts.functions.length > 0) e.functions = parts.functions;
  e.codeHash = facts.codeHash;
  return checked(e);
}

/**
 * Level 1 with no functions and no judge run: a contract whose source is not verified, or whose code runs an address it
 * reads at run time (kind `delegating`, which `contractFacts` writes as unverified with the reason `delegating`). It is filed
 * under its identifier, and a delegating one under its address. Facts that never reached the code (no hash, no identifier)
 * have nothing to be filed under and throw: the run reads such a contract again later instead.
 */
export function unjudgedEvaluation(facts: ContractFacts, options: MergeOptions): SourceEvaluation {
  if (!filable(facts)) throw new Error(`a contract whose code was not read has nothing to be filed under${facts.verified ? "" : ` (${facts.reason})`}`);
  const summary = facts.kind === "delegating" || facts.verified ? NOTES.delegating : `The source is not verified: ${REASONS.get(facts.reason) ?? UNKNOWN_REASON}. Level 1, and no function is explained.`;
  return evaluation(facts, options, {
    ids: facts.kind === "delegating" ? facts.id : facts.identifier,
    level: 1,
    notes: [summary],
    ...(facts.verified && { evidence: evidenceOf(facts, []) }),
  });
}

/**
 * The facts and a valid verdict (`validateContractVerdict`) as an `operation` evaluation, with the caps of provider/README.md
 * enforced here whatever the judge said: a suspected injection or code that runs an address it reads at run time is Level 1
 * with no functions (the latter filed under the address), an upgradeable proxy is at most 2 unless its upgrade is proven unheld,
 * a power the judge proved nobody holds counts only when the watch's own reads of it held (otherwise the contract takes the level the
 * judge gave for a held power), and no contract is above the lowest level of those it relies on. Facts the judge has nothing to read in
 * give the unjudged evaluation. The signature and params of every function are the facts'; a refused one is left out.
 */
export function mergeContractEvaluation(facts: ContractFacts, verdict: ContractVerdict, options: MergeOptions): SourceEvaluation {
  if (!needsJudge(facts)) return unjudgedEvaluation(facts, options);
  const toOne = verdict.unpinnable || verdict.injectionSuspected;
  const notes: string[] = [];
  if (verdict.unpinnable) notes.push(NOTES.unpinnable);
  if (verdict.injectionSuspected) notes.push(NOTES.injection);
  const proofs = toOne ? [] : (verdict.proofs ?? []).map((p) => ({ power: p.power, held: options.proofs?.some((o) => o.power === p.power && o.held) === true }));
  const nobody = proofs.filter((p) => p.held).map((p) => p.power);
  const locked = facts.kind === "erc1967" && nobody.includes(UPGRADE);
  let level = toOne ? 1 : proofs.length > 0 && nobody.length < proofs.length ? (verdict.levelIfHeld ?? verdict.level) : verdict.level;
  if (nobody.length > 0) notes.push(provenNote(nobody, facts.block));
  if (!toOne && facts.kind === "erc1967" && !locked && level > 2) {
    level = 2;
    notes.push(NOTES.upgradeable);
  }
  if (options.reliedOn !== undefined && options.reliedOn.level < level) {
    level = options.reliedOn.level;
    notes.push(cappedBy(options.reliedOn));
  }
  return evaluation(facts, options, {
    ids: verdict.unpinnable || (nobody.length > 0 && (facts.kind !== "erc1967" || locked)) ? facts.id : facts.identifier,
    level,
    judged: sentence(verdict.summary),
    notes: [sourceNote(facts.source.service, facts.source.match), ...notes],
    evidence: evidenceOf(facts, verdict.evidence),
    ...(!toOne && { functions: explanation(facts, verdict) }),
  });
}
