import { LAYOUT } from "./name-call-declaration.ts";
import type { DeclaredFunction, DeclaredRead, Role, Shape } from "./name-call-declaration.ts";

// The declared signatures and the parts they play, read against a compiled contract's ABI: the signature exists, each argument's type is
// the one its part is read from, and the reads a shape needs are there, are views and answer in the kind the declaration says. Pure.

export interface AbiParam {
  name?: string;
  type: string;
  components?: AbiParam[];
}

export interface AbiEntry {
  type: string;
  name?: string;
  inputs?: AbiParam[];
  outputs?: AbiParam[];
  stateMutability?: string;
}

/** The canonical text of one ABI type: a tuple is its components in parentheses, with the array suffix it had. */
export function abiType(param: AbiParam): string {
  if (param.type.startsWith("tuple")) return `(${(param.components ?? []).map(abiType).join(",")})${param.type.slice("tuple".length)}`;
  return param.type;
}

export function abiSignature(entry: AbiEntry): string {
  return `${entry.name ?? ""}(${(entry.inputs ?? []).map(abiType).join(",")})`;
}

/** The functions of an ABI by canonical signature. */
export function functionsOf(abi: readonly AbiEntry[]): Map<string, AbiEntry> {
  const found = new Map<string, AbiEntry>();
  for (const entry of abi) if (entry.type === "function") found.set(abiSignature(entry), entry);
  return found;
}

const NAME_TYPE: Readonly<Record<string, string>> = { "label-bytes32": "bytes32", "dns-name": "bytes", "name-string": "string" };
const VALUE_TYPE: Readonly<Record<string, string>> = { address: "address", text: "string", contenthash: "bytes", bytes32: "bytes32" };
const FIXED_TYPE: Readonly<Record<string, string>> = { key: "string", account: "address", token: "uint256" };
const REF_TYPE: Readonly<Record<string, string>> = { key: "string", signer: "address", token: "uint256" };
const RETURN_TYPE: Readonly<Record<string, string>> = {
  address: "address", text: "string", contenthash: "bytes", bytes32: "bytes32", "label-bytes32": "bytes32", "dns-name": "bytes", "name-string": "string",
};
const NAME_KINDS = ["label-bytes32", "dns-name", "name-string"];
const VALUE_KINDS = ["address", "text", "contenthash", "bytes32"];

export type AbiReason =
  | "function-missing" | "function-payable" | "function-view" | "arg-count" | "arg-type" | "role-twice" | "shape-misfit"
  | "read-missing" | "read-unneeded" | "read-signature" | "read-not-view" | "read-args" | "read-type" | "read-returns" | "read-kind";

export interface AbiProblem {
  reason: AbiReason;
  detail: string;
}

const own = (table: Readonly<Record<string, string>>, key: string | undefined): string | undefined => (key !== undefined && Object.hasOwn(table, key) ? table[key] : undefined);

/** The part each argument plays, as `#role` for the code, in the order of the function's parameters. */
export function roleTokens(fn: DeclaredFunction): string[] {
  return fn.args.map((arg) => `#${arg.role}`);
}

function readProblem(read: DeclaredRead | undefined, needed: { refs: readonly string[]; returns: readonly string[] } | undefined, which: string, nameType: string | undefined, abi: Map<string, AbiEntry>): AbiProblem | undefined {
  if (needed === undefined) return read === undefined ? undefined : { reason: "read-unneeded", detail: `${which} is not read by this shape` };
  if (read === undefined) return { reason: "read-missing", detail: `${which} is needed by this shape` };
  const entry = abi.get(read.signature);
  if (entry === undefined) return { reason: "read-signature", detail: `${which} ${read.signature} is not a function of the contract` };
  if (entry.stateMutability !== "view" && entry.stateMutability !== "pure") return { reason: "read-not-view", detail: `${which} ${read.signature} is ${String(entry.stateMutability)}` };
  const inputs = entry.inputs ?? [];
  if (read.args.length !== inputs.length || new Set(read.args).size !== read.args.length) return { reason: "read-args", detail: `${which} passes ${read.args.length} arguments to ${inputs.length} parameters` };
  if (read.args.length !== needed.refs.length || !needed.refs.every((ref) => read.args.includes(ref as never))) return { reason: "read-args", detail: `${which} passes ${read.args.join(",")}, the shape reads ${needed.refs.join(",")}` };
  for (const [at, ref] of read.args.entries()) {
    const expected = ref === "name" ? nameType : own(REF_TYPE, ref);
    if (expected === undefined || abiType(inputs[at] as AbiParam) !== expected) return { reason: "read-type", detail: `${which} argument ${at} (${ref}) is ${abiType(inputs[at] as AbiParam)}, not ${String(expected)}` };
  }
  if (!needed.returns.includes(read.returns)) return { reason: "read-kind", detail: `${which} answers ${read.returns}, which this shape does not read` };
  const outputs = entry.outputs ?? [];
  if (outputs.length !== 1 || abiType(outputs[0] as AbiParam) !== own(RETURN_TYPE, read.returns)) return { reason: "read-returns", detail: `${which} ${read.signature} does not return one ${String(own(RETURN_TYPE, read.returns))} (${read.returns})` };
  return undefined;
}

