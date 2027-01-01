import { readFileSync } from "node:fs";
import path from "node:path";
import type { ProofRecord } from "./contract-proof.ts";
import { writeFileAtomic } from "./fsutil.ts";

export type SiteStatus = "applied" | "held" | "failed" | "rejected";

export interface SiteState {
  cid: string;
  status: SiteStatus;
  attempts: number;
  firstSeen: string;
  lastTry: string;
  lastError?: string;
  branch?: string;
  /** The first-failure message went out; a failed send leaves it false so the next run tries again. */
  notified: boolean;
}

/** What a contract's last verdict held, for the contracts that rely on it and for the run that looks at it again. */
export interface ContractRecord {
  /** The file it is filed under, `provider/scores/operation/<slug>.json`. */
  slug: string;
  /** The name of its evaluation: a contract that relies on it names it in its summary. */
  name: string;
  /** The level of its evaluation, after what it relies on capped it: the level a contract that relies on it takes. */
  level: number;
  /** The contracts the verdict said it relies on, by id. */
  relies: string[];
  /** What they were when it was filed, `<id>@<level>` for each, sorted and joined by commas: a different one files it again. */
  via: string;
  /** The proofs the verdict named (powers nobody holds), and whether each held on the nodes; made again on every run. */
  proofs?: ProofRecord[];
}

/** What the watch last did for one listed contract, keyed by its id (`caip10:eip155:<chain>:0x<address>`). */
export interface ContractState extends Partial<ContractRecord> {
  /** What the evaluation was filed under then, and the code it was judged for: a proxy's upgrade changes the identifier, other changes the hash. */
  identifier: string;
  codeHash: string;
  /** `verified`, or the fixed reason the source was not: a contract judged without its source is judged again when the source arrives. */
  basis: string;
  status: SiteStatus;
  attempts: number;
  firstSeen: string;
  lastTry: string;
  lastError?: string;
  branch?: string;
  notified: boolean;
}

export interface State {
  sites: Record<string, SiteState>;
  contracts: Record<string, ContractState>;
  pendingPublish?: boolean;
  lastRunError?: { at: string; message: string };
}

const STATUSES: readonly string[] = ["applied", "held", "failed", "rejected"];
const DAY_MS = 24 * 60 * 60 * 1000;

export function emptyState(): State {
  return { sites: {}, contracts: {} };
}

/** Reads the state file; a missing or damaged file is an empty state, never a crash. */
export function loadState(stateDir: string): State {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path.join(stateDir, "state.json"), "utf8"));
  } catch {
    return emptyState();
  }
  if (typeof value !== "object" || value === null) return emptyState();
  const raw = value as Record<string, unknown>;
  const state = emptyState();
  if (typeof raw.sites === "object" && raw.sites !== null) {
    for (const [name, site] of Object.entries(raw.sites as Record<string, unknown>)) {
      const s = site as Partial<SiteState> | null;
      if (!s || typeof s.cid !== "string" || !STATUSES.includes(s.status as string)) continue;
      state.sites[name] = {
        cid: s.cid,
        status: s.status as SiteStatus,
        attempts: typeof s.attempts === "number" ? s.attempts : 0,
        firstSeen: typeof s.firstSeen === "string" ? s.firstSeen : "",
        lastTry: typeof s.lastTry === "string" ? s.lastTry : "",
        notified: s.notified === true,
        ...(typeof s.lastError === "string" ? { lastError: s.lastError } : {}),
        ...(typeof s.branch === "string" ? { branch: s.branch } : {}),
      };
    }
  }
  if (typeof raw.contracts === "object" && raw.contracts !== null) {
    for (const [id, contract] of Object.entries(raw.contracts as Record<string, unknown>)) {
      const c = contract as Partial<ContractState> | null;
      if (!c || typeof c.identifier !== "string" || typeof c.codeHash !== "string" || typeof c.basis !== "string" || !STATUSES.includes(c.status as string)) continue;
      state.contracts[id] = {
        ...recordOf(c),
        identifier: c.identifier,
        codeHash: c.codeHash,
        basis: c.basis,
        status: c.status as SiteStatus,
        attempts: typeof c.attempts === "number" ? c.attempts : 0,
        firstSeen: typeof c.firstSeen === "string" ? c.firstSeen : "",
        lastTry: typeof c.lastTry === "string" ? c.lastTry : "",
        notified: c.notified === true,
        ...(typeof c.lastError === "string" ? { lastError: c.lastError } : {}),
        ...(typeof c.branch === "string" ? { branch: c.branch } : {}),
      };
    }
  }
  if (raw.pendingPublish === true) state.pendingPublish = true;
  const last = raw.lastRunError as { at?: unknown; message?: unknown } | undefined;
  if (last && typeof last.at === "string" && typeof last.message === "string") state.lastRunError = { at: last.at, message: last.message };
  return state;
}

