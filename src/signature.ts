import { keccak_256 } from "@noble/hashes/sha3.js";
import { bytesToHex } from "@noble/hashes/utils.js";

// The canonical function signature an operation evaluation's `functions` entry is hashed from: what Solidity's ABI hashes
// for a selector (a name, then the parenthesised types, with no space and no parameter name), restricted to the forms
// Orivon's reader decodes. A signature this file refuses is a function Orivon would skip.

export const MAX_SIGNATURE = 256;
export const MAX_TOP_LEVEL_TYPES = 16;
/** Array dimensions and tuple levels together: `uint256[][]` is 2, `((uint256,bool)[],bytes)` is 3. */
export const MAX_NESTING = 4;
/** A longer fixed array could never fit the calldata Orivon decodes. */
const MAX_ARRAY_LENGTH = 64;

const NAME = /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/;
const WORD = /[A-Za-z0-9_$]+/y;
const PLAIN_TYPES = ["address", "bool", "string", "bytes"];

/** One top-level type of a signature, as it is written in it. */
export interface TopLevelType {
  text: string;
  /** A param of this type may fill a `{name}` placeholder: a type Orivon prints as one value, which is every type but `bytes`, an array and a tuple. */
  fillable: boolean;
}

export type ParsedSignature = { ok: true; types: TopLevelType[] } | { ok: false; message: string };

/** The first four bytes of the keccak-256 of the signature, as `0x` and 8 lowercase hex characters. */
export function selectorOf(signature: string): string {
  return `0x${bytesToHex(keccak_256(new TextEncoder().encode(signature)).slice(0, 4))}`;
}

/** The refusal for a type word, or undefined when it is one of the base types. */
function baseTypeProblem(word: string): string | undefined {
  if (PLAIN_TYPES.includes(word)) return undefined;
  const sized = /^(uint|int|bytes)(0|[1-9][0-9]*)$/.exec(word);
  if (sized !== null) {
    const bits = Number(sized[2]);
    if (sized[1] === "bytes") {
      if (bits >= 1 && bits <= 32) return undefined;
      return `${word} is not a type: bytesN has N from 1 to 32`;
    }
    if (bits >= 8 && bits <= 256 && bits % 8 === 0) return undefined;
    return `${word} is not a type: ${sized[1]}N has N from 8 to 256 in steps of 8`;
  }
  if (word === "uint" || word === "int") return `${word} is not canonical: write ${word}256`;
  if (word === "byte") return "byte is not canonical: write bytes1";
  return `${word} is not a type this format reads`;
}

class Reader {
  private at: number;
  private readonly text: string;
  constructor(text: string, start: number) {
    this.text = text;
    this.at = start;
  }

  get position(): number {
    return this.at;
  }
  peek(): string {
    return this.text.charAt(this.at);
  }
  done(): boolean {
    return this.at >= this.text.length;
  }
  take(expected: string): boolean {
    if (this.peek() !== expected) return false;
    this.at += 1;
    return true;
  }
  word(): string {
    WORD.lastIndex = this.at;
    const found = WORD.exec(this.text);
    if (found === null) return "";
    this.at += found[0].length;
    return found[0];
  }
  slice(from: number): string {
    return this.text.slice(from, this.at);
  }
  where(): string {
    return this.done() ? "at the end" : `at character ${this.at + 1} (${JSON.stringify(this.peek())})`;
  }
}

class Refused extends Error {}

/** A type and its nesting: one for each array dimension and each tuple level. */
function readType(r: Reader): { nesting: number } & Pick<TopLevelType, "fillable"> {
  let nesting = 0;
  let fillable = true;
  if (r.take("(")) {
    if (r.peek() === ")") throw new Refused("a tuple holds at least one type");
    nesting = 1;
    fillable = false;
    let deepest = 0;
    do {
      deepest = Math.max(deepest, readType(r).nesting);
    } while (r.take(","));
    if (!r.take(")")) throw new Refused(`expected "," or ")" ${r.where()}: types take no space and no parameter name`);
    nesting += deepest;
  } else {
    const word = r.word();
    if (word === "") throw new Refused(`expected a type ${r.where()}`);
    const problem = baseTypeProblem(word);
    if (problem !== undefined) throw new Refused(problem);
    fillable = word !== "bytes";
  }
  while (r.take("[")) {
    const digits = r.word();
    if (!r.take("]")) throw new Refused(`expected "]" ${r.where()}`);
    nesting += 1;
    fillable = false;
    if (digits === "") continue;
    const size = /^[1-9][0-9]*$/.test(digits) ? Number(digits) : 0;
    if (size < 1 || size > MAX_ARRAY_LENGTH) throw new Refused(`an array length is 1 to ${MAX_ARRAY_LENGTH}, written without leading zeros: [${digits}]`);
  }
  return { nesting, fillable };
}

/** Reads a signature by the grammar above and returns its top-level types, or the first rule it breaks. */
export function parseSignature(signature: string): ParsedSignature {
  const fail = (message: string): ParsedSignature => ({ ok: false, message });
  if (signature.length > MAX_SIGNATURE) return fail(`must be at most ${MAX_SIGNATURE} characters`);
  const open = signature.indexOf("(");
  if (open < 1) return fail('must be a name, then "(", the types and ")", as in transfer(address,uint256)');
  if (!NAME.test(signature.slice(0, open))) return fail("the function name is 1 to 64 characters of letters, digits, _ and $, not starting with a digit");
  const r = new Reader(signature, open);
  const types: TopLevelType[] = [];
  try {
    r.take("(");
    if (!r.take(")")) {
      do {
        const from = r.position;
        const type = readType(r);
        if (type.nesting > MAX_NESTING) throw new Refused(`${r.slice(from)} nests deeper than ${MAX_NESTING} levels (each array dimension and each tuple is one)`);
        types.push({ text: r.slice(from), fillable: type.fillable });
      } while (r.take(","));
      if (!r.take(")")) throw new Refused(`expected "," or ")" ${r.where()}: types take no space and no parameter name`);
    }
    if (!r.done()) throw new Refused(`nothing may follow the closing ")" ${r.where()}`);
  } catch (e) {
    if (e instanceof Refused) return fail(e.message);
    throw e;
  }
  if (types.length > MAX_TOP_LEVEL_TYPES) return fail(`holds ${types.length} top-level types; at most ${MAX_TOP_LEVEL_TYPES}`);
  return { ok: true, types };
}
