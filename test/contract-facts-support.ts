import { BEACON_SLOT, IMPLEMENTATION_SLOT, ZERO_WORD } from "../src/name-call-chain.ts";
import type { ChainReader } from "../src/name-call-chain.ts";
import { fetchEtherscan } from "../src/contract-etherscan.ts";
import type { FactsDeps } from "../src/contract-facts.ts";
import { compileSource, compilerLoader, fetchVerified } from "../src/name-call-source.ts";
import type { Compiled, VerifiedSource } from "../src/name-call-source.ts";
import { BUNDLED } from "./name-calls-support.ts";

// A made-up vault, with an implementation, a proxy and a router, compiled here with the compiler that came with the tool. Each service is
// answered from what the test holds, through the same readers the watch uses on the real ones, so the answers are parsed as they would be.

const ITEM = `struct Item {
    address to;
    uint256 amount;
}
`;

const CONTRACTS = `
contract Vault {
    address public immutable owner;
    mapping(address => uint256) public balances;

    constructor(address first) {
        owner = first;
    }

    function deposit() external payable {
        balances[msg.sender] += msg.value;
    }

    function withdraw(uint256 amount) external {
        balances[msg.sender] -= amount;
        payable(msg.sender).transfer(amount);
    }

    function sendMany(Item[] calldata items, uint256 deadline) external {
        require(block.timestamp <= deadline, "late");
        for (uint256 i = 0; i < items.length; i++) {
            balances[items[i].to] += items[i].amount;
        }
    }

    function ownerBalance() external view returns (uint256) {
        return balances[owner];
    }
}

contract Implementation {
    uint256 public number;

    function bump(uint256 by) external {
        number += by;
    }

    function bumpFor(address who, uint256 by) external {
        number += by + (uint160(who) % 2);
    }
}

contract Proxy {
    fallback() external payable {
        assembly {
            calldatacopy(0, 0, calldatasize())
            let target := sload(0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc)
            let result := delegatecall(gas(), target, 0, calldatasize(), 0, 0)
            returndatacopy(0, 0, returndatasize())
            switch result
            case 0 { revert(0, returndatasize()) }
            default { return(0, returndatasize()) }
        }
    }
}

interface IPing {
    function ping() external view returns (uint256);
}

contract Holder {
    address public constant FIXED = 0xDD1DecE58Eb7a5CebF8c1e0834b7eD4096e7ED20;
    address public immutable registry;
    IPing public immutable pinger;
    uint256 public immutable limit;
    address public immutable nobody;

    constructor(address r, IPing p, uint256 l, address n) {
        registry = r;
        pinger = p;
        limit = l;
        nobody = n;
    }

    function poke() external view returns (uint256) {
        return pinger.ping() + limit;
    }

    function registered() external view returns (address) {
        return registry == nobody ? FIXED : registry;
    }
}

contract Router {
    address public target;

    function run(bytes calldata data) external {
        (bool ok, ) = target.delegatecall(data);
        require(ok, "failed");
    }
}
`;

const HEADER = "// SPDX-License-Identifier: MIT\npragma solidity ^0.8.20;\n";

/** The files of the source in two forms: one flattened file, and two files with an import, as a project holds them. */
export const FLAT = `${HEADER}\n${ITEM}${CONTRACTS}`;
export const SPLIT: Record<string, string> = {
  "contracts/Item.sol": `${HEADER}\n${ITEM}`,
  "contracts/Vault.sol": `${HEADER}\nimport "./Item.sol";\n${CONTRACTS}`,
};

export const SETTINGS = { optimizer: { enabled: true, runs: 200 } };

/** The service's record of a contract of the split source. */
export function verifiedOf(contract: string, sources: Record<string, string> = SPLIT, file = "contracts/Vault.sol"): VerifiedSource {
  return {
    match: "exact_match",
    compilerVersion: BUNDLED,
    fullyQualifiedName: `${file}:${contract}`,
    name: contract,
    stdJsonInput: { language: "Solidity", sources: Object.fromEntries(Object.entries(sources).map(([name, content]) => [name, { content }])), settings: SETTINGS },
    url: `https://sourcify.test/server/v2/contract/1/${contract}`,
  };
}

const compiledOnce = new Map<string, Promise<Compiled>>();

export function compiledOf(contract: string): Promise<Compiled> {
  if (!compiledOnce.has(contract)) compiledOnce.set(contract, compileSource(verifiedOf(contract), compilerLoader()));
  return compiledOnce.get(contract) as Promise<Compiled>;
}

/** The code a chain holds for a compiled contract: what the compiler left as zeros where a deployment puts an immutable is filled in. */
export function deployed(compiled: Compiled, immutable = `0x${"7".repeat(40)}`): string {
  const bytes = compiled.runtime.slice(2).split("");
  for (const range of compiled.masked) {
    const value = immutable.slice(2).padStart(range.length * 2, "0");
    for (let at = 0; at < range.length * 2; at += 1) bytes[range.start * 2 + at] = value[at] as string;
  }
  return `0x${bytes.join("")}`;
}

