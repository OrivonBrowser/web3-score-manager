import path from "node:path";
import { MAX_ADDRESSES, MAX_VIEWS } from "../src/contract-facts.ts";
import { canonicalise } from "../src/identifiers.ts";
import { parseSignature, selectorOf } from "../src/signature.ts";

// The facts.json the judge lane reads for one contract: what runs at an address, at one block, and the state-changing
// functions of the verified source. The watch computes them in plain code (src/contract-facts.ts); nothing here is the judge's
// word. `readContractFacts` accepts every shape `contractFacts` writes and nothing else.

export type ContractKind = "plain" | "eip1167" | "erc1967" | "delegating";
export const KINDS: readonly ContractKind[] = ["plain", "eip1167", "erc1967", "delegating"];
export const SERVICES = ["sourcify", "etherscan"] as const;
export type SourceService = (typeof SERVICES)[number];

/** More than this and the judge cannot answer for each of them in one verdict. */
export const MAX_FACT_FUNCTIONS = 256;

/** One function that changes state and that Orivon's reader decodes, from the ABI of the verified source: the judge never supplies any of it. */
export interface FactsFunction {
  /** `0x` and 8 lowercase hex, the first 4 bytes of the keccak-256 of `signature`. */
  selector: string;
  /** Canonical, as hashed. */
  signature: string;
  /** One name for each top-level type: the ABI's, or `arg0`... where it names none. */
  params: string[];
  payable: boolean;
}

/** An address the judged code holds: the contracts a verdict may name as relied on. */
export interface FactsAddress {
  /** `0x` and 40 lowercase hex. */
  address: string;
  /** A PUSH20 constant of the code, or the value of an immutable declared as an address. */
  from: "constant" | "immutable";
}

/** A view function of the judged ABI (a proxy's implementation's): a read a proof may name, and one the watch may read for the judge. */
export interface FactsView {
  selector: string;
  /** Canonical, as hashed. */
  signature: string;
  /** The type of each value it returns. */
  outputs: string[];
}

/** One view called by the watch: `args` is empty, or `["0"]` for a view that takes one uint256. */
export interface StateRead {
  signature: string;
  args: string[];
  /** The result, `0x` and lower-case hex. */
  result: string;
}

/** The chain's state the judge is shown: data the watch read, not source. */
export interface StateAtBlock {
  block: number;
  /** Says what the reads are, in the watch's own words, for the judge. */
  note: string;
  reads: StateRead[];
}

export interface FactsSource {
  service: SourceService;
  /** `exact` when the metadata trailer matched too, `partial` when only the code did. */
  match: "exact" | "partial";
  /** Where the watch kept the sources. The judge reads them in `source/` of its working directory. */
  dir: string;
  compiler: string;
  contractName: string;
}

export interface VerifiedFacts {
  /** `caip10:eip155:<chain>:0x<40 lowercase hex>`: the address that was asked about. */
  id: string;
  chain: number;
  block: number;
  /** Keccak-256 of the runtime code at `block`, `0x` and 64 lowercase hex. */
  codeHash: string;
  kind: ContractKind;
  /** What the evaluation is filed under: the `caip10` of a contract of plain code, the `evmcode:` of a proxy. */
  identifier: string;
  /** The address a proxy delegates to. */
  implementation?: string;
  /** For an ERC-1967 proxy that is a minimal proxy, the address it delegates to, whose source `proxySource` is. */
  delegate?: string;
  verified: true;
  /** For a proxy, the implementation's. */
  source: FactsSource;
  /** A proxy's own verification: the same record as `source`, or the fixed reason it has none. For a minimal proxy, the delegate's. */
  proxySource?: ({ verified: true } & FactsSource) | { verified: false; reason: string };
  functions: FactsFunction[];
  /** Every address the code that runs holds. */
  addresses: FactsAddress[];
  /** The view functions of the ABI that runs: a proxy's implementation's. */
  views?: FactsView[];
  /** What the views gave at `block`, read from two nodes by the watch for the judge: never in what `contractFacts` writes, and never taken from a facts file. */
  stateAtBlock?: StateAtBlock;
  /** A hint for the judge, never a verdict: the compiled code holds a DELEGATECALL outside push data. */
  delegatecall: boolean;
}

/** What was read of a contract whose source is not the code that runs, or that could not be read: a field the read never reached is `null`. */
export interface UnverifiedFacts {
  id: string;
  chain: number;
  block: number | null;
  codeHash: string | null;
  kind: ContractKind | null;
  identifier: string | null;
  implementation?: string;
  delegate?: string;
  verified: false;
  /** A fixed code of the watch (`no-source`, `compile-failed`, `code-mismatch`, `rpc-disagree`, ...). */
  reason: string;
}

export type ContractFacts = VerifiedFacts | UnverifiedFacts;

