import { plainText } from "../src/mark-values.ts";
import { parseSignature } from "../src/signature.ts";
import type { TopLevelType } from "../src/signature.ts";
import { placeholderProblem } from "../src/validate.ts";
import type { FactsFunction, VerifiedFacts } from "./contract-input.ts";
import { MAX_PROOFS, MAX_PROOF_READS, ReadError, UPGRADE, encodeRead } from "./contract-proof.ts";
import type { Expect, Proof, ProofRead } from "./contract-proof.ts";
import { evidenceUrls, findSecrets } from "./verdict.ts";

/** The words a `does` may not use (provider/README.md, subsection Functions): they reassure without informing. */
export const BANNED_WORDS = ["safe", "free", "only", "just", "verified", "audited", "trustless"] as const;

/** Why a function is left out: the four fixed reasons, none of them free text. */
export const REFUSALS = ["forwards-authority", "reaches-other-contracts", "opaque-bytes", "other"] as const;
export type Refusal = (typeof REFUSALS)[number];

/** The fields of the answer, as judge/contract-schema.json asks for them. */
export const VERDICT_KEYS = ["injectionSuspected", "unpinnable", "level", "summary", "concerns", "evidence", "reliesOn", "functions"] as const;
/** The fields the answer may leave out: the proofs of powers nobody holds, and the level if one of them is held after all. */
export const OPTIONAL_VERDICT_KEYS = ["proofs", "levelIfHeld"] as const;

/** Room is left under the 600 of an evaluation's summary for the sentences the watch adds (contract-merge.ts). */
export const MAX_SUMMARY = 340;
export const MAX_DOES = 100;
export const MAX_NOTE = 300;
export const MAX_CONCERNS = 800;
export const MAX_EVIDENCE = 8;
/** The contracts one verdict may name as relied on, the length of the reason it gives for each, the reason for a proof and the name of its power. */
export const MAX_RELIES = 8;
export const MAX_RELIES_WHY = 200;
export const MAX_PROOF_WHY = 300;
export const MAX_POWER = 30;
export const MAX_EXPECT = 2050;
/** An evaluation explains at most this many functions (src/validate.ts). */
export const MAX_EXPLAINED = 64;

export interface ExplainedFunction {
  selector: string;
  does: string;
  note?: string;
  movesValue: boolean;
  grantsPower: boolean;
  calls?: string;
  show?: Record<string, "dns-name">;
}

export interface RefusedFunction {
  selector: string;
  refused: Refusal;
}

export type FunctionVerdict = ExplainedFunction | RefusedFunction;

/** A contract the code relies on: an address of the facts, and why it matters. */
export interface Reliance {
  address: string;
  why: string;
}

/** The judge's answer for a contract. `signature` and `params` are never in it: the watch takes them from the facts. */
export interface ContractVerdict {
  injectionSuspected: boolean;
  unpinnable: boolean;
  level: number;
  summary: string;
  concerns: string;
  evidence: string[];
  /** The contracts whose addresses the code holds and that it relies on: the watch judges each, and caps this contract's level at theirs. */
  reliesOn: Reliance[];
  /** The reads that show nobody holds a power over the people who use the contract; the watch makes them, and the judge's answer for them is not trusted. */
  proofs?: Proof[];
  /** The level if a power a proof names is held by someone after all: `level` is for every one of them held by nobody. Given with `proofs`, never above `level`. */
  levelIfHeld?: number;
  functions: FunctionVerdict[];
}

