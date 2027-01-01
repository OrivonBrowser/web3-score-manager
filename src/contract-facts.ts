import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ETHERSCAN, fetchEtherscan } from "./contract-etherscan.ts";
import { caip10Of, classify, hasDelegatecall, pushedAddresses, stateFunctions, viewFunctions } from "./contract-code.ts";
import type { CodeKind, StateFunction, ViewFunction } from "./contract-code.ts";
import { DEFAULT_NODES, ChainError, IMPLEMENTATION_SLOT, BEACON_SLOT, fetchPost, keccakHex, rpcReader } from "./name-call-chain.ts";
import type { ChainReader } from "./name-call-chain.ts";
import type { Deps } from "./name-call-evaluate.ts";
import { networkDeps } from "./name-call-run.ts";
import type { NameCallsOptions } from "./name-call-run.ts";
import { binds, compileSource, fetchJsonGet } from "./name-call-source.ts";
import type { Compiled, VerifiedSource } from "./name-call-source.ts";
import type { Node } from "./solidity-effects.ts";
import { UserError } from "./types.ts";

// The deterministic half of judging a contract (provider/README.md section How Attila judges a contract): what runs at an address, read at
// one block from nodes that must agree, and whether its source is the code that runs, recompiled here and compared with the chain's. The
// result is one `facts.json` and the sources it names. Nothing in it is judged, and nothing in it comes from a service's own claims:
// the kind, the identifier, the functions and the match are computed from the chain and the recompile.

export type FactsFailure =
  | "chain-unsupported" | "rpc-unread" | "rpc-disagree" | "no-code" | "delegating"
  | "no-source" | "source-unread" | "etherscan-no-key" | "compile-failed" | "code-mismatch";

/** Reasons that say the chain could not be read, so no verdict follows from them: the contract is read again later. */
export const UNREAD_REASONS: readonly FactsFailure[] = ["chain-unsupported", "rpc-unread", "rpc-disagree", "source-unread"];

export interface SourceFacts {
  service: "sourcify" | "etherscan";
  /** `exact` when the metadata at the end of the code matched too, `partial` when only the code before it did. */
  match: "exact" | "partial";
  /** Absolute path of the folder holding the source files, as the service names them. */
  dir: string;
  compiler: string;
  contractName: string;
}

/** What is known of a contract that could not be read or whose source is not the code. `null` is a value never reached or not applicable. */
export interface UnverifiedFacts {
  id: string;
  chain: number;
  block: number | null;
  codeHash: string | null;
  kind: CodeKind | null;
  identifier: string | null;
  implementation?: string;
  delegate?: string;
  verified: false;
  reason: FactsFailure;
}

/** More than this and the facts list the first: a contract holding that many addresses is not one a verdict can name them all for. */
export const MAX_ADDRESSES = 128;
export const MAX_VIEWS = 256;

/** An address the judged code holds: a PUSH20 constant in its code, or the value of an immutable declared as an address. */
export interface HeldAddress {
  address: string;
  from: "constant" | "immutable";
}

export interface VerifiedFacts {
  id: string;
  chain: number;
  block: number;
  codeHash: string;
  kind: CodeKind;
  identifier: string;
  implementation?: string;
  /** For an ERC-1967 proxy that is a minimal proxy, the address it delegates to: `proxySource` is then the delegate's. */
  delegate?: string;
  verified: true;
  /** The source of the code that runs: the implementation's behind a proxy. */
  source: SourceFacts;
  /** For an ERC-1967 proxy, the proxy's own verification: the delegate's, for a minimal proxy. */
  proxySource?: ({ verified: true } & SourceFacts) | { verified: false; reason: FactsFailure };
  /** The state-changing functions of `source`'s ABI. */
  functions: StateFunction[];
  /** The addresses the code that runs holds, each once: the contracts it may rely on, for a verdict to name. */
  addresses: HeldAddress[];
  /** The view functions of `source`'s ABI (a proxy's implementation's): the reads a proof may name to show nobody holds a power, and the ones the watch reads to show the judge the state. */
  views: ViewFunction[];
  /** The compiled code holds a DELEGATECALL: a hint for the reader, not a verdict. */
  delegatecall: boolean;
}

export type ContractFacts = VerifiedFacts | UnverifiedFacts;

export interface FactsDeps extends Deps {
  /** Etherscan's record of a source; absent when the watch holds no key. */
  etherscan?: (chainId: number, address: string) => Promise<VerifiedSource | undefined>;
}

export interface FactsOptions extends Pick<NameCallsOptions, "sourcify" | "cacheDir" | "log"> {
  /** Nodes for the contract's chain, in place of the defaults. */
  rpc?: readonly string[];
  etherscan?: string;
  /** Etherscan's API key; without one the source comes from Sourcify alone. */
  etherscanKey?: string;
}