/** Facts an evaluation can be filed from: verified, or unverified after the code was read, so there is a hash and an identifier to file it under. */
export type FilableFacts = VerifiedFacts | (UnverifiedFacts & { codeHash: string; kind: ContractKind; identifier: string });

export function filable(facts: ContractFacts): facts is FilableFacts {
  return facts.verified || (facts.codeHash !== null && facts.kind !== null && facts.identifier !== null);
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

const BASE_KEYS = ["id", "chain", "block", "codeHash", "kind", "identifier", "implementation", "delegate", "verified"];
const VERIFIED_KEYS = [...BASE_KEYS, "source", "proxySource", "functions", "addresses", "views", "delegatecall"];
const UNVERIFIED_KEYS = [...BASE_KEYS, "reason"];
const SOURCE_KEYS = ["service", "match", "dir", "compiler", "contractName"];
const FUNCTION_KEYS = ["selector", "signature", "params", "payable", "unreadable"];
const ADDRESS_KEYS = ["address", "from"];
const VIEW_KEYS = ["selector", "signature", "outputs"];
const CODE_HASH = /^0x[0-9a-f]{64}$/;
const ADDRESS = /^0x[0-9a-f]{40}$/;
const SELECTOR = /^0x[0-9a-f]{8}$/;
const PARAM_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,31}$/;

class Reader {
  readonly issues: string[] = [];
  add(at: string, message: string): void {
    this.issues.push(`${at}: ${message}`);
  }
  unknown(obj: Obj, known: readonly string[], at: string): void {
    for (const key of Object.keys(obj)) if (!known.includes(key)) this.add(at === "" ? key : `${at}.${key}`, "unknown field");
  }
  text(obj: Obj, key: string, at: string, min: number, max: number, required = true): string | undefined {
    const where = at === "" ? key : `${at}.${key}`;
    const v = obj[key];
    if (v === undefined) {
      if (required) this.add(where, "required");
      return undefined;
    }
    if (typeof v !== "string" || v.length < min || v.length > max) return void this.add(where, `must be ${min} to ${max} characters`);
    return v;
  }
  int(obj: Obj, key: string, min: number): number | undefined {
    const v = obj[key];
    if (v === undefined) return void this.add(key, "required");
    if (typeof v !== "number" || !Number.isSafeInteger(v) || v < min) return void this.add(key, `must be an integer of ${min} or more`);
    return v;
  }
  bool(obj: Obj, key: string, at: string): boolean | undefined {
    const where = at === "" ? key : `${at}.${key}`;
    if (obj[key] === undefined) return void this.add(where, "required");
    if (typeof obj[key] !== "boolean") return void this.add(where, "must be true or false");
    return obj[key] as boolean;
  }
  oneOf<T extends string>(obj: Obj, key: string, at: string, allowed: readonly T[]): T | undefined {
    const where = at === "" ? key : `${at}.${key}`;
    if (obj[key] === undefined) return void this.add(where, "required");
    const found = allowed.find((a) => a === obj[key]);
    if (found === undefined) this.add(where, `must be one of ${allowed.join(", ")}`);
    return found;
  }
}

function source(r: Reader, value: unknown, at: string, extra: readonly string[] = []): void {
  if (value === undefined) return r.add(at, "required");
  if (!isObj(value)) return r.add(at, "must be an object");
  r.unknown(value, [...SOURCE_KEYS, ...extra], at);
  r.oneOf(value, "service", at, SERVICES);
  r.oneOf(value, "match", at, ["exact", "partial"] as const);
  const dir = r.text(value, "dir", at, 1, 1024);
  if (dir !== undefined && !path.isAbsolute(dir)) r.add(`${at}.dir`, "must be an absolute path");
  r.text(value, "compiler", at, 1, 100);
  r.text(value, "contractName", at, 1, 200);
}

/** A proxy's own verification, which the watch records beside the implementation's: the same fields, or the reason it has none. */
function proxySource(r: Reader, value: unknown): void {
  if (value === undefined) return;
  if (!isObj(value)) return r.add("proxySource", "must be an object");
  if (value.verified === true) return source(r, value, "proxySource", ["verified"]);
  if (value.verified !== false) return r.add("proxySource.verified", "must be true or false");
  r.unknown(value, ["verified", "reason"], "proxySource");
  r.text(value, "reason", "proxySource", 1, 120);
}

