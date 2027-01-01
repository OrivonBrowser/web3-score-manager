import { abiProblem, functionsOf } from "./name-call-abi.ts";
import { BEACON_SLOT, ChainError, IMPLEMENTATION_SLOT, ZERO_WORD, addressInWord, keccakHex } from "./name-call-chain.ts";
import type { ChainReader, PinnedBlock } from "./name-call-chain.ts";
import { declarationHash, readEntry } from "./name-call-declaration.ts";
import type { DeclaredContract } from "./name-call-declaration.ts";
import { effectProblems } from "./name-call-shapes.ts";
import type { Peer } from "./name-call-shapes.ts";
import { binds, compileSource } from "./name-call-source.ts";
import type { Compiled, CompilerLoader, VerifiedSource } from "./name-call-source.ts";
import { selectorOf } from "./signature.ts";
import { Analyzer } from "./solidity-effects.ts";

// The watch's reading of a name system's declared contracts. For each entry of a `contracts` list it fetches the verified source,
// recompiles it to the deployed code, and checks every declared function against it. An entry that passes is confirmed and its hash is
// what an operation evaluation lists in `nameCalls`; one that fails is refused, with every reason in fixed words and nothing hand-written.

export type Verdict = "confirmed" | "refused";

export interface Reason {
  code: string;
  detail: string;
  /** The signature of the declared function the reason is about, when it is about one. */
  function?: string;
}

export interface SourceNote {
  address: string;
  contract: string;
  compiler: string;
  match: string;
  binding: "exact" | "metadata-differs";
  url: string;
}

export interface EntryVerdict {
  index: number;
  verdict: Verdict;
  chainId?: number;
  address?: string;
  namespace?: string;
  hash?: string;
  block?: Pick<PinnedBlock, "number" | "hash" | "nodes">;
  /** The source that stands for the contract's functions: the implementation's behind a proxy. */
  source?: SourceNote;
  proxy?: SourceNote;
  functions?: number;
  reasons: Reason[];
}

export interface Deps {
  chain: ChainReader;
  sourcify: (chainId: number, address: string) => Promise<VerifiedSource | undefined>;
  compiler: CompilerLoader;
  log?: (line: string) => void;
}

const short = (hex: string): string => hex.replace(/^(sha256:)?0x?/, "").slice(0, 12);

function peersOf(entries: readonly DeclaredContract[]): Peer[] {
  return entries.map((entry) => ({
    chainId: entry.chainId,
    address: entry.address,
    functions: entry.functions.map((fn) => ({ selector: selectorOf(fn.signature), shape: fn.shape, args: fn.args })),
  }));
}

interface Located {
  source: VerifiedSource;
  compiled: Compiled;
  note: SourceNote;
}

/** The verified source of the code at `address`, recompiled and shown equal to the chain's code, or the reason it is not. */
async function locate(deps: Deps, chainId: number, address: string, onchain: string, reasons: Reason[], which: string): Promise<Located | undefined> {
  let source: VerifiedSource | undefined;
  try {
    source = await deps.sourcify(chainId, address);
  } catch (e) {
    reasons.push({ code: "source-unread", detail: `${which}: ${(e as Error).message}` });
    return undefined;
  }
  if (source === undefined) {
    reasons.push({ code: "source-unavailable", detail: `${which}: no verified source is published for ${address}` });
    return undefined;
  }
  let compiled: Compiled;
  try {
    compiled = await compileSource(source, deps.compiler);
  } catch (e) {
    reasons.push({ code: "compile-failed", detail: `${which}: ${(e as Error).message}` });
    return undefined;
  }
  const binding = binds(compiled, onchain);
  if (!binding.ok) {
    reasons.push({ code: "source-not-matching", detail: `${which}: ${binding.why}` });
    return undefined;
  }
  return { source, compiled, note: { address, contract: source.name, compiler: compiled.compiler, match: source.match, binding: binding.exact ? "exact" : "metadata-differs", url: source.url } };
}

