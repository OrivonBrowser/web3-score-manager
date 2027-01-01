import { readFileSync } from "node:fs";
import type { ContractFacts, FactsFunction, VerifiedFacts } from "../contract-input.ts";
import { selectorOf } from "../../src/signature.ts";

const read = (name: string): unknown => JSON.parse(readFileSync(new URL(`./fixtures/contract/${name}`, import.meta.url), "utf8"));

/** The facts of OrivonStore as AFN-A writes them, made from the store's real build (13 state-changing functions). */
export function storeFacts(extra: Record<string, unknown> = {}): VerifiedFacts {
  return { ...(read("store-facts.json") as VerifiedFacts), ...extra } as VerifiedFacts;
}

/** A hand-made valid answer for the store: test data, never an evaluation. */
export function storeVerdict(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { ...(read("store-verdict.json") as Record<string, unknown>), ...extra };
}

/** A facts function whose selector is its signature's hash. */
export function fact(signature: string, params: string[], payable = false): FactsFunction {
  return { selector: selectorOf(signature), signature, params, payable };
}

/** Facts for a contract with exactly these functions. */
export function factsWith(functions: FactsFunction[], extra: Record<string, unknown> = {}): VerifiedFacts {
  return { ...storeFacts(), functions, ...extra } as VerifiedFacts;
}

/** An answer that explains every function of `facts` with the same plain sentence, none flagged unless payable. */
export function explainAll(facts: VerifiedFacts, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ...storeVerdict(),
    functions: facts.functions.map((f) => ({ selector: f.selector, does: "Change a setting", movesValue: f.payable, grantsPower: false })),
    ...extra,
  };
}

/** The 20-byte address of a made-up contract, as the facts spell one. */
export const addr = (byte: string): string => `0x${byte.repeat(20)}`;

/** The reads a proof may name: four views of a contract, one returning a number, one an address, one two values and one that takes three arguments. */
export const VIEWS = [
  { selector: selectorOf("roleCount(uint256)"), signature: "roleCount(uint256)", outputs: ["uint256"] },
  { selector: selectorOf("owner()"), signature: "owner()", outputs: ["address"] },
  { selector: selectorOf("roles(uint256)"), signature: "roles(uint256)", outputs: ["uint256", "uint256"] },
  { selector: selectorOf("hasRole(address,bool,bytes4)"), signature: "hasRole(address,bool,bytes4)", outputs: ["bool"] },
];

/** The store's facts as an ERC-1967 proxy of an implementation at `0xbb..bb`, with the views a proof may read. */
export function proxyFacts(extra: Record<string, unknown> = {}): VerifiedFacts {
  const implementation = addr("bb");
  return storeFacts({ kind: "erc1967", identifier: `evmcode:eip155:1:0x${"a".repeat(64)}:${implementation}`, implementation, views: VIEWS, ...extra });
}

export function unverifiedFacts(reason: string, extra: Record<string, unknown> = {}): ContractFacts {
  const { id, chain, block, codeHash, kind, identifier } = storeFacts();
  return { id, chain, block, codeHash, kind, identifier, verified: false, reason, ...extra } as ContractFacts;
}