/** What a shape reads of the browser, by the declared parts of the function. */
function readRule(shape: Shape, roles: ReadonlyMap<Role, { as?: string }>): { now?: { refs: string[]; returns: string[] }; nameOf?: { refs: string[]; returns: string[] } } {
  const record = roles.has("key") ? ["name", "key"] : ["name"];
  switch (shape) {
    case "claim-name": case "give-name": case "set-manager": case "clear-manager": return { now: { refs: ["name"], returns: ["address"] } };
    case "set-record": return { now: { refs: record, returns: [roles.get("value")?.as ?? ""] } };
    case "clear-record": return { now: { refs: record, returns: VALUE_KINDS } };
    case "set-primary": case "clear-primary": return { now: { refs: ["signer"], returns: NAME_KINDS } };
    case "unwrap": return { nameOf: { refs: ["token"], returns: NAME_KINDS } };
    default: return {};
  }
}

/** The first thing wrong between a declared function and the ABI: the signature, the write's mutability, each argument's type, and the reads. */
export function abiProblem(fn: DeclaredFunction, abi: Map<string, AbiEntry>): AbiProblem | undefined {
  const entry = abi.get(fn.signature);
  if (entry === undefined) return { reason: "function-missing", detail: `${fn.signature} is not a function of the contract` };
  if (entry.stateMutability === "payable") return { reason: "function-payable", detail: `${fn.signature} is payable: a call that sends coin is never read` };
  if (entry.stateMutability !== "nonpayable") return { reason: "function-view", detail: `${fn.signature} is ${String(entry.stateMutability)}: it changes nothing` };
  const inputs = entry.inputs ?? [];
  if (fn.args.length !== inputs.length) return { reason: "arg-count", detail: `${fn.signature} has ${inputs.length} parameters and the declaration gives ${fn.args.length} parts` };
  const roles = new Map<Role, { as?: string }>();
  for (const [at, arg] of fn.args.entries()) {
    const expected = arg.role === "name" ? own(NAME_TYPE, arg.as) : arg.role === "value" ? own(VALUE_TYPE, arg.as) : own(FIXED_TYPE, arg.role);
    const given = abiType(inputs[at] as AbiParam);
    if (expected === undefined || given !== expected) return { reason: "arg-type", detail: `argument ${at} is ${given}, and a ${arg.role}${arg.as === undefined ? "" : ` as ${arg.as}`} is ${String(expected)}` };
    if (roles.has(arg.role)) return { reason: "role-twice", detail: `${arg.role} is the part of two arguments` };
    roles.set(arg.role, arg.as === undefined ? {} : { as: arg.as });
  }
  const layout = LAYOUT[fn.shape];
  const takes: readonly Role[] = [...layout.need, ...layout.may];
  if (!layout.need.every((role) => roles.has(role)) || [...roles.keys()].some((role) => !takes.includes(role))) {
    return { reason: "shape-misfit", detail: `${fn.shape} takes ${layout.need.join(", ") || "no argument"}${layout.may.length > 0 ? ` and may take ${layout.may.join(", ")}` : ""}` };
  }
  const rule = readRule(fn.shape, roles);
  const nameType = own(NAME_TYPE, fn.args.find((arg) => arg.role === "name")?.as);
  return readProblem(fn.now, rule.now, "now", nameType, abi) ?? readProblem(fn.nameOf, rule.nameOf, "nameOf", nameType, abi);
}

/** The roles each parameter of a read is called with, as the code sees them: `#name`, `#key`, `#signer`, `#token`. */
export const readTokens = (read: DeclaredRead): string[] => read.args.map((ref) => `#${ref}`);

