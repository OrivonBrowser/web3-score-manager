import type { CallReader } from "../src/name-call-chain.ts";
import { parseSignature, selectorOf } from "../src/signature.ts";

// The reads that show nobody holds a power over the people who use a contract (provider/README.md, section How Attila judges a
// contract, subsection What a verdict covers): the upgrade of a proxy, or any other. The judge names view functions of the contract and
// the answers they give when no one holds the power, and the watch makes the calls on two nodes at the block of the facts. The judge's
// words are never trusted for the answer: only the nodes' are.

/** What a read must give: the exact result (hex, or a decimal for a result that is one number), or a mask over it. */
export type Expect = string | { mask: string; equals: string };

/** One call to a view function of the judged contract, and the result the judge said it gives. */
export interface ProofRead {
  /** The canonical signature, as the facts list it among the contract's views. */
  signature: string;
  /** One value for each parameter: a decimal or 0x number, an address, `true` or `false`, or 0x bytes. */
  args: string[];
  /** The exact result, `0x` and lower-case hex, or a decimal for a result that is one number, or a hex mask: `result & mask == equals`, for a result as long as the mask. */
  expect: Expect;
}

export interface Proof {
  /** What is shown to be held by nobody: `upgrade` for the upgrade of an ERC-1967 proxy, or a few lower-case words for another power. */
  power: string;
  reads: ProofRead[];
  /** What the reads prove, in the judge's words. */
  why: string;
}

/** A proof and whether its reads held at the last run: made again on every run. */
export type ProofRecord = Proof & { held: boolean };

/** The power that is the upgrade of an ERC-1967 proxy: a proxy is filed under its address, with no cap at 2, only when this one is proven. */
export const UPGRADE = "upgrade";
export const MAX_PROOFS = 4;
export const MAX_PROOF_READS = 4;

export class ReadError extends Error {}

const WORD = 64;
const DECIMAL = /^(0|[1-9][0-9]{0,77})$/;
const NUMBER_TYPE = /^(u?)int(\d+)$/;

/** A number written in decimal or as 0x hex, or undefined. */
function numberOf(value: string, signed: boolean): bigint | undefined {
  if (/^0x[0-9a-f]{1,64}$/.test(value)) return BigInt(value);
  if (DECIMAL.test(value)) return BigInt(value);
  if (signed && /^-[1-9][0-9]{0,76}$/.test(value)) return BigInt(value);
  return undefined;
}

/** One 32-byte word, `0x` left out, for a value of a static type; a ReadError says what is wrong with it. */
function wordOf(type: string, value: string): string {
  const bad = (what: string): never => {
    throw new ReadError(`${JSON.stringify(value.slice(0, 80))} is not ${what}`);
  };
  const number = NUMBER_TYPE.exec(type);
  if (number !== null) {
    const bits = BigInt(number[2] as string);
    const signed = number[1] === "";
    const n = numberOf(value, signed);
    const limit = signed ? 2n ** (bits - 1n) : 2n ** bits;
    if (n === undefined || n >= limit || (signed ? n < -limit : n < 0n)) return bad(`a ${type}`);
    return (n < 0n ? n + 2n ** 256n : n).toString(16).padStart(WORD, "0");
  }
  if (type === "address") return /^0x[0-9a-f]{40}$/.test(value) ? value.slice(2).padStart(WORD, "0") : bad("an address in lower case");
  if (type === "bool") return value === "true" ? "1".padStart(WORD, "0") : value === "false" ? "0".repeat(WORD) : bad("a bool: true or false");
  const bytes = /^bytes([1-9][0-9]?)$/.exec(type);
  if (bytes !== null && new RegExp(`^0x[0-9a-f]{${Number(bytes[1]) * 2}}$`).test(value)) return value.slice(2).padEnd(WORD, "0");
  return bad(`a ${type}`);
}

/** The call data of a read: the selector, then one word for each argument. A type that is not a single word is refused. */
export function encodeRead(signature: string, args: readonly string[]): string {
  const parsed = parseSignature(signature);
  if (!parsed.ok) throw new ReadError(`${signature}: ${parsed.message}`);
  const types = parsed.types.map((t) => t.text);
  if (args.length !== types.length) throw new ReadError(`${signature} takes ${types.length} argument${types.length === 1 ? "" : "s"}, not ${args.length}`);
  const words = types.map((type, at) => {
    if (!/^(u?int\d+|address|bool|bytes[1-9][0-9]?)$/.test(type)) throw new ReadError(`a ${type} cannot be given in a read: use a number, an address, a bool or bytesN`);
    return wordOf(type, args[at] as string);
  });
  return `${selectorOf(signature)}${words.join("")}`;
}

/**
 * Whether a result is what was expected: a hex expectation is the whole result, a decimal one is a result that is exactly one number, and
 * a mask holds for a result as long as the mask when the result and the mask give `equals`.
 */
export function sameResult(expect: Expect, result: string): boolean {
  if (typeof expect !== "string") {
    if (!/^0x([0-9a-f]{2})+$/.test(result) || result.length !== expect.mask.length) return false;
    return (BigInt(result) & BigInt(expect.mask)) === BigInt(expect.equals);
  }
  if (expect.startsWith("0x")) return expect === result;
  return /^0x[0-9a-f]{64}$/.test(result) && DECIMAL.test(expect) && BigInt(result) === BigInt(expect);
}

/** `roleCount(0)`: a read as a person reads it. */
export const readLabel = (read: ProofRead): string => `${read.signature.slice(0, read.signature.indexOf("("))}(${read.args.join(",")})`;

const clip = (text: string, to = 130): string => (text.length > to ? `${text.slice(0, to)}...` : text);

/** What the judge expected, for the line that says a read gave another answer. */
const expectText = (expect: Expect): string => (typeof expect === "string" ? clip(expect) : `a result that the mask ${clip(expect.mask, 40)} makes ${clip(expect.equals, 40)}`);

/** `unread` marks a failure of the nodes (too few answered, or they differ), not a result that was other than the judge's: it may pass at the next run. */
export type ProofOutcome = { held: true } | { held: false; why: string; unread?: true };

interface At {
  chain: number;
  address: string;
  block: number;
}

/**
 * Makes each read of the proof on the contract itself at the block of its facts. The proof holds only when every read gives what the
 * judge said on at least two nodes that agree; a read that reverts, that the nodes answer differently or that too few answer is a
 * proof that does not hold, and the reads after the first that fails are not made.
 */
export async function checkProof(call: CallReader, at: At, proof: Proof): Promise<ProofOutcome> {
  for (const read of proof.reads) {
    const label = readLabel(read);
    let data: string;
    try {
      data = encodeRead(read.signature, read.args);
    } catch (e) {
      return { held: false, why: `${label}: ${(e as Error).message}` };
    }
    let result: string;
    try {
      result = await call(at.chain, at.address, data, at.block);
    } catch (e) {
      return { held: false, why: `${label}: ${(e as Error).message}`, unread: true };
    }
    if (!sameResult(read.expect, result)) return { held: false, why: `${label} gave ${clip(result)}, not ${expectText(read.expect)}` };
  }
  return { held: true };
}

/** Each proof on its own, in order: one that fails does not stop the ones after it. */
export async function checkProofs(call: CallReader, at: At, proofs: readonly Proof[]): Promise<ProofOutcome[]> {
  const out: ProofOutcome[] = [];
  for (const proof of proofs) out.push(await checkProof(call, at, proof));
  return out;
}
