import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { PROXY_SOURCE_DIR, SOURCE_DIR, contractFacts } from "../../src/contract-facts.ts";
import type { FactsDeps, VerifiedFacts } from "../../src/contract-facts.ts";
import { ZERO_WORD } from "../../src/name-call-chain.ts";
import type { ChainReader } from "../../src/name-call-chain.ts";
import { fetchVerified } from "../../src/name-call-source.ts";
import type { Compiler } from "../../src/name-call-source.ts";
import { tempDir } from "../../test/support.ts";
import { readContractFacts } from "../contract-input.ts";
import { NOTES, mergeContractEvaluation } from "../contract-merge.ts";
import { validateContractVerdict } from "../contract-verdict.ts";
import { explainAll } from "./contract-support.ts";

// The facts of a minimal proxy of a UUPS proxy logic, from a recorded run on mainnet (test/fixtures/clone-of-uups-proxy.json): the code of the
// three addresses, Sourcify's answers for the delegate and the implementation, and what solc gave for each source. Nothing here touches the
// network or loads a compiler: the compiler is a replay of the recorded answers, so everything the watch does with them (the kind, which source
// is verified at which address, the comparison with the chain's code, the merge) is the watch's own.

interface Recorded {
  id: string;
  block: { number: number; hash: string; nodes: number };
  accounts: Record<string, { code: string; storage?: Record<string, string> }>;
  sourcify: Record<string, { status: number; body: unknown }>;
  compiles: { compiler: string; sourcesSha256: string; file: string; name: string; id: number; abi: unknown[]; runtime: string; immutableReferences: object; linkReferences: object }[];
}

const here = path.dirname(new URL(import.meta.url).pathname);
const recorded = JSON.parse(readFileSync(path.join(here, "..", "..", "test", "fixtures", "clone-of-uups-proxy.json"), "utf8")) as Recorded;
const CLONE = "0xdd1dece58eb7a5cebf8c1e0834b7ed4096e7ed20";
const DELEGATE = "0x8e77da0dab32efcc1c75e0bd0e17680ebe0b1414";
const IMPLEMENTATION = "0xfaa23592aca10a6d8875b18ea86954e8eb6d8d72";
const IDENTIFIER = `evmcode:eip155:1:0xff57f28f656c69868fdeb4be6c6384dcab4ca2063756ff519b823536d862b82b:${IMPLEMENTATION}`;

/** The recorded answers as a chain, two source services and a compiler, each asked the way the watch asks the real one. */
function replay(): FactsDeps {
  const chain: ChainReader = {
    pin: async () => recorded.block,
    code: async (_chain, address) => recorded.accounts[address]?.code ?? "0x",
    storage: async (_chain, address, slot) => recorded.accounts[address]?.storage?.[slot] ?? ZERO_WORD,
  };
  const compiler: Compiler = {
    version: () => recorded.compiles[0]?.compiler as string,
    compile: (input) => {
      const sources = createHash("sha256").update(JSON.stringify((JSON.parse(input) as { sources: unknown }).sources)).digest("hex");
      const found = recorded.compiles.find((one) => one.sourcesSha256 === sources);
      assert.ok(found, "the watch asked the compiler for a source nobody recorded an answer for");
      const deployedBytecode = { object: found.runtime, immutableReferences: found.immutableReferences, linkReferences: found.linkReferences };
      return JSON.stringify({
        sources: { [found.file]: { ast: { nodes: [{ nodeType: "ContractDefinition", name: found.name, id: found.id }] } } },
        contracts: { [found.file]: { [found.name]: { abi: found.abi, evm: { deployedBytecode } } } },
      });
    },
  };
  return {
    chain,
    compiler: async () => compiler,
    sourcify: (chainId, address) => fetchVerified("https://sourcify.test/server", chainId, address, async () => recorded.sourcify[address] ?? { status: 404, body: { match: null } }),
  };
}

async function recordedFacts(): Promise<{ facts: VerifiedFacts; dir: string }> {
  const dir = path.join(tempDir(), "facts");
  const facts = await contractFacts(recorded.id, replay(), dir);
  assert.equal(facts.verified, true, facts.verified ? "" : `not verified: ${facts.reason}`);
  return { facts: facts as VerifiedFacts, dir };
}

test("the recorded clone of a UUPS proxy logic is judged as the registry its slot holds, with the logic's own source beside it", async () => {
  const { facts, dir } = await recordedFacts();
  assert.equal(recorded.id, `caip10:eip155:1:${CLONE}`);
  assert.equal(facts.kind, "erc1967");
  assert.equal(facts.identifier, IDENTIFIER, "the browser's identifier is the same whatever the kind");
  assert.equal(facts.implementation, IMPLEMENTATION);
  assert.equal(facts.delegate, DELEGATE);
  assert.equal(facts.block, recorded.block.number);
  assert.deepEqual([facts.source.service, facts.source.match, facts.source.compiler, facts.source.contractName], ["sourcify", "exact", "0.8.25+commit.b61c2a91", "UserRegistry"]);
  assert.equal(facts.functions.length, 18);
  const signatures = facts.functions.map((fn) => fn.signature);
  assert.ok(signatures.includes("register(string,address,address,address,uint256,uint64)"), "the registry's calls are the ones listed");
  assert.equal(signatures.includes("initialize(address,bytes)"), false, "the logic's own two functions are not the copy's");
  assert.deepEqual(facts.proxySource, { verified: true, service: "sourcify", match: "exact", dir: path.join(dir, PROXY_SOURCE_DIR), compiler: "0.8.25+commit.b61c2a91", contractName: "UUPSProxyLogic" });
  assert.ok(existsSync(path.join(dir, SOURCE_DIR, "project", "src", "registry", "UserRegistry.sol")));
  assert.ok(existsSync(path.join(dir, PROXY_SOURCE_DIR, "project", "lib", "verifiable-factory", "src", "UUPSProxyLogic.sol")));
});

test("the recorded facts are read by the judge lane, and merge as an upgradeable proxy: Level 2 at most, evidence for the registry and the logic", async () => {
  const { facts, dir } = await recordedFacts();
  const read = readContractFacts(JSON.parse(readFileSync(path.join(dir, "facts.json"), "utf8")));
  assert.deepEqual(read.issues, []);
  assert.ok(read.facts?.verified);
  const verdict = validateContractVerdict({ ...explainAll(read.facts), level: 4 }, read.facts);
  assert.deepEqual(verdict.issues, []);
  const evaluation = mergeContractEvaluation(read.facts, verdict.verdict!, { today: "2026-11-19" });
  assert.deepEqual(evaluation.ids, [facts.identifier]);
  assert.equal(evaluation.trustlessity.level, 2, "the judge said 4: whoever holds the registry's upgrade replaces every function");
  assert.ok(evaluation.summary?.includes(NOTES.upgradeable));
  assert.equal(evaluation.functions?.length, 18);
  assert.deepEqual(evaluation.evidence?.slice(0, 2), [`https://sourcify.dev/server/v2/contract/1/${IMPLEMENTATION}`, `https://sourcify.dev/server/v2/contract/1/${DELEGATE}`]);
});