/** The code a chain holds for a contract whose immutables have each their own value, by the name of the variable. A name left out stays zero. */
export function deployedImmutables(compiled: Compiled, values: Record<string, string>): string {
  const names = new Map<string, string>();
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(visit);
    if (typeof node !== "object" || node === null) return;
    const entry = node as { nodeType?: string; id?: number; name?: string; mutability?: string };
    if (entry.nodeType === "VariableDeclaration" && entry.mutability === "immutable") names.set(String(entry.id), entry.name as string);
    Object.values(node).forEach(visit);
  };
  visit(compiled.units);
  const bytes = compiled.runtime.slice(2).split("");
  for (const [id, ranges] of Object.entries(compiled.immutables)) {
    const value = values[names.get(id) ?? ""];
    if (value === undefined) continue;
    for (const range of ranges) {
      const word = value.slice(2).padStart(range.length * 2, "0");
      for (let at = 0; at < range.length * 2; at += 1) bytes[range.start * 2 + at] = word[at] as string;
    }
  }
  return `0x${bytes.join("")}`;
}

/** The code with the metadata at its end changed and nothing else. */
export function otherMetadata(code: string): string {
  const hex = code.slice(2);
  const start = hex.length - 4 - parseInt(hex.slice(-4), 16) * 2;
  return `0x${hex.slice(0, start + 4)}${"ab".repeat((hex.length - 4 - start - 4) / 2)}${hex.slice(-4)}`;
}

/** The code with one byte of the program changed. */
export function otherCode(code: string, at = 12): string {
  const was = code.slice(2 + at * 2, 4 + at * 2);
  return `0x${code.slice(2, 2 + at * 2)}${was === "ff" ? "fe" : "ff"}${code.slice(4 + at * 2)}`;
}

export const wordOf = (address: string): string => `0x${"0".repeat(24)}${address.slice(2)}`;
export const addressOf = (n: number): string => `0x${n.toString(16).padStart(40, "0")}`;
export const KEY = "TESTKEY123456";

export interface Account {
  code: string;
  /** The address the ERC-1967 implementation slot holds. */
  implementation?: string;
  /** The word of that slot itself, for one that holds no address. */
  slot?: string;
  /** The word of the beacon slot. */
  beacon?: string;
}

export type EtherscanRecord = Record<string, unknown>;

export interface Services {
  /** Sourcify's records by address; `down` is an answer of HTTP 500. */
  sourcify?: Record<string, VerifiedSource | "down">;
  /** Etherscan's `result[0]` by address, or a whole answer body. */
  etherscan?: Record<string, EtherscanRecord | { status: string; message: string; result: unknown }>;
}

export interface World {
  deps: FactsDeps;
  /** Every request the services were asked, with the key as the request carried it. */
  asked: string[];
  log: string[];
}

/** The chain and the two services as a test holds them. `key: false` leaves the watch without an Etherscan key. */
export function world(accounts: Record<string, Account>, services: Services = {}, options: { key?: boolean; block?: number } = {}): World {
  const asked: string[] = [];
  const log: string[] = [];
  const chain: ChainReader = {
    pin: async () => ({ number: options.block ?? 4321, hash: `0x${"ab".repeat(32)}`, nodes: 3 }),
    code: async (_chain, address) => accounts[address]?.code ?? "0x",
    storage: async (_chain, address, slot) => {
      const account = accounts[address];
      if (slot === IMPLEMENTATION_SLOT) return account?.slot ?? (account?.implementation === undefined ? ZERO_WORD : wordOf(account.implementation));
      return slot === BEACON_SLOT ? (account?.beacon ?? ZERO_WORD) : ZERO_WORD;
    },
  };
  const addressIn = (url: string): string => (/(0x[0-9a-fA-F]{40})/.exec(url)?.[1] ?? "").toLowerCase();
  return {
    asked,
    log,
    deps: {
      chain,
      compiler: compilerLoader(undefined, (async () => ({ ok: false, status: 500, json: async () => ({ builds: [] }) })) as unknown as typeof fetch),
      log: (line) => log.push(line),
      sourcify: (chainId, address) =>
        fetchVerified("https://sourcify.test/server", chainId, address, async (url) => {
          asked.push(url);
          const held = services.sourcify?.[addressIn(url)];
          if (held === "down") return { status: 500, body: null };
          if (held === undefined) return { status: 404, body: { match: null } };
          return { status: 200, body: { match: held.match, chainId: "1", address, compilation: { compilerVersion: held.compilerVersion, fullyQualifiedName: held.fullyQualifiedName, name: held.name }, stdJsonInput: held.stdJsonInput } };
        }),
      etherscan:
        options.key === false
          ? undefined
          : (chainId, address) =>
              fetchEtherscan("https://etherscan.test/v2/api", KEY, chainId, address, async (url) => {
                asked.push(url);
                const held = services.etherscan?.[addressIn(url)];
                if (held === undefined) return { status: 200, body: { status: "1", message: "OK", result: [{ SourceCode: "", ABI: "Contract source code not verified" }] } };
                return { status: 200, body: "status" in held ? held : { status: "1", message: "OK", result: [held] } };
              }),
    },
  };
}

/** Etherscan's record of a contract of the source, in each of the three forms it writes a `SourceCode` in. */
export function etherscanRecord(form: "flat" | "standard-json" | "files", contract: string): EtherscanRecord {
  const base = { ContractName: contract, CompilerVersion: `v${BUNDLED}`, OptimizationUsed: "1", Runs: "200", EVMVersion: "Default", Library: "", LicenseType: "MIT", Proxy: "0", Implementation: "", ConstructorArguments: "" };
  if (form === "flat") return { ...base, SourceCode: FLAT, ABI: "[]" };
  const sources = Object.fromEntries(Object.entries(SPLIT).map(([name, content]) => [name, { content }]));
  if (form === "files") return { ...base, SourceCode: JSON.stringify(sources), ABI: "[]" };
  return { ...base, SourceCode: `{${JSON.stringify({ language: "Solidity", sources, settings: SETTINGS })}}`, ABI: "[]" };
}
