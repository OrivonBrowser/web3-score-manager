import type { GetJson, VerifiedSource } from "./name-call-source.ts";

// A contract's source as Etherscan holds it (API v2, `getsourcecode`), made into the same `VerifiedSource` Sourcify gives, so the one
// recompile and comparison in `name-call-source.ts` decides whether it is the code on chain. Etherscan's own word about the match, its ABI
// and its proxy fields are never read. The key goes in the request and nowhere else: not in the record, not in an error.

export const ETHERSCAN = "https://api.etherscan.io/v2/api";

interface Entry {
  SourceCode?: unknown;
  ContractName?: unknown;
  CompilerVersion?: unknown;
  OptimizationUsed?: unknown;
  Runs?: unknown;
  EVMVersion?: unknown;
}

type Sources = VerifiedSource["stdJsonInput"];

const isObject = (value: unknown): value is { [key: string]: unknown } => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The compiler input a `SourceCode` field holds: a standard JSON input in a second pair of braces (`{{...}}`), a map of files in one
 * pair of braces, or one flattened file. The last two carry their settings in the record's other fields.
 */
function inputOf(record: Entry, name: string): Sources {
  const text = String(record.SourceCode).trim();
  const settings: { [key: string]: unknown } = { optimizer: { enabled: record.OptimizationUsed === "1", runs: Number(record.Runs) || 0 } };
  const evm = String(record.EVMVersion ?? "").toLowerCase();
  if (/^[a-z]+$/.test(evm) && evm !== "default") settings.evmVersion = evm;
  if (text.startsWith("{{") && text.endsWith("}}")) {
    const parsed: unknown = JSON.parse(text.slice(1, -1));
    if (!isObject(parsed) || !isObject(parsed.sources)) throw new Error("the standard JSON input holds no sources");
    return parsed as Sources;
  }
  if (text.startsWith("{")) {
    const parsed: unknown = JSON.parse(text);
    if (!isObject(parsed)) throw new Error("the source is not a map of files");
    if (isObject(parsed.sources)) return parsed as Sources;
    return { language: "Solidity", sources: parsed, settings };
  }
  return { language: "Solidity", sources: { [`${name}.sol`]: { content: text } }, settings };
}

/** Etherscan's record of the verified source at an address, or undefined when it holds none. Throws when it cannot say. */
export async function fetchEtherscan(base: string, key: string, chainId: number, address: string, get: GetJson): Promise<VerifiedSource | undefined> {
  const shown = `${base}?chainid=${chainId}&module=contract&action=getsourcecode&address=${address}`;
  const { status, body } = await get(`${shown}&apikey=${encodeURIComponent(key)}`);
  if (status !== 200 || !isObject(body)) throw new Error(`Etherscan answered HTTP ${status}`);
  if (body.status !== "1" || !Array.isArray(body.result)) {
    const why = String(body.result).split(key).join("<key>").slice(0, 80);
    throw new Error(`Etherscan refused the request: ${why}`);
  }
  const record = body.result[0] as Entry | undefined;
  if (!isObject(record) || typeof record.SourceCode !== "string" || record.SourceCode.trim() === "") return undefined;
  if (typeof record.ContractName !== "string" || typeof record.CompilerVersion !== "string") return undefined;
  // `v0.8.25+commit.b61c2a91` names a Solidity release as solc-bin does without the `v`; `vyper:0.3.7` stays as it is and the loader finds no such compiler.
  return { match: "etherscan", compilerVersion: record.CompilerVersion.replace(/^v/, ""), fullyQualifiedName: record.ContractName, name: record.ContractName, stdJsonInput: inputOf(record, record.ContractName), url: shown };
}