/** One function of the facts. An `unreadable` one is a function Orivon's reader cannot decode, so its signature is not held to the reader's grammar. */
function fnFacts(r: Reader, value: unknown, at: string, seen: Set<string>): void {
  if (!isObj(value)) return r.add(at, "must be an object");
  r.unknown(value, FUNCTION_KEYS, at);
  const skipped = value.unreadable !== undefined;
  if (skipped) r.text(value, "unreadable", at, 1, 200);
  const signature = r.text(value, "signature", at, 1, 256);
  const parsed = signature === undefined || skipped ? undefined : parseSignature(signature);
  if (parsed !== undefined && !parsed.ok) r.add(`${at}.signature`, parsed.message);
  const selector = value.selector;
  if (selector === undefined) r.add(`${at}.selector`, "required");
  else if (typeof selector !== "string" || !SELECTOR.test(selector)) r.add(`${at}.selector`, "must be 0x and 8 lowercase hex characters");
  else {
    if ((parsed?.ok || skipped) && signature !== undefined && selector !== selectorOf(signature)) r.add(`${at}.selector`, `is not the first 4 bytes of the keccak-256 of the signature, which are ${selectorOf(signature)}`);
    if (seen.has(selector)) r.add(`${at}.selector`, `${selector} is listed twice`);
    seen.add(selector);
  }
  if (value.params === undefined) r.add(`${at}.params`, "required");
  else if (!Array.isArray(value.params)) r.add(`${at}.params`, "must be an array of names");
  else {
    const names: string[] = [];
    value.params.forEach((name, i) => {
      if (typeof name !== "string" || !PARAM_NAME.test(name)) return r.add(`${at}.params[${i}]`, "must be 1 to 32 characters of letters, digits and _, not starting with a digit");
      if (names.includes(name)) return r.add(`${at}.params[${i}]`, `${name} is named twice`);
      names.push(name);
    });
    if (parsed?.ok && value.params.length !== parsed.types.length) r.add(`${at}.params`, `must hold one name for each of the signature's ${parsed.types.length} top-level types, not ${value.params.length}`);
  }
  r.bool(value, "payable", at);
}

/** The addresses the code holds: each lowercase, once, with where it came from. */
function addressFacts(r: Reader, value: unknown): void {
  if (value === undefined) return r.add("addresses", "required");
  if (!Array.isArray(value)) return r.add("addresses", "must be an array");
  if (value.length > MAX_ADDRESSES) r.add("addresses", `at most ${MAX_ADDRESSES} addresses are listed`);
  const seen = new Set<string>();
  value.forEach((entry, i) => {
    const at = `addresses[${i}]`;
    if (!isObj(entry)) return r.add(at, "must be an object");
    r.unknown(entry, ADDRESS_KEYS, at);
    const address = entry.address;
    if (address === undefined) r.add(`${at}.address`, "required");
    else if (typeof address !== "string" || !ADDRESS.test(address)) r.add(`${at}.address`, "must be 0x and 40 lowercase hex characters");
    else if (seen.has(address)) r.add(`${at}.address`, `${address} is listed twice`);
    else seen.add(address);
    r.oneOf(entry, "from", at, ["constant", "immutable"] as const);
  });
}

/** The views of the ABI that runs: the reads a proof may name. */
function viewFacts(r: Reader, value: unknown): void {
  if (value === undefined) return;
  if (!Array.isArray(value)) return r.add("views", "must be an array");
  if (value.length > MAX_VIEWS) r.add("views", `at most ${MAX_VIEWS} views are listed`);
  const seen = new Set<string>();
  value.forEach((entry, i) => {
    const at = `views[${i}]`;
    if (!isObj(entry)) return r.add(at, "must be an object");
    r.unknown(entry, VIEW_KEYS, at);
    const signature = r.text(entry, "signature", at, 1, 256);
    const parsed = signature === undefined ? undefined : parseSignature(signature);
    if (parsed !== undefined && !parsed.ok) r.add(`${at}.signature`, parsed.message);
    const selector = entry.selector;
    if (selector === undefined) r.add(`${at}.selector`, "required");
    else if (typeof selector !== "string" || !SELECTOR.test(selector)) r.add(`${at}.selector`, "must be 0x and 8 lowercase hex characters");
    else {
      if (parsed?.ok && signature !== undefined && selector !== selectorOf(signature)) r.add(`${at}.selector`, `is not the first 4 bytes of the keccak-256 of the signature, which are ${selectorOf(signature)}`);
      if (seen.has(selector)) r.add(`${at}.selector`, `${selector} is listed twice`);
      seen.add(selector);
    }
    if (entry.outputs === undefined) r.add(`${at}.outputs`, "required");
    else if (!Array.isArray(entry.outputs)) r.add(`${at}.outputs`, "must be an array of type names");
    else entry.outputs.forEach((type, n) => {
      if (typeof type !== "string" || type.length < 1 || type.length > 256) r.add(`${at}.outputs[${n}]`, "must be 1 to 256 characters");
    });
  });
}