export class ContractVerdictError extends Error {
  readonly issues: string[];
  constructor(issues: string[]) {
    super(`${issues.length} problem${issues.length === 1 ? "" : "s"}:\n${issues.map((i) => `- ${i}`).join("\n")}`);
    this.issues = issues;
  }
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

const SELECTOR = /^0x[0-9a-f]{8}$/;
const EXPLAINED_KEYS = ["does", "note", "movesValue", "grantsPower", "calls", "show"];
const EXPLAINED_REQUIRED = ["does", "movesValue", "grantsPower"];
const PLAIN_TEXT = "must be plain text: no control, bidirectional, zero-width or unassigned character, and no separator but a plain space";
/** A capitalised word, or a hyphenated one (`Re-send`): the nearest a check can come to a verb. */
const VERB_FIRST = /^[A-Z][a-z]+(?:-[a-z]+)*(?=\s|$)/;
/** The level names Orivon draws (Level 1 is Web2, 2 and 3 are Web2.5, 4 is Web3), and the short forms of "Level 3". */
const LEVEL_WORD = /\b(?:levels?|L[1-5]|web(?:2\.5|25|2|3))\b/i;
/** What a number is counted in: a `uint` param is a raw amount, so a unit after its placeholder is a claim Orivon cannot check. */
const UNITS = new Set([
  "eth", "weth", "ether", "wei", "gwei", "finney", "dai", "usdc", "usdt", "usd", "eur", "gbp", "wbtc", "btc", "sats", "satoshi", "satoshis",
  "token", "tokens", "coin", "coins", "dollar", "dollars", "euro", "euros", "percent", "bps",
  "second", "seconds", "minute", "minutes", "hour", "hours", "day", "days", "week", "weeks", "month", "months", "year", "years", "block", "blocks", "gas",
]);
const TICKER = /^[A-Z]{2,6}$/;
const NUMBER_TYPE = /^u?int\d+$/;

function printable(value: string): string {
  return JSON.stringify(value.slice(0, 80).replace(/[^\x20-\x7e]/g, "?"));
}

/** A string `min` to `max` characters long and, unless `plain` is false, plain text by the rule Orivon's reader applies. Returned in Unicode form C. */
function text(obj: Obj, key: string, at: string, min: number, max: number, plain: boolean, issues: string[]): string | undefined {
  const v = obj[key];
  const where = `${at}${key}`;
  if (typeof v !== "string") return void issues.push(`${where}: must be a string`);
  const length = Array.from(v.normalize("NFC")).length;
  if (length < min || length > max) return void issues.push(`${where}: must be ${min} to ${max} characters`);
  if (!plain) return v;
  const clean = plainText(v, min, max);
  if (clean === undefined) issues.push(`${where}: ${PLAIN_TEXT}`);
  return clean;
}

function flag(obj: Obj, key: string, at: string, issues: string[]): boolean | undefined {
  if (obj[key] === undefined) return void issues.push(`${at}${key}: required`);
  if (typeof obj[key] !== "boolean") return void issues.push(`${at}${key}: must be true or false`);
  return obj[key] as boolean;
}

/** The unit a placeholder is followed by, if one is: a number's unit is a word of the list, a ticker or `%`. */
function unitAfterPlaceholder(does: string, params: string[], types: TopLevelType[]): boolean {
  for (const m of does.matchAll(/\{([^{}]*)\}\s*(%|[A-Za-z][A-Za-z0-9]*)?/g)) {
    const next = m[2];
    if (next === undefined) continue;
    if (next === "%" || UNITS.has(next.toLowerCase())) return true;
    const type = types[params.indexOf(m[1] ?? "")]?.text;
    if (type !== undefined && NUMBER_TYPE.test(type) && TICKER.test(next)) return true;
  }
  return false;
}

/** The text rules of a `does`, which the reader of an operation score shows at the moment of signing. */
function doesProblems(does: string, params: string[], types: TopLevelType[] | undefined, shown: ReadonlySet<string>, at: string, issues: string[]): void {
  if (!VERB_FIRST.test(does)) issues.push(`${at}does: must start with a verb: a capitalised word, not a placeholder or a number`);
  for (const word of BANNED_WORDS) {
    if (new RegExp(`\\b${word}\\b`, "i").test(does)) issues.push(`${at}does: must not use the word "${word}"`);
  }
  if (LEVEL_WORD.test(does)) issues.push(`${at}does: must not name a level`);
  if (types === undefined) return;
  const problem = placeholderProblem(does, params, types, shown);
  if (problem !== undefined) issues.push(`${at}does: ${problem}`);
  if (unitAfterPlaceholder(does, params, types)) issues.push(`${at}does: a placeholder is never followed by a unit ("{amount} DAI"): Orivon shows the number as the call holds it`);
}

/** `calls`: the name of one `bytes[]` param of a function that is not payable. */
function callsProblem(value: unknown, f: FactsFunction, types: TopLevelType[] | undefined): string | undefined {
  if (typeof value !== "string") return "must be the name of one param of type bytes[]";
  if (types === undefined) return undefined;
  const index = f.params.indexOf(value);
  if (index < 0) return `${printable(value)} names no param of the function`;
  const type = types[index]?.text;
  if (type !== "bytes[]") return `${value} is a ${type} param; calls names a bytes[] param`;
  if (f.payable) return "a payable function cannot run calls";
  return undefined;
}

/** `show`: each entry maps a `bytes` param to `dns-name`. Returns the names whose entries are sound, which a placeholder may use. */
function showEntries(value: unknown, f: FactsFunction, types: TopLevelType[] | undefined, at: string, issues: string[]): { show?: Record<string, "dns-name">; usable: Set<string> } {
  const usable = new Set<string>();
  if (!isObj(value) || Object.keys(value).length === 0) {
    issues.push(`${at}.show: must be an object mapping a param name to "dns-name"; leave the field out to show nothing`);
    return { usable };
  }
  const entries: [string, "dns-name"][] = [];
  for (const [name, form] of Object.entries(value)) {
    const where = `${at}.show.${printable(name).slice(1, -1)}`;
    if (form !== "dns-name") {
      issues.push(`${where}: must be "dns-name", the one form there is`);
      continue;
    }
    const index = f.params.indexOf(name);
    const type = types?.[index]?.text;
    if (index < 0) issues.push(`${where}: ${printable(name)} names no param of the function`);
    else if (types !== undefined && type !== "bytes") issues.push(`${where}: ${name} is a ${type} param; dns-name is for a bytes param`);
    else {
      usable.add(name);
      entries.push([name, "dns-name"]);
    }
  }
  return entries.length === Object.keys(value).length ? { show: Object.fromEntries(entries), usable } : { usable };
}

function explained(item: Obj, selector: string, f: FactsFunction | undefined, at: string, issues: string[]): ExplainedFunction | undefined {
  const start = issues.length;
  for (const key of Object.keys(item)) {
    if (key === "selector" || EXPLAINED_KEYS.includes(key)) continue;
    issues.push(`${at}.${key}: unknown field${key === "signature" || key === "params" ? " (the watch takes it from the facts)" : ""}`);
  }
  const parsed = f === undefined ? undefined : parseSignature(f.signature);
  const types = parsed?.ok ? parsed.types : undefined;

  let show: Record<string, "dns-name"> | undefined;
  let usable = new Set<string>();
  if (item.show !== undefined && f !== undefined) ({ show, usable } = showEntries(item.show, f, types, at, issues));
  let calls: string | undefined;
  if (item.calls !== undefined && f !== undefined) {
    const problem = callsProblem(item.calls, f, types);
    if (problem !== undefined) issues.push(`${at}.calls: ${problem}`);
    else calls = item.calls as string;
  }

  const does = text(item, "does", `${at}.`, 1, MAX_DOES, true, issues);
  if (does !== undefined) doesProblems(does, f?.params ?? [], types, usable, `${at}.`, issues);
  let note: string | undefined;
  if (item.note !== undefined) {
    note = text(item, "note", `${at}.`, 1, MAX_NOTE, true, issues);
    if (note !== undefined && LEVEL_WORD.test(note)) issues.push(`${at}.note: must not name a level`);
  }
  const movesValue = flag(item, "movesValue", `${at}.`, issues);
  const grantsPower = flag(item, "grantsPower", `${at}.`, issues);
  if (f?.payable === true && movesValue === false) issues.push(`${at}.movesValue: the function is payable, so it moves value: set movesValue to true`);

  if (issues.length > start || does === undefined || movesValue === undefined || grantsPower === undefined) return undefined;
  const out: ExplainedFunction = { selector, does, movesValue, grantsPower };
  if (note !== undefined) out.note = note;
  if (calls !== undefined) out.calls = calls;
  if (show !== undefined) out.show = show;
  return out;
}

function refused(item: Obj, selector: string, at: string, issues: string[]): RefusedFunction | undefined {
  const start = issues.length;
  for (const key of Object.keys(item)) {
    if (key === "selector" || key === "refused") continue;
    issues.push(`${at}.${key}: unknown field`);
  }
  const reason = REFUSALS.find((r) => r === item.refused);
  if (reason === undefined) issues.push(`${at}.refused: must be one of ${REFUSALS.join(", ")}`);
  return issues.length > start || reason === undefined ? undefined : { selector, refused: reason };
}

function functionVerdicts(value: unknown, facts: VerifiedFacts, issues: string[]): FunctionVerdict[] {
  if (!Array.isArray(value)) {
    issues.push("functions: must be an array");
    return [];
  }
  const byId = new Map(facts.functions.map((f) => [f.selector, f]));
  const answered = new Set<string>();
  const out: FunctionVerdict[] = [];
  value.forEach((item, i) => {
    const at = `functions[${i}]`;
    if (!isObj(item)) return void issues.push(`${at}: must be an object`);
    const selector = item.selector;
    if (typeof selector !== "string" || !SELECTOR.test(selector)) return void issues.push(`${at}.selector: must be 0x and 8 lowercase hex characters`);
    if (answered.has(selector)) issues.push(`${at}.selector: ${selector} is answered twice`);
    else if (!byId.has(selector)) issues.push(`${at}.selector: ${selector} is not a function of the contract`);
    answered.add(selector);
    if ("refused" in item) {
      if (EXPLAINED_REQUIRED.some((k) => k in item)) return void issues.push(`${at}: explained or refused, not both`);
      const entry = refused(item, selector, at, issues);
      if (entry !== undefined) out.push(entry);
      return;
    }
    const entry = explained(item, selector, byId.get(selector), at, issues);
    if (entry !== undefined) out.push(entry);
  });
  for (const f of facts.functions) if (!answered.has(f.selector)) issues.push(`functions: no answer for ${f.selector} (${f.signature})`);
  const count = out.filter((f) => "does" in f).length;
  if (count > MAX_EXPLAINED) issues.push(`functions: ${count} functions are explained; at most ${MAX_EXPLAINED}: refuse the rest with a reason`);
  return out;
}

function relianceList(value: unknown, facts: VerifiedFacts, issues: string[]): Reliance[] {
  if (!Array.isArray(value)) {
    issues.push("reliesOn: must be an array");
    return [];
  }
  if (value.length > MAX_RELIES) issues.push(`reliesOn: at most ${MAX_RELIES} contracts`);
  const held = new Set(facts.addresses.map((a) => a.address));
  const seen = new Set<string>();
  const out: Reliance[] = [];
  value.forEach((item, i) => {
    const at = `reliesOn[${i}]`;
    if (!isObj(item)) return void issues.push(`${at}: must be an object`);
    const start = issues.length;
    for (const key of Object.keys(item)) if (key !== "address" && key !== "why") issues.push(`${at}.${key}: unknown field`);
    const address = item.address;
    if (typeof address !== "string" || !/^0x[0-9a-f]{40}$/.test(address)) issues.push(`${at}.address: must be 0x and 40 lowercase hex characters`);
    else if (!held.has(address)) issues.push(`${at}.address: ${address} is not an address the code holds (facts.json, addresses)`);
    else if (seen.has(address)) issues.push(`${at}.address: ${address} is named twice`);
    else seen.add(address);
    const why = text(item, "why", `${at}.`, 1, MAX_RELIES_WHY, true, issues);
    if (issues.length === start && why !== undefined) out.push({ address: address as string, why });
  });
  return out;
}

const DECIMAL = /^(0|[1-9][0-9]{0,77})$/;
const INTEGER_TYPE = /^u?int\d+$/;
/** A type that fills one 32-byte word of a result. */
const WORD_TYPE = /^(u?int\d+|address|bool|bytes[1-9][0-9]?)$/;
const HEX = /^0x([0-9a-f]{2})+$/;
/** A power in a few lower-case words: it goes into the evaluation's summary. */
const POWER = /^[a-z][a-z0-9]*(?:[ -][a-z0-9]+)*$/;

/** `expect` as a hex or decimal text: the whole result in lower-case hex, or a decimal when the view returns exactly one number. */
function exactProblem(expect: string, outputs: readonly string[], signature: string): string | undefined {
  if (expect.length > MAX_EXPECT) return `must be at most ${MAX_EXPECT} characters`;
  if (/^0x([0-9a-f]{2})*$/.test(expect)) return undefined;
  if (!DECIMAL.test(expect)) return "must be a decimal number or 0x and lower-case hex of whole bytes";
  if (outputs.length === 1 && INTEGER_TYPE.test(outputs[0] as string)) return undefined;
  return `a decimal is for a view that returns one number; ${signature} returns ${outputs.length === 0 ? "nothing" : outputs.join(",")}: give the whole result in hex`;
}

/** `expect` as a mask: hex as long as the result and as each other, with a bit set, and `equals` has no bit the mask hides. */
function maskProblems(expect: Obj, outputs: readonly string[], signature: string, at: string): string[] {
  const out: string[] = [];
  for (const key of Object.keys(expect)) if (key !== "mask" && key !== "equals") out.push(`${at}.${key}: unknown field`);
  const { mask, equals } = expect;
  if (typeof mask !== "string" || typeof equals !== "string") return [...out, `${at}: must be a string, or a mask and equals as hex`];
  let sound = true;
  for (const [name, value] of [["mask", mask], ["equals", equals]] as const) {
    if (!HEX.test(value) || value.length > MAX_EXPECT) {
      out.push(`${at}: ${name} must be 0x and lower-case hex of whole bytes, at most ${MAX_EXPECT} characters`);
      sound = false;
    }
  }
  if (!sound) return out;
  const bytes = (value: string): number => (value.length - 2) / 2;
  if (bytes(mask) !== bytes(equals)) return [...out, `${at}: equals is ${bytes(equals)} bytes and mask ${bytes(mask)}: they must be as long as each other`];
  if (BigInt(mask) === 0n) return [...out, `${at}: mask has no bit set: it would show nothing`];
  if ((BigInt(equals) & ~BigInt(mask)) !== 0n) return [...out, `${at}: equals has a bit the mask hides, so no result can match`];
  if (outputs.every((t) => WORD_TYPE.test(t)) && bytes(mask) !== 32 * outputs.length) {
    out.push(`${at}: ${signature} returns ${32 * outputs.length} bytes; the mask is ${bytes(mask)}: write it as long as the result`);
  }
  return out;
}

/** `expect` of one read: a text (the exact result), or a mask. */
function expectProblems(expect: unknown, outputs: readonly string[], signature: string, at: string): string[] {
  if (typeof expect === "string") {
    const problem = exactProblem(expect, outputs, signature);
    return problem === undefined ? [] : [`${at}: ${problem}`];
  }
  if (isObj(expect)) return maskProblems(expect, outputs, signature, at);
  return [`${at}: must be a string, or a mask and equals as hex`];
}

function proofRead(item: unknown, views: ReadonlyMap<string, { signature: string; outputs: string[] }>, at: string, issues: string[]): ProofRead | undefined {
  if (!isObj(item)) return void issues.push(`${at}: must be an object`);
  const before = issues.length;
  for (const key of Object.keys(item)) if (!["signature", "args", "expect"].includes(key)) issues.push(`${at}.${key}: unknown field`);
  const { signature, args } = item;
  const view = typeof signature === "string" ? views.get(signature) : undefined;
  if (typeof signature !== "string" || view === undefined) issues.push(`${at}.signature: ${printable(String(signature))} is not a view function of the contract (facts.json, views)`);
  if (!Array.isArray(args) || args.some((a) => typeof a !== "string")) issues.push(`${at}.args: must be an array of texts`);
  else if (view !== undefined && typeof signature === "string") {
    try {
      encodeRead(signature, args as string[]);
    } catch (e) {
      if (!(e instanceof ReadError)) throw e;
      issues.push(`${at}.args: ${e.message}`);
    }
  }
  if (view === undefined) {
    if (typeof item.expect !== "string" && !isObj(item.expect)) issues.push(`${at}.expect: must be a string, or a mask and equals as hex`);
  } else issues.push(...expectProblems(item.expect, view.outputs, view.signature, `${at}.expect`));
  return issues.length === before ? { signature: signature as string, args: args as string[], expect: item.expect as Expect } : undefined;
}

function proofList(value: unknown, facts: VerifiedFacts, issues: string[]): Proof[] | undefined {
  if (!Array.isArray(value)) return void issues.push("proofs: must be an array");
  if (value.length > MAX_PROOFS) issues.push(`proofs: at most ${MAX_PROOFS} proofs`);
  const views = new Map((facts.views ?? []).map((v) => [v.signature, v]));
  const seen = new Set<string>();
  const out: Proof[] = [];
  value.slice(0, MAX_PROOFS).forEach((item: unknown, i: number) => {
    const at = `proofs[${i}]`;
    if (!isObj(item)) return void issues.push(`${at}: must be an object`);
    const start = issues.length;
    for (const key of Object.keys(item)) if (!["power", "reads", "why"].includes(key)) issues.push(`${at}.${key}: unknown field`);
    const power = item.power;
    if (typeof power !== "string" || power.length < 1 || power.length > MAX_POWER || !POWER.test(power)) {
      issues.push(`${at}.power: must be 1 to ${MAX_POWER} characters, lower-case words of letters and digits joined by a space or a hyphen`);
    } else if (seen.has(power)) issues.push(`${at}.power: ${power} is named twice`);
    else if (power === UPGRADE && facts.kind !== "erc1967") issues.push(`${at}.power: ${UPGRADE} is the upgrade of an ERC-1967 proxy, and this contract has none`);
    else seen.add(power);
    const reads: ProofRead[] = [];
    if (!Array.isArray(item.reads) || item.reads.length < 1 || item.reads.length > MAX_PROOF_READS) issues.push(`${at}.reads: must be 1 to ${MAX_PROOF_READS} reads`);
    else {
      item.reads.forEach((read: unknown, n: number) => {
        const got = proofRead(read, views, `${at}.reads[${n}]`, issues);
        if (got !== undefined) reads.push(got);
      });
    }
    const why = text(item, "why", `${at}.`, 1, MAX_PROOF_WHY, true, issues);
    if (issues.length === start && why !== undefined && typeof power === "string") out.push({ power, reads, why });
  });
  return out;
}

/** `levelIfHeld`: with proofs and no other time, an integer from 1 to 5 that is never above `level`. */
function heldLevel(answer: Obj, proofs: Proof[] | undefined, level: unknown, issues: string[]): number | undefined {
  const given = answer.levelIfHeld;
  const proves = Array.isArray(answer.proofs) && answer.proofs.length > 0;
  if (given === undefined) {
    if (proves && proofs !== undefined) issues.push("levelIfHeld: required with proofs: the level if a power they name is held by someone");
    return undefined;
  }
  if (!proves) return void issues.push("levelIfHeld: only with proofs");
  if (typeof given !== "number" || !Number.isInteger(given) || given < 1 || given > 5) return void issues.push("levelIfHeld: must be an integer from 1 to 5");
  if (typeof level === "number" && given > level) return void issues.push(`levelIfHeld: ${given} is above level ${level}: it is the level if a power is held, which is never higher`);
  return given;
}

/**
 * Mirrors judge/contract-schema.json, then applies the rules of provider/README.md (subsection Functions) and of
 * src/validate.ts, against the facts the judge was given. An answer that fails is returned with every issue and no verdict.
 */
export function validateContractVerdict(value: unknown, facts: VerifiedFacts, secrets: readonly string[] = []): { verdict?: ContractVerdict; issues: string[] } {
  if (!isObj(value)) return { issues: ["(root): must be a JSON object"] };
  const issues: string[] = [];
  for (const k of Object.keys(value)) if (!(VERDICT_KEYS as readonly string[]).includes(k) && !(OPTIONAL_VERDICT_KEYS as readonly string[]).includes(k)) issues.push(`${k}: unknown field`);
  for (const k of VERDICT_KEYS) if (value[k] === undefined) issues.push(`${k}: required`);
  if (issues.length > 0) return { issues };

  const injectionSuspected = flag(value, "injectionSuspected", "", issues);
  const unpinnable = flag(value, "unpinnable", "", issues);
  const level = value.level;
  if (typeof level !== "number" || !Number.isInteger(level) || level < 1 || level > 5) issues.push("level: must be an integer from 1 to 5");
  const summary = text(value, "summary", "", 1, MAX_SUMMARY, true, issues);
  let concerns = text(value, "concerns", "", 0, MAX_CONCERNS, false, issues);

  let evidence: string[] = [];
  if (Array.isArray(value.evidence) && value.evidence.length > MAX_EVIDENCE) issues.push(`evidence: at most ${MAX_EVIDENCE} entries`);
  else {
    const got = evidenceUrls(value.evidence, issues);
    evidence = got.urls;
    if (concerns !== undefined && got.dropped > 0) {
      const note = `${got.dropped} evidence ${got.dropped === 1 ? "entry was not a web address and was" : "entries were not web addresses and were"} dropped.`;
      concerns = `${concerns}${concerns === "" ? "" : " "}${note}`.slice(0, MAX_CONCERNS);
    }
  }
  const reliesOn = relianceList(value.reliesOn, facts, issues);
  const proofs = value.proofs === undefined ? undefined : proofList(value.proofs, facts, issues);
  const levelIfHeld = heldLevel(value, proofs, level, issues);
  const functions = functionVerdicts(value.functions, facts, issues);
  if (findSecrets(JSON.stringify(value), secrets)) issues.push("(answer): holds something shaped like a secret");

  if (issues.length > 0 || injectionSuspected === undefined || unpinnable === undefined || summary === undefined || concerns === undefined) return { issues };
  return { verdict: { injectionSuspected, unpinnable, level: level as number, summary, concerns, evidence, reliesOn, ...(proofs === undefined || proofs.length === 0 ? {} : { proofs }), ...(levelIfHeld === undefined ? {} : { levelIfHeld }), functions }, issues: [] };
}

/** The verdict of a valid answer, or a `ContractVerdictError` that lists every issue. Nothing of a failed answer is published. */
export function assertContractVerdict(value: unknown, facts: VerifiedFacts, secrets: readonly string[] = []): ContractVerdict {
  const got = validateContractVerdict(value, facts, secrets);
  if (got.verdict === undefined) throw new ContractVerdictError(got.issues);
  return got.verdict;
}