const isText = (v: unknown): v is string => typeof v === "string";

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const isExpect = (v: unknown): boolean => isText(v) || (isObject(v) && isText(v.mask) && isText(v.equals));

/** A proof as `ContractRecord` writes it: every part there, so a list is never read with one proof missing. */
function isProofRecord(p: unknown): p is ProofRecord {
  return isObject(p) && isText(p.power) && isText(p.why) && typeof p.held === "boolean" && Array.isArray(p.reads)
    && p.reads.every((r: unknown) => isObject(r) && isText(r.signature) && isExpect(r.expect) && Array.isArray(r.args) && r.args.every(isText));
}

function copyProof(p: ProofRecord): ProofRecord {
  return {
    power: p.power,
    reads: p.reads.map((r) => ({ signature: r.signature, args: [...r.args], expect: typeof r.expect === "string" ? r.expect : { mask: r.expect.mask, equals: r.expect.equals } })),
    why: p.why,
    held: p.held,
  };
}

/** The parts of a contract's record that are in the form `ContractRecord` writes; one that is not is left out, and so is the whole of a part that is half there. */
function recordOf(c: Partial<ContractState>): Partial<ContractRecord> {
  const out: Partial<ContractRecord> = {};
  if (isText(c.slug)) out.slug = c.slug;
  if (isText(c.name)) out.name = c.name;
  if (typeof c.level === "number" && Number.isInteger(c.level) && c.level >= 1 && c.level <= 5) out.level = c.level;
  if (Array.isArray(c.relies) && c.relies.every(isText)) out.relies = c.relies;
  if (isText(c.via)) out.via = c.via;
  if (Array.isArray(c.proofs) && c.proofs.every(isProofRecord)) out.proofs = c.proofs.map(copyProof);
  return out;
}

export function saveState(stateDir: string, state: State): void {
  writeFileAtomic(path.join(stateDir, "state.json"), `${JSON.stringify(state, null, 2)}\n`);
}

/** A held build waits for the owner; a failed or rejected one is retried until it has used its attempts. */
export function shouldSkip(state: State, name: string, cid: string, maxAttempts: number): boolean {
  const entry = state.sites[name];
  if (!entry || entry.cid !== cid) return false;
  if (entry.status === "held") return true;
  return (entry.status === "failed" || entry.status === "rejected") && entry.attempts >= maxAttempts;
}

export interface FailureOutcome {
  attempts: number;
  givingUp: boolean;
  /** A message is due: the first failure of this name and build, and the one that gives up. */
  notify: boolean;
}

/** Records a failed or rejected try; a name whose build changed starts over. */
export function recordFailure(
  state: State,
  name: string,
  cid: string,
  status: "failed" | "rejected",
  reason: string,
  now: string,
  maxAttempts: number,
): FailureOutcome {
  const before = state.sites[name];
  const same = before !== undefined && before.cid === cid;
  const attempts = same ? before.attempts + 1 : 1;
  const givingUp = attempts >= maxAttempts;
  const notify = !(same && before.notified) || givingUp;
  state.sites[name] = {
    cid,
    status,
    attempts,
    firstSeen: same ? before.firstSeen : now,
    lastTry: now,
    lastError: reason,
    notified: same ? before.notified : false,
  };
  return { attempts, givingUp, notify };
}

