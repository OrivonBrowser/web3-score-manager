import { createHash } from "node:crypto";
import { canonicalJson } from "./canonical-json.ts";

// A name-resolution integration's `contracts` entry, read as Orivon's manifest reader reads it (src/loader/manifest/name-call-contracts.ts
// there): the members it names, no other, each of the shape it has. A declaration is confirmed by the hash of that reading, so a form
// Orivon would skip or refuse never gets a hash here. Pure.

export const SHAPES = ["claim-name", "give-name", "set-record", "clear-record", "set-manager", "clear-manager", "set-primary", "clear-primary", "prepare-wrap", "wrap", "unwrap"] as const;
export type Shape = (typeof SHAPES)[number];

export type Role = "name" | "key" | "account" | "token" | "value";
export type ReadArg = "name" | "key" | "signer" | "token";
export type ReadReturns = "address" | "text" | "contenthash" | "bytes32" | "label-bytes32" | "dns-name" | "name-string";
export type NameAs = "label-bytes32" | "dns-name" | "name-string";
export type ValueAs = "address" | "text" | "contenthash" | "bytes32";

export interface DeclaredArg {
  role: Role;
  as?: NameAs | ValueAs;
}

export interface DeclaredRead {
  signature: string;
  args: ReadArg[];
  returns: ReadReturns;
}

export interface DeclaredFunction {
  signature: string;
  shape: Shape;
  args: DeclaredArg[];
  now?: DeclaredRead;
  nameOf?: DeclaredRead;
}

export interface DeclaredContract {
  chainId: number;
  address: string;
  codeHash: string;
  implementation?: { address: string; codeHash: string };
  namespace: string;
  functions: DeclaredFunction[];
}

const ROLES: readonly Role[] = ["name", "key", "account", "token", "value"];
const NAME_KINDS: readonly string[] = ["label-bytes32", "dns-name", "name-string"];
const VALUE_KINDS: readonly string[] = ["address", "text", "contenthash", "bytes32"];
const READ_ARGS: readonly string[] = ["name", "key", "signer", "token"];
const READ_RETURNS: readonly string[] = ["address", "text", "contenthash", "bytes32", "label-bytes32", "dns-name", "name-string"];

const CONTRACT_KEYS = ["chainId", "address", "codeHash", "implementation", "namespace", "functions"];
const FUNCTION_KEYS = ["signature", "shape", "args", "now", "nameOf"];
const READ_KEYS = ["signature", "args", "returns"];
const IMPLEMENTATION_KEYS = ["address", "codeHash"];
const ARG_KEYS = ["role", "as"];

const ENDING = /^\.[a-z0-9-]{1,63}$/;
const SIGNATURE = /^[\x21-\x7e]{1,256}$/;
/** What the manifest reader takes in one list; the install refuses more than 16 functions in one contract. */
const MAX_LIST = 32;
const MAX_ARGS = 8;
const MAX_READ_ARGS = 4;

class Unreadable extends Error {}

const isFields = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function strict(value: unknown, at: string, keys: readonly string[]): Record<string, unknown> {
  if (!isFields(value)) throw new Unreadable(`${at} must be an object`);
  const extra = Object.keys(value).find((key) => !keys.includes(key));
  if (extra !== undefined) throw new Unreadable(`${at} has an unrecognised field: ${JSON.stringify(extra)}`);
  return value;
}

function text(raw: Record<string, unknown>, at: string, key: string, pattern: RegExp, expected: string): string {
  const value = raw[key];
  if (typeof value !== "string" || !pattern.test(value)) throw new Unreadable(`${at}.${key} must be ${expected}`);
  return value;
}

const lowerHex = (raw: Record<string, unknown>, at: string, key: string, digits: number): string =>
  text(raw, at, key, new RegExp(`^0x[0-9a-f]{${digits}}$`), `0x and ${digits} lower-case hexadecimal digits`);

function oneOf(raw: Record<string, unknown>, at: string, key: string, known: readonly string[]): string {
  const value = raw[key];
  if (typeof value !== "string" || !known.includes(value)) throw new Unreadable(`${at}.${key} is not one Orivon reads`);
  return value;
}

function listOf(raw: Record<string, unknown>, at: string, key: string, max: number, required: boolean): unknown[] | undefined {
  const value = raw[key];
  if (value === undefined) return required ? (() => { throw new Unreadable(`${at}.${key} is required`); })() : undefined;
  if (!Array.isArray(value)) throw new Unreadable(`${at}.${key} must be an array`);
  if (value.length > max) throw new Unreadable(`${at}.${key} has more than ${max} entries`);
  return value;
}

function readArg(value: unknown, at: string): DeclaredArg {
  const arg = strict(value, at, ARG_KEYS);
  const role = oneOf(arg, at, "role", ROLES) as Role;
  if (role !== "name" && role !== "value") {
    if (arg.as !== undefined) throw new Unreadable(`${at}.as only goes with the parts "name" and "value"`);
    return { role };
  }
  return { role, as: oneOf(arg, at, "as", role === "name" ? NAME_KINDS : VALUE_KINDS) as NameAs | ValueAs };
}

