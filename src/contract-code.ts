import { ZERO_WORD, addressInWord, keccakHex } from "./name-call-chain.ts";
import { abiSignature, abiType } from "./name-call-abi.ts";
import type { AbiEntry } from "./name-call-abi.ts";
import { parseSignature, selectorOf } from "./signature.ts";

// What a contract's code and its two proxy slots say it is, the identifier a Web3 Score provider files it under, and the part of its ABI
// that a person may be asked to sign. The identifiers are Orivon's own (docs/architecture/web3-score-provider.md section Code identifiers,
// `src/wallet/eth/code-shape.ts` there), so a verdict is found by the key the browser asks for. Pure.

export type CodeKind = "plain" | "eip1167" | "erc1967" | "delegating";

/** An EIP-1167 minimal proxy: the head, 20 bytes naming the delegate, the tail. Bytes after these 45 are the copy's data, never run. */
const CLONE_HEAD = "363d3d373d3d3d363d73";
const CLONE_TAIL = "5af43d82803e903d91602b57fd5bf3";
const CLONE_HEX = CLONE_HEAD.length + 40 + CLONE_TAIL.length;

/** The address an EIP-1167 minimal proxy delegates to, or undefined when `code` (`0x` and lower-case hex) does not start with one. */
export function cloneDelegate(code: string): string | undefined {
  const hex = code.slice(2);
  if (hex.length < CLONE_HEX || !hex.startsWith(CLONE_HEAD) || hex.slice(CLONE_HEAD.length + 40, CLONE_HEX) !== CLONE_TAIL) return undefined;
  return `0x${hex.slice(CLONE_HEAD.length, CLONE_HEAD.length + 40)}`;
}

export const caip10Of = (chainId: number, address: string): string => `caip10:eip155:${chainId}:${address.toLowerCase()}`;

/** `evmcode:eip155:<chain>:0x<keccak of the code shape>`, then the ERC-1967 implementation when the slot holds one. */
export function evmcodeOf(chainId: number, code: string, slotWord: string): string {
  const shape = cloneDelegate(code) === undefined ? code : code.slice(0, 2 + CLONE_HEX);
  const implementation = addressInWord(slotWord);
  return `evmcode:eip155:${chainId}:${keccakHex(shape)}${implementation === undefined ? "" : `:${implementation}`}`;
}

export interface Classified {
  kind: CodeKind;
  /** What a provider files the verdict under: the address for `plain` and `delegating`, the code for the two proxies. */
  identifier: string;
  /** The address whose code runs when the contract is called: the address in the implementation slot, else the delegate of a minimal proxy. */
  implementation?: string;
  /** The delegate of a minimal proxy whose implementation slot also holds an address: the code the copy runs first, which forwards to `implementation`. */
  delegate?: string;
}

/**
 * The kind of a contract from its code and the two ERC-1967 words, read at one block. A beacon, or an implementation slot that holds
 * anything but an address, makes the code run an address nothing here pins, so it is `delegating` whatever its code looks like. Otherwise
 * a slot that holds an address is `erc1967`: the code that runs is the slot's and whoever may replace it can change it, also when the code
 * is a minimal proxy, which then names the `delegate` that forwards to the slot. Code that starts with a minimal proxy and has a zero
 * slot is `eip1167` (it runs its delegate), and the rest is `plain`.
 */
export function classify(chainId: number, address: string, code: string, implementationWord: string, beaconWord: string): Classified {
  const held = addressInWord(implementationWord);
  if (beaconWord !== ZERO_WORD || (implementationWord !== ZERO_WORD && held === undefined)) return { kind: "delegating", identifier: caip10Of(chainId, address) };
  const delegate = cloneDelegate(code);
  if (held !== undefined) return { kind: "erc1967", identifier: evmcodeOf(chainId, code, implementationWord), implementation: held, ...(delegate === undefined ? {} : { delegate }) };
  if (delegate !== undefined) return { kind: "eip1167", identifier: evmcodeOf(chainId, code, implementationWord), implementation: delegate };
  return { kind: "plain", identifier: caip10Of(chainId, address) };
}

/** The first byte of the CBOR metadata the compiler appends, when the code ends in one: the last two bytes measure it and it opens a map. */
function metadataStart(hex: string): number | undefined {
  const lengthAt = hex.length - 4;
  if (lengthAt < 0) return undefined;
  const start = lengthAt - parseInt(hex.slice(lengthAt), 16) * 2;
  return start >= 0 && start < lengthAt && /^[ab][0-9a-f]$/.test(hex.slice(start, start + 2)) ? start : undefined;
}

