import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import solc from "solc";
import type { AbiEntry } from "./name-call-abi.ts";
import type { Node } from "./solidity-effects.ts";

// A contract's verified source, and whether it is the code that runs. Sourcify holds the source; this recompiles it with the compiler
// the verification used and compares the result with the code the chain returns, so a source is trusted only for the code it
// reproduces, not for what a verification service says about it. The recompile also gives the syntax tree the effects are read from.

export interface VerifiedSource {
  /** `exact_match` or `match`: how the service says the source matches. Informative only: the recompile decides. */
  match: string;
  compilerVersion: string;
  /** `path:Name` of the contract that is deployed, or `Name` alone when the service does not say in which file. */
  fullyQualifiedName: string;
  name: string;
  stdJsonInput: { language?: string; sources: Record<string, unknown>; settings?: Record<string, unknown> };
  url: string;
}

export type GetJson = (url: string) => Promise<{ status: number; body: unknown }>;

export const SOURCIFY = "https://sourcify.dev/server";

/** Sourcify's record of the verified source at an address, or undefined when it holds none. */
export async function fetchVerified(base: string, chainId: number, address: string, get: GetJson): Promise<VerifiedSource | undefined> {
  const url = `${base}/v2/contract/${chainId}/${address}`;
  const { status, body } = await get(`${url}?fields=compilation,stdJsonInput`);
  if (status === 404) return undefined;
  if (status !== 200 || typeof body !== "object" || body === null) throw new Error(`the source service answered HTTP ${status}`);
  const record = body as { match?: unknown; compilation?: { compilerVersion?: unknown; fullyQualifiedName?: unknown; name?: unknown }; stdJsonInput?: unknown };
  const { compilation, stdJsonInput } = record;
  if (typeof record.match !== "string" || compilation === undefined || typeof stdJsonInput !== "object" || stdJsonInput === null) return undefined;
  if (typeof compilation.compilerVersion !== "string" || typeof compilation.fullyQualifiedName !== "string" || typeof compilation.name !== "string") return undefined;
  const input = stdJsonInput as VerifiedSource["stdJsonInput"];
  if (typeof input.sources !== "object" || input.sources === null || (input.language !== undefined && input.language !== "Solidity")) return undefined;
  return { match: record.match, compilerVersion: compilation.compilerVersion, fullyQualifiedName: compilation.fullyQualifiedName, name: compilation.name, stdJsonInput: input, url };
}

export const fetchJsonGet: GetJson = async (url) => {
  const response = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(60_000) });
  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  return { status: response.status, body };
};

export interface Compiler {
  version(): string;
  compile(input: string): string;
}

/** The compiler of a version (`0.8.18+commit.87f61d96`). */
export type CompilerLoader = (version: string) => Promise<Compiler>;

const SOLC_BIN = "https://binaries.soliditylang.org/bin";

/** The compiler that came with this tool for its own version, and the release compilers from solc-bin for the others, each checked against its published SHA-256. */
export function compilerLoader(cacheDir = path.join(tmpdir(), "attila-solc"), fetchImpl: typeof fetch = fetch): CompilerLoader {
  const loaded = new Map<string, Compiler>();
  return async (version) => {
    const held = loaded.get(version);
    if (held !== undefined) return held;
    let compiler: Compiler;
    if (solc.version().startsWith(`${version}.`) || solc.version() === version) compiler = solc;
    else {
      const list = (await (await fetchImpl(`${SOLC_BIN}/list.json`, { signal: AbortSignal.timeout(60_000) })).json()) as { builds?: { path: string; longVersion: string; sha256: string }[] };
      const build = list.builds?.find((candidate) => candidate.longVersion === version);
      if (build === undefined || !/^soljson-v[0-9A-Za-z.+-]+\.js$/.test(build.path)) throw new Error(`no compiler ${version} is published`);
      const file = path.join(cacheDir, build.path);
      const digest = (bytes: Uint8Array): string => `0x${createHash("sha256").update(bytes).digest("hex")}`;
      if (!existsSync(file) || digest(readFileSync(file)) !== build.sha256) {
        const response = await fetchImpl(`${SOLC_BIN}/${build.path}`, { signal: AbortSignal.timeout(300_000) });
        if (!response.ok) throw new Error(`the compiler ${version} could not be fetched (HTTP ${response.status})`);
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (digest(bytes) !== build.sha256) throw new Error(`the compiler ${version} does not match its published SHA-256`);
        mkdirSync(cacheDir, { recursive: true });
        writeFileSync(file, bytes);
      }
      compiler = solc.setupMethods(createRequire(import.meta.url)(file));
    }
    loaded.set(version, compiler);
    return compiler;
  };
}

export interface Compiled {
  abi: AbiEntry[];
  /** The runtime code the source compiles to, as `0x` and hex, with the places a deployment fills in left as zeros. */
  runtime: string;
  /** Byte ranges of the runtime code that hold an immutable or a linked library address. */
  masked: { start: number; length: number }[];
  /** The runtime code's ranges for each immutable, by the id of its declaration in the syntax tree. */
  immutables: Record<string, { start: number; length: number }[]>;
  units: Node[];
  /** The `id` of the deployed contract in the syntax tree. */
  contractId: number;
  /** `solc` and its version, as the compiler named itself. */
  compiler: string;
}