/** The default network of the watch for one chain: nodes that must agree, Sourcify, then Etherscan when a key is held, solc-bin for compilers. */
export function networkFactsDeps(chainId: number, options: FactsOptions): FactsDeps {
  const nodes = options.rpc === undefined || options.rpc.length === 0 ? DEFAULT_NODES : { ...DEFAULT_NODES, [chainId]: options.rpc };
  const base = networkDeps(options);
  const { etherscanKey: key } = options;
  return {
    ...base,
    chain: rpcReader(nodes, fetchPost()),
    etherscan: key === undefined || key === "" ? undefined : (chain, address) => fetchEtherscan(options.etherscan ?? ETHERSCAN, key, chain, address, fetchJsonGet),
  };
}

const CAIP10 = /^caip10:eip155:([1-9][0-9]{0,15}):(0x[0-9a-fA-F]{40})$/;

/** The contract an identifier names, in the one spelling it is filed under. */
export function contractIdOf(id: string): { id: string; chain: number; address: string } {
  const parsed = CAIP10.exec(id);
  if (parsed === null || !Number.isSafeInteger(Number(parsed[1]))) throw new UserError("a contract is named caip10:eip155:<chain id>:0x<40 hex digits>");
  const chain = Number(parsed[1]);
  const address = (parsed[2] as string).toLowerCase();
  return { id: caip10Of(chain, address), chain, address };
}

export const SOURCE_DIR = "source";
export const PROXY_SOURCE_DIR = "proxy-source";

interface Found {
  service: "sourcify" | "etherscan";
  source: VerifiedSource;
  compiled: Compiled;
  exact: boolean;
}

/** The source of the code at `address`, recompiled and shown equal to `onchain`, or the fixed reason it is not. */
async function verifyAt(deps: FactsDeps, chainId: number, address: string, onchain: string): Promise<Found | { reason: FactsFailure }> {
  let service: Found["service"] = "sourcify";
  let source: VerifiedSource | undefined;
  let unread = false;
  try {
    source = await deps.sourcify(chainId, address);
  } catch (e) {
    unread = true;
    deps.log?.(`contract-facts: ${address}: Sourcify: ${(e as Error).message}`);
  }
  if (source === undefined) {
    if (deps.etherscan === undefined) return { reason: unread ? "source-unread" : "etherscan-no-key" };
    try {
      source = await deps.etherscan(chainId, address);
      service = "etherscan";
    } catch (e) {
      deps.log?.(`contract-facts: ${address}: Etherscan: ${(e as Error).message}`);
      return { reason: "source-unread" };
    }
    if (source === undefined) return { reason: unread ? "source-unread" : "no-source" };
  }
  let compiled: Compiled;
  try {
    compiled = await compileSource(source, deps.compiler);
  } catch (e) {
    deps.log?.(`contract-facts: ${address}: ${(e as Error).message}`);
    return { reason: "compile-failed" };
  }
  const binding = binds(compiled, onchain);
  if (!binding.ok) {
    deps.log?.(`contract-facts: ${address}: ${binding.why}`);
    return { reason: "code-mismatch" };
  }
  return { service, source, compiled, exact: binding.exact };
}

/** A path a service's source file name can be written at below `dir`: its folders, minus any scheme, drive, root and `..`, so it never leaves `dir`. */
function placeOf(file: string, taken: Set<string>): string {
  const parts = file.replace(/^[A-Za-z][A-Za-z0-9+.-]*:[\\/]*/, "").split(/[\\/]+/).filter((part) => part !== "" && part !== "." && part !== "..");
  let place = parts.length === 0 ? "source.sol" : parts.join("/");
  for (let n = 2; taken.has(place); n += 1) place = `${parts.join("/") || "source.sol"}.${n}`;
  taken.add(place);
  return place;
}

/** Writes a verified source's files below `dir` and describes it. */
function writeSource(found: Found, dir: string): SourceFacts {
  const taken = new Set<string>();
  for (const [file, entry] of Object.entries(found.source.stdJsonInput.sources)) {
    const content = (entry as { content?: unknown } | null)?.content;
    if (typeof content !== "string") continue;
    const target = path.join(dir, placeOf(file, taken));
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
  return { service: found.service, match: found.exact ? "exact" : "partial", dir: path.resolve(dir), compiler: found.source.compilerVersion, contractName: found.source.name };
}

/**
 * The facts of the contract `id` (`caip10:eip155:<chain>:0x<address>`) at one finalized block, with its source files written below
 * `outDir` and `facts.json` beside them. A contract the chain cannot be read for, that has no code, runs an address nothing pins, or has
 * no source that reproduces its code, gets `verified: false` and a fixed reason; the judge then reads nothing of it.
 */
export async function contractFacts(id: string, deps: FactsDeps, outDir: string): Promise<ContractFacts> {
  const { address, ...base } = contractIdOf(id);
  mkdirSync(outDir, { recursive: true });
  for (const folder of [SOURCE_DIR, PROXY_SOURCE_DIR]) rmSync(path.join(outDir, folder), { recursive: true, force: true });
  const facts = await read(base, address, deps, outDir);
  writeFileSync(path.join(outDir, "facts.json"), `${JSON.stringify(facts, null, 2)}\n`);
  deps.log?.(`contract-facts: ${base.id}: ${facts.verified ? `verified, ${facts.kind}, ${facts.functions.length} state-changing functions` : `not verified: ${facts.reason}`}`);
  return facts;
}

/** The ids, in the syntax tree, of the immutables declared as an address or as a contract. */
function addressImmutables(units: readonly Node[]): Set<string> {
  const ids = new Set<string>();
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(visit);
    if (typeof node !== "object" || node === null) return;
    const entry = node as Node;
    if (entry.nodeType === "VariableDeclaration" && entry.mutability === "immutable" && /^t_(address|contract)/.test(String(entry.typeDescriptions?.typeIdentifier))) ids.add(String(entry.id));
    for (const child of Object.values(entry)) visit(child);
  };
  visit(units);
  return ids;
}