/** The instructions of code outside the metadata at the end: each opcode with the data of a PUSH, cut short where the code ends. */
function* instructions(code: string): Generator<{ op: number; data: string }> {
  const hex = code.slice(2);
  const end = metadataStart(hex) ?? hex.length;
  for (let at = 0; at < end; at += 2) {
    const op = parseInt(hex.slice(at, at + 2), 16);
    const size = op >= 0x60 && op <= 0x7f ? (op - 0x5f) * 2 : 0;
    yield { op, data: hex.slice(at + 2, Math.min(at + 2 + size, end)) };
    at += size;
  }
}

/**
 * Whether code holds the DELEGATECALL opcode, skipping the data of a PUSH and the metadata at the end. Bytes after the code's last
 * instruction that are read as instructions, such as the creation code of a contract it deploys, can answer true: a hint for a reader,
 * never a verdict.
 */
export function hasDelegatecall(code: string): boolean {
  for (const { op } of instructions(code)) if (op === 0xf4) return true;
  return false;
}

const PUSH20 = 0x73;

/**
 * The 20-byte operands of PUSH20 in code, lower case and once each in the order they first appear, skipping the data of other pushes and
 * the metadata at the end: the addresses the code holds as constants. The zero address and the all-ones 160-bit mask are left out, which
 * no one holds as an address. A hint for a reader, like `hasDelegatecall`: bytes read as instructions that are not can add an operand.
 */
export function pushedAddresses(code: string): string[] {
  const found = new Set<string>();
  for (const { op, data } of instructions(code)) {
    if (op !== PUSH20 || data.length !== 40 || /^0+$/.test(data) || /^f+$/.test(data)) continue;
    found.add(`0x${data}`);
  }
  return [...found];
}

export interface StateFunction {
  selector: string;
  /** The canonical signature, tuples written out: what the selector hashes. */
  signature: string;
  params: string[];
  payable: boolean;
  /** Present when Orivon's reader would skip the function whatever words explained it: why `signature` is not a form it decodes. */
  unreadable?: string;
}

const PARAM = /^[A-Za-z_][A-Za-z0-9_]{0,31}$/;

/** One name for each parameter, as the ABI gives them, with `arg<n>` where it gives none or a name an evaluation would refuse. */
function paramNames(entry: AbiEntry): string[] {
  const used = new Set<string>();
  return (entry.inputs ?? []).map((input, at) => {
    let name = input.name !== undefined && PARAM.test(input.name) ? input.name : `arg${at}`;
    while (used.has(name)) name = `${name.slice(0, 31)}_`;
    used.add(name);
    return name;
  });
}

/** Every function of an ABI that is not a `view` or `pure`: the calls that change state, which a person may be asked to sign. */
export function stateFunctions(abi: readonly AbiEntry[]): StateFunction[] {
  const found: StateFunction[] = [];
  for (const entry of abi) {
    if (entry.type !== "function" || entry.stateMutability === "view" || entry.stateMutability === "pure") continue;
    const signature = abiSignature(entry);
    const parsed = parseSignature(signature);
    found.push({
      selector: selectorOf(signature),
      signature,
      params: paramNames(entry),
      payable: entry.stateMutability === "payable",
      ...(parsed.ok ? {} : { unreadable: parsed.message }),
    });
  }
  return found;
}

export interface ViewFunction {
  selector: string;
  /** The canonical signature, tuples written out: what the selector hashes. */
  signature: string;
  /** The type of each value it returns, as the ABI writes them. */
  outputs: string[];
}

/** Every `view` or `pure` function of an ABI, in the form Orivon's signature grammar reads: the reads a verdict may name. */
export function viewFunctions(abi: readonly AbiEntry[]): ViewFunction[] {
  const found: ViewFunction[] = [];
  for (const entry of abi) {
    if (entry.type !== "function" || (entry.stateMutability !== "view" && entry.stateMutability !== "pure")) continue;
    const signature = abiSignature(entry);
    if (!parseSignature(signature).ok) continue;
    found.push({ selector: selectorOf(signature), signature, outputs: (entry.outputs ?? []).map(abiType) });
  }
  return found;
}