interface SolcOutput {
  errors?: { severity: string; formattedMessage?: string }[];
  sources?: Record<string, { ast?: Node }>;
  contracts?: Record<string, Record<string, { abi: AbiEntry[]; evm: { deployedBytecode: { object: string; immutableReferences?: Record<string, { start: number; length: number }[]>; linkReferences?: Record<string, Record<string, { start: number; length: number }[]>> } } }>>;
}

const SELECTION = {
  "*": { "*": ["abi", "evm.deployedBytecode.object", "evm.deployedBytecode.immutableReferences", "evm.deployedBytecode.linkReferences"], "": ["ast"] },
};

/** Recompiles a verified source with its own compiler and returns what the checks read. */
export async function compileSource(source: VerifiedSource, load: CompilerLoader): Promise<Compiled> {
  const compiler = await load(source.compilerVersion);
  const input = { ...source.stdJsonInput, language: "Solidity", settings: { ...(source.stdJsonInput.settings ?? {}), outputSelection: SELECTION } };
  const output = JSON.parse(compiler.compile(JSON.stringify(input))) as SolcOutput;
  const failed = (output.errors ?? []).find((error) => error.severity === "error");
  if (failed !== undefined) throw new Error(`the source does not compile: ${(failed.formattedMessage ?? "").split("\n")[0] ?? ""}`);
  const at = source.fullyQualifiedName.lastIndexOf(":");
  const name = source.fullyQualifiedName.slice(at + 1);
  let file = source.fullyQualifiedName.slice(0, at);
  // A service that names the contract and not its file (Etherscan) is found by name: the one file of the compile that declares it.
  if (at < 0) {
    const declaring = Object.entries(output.sources ?? {}).filter(([, entry]) => (entry.ast?.nodes as Node[] | undefined)?.some((node) => node.nodeType === "ContractDefinition" && node.name === name));
    if (declaring.length !== 1) throw new Error(`the contract ${name} is declared in ${declaring.length} files of the source`);
    file = (declaring[0] as [string, unknown])[0];
  }
  const built = output.contracts?.[file]?.[name];
  const unit = output.sources?.[file]?.ast;
  const contract = (unit?.nodes as Node[] | undefined)?.find((node) => node.nodeType === "ContractDefinition" && node.name === name);
  if (built === undefined || unit === undefined || contract === undefined) throw new Error(`the compile has no contract ${name} in ${file}`);
  const deployed = built.evm.deployedBytecode;
  const masked = [
    ...Object.values(deployed.immutableReferences ?? {}).flat(),
    ...Object.values(deployed.linkReferences ?? {}).flatMap((libraries) => Object.values(libraries).flat()),
  ];
  const units = Object.values(output.sources ?? {}).flatMap((entry) => (entry.ast === undefined ? [] : [entry.ast]));
  return { abi: built.abi, runtime: `0x${deployed.object}`, masked, immutables: deployed.immutableReferences ?? {}, units, contractId: contract.id, compiler: compiler.version() };
}

export type Binding = { ok: true; exact: boolean } | { ok: false; why: string };

/**
 * Whether the code at an address is what the source compiles to: equal byte for byte, but for the ranges the compiler itself reports as
 * filled in at deployment (immutables, linked libraries) and for the CBOR metadata, which names the source and not what runs. The metadata
 * is the span the last two bytes measure; both codes must end in the same two bytes and the span must start with a CBOR map (`a0` to
 * `bf`), or nothing is tolerated. A difference anywhere else, the length bytes included, is a different program.
 */
export function binds(compiled: Pick<Compiled, "runtime" | "masked">, onchain: string): Binding {
  const want = compiled.runtime.slice(2);
  const have = onchain.slice(2);
  if (want.length !== have.length) return { ok: false, why: `the source compiles to ${want.length / 2} bytes and the chain holds ${have.length / 2}` };
  const lengthAt = want.length - 4;
  const cbor = lengthAt >= 0 ? parseInt(want.slice(lengthAt), 16) * 2 : Number.NaN;
  const start = lengthAt - cbor;
  const isMap = (code: string): boolean => /^[ab][0-9a-f]$/.test(code.slice(start, start + 2));
  const tolerated = Number.isFinite(cbor) && cbor > 0 && start >= 0 && want.slice(lengthAt) === have.slice(lengthAt) && isMap(want) && isMap(have);
  const hole = new Uint8Array(want.length / 2);
  for (const range of compiled.masked) hole.fill(1, range.start, range.start + range.length);
  let exact = true;
  for (let at = 0; at < want.length; at += 2) {
    if (want.slice(at, at + 2) === have.slice(at, at + 2) || hole[at / 2] === 1) continue;
    if (tolerated && at >= start && at < lengthAt) {
      exact = false;
      continue;
    }
    return { ok: false, why: `the compiled code differs from the chain's at byte ${at / 2}` };
  }
  return { ok: true, exact };
}