function readRead(value: unknown, at: string): DeclaredRead {
  const read = strict(value, at, READ_KEYS);
  const args = (listOf(read, at, "args", MAX_READ_ARGS, true) ?? []).map((ref, index) => {
    if (typeof ref !== "string" || !READ_ARGS.includes(ref)) throw new Unreadable(`${at}.args[${index}] is not one Orivon reads`);
    return ref as ReadArg;
  });
  return { signature: text(read, at, "signature", SIGNATURE, "a function signature of at most 256 visible characters"), args, returns: oneOf(read, at, "returns", READ_RETURNS) as ReadReturns };
}

function readFunction(value: unknown, at: string): DeclaredFunction {
  const declared = strict(value, at, FUNCTION_KEYS);
  const fn: DeclaredFunction = {
    signature: text(declared, at, "signature", SIGNATURE, "a function signature of at most 256 visible characters"),
    shape: oneOf(declared, at, "shape", SHAPES) as Shape,
    args: (listOf(declared, at, "args", MAX_ARGS, true) ?? []).map((arg, index) => readArg(arg, `${at}.args[${index}]`)),
  };
  if (declared.now !== undefined) fn.now = readRead(declared.now, `${at}.now`);
  if (declared.nameOf !== undefined) fn.nameOf = readRead(declared.nameOf, `${at}.nameOf`);
  return fn;
}

export type EntryRead = { ok: true; entry: DeclaredContract } | { ok: false; why: string };

/** One entry of a `contracts` list, as Orivon's loader reads it, or the first thing it would refuse. */
export function readEntry(value: unknown, at = "contracts[0]"): EntryRead {
  try {
    const declared = strict(value, at, CONTRACT_KEYS);
    const chainId = declared.chainId;
    if (typeof chainId !== "number" || !Number.isSafeInteger(chainId) || chainId < 1) throw new Unreadable(`${at}.chainId must be a whole number from 1`);
    const entry: DeclaredContract = {
      chainId,
      address: lowerHex(declared, at, "address", 40),
      codeHash: lowerHex(declared, at, "codeHash", 64),
      namespace: text(declared, at, "namespace", ENDING, 'a dot and a lower-case label such as ".sol"'),
      functions: (listOf(declared, at, "functions", MAX_LIST, true) ?? []).map((one, index) => readFunction(one, `${at}.functions[${index}]`)),
    };
    if (declared.implementation !== undefined) {
      const behind = strict(declared.implementation, `${at}.implementation`, IMPLEMENTATION_KEYS);
      entry.implementation = { address: lowerHex(behind, `${at}.implementation`, "address", 40), codeHash: lowerHex(behind, `${at}.implementation`, "codeHash", 64) };
    }
    return { ok: true, entry };
  } catch (e) {
    if (e instanceof Unreadable) return { ok: false, why: e.message };
    throw e;
  }
}

/**
 * The hash a provider lists in `nameCalls`: `sha256:` and the SHA-256 of the entry's canonical JSON, the digest Orivon takes of a whole
 * declaration (`declarationHashOf`). The entry is the one `readEntry` returns, which is what Orivon's loader returns.
 */
export function declarationHash(entry: DeclaredContract): string {
  return `sha256:${createHash("sha256").update(canonicalJson(JSON.parse(JSON.stringify(entry)))).digest("hex")}`;
}

export interface ContractsOfIntegration {
  integration: string;
  contracts: unknown[];
}

/** The `contracts` of every name-resolution integration a manifest declares, or of the one `id` names. */
export function contractsOf(manifest: unknown, id?: string): ContractsOfIntegration[] {
  const declared = isFields(manifest) && Array.isArray(manifest.integrations) ? manifest.integrations : [];
  const found: ContractsOfIntegration[] = [];
  for (const item of declared) {
    if (!isFields(item) || item.type !== "name-resolution" || typeof item.id !== "string") continue;
    if (id !== undefined && item.id !== id) continue;
    if (Array.isArray(item.contracts)) found.push({ integration: item.id, contracts: item.contracts });
  }
  return found;
}

/** The roles a shape takes: always, and when present. */
export const LAYOUT: Readonly<Record<Shape, { need: readonly Role[]; may: readonly Role[] }>> = {
  "claim-name": { need: ["name"], may: [] },
  "give-name": { need: ["name", "account"], may: [] },
  "set-record": { need: ["name", "value"], may: ["key"] },
  "clear-record": { need: ["name"], may: ["key"] },
  "set-manager": { need: ["name", "account"], may: [] },
  "clear-manager": { need: ["name"], may: [] },
  "set-primary": { need: ["name"], may: [] },
  "clear-primary": { need: [], may: [] },
  "prepare-wrap": { need: ["name"], may: [] },
  wrap: { need: ["name"], may: [] },
  unwrap: { need: ["token"], may: [] },
};
