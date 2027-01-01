import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { MAX_NAME_CALLS, validateSource } from "./validate.ts";
import type { EntryVerdict } from "./name-call-evaluate.ts";
import { UserError, formatIssue } from "./types.ts";

// The operation evaluation a confirmed declaration goes into: the hash is listed in `nameCalls` of the evaluation filed under the
// contract's address. The watch computes both, so nothing here takes a hash or a level from a person. An evaluation that exists keeps
// everything it says and gains the hash; a contract with none gets one at Level 2: the code is available and does what the declaration says of the calls it names, which is all
// the check proves. A higher level is a judgement of who can change the contract and what it relies on, and a declaration never changes the risk.

export interface WrittenEvaluation {
  id: string;
  file: string;
  action: "created" | "updated" | "unchanged";
}

const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

/** The caip10 identifier an operation evaluation of an EVM contract is filed under. */
export const operationId = (chainId: number, address: string): string => `caip10:eip155:${chainId}:${address.toLowerCase()}`;

function summaryOf(verdict: EntryVerdict): string {
  const proxy = verdict.proxy === undefined ? "" : ` The contract is a proxy with no function of its own; the source read is the implementation's.`;
  return (
    `The ${verdict.functions ?? 0} calls a name system declares for ${verdict.namespace ?? "its names"} on this contract, read by the Attila watch against its verified source ` +
    `(recompiled to the code on the chain at block ${verdict.block?.number ?? 0}): each one's signature, the part each argument plays, what it changes and the read of what it changed.${proxy} ` +
    `Level 2 is what that check supports: the code is available and does what is declared of these calls. A higher level needs a judgement of who can change the contract and what it relies on.`
  );
}

function created(verdict: EntryVerdict, id: string, date: string): Record<string, unknown> {
  const contract = verdict.source?.contract ?? "Contract";
  const name = `${contract} (${verdict.namespace ?? ""} names)`.slice(0, 80);
  const evidence = [verdict.source?.url, verdict.proxy?.url].flatMap((url) => (url === undefined ? [] : [url]));
  return {
    subject: "operation",
    ids: [id],
    name,
    evaluated: date,
    trustlessity: { level: 2 },
    summary: summaryOf(verdict),
    evidence,
    nameCalls: [verdict.hash],
  };
}

function operationFiles(dir: string): string[] {
  const folder = path.join(dir, "scores", "operation");
  return existsSync(folder) ? readdirSync(folder).filter((file) => file.endsWith(".json")).map((file) => path.join(folder, file)) : [];
}

function holder(dir: string, id: string, planned: ReadonlyMap<string, Record<string, unknown>>): { file: string; value: Record<string, unknown> } | undefined {
  const has = (value: Record<string, unknown>): boolean => Array.isArray(value.ids) && value.ids.some((held) => typeof held === "string" && held.toLowerCase() === id);
  for (const [file, value] of planned) if (has(value)) return { file, value };
  for (const file of operationFiles(dir)) {
    const value = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    if (has(value)) return { file, value };
  }
  return undefined;
}

export interface PlannedEvaluation extends WrittenEvaluation {
  /** The whole new text of the file, or undefined when it stays as it is. */
  content?: string;
}

/**
 * What listing each confirmed entry's hash changes in the operation evaluations of `dir`, without writing anything. An entry for a contract an
 * earlier entry of the same run already planned is added to that plan. A refused entry plans nothing.
 */
export function planEvaluations(dir: string, verdicts: readonly EntryVerdict[], date: string): PlannedEvaluation[] {
  const plan: PlannedEvaluation[] = [];
  const state = new Map<string, Record<string, unknown>>();
  for (const verdict of verdicts) {
    if (verdict.verdict !== "confirmed" || verdict.hash === undefined || verdict.address === undefined || verdict.chainId === undefined) continue;
    const id = operationId(verdict.chainId, verdict.address);
    const existing = holder(dir, id, state);
    if (existing !== undefined) {
      const listed = Array.isArray(existing.value.nameCalls) ? (existing.value.nameCalls as string[]) : [];
      if (listed.includes(verdict.hash)) {
        plan.push({ id, file: existing.file, action: "unchanged" });
        continue;
      }
      const value = { ...existing.value, nameCalls: [...listed, verdict.hash].slice(-MAX_NAME_CALLS) };
      state.set(existing.file, value);
      plan.push({ id, file: existing.file, action: "updated", content: json(value) });
      continue;
    }
    const value = created(verdict, id, date);
    const file = path.join(dir, "scores", "operation", `name-calls-${verdict.chainId}-${verdict.address.slice(2, 10)}.json`);
    const checked = validateSource(value, file, "operation");
    if (checked.issues.length > 0) throw new UserError(`the evaluation made for ${id} is not valid: ${checked.issues.map(formatIssue).join("; ")}`);
    state.set(file, value);
    plan.push({ id, file, action: "created", content: json(value) });
  }
  return plan;
}

/** Lists each confirmed entry's hash in the operation evaluation of its contract, and returns what was written. A refused entry writes nothing. */
export function writeEvaluations(dir: string, verdicts: readonly EntryVerdict[], date: string): WrittenEvaluation[] {
  return planEvaluations(dir, verdicts, date).map(({ content, ...written }) => {
    if (content !== undefined) {
      mkdirSync(path.dirname(written.file), { recursive: true });
      writeFileSync(written.file, content);
    }
    return written;
  });
}