/** The code and the proxy slots against what the entry declares: the same checks the browser makes, at one block. */
async function chainReasons(deps: Deps, entry: DeclaredContract, reasons: Reason[]): Promise<{ code: string; behind?: string } | undefined> {
  const code = await deps.chain.code(entry.chainId, entry.address);
  if (code === "0x") {
    reasons.push({ code: "code-unread", detail: `no code at ${entry.address}` });
    return undefined;
  }
  if (keccakHex(code) !== entry.codeHash) reasons.push({ code: "code-hash", detail: `the code at ${entry.address} hashes to ${keccakHex(code)}, not ${entry.codeHash}` });
  const slot = await deps.chain.storage(entry.chainId, entry.address, IMPLEMENTATION_SLOT);
  const beacon = await deps.chain.storage(entry.chainId, entry.address, BEACON_SLOT);
  if (entry.implementation === undefined) {
    if (slot !== ZERO_WORD || beacon !== ZERO_WORD) reasons.push({ code: "undeclared-proxy", detail: "the contract holds a proxy slot but declares no implementation" });
    return { code };
  }
  if (beacon !== ZERO_WORD) reasons.push({ code: "beacon-slot", detail: "the contract points at a beacon, which is not read" });
  if (addressInWord(slot) !== entry.implementation.address) reasons.push({ code: "implementation-slot", detail: `the implementation slot holds ${slot}, not ${entry.implementation.address}` });
  const behind = await deps.chain.code(entry.chainId, entry.implementation.address);
  if (behind === "0x" || keccakHex(behind) !== entry.implementation.codeHash) reasons.push({ code: "implementation-code-hash", detail: `the code at ${entry.implementation.address} does not hash to ${entry.implementation.codeHash}` });
  return { code, behind };
}

async function evaluateOne(raw: unknown, index: number, peers: readonly Peer[], deps: Deps): Promise<EntryVerdict> {
  const read = readEntry(raw, `contracts[${index}]`);
  if (!read.ok) return { index, verdict: "refused", reasons: [{ code: "declaration-form", detail: read.why }] };
  const entry = read.entry;
  const reasons: Reason[] = [];
  const result: EntryVerdict = { index, verdict: "refused", chainId: entry.chainId, address: entry.address, namespace: entry.namespace, hash: declarationHash(entry), functions: entry.functions.length, reasons };
  try {
    result.block = await deps.chain.pin(entry.chainId);
    const chain = await chainReasons(deps, entry, reasons);
    if (chain === undefined || reasons.length > 0) return result;
    const target = entry.implementation === undefined ? entry.address : entry.implementation.address;
    const found = await locate(deps, entry.chainId, target, entry.implementation === undefined ? chain.code : (chain.behind as string), reasons, entry.implementation === undefined ? "the contract" : "the implementation");
    if (entry.implementation !== undefined) {
      const proxy = await locate(deps, entry.chainId, entry.address, chain.code, reasons, "the proxy");
      if (proxy !== undefined) {
        result.proxy = proxy.note;
        const functions = proxy.compiled.abi.filter((item) => item.type === "function");
        if (functions.length > 0) reasons.push({ code: "proxy-has-functions", detail: `the proxy has functions of its own (${functions.map((item) => item.name).join(", ")}), so a call may not reach the implementation` });
      }
    }
    if (found === undefined) return result;
    result.source = found.note;
    const abi = functionsOf(found.compiled.abi);
    const analyzer = new Analyzer(found.compiled.units, found.compiled.contractId);
    for (const fn of entry.functions) {
      const wrong = abiProblem(fn, abi);
      if (wrong !== undefined) {
        reasons.push({ code: wrong.reason, detail: wrong.detail, function: fn.signature });
        continue;
      }
      for (const problem of effectProblems(fn, analyzer, peers, entry.chainId)) reasons.push({ code: problem.reason, detail: problem.detail, function: fn.signature });
    }
  } catch (e) {
    if (e instanceof ChainError) reasons.push({ code: e.code, detail: e.message });
    else throw e;
  }
  if (reasons.length === 0) result.verdict = "confirmed";
  return result;
}

/** One verdict for each entry of a `contracts` list. An entry the loader would not read is refused with the reason and gets no hash. */
export async function evaluateEntries(entries: readonly unknown[], deps: Deps): Promise<EntryVerdict[]> {
  const readable = entries.flatMap((raw, index) => {
    const read = readEntry(raw, `contracts[${index}]`);
    return read.ok ? [read.entry] : [];
  });
  const peers = peersOf(readable);
  const verdicts: EntryVerdict[] = [];
  for (const [index, raw] of entries.entries()) {
    const verdict = await evaluateOne(raw, index, peers, deps);
    verdicts.push(verdict);
    const where = verdict.address === undefined ? `contracts[${index}]` : `${verdict.address} ${short(verdict.hash ?? "")}`;
    if (verdict.verdict === "confirmed") deps.log?.(`name-calls: ${where} confirmed at block ${verdict.block?.number ?? "?"}`);
    for (const reason of verdict.reasons) deps.log?.(`name-calls: ${where} refused: ${reason.code}${reason.function === undefined ? "" : ` (${reason.function})`}: ${reason.detail}`);
  }
  return verdicts;
}
