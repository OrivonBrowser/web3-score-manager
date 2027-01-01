import type { FunctionExplanation, SourceEvaluation } from "../src/types.ts";

/** What a contract call is labelled in the browser's confirmation. */
export type Risk = "low" | "medium" | "high";

/** What the gate reads of an evaluation: its level and the calls it explains. */
export type Gated = Pick<SourceEvaluation, "trustlessity" | "functions">;

const RANK: Record<Risk, number> = { low: 0, medium: 1, high: 2 };

/** The keys of an explained function the browser's reader knows; one more caps the call at Medium, so a key added later is never read as Low. */
const KNOWN_KEYS = ["selector", "signature", "params", "does", "note", "calls", "show", "movesValue", "grantsPower"];

/**
 * The risk label the browser gives a call that one provider explains (docs/architecture/web3-score-provider.md, section Operation
 * scores, "The risk label of an explained contract call"): Low when the level is 3 or more and neither flag is set (and no key is
 * unknown); Medium when a flag is set or the level is 2 (or a key is unknown); High when the call is not explained or the level is
 * under 2. With one provider the providers agree whenever it explains the selector. A call to a payable function counts as
 * `movesValue`, which the merge enforces; `calls` is judged by the functions it can reach, each of which is read here on its own.
 */
export function functionRisk(level: number | undefined, fn: FunctionExplanation | undefined): Risk {
  if (fn === undefined || level === undefined || level < 2) return "high";
  const unknownKey = Object.keys(fn).some((k) => !KNOWN_KEYS.includes(k));
  return fn.movesValue || fn.grantsPower || level === 2 || unknownKey ? "medium" : "low";
}

/** The risk of every call an evaluation explains, by selector, in the evaluation's order. A call it does not explain is High and is not listed. */
export function functionRisks(evaluation: Gated | undefined): Map<string, Risk> {
  const out = new Map<string, Risk>();
  const level = evaluation?.trustlessity.level;
  for (const fn of evaluation?.functions ?? []) out.set(fn.selector, functionRisk(level, fn));
  return out;
}

/**
 * The selectors, in `next`'s order, whose call reads at a lower risk in `next` than in `previous`: a call newly explained, a flag
 * that went, a level that rose past 2 or past 3. A level that falls, a flag that appears and a call no longer explained raise a
 * risk, so they are never listed. With no previous evaluation every call starts at High. The watch lets a later verdict land by
 * itself only when this list is empty. A `calls` function reads as the calls it can run, and each of those is listed on its own
 * when its risk drops, so a drop in what it reaches is never missed.
 */
export function riskDrops(previous: Gated | undefined, next: Gated): string[] {
  const before = functionRisks(previous);
  const drops: string[] = [];
  for (const [selector, risk] of functionRisks(next)) {
    if (RANK[risk] < RANK[before.get(selector) ?? "high"]) drops.push(selector);
  }
  return drops;
}

export interface ContractDecision {
  action: "apply" | "hold";
  reasons: string[];
}

const label = (risk: Risk | undefined): string => (risk === undefined ? "High" : `${risk[0]!.toUpperCase()}${risk.slice(1)}`);

/**
 * Whether a contract's verdict goes straight to main or waits for the owner (provider/README.md, section How Attila judges a
 * contract, step Gate). The first verdict on a contract always waits. A later one lands by itself only when its level did not rise
 * and `riskDrops` is empty; the rise and each call that reads at a lower risk are named, so the owner sees what to look at.
 */
export function gateContract(previous: Gated | undefined, next: Gated): ContractDecision {
  if (previous === undefined) return { action: "hold", reasons: ["the first verdict on this contract waits for the owner"] };
  const drops = riskDrops(previous, next);
  const rose = next.trustlessity.level > previous.trustlessity.level;
  if (drops.length === 0 && !rose) return { action: "apply", reasons: [] };
  const before = functionRisks(previous);
  const after = functionRisks(next);
  const signatureOf = new Map((next.functions ?? []).map((f) => [f.selector, f.signature]));
  return {
    action: "hold",
    reasons: [
      ...(rose ? [`the level rose from ${previous.trustlessity.level} to ${next.trustlessity.level}`] : []),
      ...drops.map((selector) => `${selector} (${signatureOf.get(selector)}): ${label(before.get(selector))} before, ${label(after.get(selector))} now`),
    ],
  };
}
