import { existsSync } from "node:fs";
import path from "node:path";
import { contractIdOf } from "../src/contract-facts.ts";
import type { CallReader } from "../src/name-call-chain.ts";
import { readJson } from "../src/source.ts";
import { UserError } from "../src/types.ts";
import { SLUG } from "../src/validate.ts";
import type { Config } from "./config.ts";
import { judgeTree, newTreeRun } from "./contract-tree.ts";
import type { CommitInput } from "./git.ts";
import type { JudgeRun } from "./judge.ts";
import { clip, log } from "./log.ts";
import { pruneJobs } from "./sandbox.ts";
import type { Job } from "./sandbox.ts";
import { markContractNotified, recordContractDone, recordContractFailure } from "./state.ts";
import type { ContractRecord, ContractWhat, State } from "./state.ts";
import { formatContractFailure, formatContractJudged } from "./telegram.ts";
import type { ContractMessage } from "./telegram.ts";

// The watch's step for the contracts the owner lists in watch/contracts.json (provider/README.md, section How Attila judges a contract):
// each is read from the chain and the source services, judged by the model when there is verified source to read, and filed as
// provider/scores/operation/<slug>.json, with no part of it written by a person. What a contract relies on is judged and filed the
// same way (contract-tree.ts) and caps it. The network, the judge and git are passed in, so the step is tested whole with fakes and a
// dry run uses the real judge with nothing pushed.

export const INTAKE_FILE = path.join("watch", "contracts.json");

/** One contract the owner asked the watch to keep judged. */
export interface ContractEntry {
  /** `caip10:eip155:<chain id>:0x<40 lowercase hex>`. */
  id: string;
  /** The evaluation's file name, `provider/scores/operation/<slug>.json`; without one it is made from the contract's name and address. */
  slug?: string;
  /** Orivon's publisher's own contract: its summary then ends "Judged here by its publisher". */
  own?: true;
}

const ENTRY_KEYS = ["id", "slug", "own"];

/** The entries of `contracts.json`, or every rule it breaks. Nothing is judged from a list that has an issue. */
export function readIntake(value: unknown): { entries: ContractEntry[]; issues: string[] } {
  if (!Array.isArray(value)) return { entries: [], issues: ["(root): must be a list of contracts"] };
  const issues: string[] = [];
  const entries: ContractEntry[] = [];
  const ids = new Set<string>();
  const slugs = new Set<string>();
  value.forEach((item, i) => {
    const at = `[${i}]`;
    if (typeof item !== "object" || item === null || Array.isArray(item)) return void issues.push(`${at}: must be an object`);
    const entry = item as Record<string, unknown>;
    for (const key of Object.keys(entry)) if (!ENTRY_KEYS.includes(key)) issues.push(`${at}.${key}: unknown field`);
    const { id, slug, own } = entry;
    let good = true;
    const bad = (field: string, message: string) => {
      issues.push(`${at}.${field}: ${message}`);
      good = false;
    };
    if (typeof id !== "string") bad("id", "must be a text");
    else {
      let canonical: string | undefined;
      try {
        canonical = contractIdOf(id).id;
      } catch (e) {
        if (!(e instanceof UserError)) throw e;
      }
      if (canonical === undefined || canonical !== id) bad("id", "must be caip10:eip155:<chain id>:0x<40 lowercase hex characters>");
      else if (ids.has(id)) bad("id", "is listed twice");
      else ids.add(id);
    }
    if (typeof slug !== "string" || !SLUG.test(slug)) bad("slug", "must match [a-z0-9][a-z0-9-]{0,63}");
    else if (slugs.has(slug)) bad("slug", "is listed twice");
    else slugs.add(slug);
    if (own !== undefined && typeof own !== "boolean") bad("own", "must be true or false");
    if (good) entries.push({ id: id as string, slug: slug as string, ...(own === true ? { own: true as const } : {}) });
  });
  return { entries: issues.length > 0 ? [] : entries, issues };
}

/** The intake of the data clone; a clone with no `watch/contracts.json` lists no contract. */
export function loadIntake(repoDir: string): { entries: ContractEntry[]; issues: string[] } {
  const file = path.join(repoDir, INTAKE_FILE);
  if (!existsSync(file)) return { entries: [], issues: [] };
  const read = readJson(file);
  return read.issue === undefined ? readIntake(read.value) : { entries: [], issues: [`(file): ${read.issue.message}`] };
}

export interface ContractEnv {
  config: Config;
  state: State;
  secrets: string[];
  /** What `contractFacts` writes for `id` below `dir`: facts.json's value and the source files beside it. */
  facts: (id: string, dir: string) => Promise<unknown>;
  /** `eth_call` on at least two nodes at one block: the reads of a proof, and of the state the judge is shown. */
  call: CallReader;
  /** The judge model on a prepared job. */
  judge: (job: Job, prompt: string) => Promise<JudgeRun>;
  /** Commits the evaluation to main, pushes it, and returns the address of the commit. */
  land: (input: CommitInput) => Promise<string>;
  /** Puts the evaluation on its own branch and opens a pull request for the owner; returns its address when there is one. */
  hold: (branch: string, input: CommitInput, prBody: string) => Promise<string | undefined>;
  /** How many contracts a judge model may still read in this run. */
  judgesLeft: { count: number };
}