/** The addresses in the code that runs: its PUSH20 constants, then the values the deployment put in the immutables that are addresses. */
function heldAddresses(compiled: Compiled, onchain: string): HeldAddress[] {
  const found = new Map<string, HeldAddress["from"]>();
  for (const address of pushedAddresses(onchain)) found.set(address, "constant");
  const addresses = addressImmutables(compiled.units);
  for (const [id, ranges] of Object.entries(compiled.immutables)) {
    if (!addresses.has(id)) continue;
    for (const { start, length } of ranges) {
      const value = /^0{24}([0-9a-f]{40})$/.exec(onchain.slice(2 + start * 2, 2 + (start + length) * 2))?.[1];
      if (value !== undefined && !/^0+$/.test(value) && !found.has(`0x${value}`)) found.set(`0x${value}`, "immutable");
    }
  }
  return [...found].slice(0, MAX_ADDRESSES).map(([address, from]) => ({ address, from }));
}

const FAILURES: Readonly<Record<string, FactsFailure>> = { "chain-unsupported": "chain-unsupported", "chain-unread": "rpc-unread", "chain-disagrees": "rpc-disagree" };

async function read(base: { id: string; chain: number }, address: string, deps: FactsDeps, outDir: string): Promise<ContractFacts> {
  const seen: Pick<UnverifiedFacts, "block" | "codeHash" | "kind" | "identifier" | "implementation" | "delegate"> = { block: null, codeHash: null, kind: null, identifier: null };
  const failed = (reason: FactsFailure): UnverifiedFacts => ({
    ...base,
    block: seen.block,
    codeHash: seen.codeHash,
    kind: seen.kind,
    identifier: seen.identifier,
    ...(seen.implementation === undefined ? {} : { implementation: seen.implementation }),
    ...(seen.delegate === undefined ? {} : { delegate: seen.delegate }),
    verified: false,
    reason,
  });
  try {
    const chain: ChainReader = deps.chain;
    seen.block = (await chain.pin(base.chain)).number;
    const code = await chain.code(base.chain, address);
    seen.codeHash = keccakHex(code);
    if (code === "0x") return failed("no-code");
    const kind = classify(base.chain, address, code, await chain.storage(base.chain, address, IMPLEMENTATION_SLOT), await chain.storage(base.chain, address, BEACON_SLOT));
    seen.kind = kind.kind;
    seen.identifier = kind.identifier;
    if (kind.implementation !== undefined) seen.implementation = kind.implementation;
    if (kind.delegate !== undefined) seen.delegate = kind.delegate;
    if (kind.kind === "delegating") return failed("delegating");
    const runs = kind.implementation ?? address;
    const runsCode = kind.implementation === undefined ? code : await chain.code(base.chain, kind.implementation);
    if (runsCode === "0x") return failed("no-code");
    const found = await verifyAt(deps, base.chain, runs, runsCode);
    if ("reason" in found) return failed(found.reason);
    const verified: VerifiedFacts = {
      ...base,
      block: seen.block,
      codeHash: seen.codeHash,
      kind: kind.kind,
      identifier: kind.identifier,
      ...(kind.implementation === undefined ? {} : { implementation: kind.implementation }),
      ...(kind.delegate === undefined ? {} : { delegate: kind.delegate }),
      verified: true,
      source: writeSource(found, path.join(outDir, SOURCE_DIR)),
      functions: stateFunctions(found.compiled.abi),
      addresses: heldAddresses(found.compiled, runsCode),
      views: viewFunctions(found.compiled.abi).slice(0, MAX_VIEWS),
      delegatecall: hasDelegatecall(found.compiled.runtime),
    };
    if (kind.kind === "erc1967") {
      // The code that forwards to the implementation: the contract's own, or the delegate's when the contract is a minimal proxy.
      const forwarder = kind.delegate ?? address;
      const forwarderCode = kind.delegate === undefined ? code : await chain.code(base.chain, kind.delegate);
      const own = forwarderCode === "0x" ? { reason: "no-code" as const } : await verifyAt(deps, base.chain, forwarder, forwarderCode);
      verified.proxySource = "reason" in own ? { verified: false, reason: own.reason } : { verified: true, ...writeSource(own, path.join(outDir, PROXY_SOURCE_DIR)) };
    }
    return verified;
  } catch (e) {
    if (e instanceof ChainError) return failed(FAILURES[e.code] ?? "rpc-unread");
    throw e;
  }
}
