import { readFileSync } from "node:fs";
import { DEFAULT_NODES, fetchPost, rpcReader } from "./name-call-chain.ts";
import { contractsOf } from "./name-call-declaration.ts";
import { evaluateEntries } from "./name-call-evaluate.ts";
import type { Deps, EntryVerdict } from "./name-call-evaluate.ts";
import { writeEvaluations } from "./name-call-evaluation.ts";
import type { WrittenEvaluation } from "./name-call-evaluation.ts";
import { SOURCIFY, compilerLoader, fetchJsonGet, fetchVerified } from "./name-call-source.ts";
import { UserError } from "./types.ts";
import { realDate } from "./validate.ts";

export interface NameCallsOptions {
  manifest: string;
  integration?: string;
  dir: string;
  write: boolean;
  date: string;
  /** Ethereum nodes for chain 1, in place of the defaults. */
  rpc?: readonly string[];
  sourcify?: string;
  cacheDir?: string;
  log: (line: string) => void;
}

export interface IntegrationReport {
  integration: string;
  entries: EntryVerdict[];
}

export interface NameCallsReport {
  manifest: string;
  integrations: IntegrationReport[];
  written: WrittenEvaluation[];
}

/** The default network of the watch: public nodes that must agree, Sourcify for the source, solc-bin for compilers. */
export function networkDeps(options: Pick<NameCallsOptions, "rpc" | "sourcify" | "cacheDir" | "log">): Deps {
  const nodes = options.rpc === undefined || options.rpc.length === 0 ? DEFAULT_NODES : { ...DEFAULT_NODES, 1: options.rpc };
  const base = options.sourcify ?? SOURCIFY;
  return {
    chain: rpcReader(nodes, fetchPost()),
    sourcify: (chainId, address) => fetchVerified(base, chainId, address, fetchJsonGet),
    compiler: compilerLoader(options.cacheDir),
    log: options.log,
  };
}

/** The declared contracts of a manifest's name-resolution integrations (the one `integration` names, when given), each entry read and given its verdict. */
export async function evaluateManifest(manifest: unknown, integration: string | undefined, deps: Deps): Promise<IntegrationReport[]> {
  const reports: IntegrationReport[] = [];
  for (const one of contractsOf(manifest, integration)) reports.push({ integration: one.integration, entries: await evaluateEntries(one.contracts, deps) });
  return reports;
}

/** Evaluates the declared contracts of a manifest's name-resolution integrations, and with `write` lists each confirmed hash in its operation evaluation. */
export async function runNameCalls(options: NameCallsOptions, deps: Deps = networkDeps(options)): Promise<NameCallsReport> {
  if (!realDate(options.date)) throw new UserError("--date must be a real date, YYYY-MM-DD");
  let manifest: unknown;
  try {
    manifest = JSON.parse(readFileSync(options.manifest, "utf8"));
  } catch (e) {
    throw new UserError(`${options.manifest} could not be read as JSON: ${(e as Error).message}`);
  }
  const integrations = await evaluateManifest(manifest, options.integration, deps);
  if (integrations.length === 0) throw new UserError(`${options.manifest} declares no name-resolution integration with contracts${options.integration === undefined ? "" : ` named ${options.integration}`}`);
  const written = options.write ? writeEvaluations(options.dir, integrations.flatMap((item) => item.entries), options.date) : [];
  return { manifest: options.manifest, integrations, written };
}