/** The identifier forms by kind: a plain contract and one that delegates are filed under the address, a proxy under its code. */
function identifiers(r: Reader, value: Obj, chain: number | undefined, identifierRead: boolean): void {
  const id = r.text(value, "id", "", 1, 128);
  const identifier = identifierRead ? r.text(value, "identifier", "", 1, 200) : undefined;
  const known = (raw: string) => {
    const got = canonicalise(raw, "operation");
    return got.ok && got.id === raw ? got : undefined;
  };
  let idChain: string | undefined;
  if (id !== undefined) {
    const got = known(id);
    const m = /^caip10:eip155:([1-9][0-9]*):0x[0-9a-f]{40}$/.exec(id);
    if (got === undefined || got.type !== "caip10" || m === null) r.add("id", "must be caip10:eip155:<chain id>:0x<40 lowercase hex>");
    else idChain = m[1];
  }
  if (idChain !== undefined && chain !== undefined && String(chain) !== idChain) r.add("chain", "is not the chain of id");
  if (identifier === undefined) return;
  const got = known(identifier);
  if (got === undefined) return r.add("identifier", "must be a caip10 or evmcode identifier in its canonical spelling");
  const kind = value.kind;
  if ((kind === "eip1167" || kind === "erc1967") && got.type !== "evmcode") r.add("identifier", `must be an evmcode identifier for a ${kind} proxy`);
  if ((kind === "plain" || kind === "delegating") && identifier !== id) r.add("identifier", `must be the address's caip10 for a ${kind} contract`);
  if (got.type === "evmcode" && chain !== undefined && !identifier.startsWith(`evmcode:eip155:${chain}:`)) r.add("identifier", "is not on the chain of id");
}

/**
 * Reads the watch's facts.json for a contract, refusing a shape the judge lane does not build on. A function the facts mark
 * `unreadable` (Orivon's reader would skip it whatever words explained it) is dropped here, so the judge is never given it and
 * no evaluation lists it; its signature is returned in `unreadable` for the log.
 */
export function readContractFacts(value: unknown): { facts?: ContractFacts; issues: string[]; unreadable: string[] } {
  const r = new Reader();
  if (!isObj(value)) return { issues: ["(root): must be a JSON object"], unreadable: [] };
  const verified = value.verified;
  // What the read never reached is `null` in unverified facts, and nowhere else.
  const unread = (key: string): boolean => verified === false && value[key] === null;
  r.unknown(value, verified === false ? UNVERIFIED_KEYS : VERIFIED_KEYS, "");
  const chain = r.int(value, "chain", 1);
  if (!unread("block")) r.int(value, "block", 0);
  identifiers(r, value, chain, !unread("identifier"));
  if (!unread("codeHash")) {
    const codeHash = r.text(value, "codeHash", "", 66, 66);
    if (codeHash !== undefined && !CODE_HASH.test(codeHash)) r.add("codeHash", "must be 0x and 64 lowercase hex characters");
  }
  if (!unread("kind")) r.oneOf(value, "kind", "", KINDS);
  if (value.implementation !== undefined && (typeof value.implementation !== "string" || !ADDRESS.test(value.implementation))) {
    r.add("implementation", "must be 0x and 40 lowercase hex characters");
  }
  if (value.delegate !== undefined) {
    if (typeof value.delegate !== "string" || !ADDRESS.test(value.delegate)) r.add("delegate", "must be 0x and 40 lowercase hex characters");
    else if (value.kind !== "erc1967") r.add("delegate", "is only there for an erc1967 proxy that is a minimal proxy");
  }
  if (typeof verified !== "boolean") r.add("verified", verified === undefined ? "required" : "must be true or false");
  if (verified === false) r.text(value, "reason", "", 1, 120);
  const skipped: string[] = [];
  let kept: unknown[] | undefined;
  if (verified === true) {
    source(r, value.source, "source");
    proxySource(r, value.proxySource);
    addressFacts(r, value.addresses);
    viewFacts(r, value.views);
    r.bool(value, "delegatecall", "");
    if (value.functions === undefined) r.add("functions", "required");
    else if (!Array.isArray(value.functions)) r.add("functions", "must be an array");
    else {
      const seen = new Set<string>();
      kept = value.functions.filter((f, i) => {
        fnFacts(r, f, `functions[${i}]`, seen);
        const out = isObj(f) && f.unreadable !== undefined;
        if (out && typeof f.signature === "string") skipped.push(f.signature);
        return !out;
      });
      if (kept.length > MAX_FACT_FUNCTIONS) r.add("functions", `at most ${MAX_FACT_FUNCTIONS} state-changing functions can be judged; this contract has ${kept.length}`);
    }
  }
  if (r.issues.length > 0) return { issues: r.issues, unreadable: skipped };
  return { facts: (kept === undefined ? value : { ...value, functions: kept }) as unknown as ContractFacts, issues: [], unreadable: skipped };
}
