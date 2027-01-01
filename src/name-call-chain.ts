import { keccak_256 } from "@noble/hashes/sha3.js";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";

// What a declaration is checked against on the chain: the code at an address and the two ERC-1967 slots, read at one block that several
// independent nodes name the same, and answered the same by every node that answers. A node that lies, or one that is on another fork,
// makes the reads refuse rather than pick a side. Pure apart from the network, which is passed in.

export type ChainFailure = "chain-unsupported" | "chain-unread" | "chain-disagrees";

export class ChainError extends Error {
  readonly code: ChainFailure;
  constructor(code: ChainFailure, message: string) {
    super(message);
    this.code = code;
  }
}

export interface PinnedBlock {
  number: number;
  hash: string;
  /** How many nodes named this block and answered the reads. */
  nodes: number;
}

export interface ChainReader {
  pin(chainId: number): Promise<PinnedBlock>;
  /** The code at `address` at the pinned block, `0x` and lower-case hex; `0x` for no code. */
  code(chainId: number, address: string): Promise<string>;
  /** A 32-byte storage word at the pinned block, `0x` and 64 lower-case hex. */
  storage(chainId: number, address: string, slot: string): Promise<string>;
}

/** Posts one JSON-RPC request and returns the parsed answer. */
export type Post = (url: string, body: unknown) => Promise<unknown>;

export const IMPLEMENTATION_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
export const BEACON_SLOT = "0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50";
export const ZERO_WORD = `0x${"0".repeat(64)}`;

/** The nodes asked for each chain; a chain with none is not read. Public nodes, none trusted alone. */
export const DEFAULT_NODES: Readonly<Record<number, readonly string[]>> = {
  1: ["https://ethereum-rpc.publicnode.com", "https://rpc.flashbots.net", "https://eth.blockrazor.xyz", "https://ethereum-public.nodies.app", "https://rpc.mevblocker.io"],
};

const MIN_NODES = 2;
const hexNumber = (n: number): string => `0x${n.toString(16)}`;

export const keccakHex = (hex: string): string => `0x${bytesToHex(keccak_256(hexToBytes(hex.replace(/^0x/, ""))))}`;

interface Answer {
  node: string;
  value: unknown;
}

/** The address a storage word holds, or undefined when it is zero or holds anything but an address. */
export function addressInWord(word: string): string | undefined {
  if (!/^0x[0-9a-f]{64}$/.test(word) || word === ZERO_WORD) return undefined;
  return /^0x0{24}[0-9a-f]{40}$/.test(word) ? `0x${word.slice(26)}` : undefined;
}

/** What the reads share: one question asked of every node of a chain, and an answer that every node gave alike. */
function askers(nodes: Readonly<Record<number, readonly string[]>>, post: Post): {
  ask: (chainId: number, method: string, params: unknown[]) => Promise<Answer[]>;
  agreed: (chainId: number, method: string, params: unknown[], at: { number: number }) => Promise<string>;
} {
  async function ask(chainId: number, method: string, params: unknown[]): Promise<Answer[]> {
    const urls = nodes[chainId];
    if (urls === undefined || urls.length === 0) throw new ChainError("chain-unsupported", `no node is configured for chain ${chainId}`);
    const settled = await Promise.allSettled(
      urls.map(async (url): Promise<Answer> => {
        const reply = (await post(url, { jsonrpc: "2.0", id: 1, method, params })) as { result?: unknown; error?: unknown };
        if (reply === null || typeof reply !== "object" || reply.error !== undefined || reply.result === undefined) throw new Error("no result");
        return { node: url, value: reply.result };
      }),
    );
    return settled.flatMap((one) => (one.status === "fulfilled" ? [one.value] : []));
  }

  async function agreed(chainId: number, method: string, params: unknown[], at: { number: number }): Promise<string> {
    const answers = await ask(chainId, method, [...params, hexNumber(at.number)]);
    const values = answers.map((answer) => (typeof answer.value === "string" ? answer.value.toLowerCase() : ""));
    if (answers.length < MIN_NODES || values.some((value) => !/^0x[0-9a-f]*$/.test(value))) throw new ChainError("chain-unread", `fewer than ${MIN_NODES} nodes answered ${method} at block ${at.number}`);
    if (new Set(values).size !== 1) throw new ChainError("chain-disagrees", `the nodes answer ${method} differently at block ${at.number}`);
    return values[0] as string;
  }

  return { ask, agreed };
}

export function rpcReader(nodes: Readonly<Record<number, readonly string[]>>, post: Post): ChainReader {
  const pins = new Map<number, Promise<PinnedBlock>>();
  const { ask, agreed } = askers(nodes, post);

  async function pin(chainId: number): Promise<PinnedBlock> {
    const finalized = await ask(chainId, "eth_getBlockByNumber", ["finalized", false]);
    const numbers = finalized.flatMap((answer) => {
      const n = Number((answer.value as { number?: string } | null)?.number);
      return Number.isSafeInteger(n) ? [n] : [];
    });
    if (numbers.length < MIN_NODES) throw new ChainError("chain-unread", `fewer than ${MIN_NODES} nodes named a finalized block of chain ${chainId}`);
    const number = Math.min(...numbers);
    const blocks = await ask(chainId, "eth_getBlockByNumber", [hexNumber(number), false]);
    const hashes = blocks.map((answer) => String((answer.value as { hash?: string } | null)?.hash ?? ""));
    if (hashes.length < MIN_NODES || hashes.some((hash) => !/^0x[0-9a-f]{64}$/.test(hash))) throw new ChainError("chain-unread", `fewer than ${MIN_NODES} nodes returned block ${number} of chain ${chainId}`);
    if (new Set(hashes).size !== 1) throw new ChainError("chain-disagrees", `the nodes name different blocks for number ${number} of chain ${chainId}`);
    return { number, hash: hashes[0] as string, nodes: hashes.length };
  }

  const pinned = (chainId: number): Promise<PinnedBlock> => {
    let found = pins.get(chainId);
    if (found === undefined) {
      found = pin(chainId);
      pins.set(chainId, found);
    }
    return found;
  };

  return {
    pin: pinned,
    async code(chainId, address) {
      return agreed(chainId, "eth_getCode", [address], await pinned(chainId));
    },
    async storage(chainId, address, slot) {
      const word = await agreed(chainId, "eth_getStorageAt", [address, slot], await pinned(chainId));
      return `0x${word.slice(2).padStart(64, "0")}`;
    },
  };
}

/** The result of `eth_call` to `to` with `data` at one block, `0x` and lower-case hex, which at least two nodes must give alike. */
export type CallReader = (chainId: number, to: string, data: string, block: number) => Promise<string>;

export function rpcCaller(nodes: Readonly<Record<number, readonly string[]>>, post: Post): CallReader {
  const { agreed } = askers(nodes, post);
  return (chainId, to, data, block) => agreed(chainId, "eth_call", [{ to, data }], { number: block });
}

/** A `Post` over `fetch`, with a deadline. */
export const fetchPost = (timeoutMs = 20_000): Post => async (url, body) => {
  const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
};