export function markNotified(state: State, name: string): void {
  const entry = state.sites[name];
  if (entry) entry.notified = true;
}

export function recordDone(state: State, name: string, cid: string, status: "applied" | "held", now: string, branch?: string): void {
  const before = state.sites[name];
  const same = before !== undefined && before.cid === cid;
  state.sites[name] = {
    cid,
    status,
    attempts: (same ? before.attempts : 0) + 1,
    firstSeen: same ? before.firstSeen : now,
    lastTry: now,
    notified: true,
    ...(branch === undefined ? {} : { branch }),
  };
}

/** A crash of the whole run is reported at most once in 24 hours. */
export function runErrorDue(state: State, now: Date): boolean {
  const last = state.lastRunError;
  if (!last) return true;
  const at = Date.parse(last.at);
  return Number.isNaN(at) || now.getTime() - at >= DAY_MS;
}

/** What a contract was judged for, to compare with what the chain says now. */
export interface ContractWhat {
  identifier: string;
  codeHash: string;
  basis: string;
}

const sameWhat = (entry: ContractState | undefined, what: ContractWhat): entry is ContractState =>
  entry !== undefined && entry.identifier === what.identifier && entry.codeHash === what.codeHash && entry.basis === what.basis;

/** A verdict already given for this code waits for the owner or stands; a failure is retried until it has used its attempts. */
export function shouldSkipContract(state: State, id: string, what: ContractWhat, maxAttempts: number): boolean {
  const entry = state.contracts[id];
  if (!sameWhat(entry, what)) return false;
  return entry.status === "applied" || entry.status === "held" || entry.attempts >= maxAttempts;
}

/** A verdict that stands: it was made for this code, with what it relied on and its level on record. One from before those were kept is judged again. */
export function contractStanding(state: State, id: string, what: ContractWhat, maxAttempts: number): (ContractRecord & { status: "applied" | "held" }) | undefined {
  if (!shouldSkipContract(state, id, what, maxAttempts)) return undefined;
  const entry = state.contracts[id];
  if (entry === undefined || (entry.status !== "applied" && entry.status !== "held")) return undefined;
  const { slug, name, level, relies, via, proofs } = entry;
  if (slug === undefined || name === undefined || level === undefined || relies === undefined || via === undefined) return undefined;
  return { status: entry.status, slug, name, level, relies, via, ...(proofs === undefined ? {} : { proofs }) };
}

export function recordContractDone(state: State, id: string, what: ContractWhat, status: "applied" | "held", now: string, branch?: string, record?: ContractRecord): void {
  const before = state.contracts[id];
  const same = sameWhat(before, what);
  state.contracts[id] = {
    ...what,
    status,
    attempts: (same ? before.attempts : 0) + 1,
    firstSeen: same ? before.firstSeen : now,
    lastTry: now,
    notified: true,
    ...(branch === undefined ? {} : { branch }),
    ...(record === undefined ? {} : record),
  };
}

/** Records a contract that could not be judged; code that changed since starts over. */
export function recordContractFailure(state: State, id: string, what: ContractWhat, reason: string, now: string, maxAttempts: number, relies?: string[]): FailureOutcome {
  const before = state.contracts[id];
  const same = sameWhat(before, what);
  const attempts = same ? before.attempts + 1 : 1;
  const givingUp = attempts >= maxAttempts;
  const notify = !(same && before.notified) || givingUp;
  state.contracts[id] = {
    ...what,
    status: "failed",
    attempts,
    firstSeen: same ? before.firstSeen : now,
    lastTry: now,
    lastError: reason,
    notified: same ? before.notified : false,
    ...(before?.slug === undefined ? {} : { slug: before.slug }),
    ...(relies === undefined ? {} : { relies }),
  };
  return { attempts, givingUp, notify };
}

export function markContractNotified(state: State, id: string): void {
  const entry = state.contracts[id];
  if (entry) entry.notified = true;
}