export interface ContractDone {
  kind: "done";
  id: string;
  /** The file it is filed under, `provider/scores/operation/<slug>.json`. */
  slug: string;
  what: ContractWhat;
  message: ContractMessage;
  /** What the run keeps of the verdict for the contracts that rely on it and for its own next run. */
  record: ContractRecord;
  branch?: string;
}

export type ContractOutcome =
  | ContractDone
  | { kind: "idle"; id: string; slug: string; why: string; quiet?: boolean }
  | { kind: "failed"; id: string; slug: string; what: ContractWhat; reason: string; unavailable?: boolean; relies?: string[]; costUsd?: number };

export interface ContractRunIo {
  say: (message: string) => Promise<boolean>;
  persist: () => void;
  /** A contract that was neither filed nor failed: it could not be read now, or holds no code. */
  idle?: (id: string, why: string) => void;
  /** One line for the panel on each contract that was filed or failed. */
  tell?: (event: { kind: "scored" | "review" | "failed"; key: string; title: string; text: string; levelBefore?: number; levelAfter?: number; url?: string }) => void;
}

/** A verdict that landed on main: the run publishes Attila once for all of them, then tells the owner. */
export interface AppliedContract {
  message: ContractMessage;
  /** For the summary line of the publication. */
  summary: string;
}

export interface ContractsRun {
  applied: AppliedContract[];
  /** The judge could not be used: the contracts still waiting keep their tries. */
  unavailable?: string;
}

/**
 * Every listed contract in turn, and what it relies on below it. A verdict that waits for the owner is announced at once; one that
 * landed is returned for the run to publish.
 */
export async function runContracts(env: ContractEnv, entries: ContractEntry[], io: ContractRunIo): Promise<ContractsRun> {
  const { config, state } = env;
  const applied: AppliedContract[] = [];
  const run = newTreeRun(entries);
  const report = async (outcome: ContractOutcome): Promise<void> => {
    const stamp = new Date().toISOString();
    if (outcome.kind === "idle") {
      if (outcome.quiet !== true) {
        log(`contract ${outcome.slug}: ${outcome.why}`);
        io.idle?.(outcome.id, outcome.why);
      }
      return;
    }
    if (outcome.kind === "done") {
      recordContractDone(state, outcome.id, outcome.what, outcome.message.action === "apply" ? "applied" : "held", stamp, outcome.branch, outcome.record);
      io.persist();
      {
        const { action, oldEval, newEval, reasons, commitUrl, compareUrl } = outcome.message;
        const url = action === "apply" ? commitUrl : compareUrl;
        io.tell?.({
          kind: action === "apply" ? "scored" : "review",
          key: `operation:${outcome.id}`,
          title: newEval.name,
          text: action === "apply" ? (oldEval === undefined ? "was scored for the first time." : "was scored again.") : `waits for you: ${reasons.join("; ")}.`,
          ...(oldEval === undefined ? {} : { levelBefore: oldEval.trustlessity.level }),
          levelAfter: newEval.trustlessity.level,
          ...(url === undefined ? {} : { url }),
        });
      }
      if (outcome.message.action === "apply") {
        const { oldEval, newEval } = outcome.message;
        const was = oldEval === undefined ? "first verdict" : oldEval.trustlessity.level === newEval.trustlessity.level ? "unchanged" : `was ${oldEval.trustlessity.level}`;
        applied.push({ message: outcome.message, summary: `contract ${newEval.name} (Level ${newEval.trustlessity.level}, ${was})` });
      } else {
        const sent = await io.say(formatContractJudged(outcome.message));
        log(`contract ${outcome.slug}: held for review${sent ? "" : " (message not sent)"}`);
      }
      return;
    }
    if (outcome.unavailable === true) return;
    const failure = recordContractFailure(state, outcome.id, outcome.what, outcome.reason, stamp, config.maxAttempts, outcome.relies);
    io.persist();
    log(`contract ${outcome.slug}: failed: ${clip(outcome.reason)}`);
    io.tell?.({ kind: "failed", key: `operation:${outcome.id}`, title: outcome.slug, text: `could not be verified: ${outcome.reason}` });
    if (failure.notify && (await io.say(formatContractFailure({ name: outcome.slug, id: outcome.id, reason: outcome.reason, attempts: failure.attempts, givingUp: failure.givingUp, dryRun: config.dryRun })))) {
      markContractNotified(state, outcome.id);
      io.persist();
    }
  };
  for (const entry of entries) {
    await pruneJobs(config);
    const walked = await judgeTree(env, run, entry, new Date(), report);
    if (walked.unavailable !== undefined) return { applied, unavailable: walked.unavailable };
  }
  return { applied };
}
