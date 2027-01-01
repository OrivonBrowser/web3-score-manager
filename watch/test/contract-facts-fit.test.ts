import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { contractFacts } from "../../src/contract-facts.ts";
import type { FactsDeps } from "../../src/contract-facts.ts";
import { rpcReader } from "../../src/name-call-chain.ts";
import type { Post } from "../../src/name-call-chain.ts";
import { compileSource, compilerLoader } from "../../src/name-call-source.ts";
import { selectorOf } from "../../src/signature.ts";
import { addressOf, compiledOf, deployed, verifiedOf, wordOf, world } from "../../test/contract-facts-support.ts";
import type { Account, Services } from "../../test/contract-facts-support.ts";
import { tempDir } from "../../test/support.ts";
import { filable, readContractFacts } from "../contract-input.ts";
import type { ContractFacts } from "../contract-input.ts";
import { NOTES, mergeContractEvaluation, needsJudge, unjudgedEvaluation } from "../contract-merge.ts";
import { validateContractVerdict } from "../contract-verdict.ts";
import { explainAll } from "./contract-support.ts";

// The facts `contractFacts` (src/contract-facts.ts) writes, piped through the strict reader the judge lane builds on. The reader
// accepts every shape the facts take: `null` for what a read never reached, `implementation` on any proxy, a proxy's own source as a
// record or as the reason it has none, and a function marked `unreadable`.

const here = path.dirname(new URL(import.meta.url).pathname);
const VAULT = addressOf(0xa1);
const IMPLEMENTATION = addressOf(0xa2);
const PROXY = addressOf(0xa3);
const ROUTER = addressOf(0xa4);
const CLONE = addressOf(0xa5);
const DEEP = addressOf(0xa6);
const ID = (address: string): string => `caip10:eip155:1:${address}`;

const DEEP_SOURCE = `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;
contract Deep {
    uint256 public number;
    function bump(uint256 by) external { number += by; }
    function nested(uint256[][][][][] calldata grid) external { number += grid.length; }
}
`;

/** What `contractFacts` wrote to disk for `address`, read back as the watch's own facts.json. */
async function written(address: string, accounts: Record<string, Account>, services: Services, options: { key?: boolean; deps?: Partial<FactsDeps> } = {}): Promise<ContractFacts> {
  const w = world(accounts, services, { key: options.key });
  const dir = path.join(tempDir(), "facts");
  await contractFacts(ID(address), { ...w.deps, ...options.deps }, dir);
  return JSON.parse(readFileSync(path.join(dir, "facts.json"), "utf8")) as ContractFacts;
}

function read(value: unknown): ReturnType<typeof readContractFacts> & { facts: ContractFacts } {
  const got = readContractFacts(value);
  assert.deepEqual(got.issues, []);
  assert.ok(got.facts);
  return got as ReturnType<typeof readContractFacts> & { facts: ContractFacts };
}

test("the facts of a plain contract and of a minimal proxy are read whole", async () => {
  const code = deployed(await compiledOf("Vault"));
  const plain = read(await written(VAULT, { [VAULT]: { code } }, { sourcify: { [VAULT]: verifiedOf("Vault") } }));
  assert.equal(plain.facts.verified && plain.facts.functions.length, 3);
  assert.deepEqual(plain.unreadable, []);
  const clone = `0x363d3d373d3d3d363d73${VAULT.slice(2)}5af43d82803e903d91602b57fd5bf3`;
  const minimal = read(await written(CLONE, { [CLONE]: { code: clone }, [VAULT]: { code } }, { sourcify: { [VAULT]: verifiedOf("Vault") } }));
  assert.equal(minimal.facts.kind, "eip1167");
  assert.equal(minimal.facts.verified && minimal.facts.implementation, VAULT);
});

test("an ERC-1967 proxy is read with its own source as a record, or as the reason it has none", async () => {
  const accounts = { [PROXY]: { code: deployed(await compiledOf("Proxy")), implementation: IMPLEMENTATION }, [IMPLEMENTATION]: { code: deployed(await compiledOf("Implementation")) } };
  const both = read(await written(PROXY, accounts, { sourcify: { [IMPLEMENTATION]: verifiedOf("Implementation"), [PROXY]: verifiedOf("Proxy") } }));
  assert.deepEqual(both.facts.verified && both.facts.proxySource && [both.facts.proxySource.verified, "service" in both.facts.proxySource && both.facts.proxySource.contractName], [true, "Proxy"]);
  const implementationOnly = read(await written(PROXY, accounts, { sourcify: { [IMPLEMENTATION]: verifiedOf("Implementation") } }, { key: false }));
  assert.deepEqual(implementationOnly.facts.verified && implementationOnly.facts.proxySource, { verified: false, reason: "etherscan-no-key" });
  assert.equal(implementationOnly.facts.verified && implementationOnly.facts.implementation, IMPLEMENTATION);
});

test("a minimal proxy whose slot holds an address is read as an ERC-1967 proxy of its delegate, and is Level 2 at most", async () => {
  const clone = `0x363d3d373d3d3d363d73${PROXY.slice(2)}5af43d82803e903d91602b57fd5bf3`;
  const accounts = { [CLONE]: { code: clone, implementation: IMPLEMENTATION }, [PROXY]: { code: deployed(await compiledOf("Proxy")) }, [IMPLEMENTATION]: { code: deployed(await compiledOf("Implementation")) } };
  const got = read(await written(CLONE, accounts, { sourcify: { [IMPLEMENTATION]: verifiedOf("Implementation"), [PROXY]: verifiedOf("Proxy") } }));
  assert.ok(got.facts.verified);
  assert.deepEqual([got.facts.kind, got.facts.implementation, got.facts.delegate, got.facts.proxySource?.verified], ["erc1967", IMPLEMENTATION, PROXY, true]);
  assert.equal(got.facts.source.contractName, "Implementation");
  assert.deepEqual(got.facts.functions.map((f) => f.signature), ["bump(uint256)", "bumpFor(address,uint256)"]);
  const verdict = validateContractVerdict({ ...explainAll(got.facts), level: 4 }, got.facts);
  assert.deepEqual(verdict.issues, []);
  const evaluation = mergeContractEvaluation(got.facts, verdict.verdict!, { today: "2026-11-19" });
  assert.equal(evaluation.trustlessity.level, 2);
  assert.ok(evaluation.summary?.includes(NOTES.upgradeable));
  assert.deepEqual(evaluation.evidence?.slice(0, 2), [`https://sourcify.dev/server/v2/contract/1/${IMPLEMENTATION}`, `https://sourcify.dev/server/v2/contract/1/${PROXY}`]);
  const unverified = read(await written(CLONE, accounts, { sourcify: { [PROXY]: verifiedOf("Proxy") } }, { key: false }));
  assert.deepEqual([unverified.facts.verified, unverified.facts.kind, "delegate" in unverified.facts && unverified.facts.delegate], [false, "erc1967", PROXY]);
  assert.ok(filable(unverified.facts));
});

test("facts that say what could not be verified are read: the code was read, and a field never reached is null", async () => {
  const code = deployed(await compiledOf("Vault"));
  const none = read(await written(VAULT, { [VAULT]: { code } }, {}, { key: false }));
  assert.deepEqual([none.facts.verified, none.facts.verified === false && none.facts.reason], [false, "etherscan-no-key"]);
  assert.ok(filable(none.facts));
  const unprovable = await written(IMPLEMENTATION, { [IMPLEMENTATION]: { code } }, { sourcify: { [IMPLEMENTATION]: verifiedOf("Vault", { "contracts/Vault.sol": "contract Vault { function f( }" }) } });
  assert.equal(unprovable.verified === false && unprovable.reason, "compile-failed");
  assert.ok(read(unprovable).facts);
  const noCode = read(await written(VAULT, {}, {}));
  assert.deepEqual([noCode.facts.verified === false && noCode.facts.reason, noCode.facts.kind, noCode.facts.identifier, noCode.facts.block], ["no-code", null, null, 4321]);
  assert.equal(filable(noCode.facts), false);
});

test("a chain nobody could read is read: no block, no hash, no kind", async () => {
  const nodes = async (): Promise<unknown> => ({ result: "0x" });
  const deps = { ...world({}, {}).deps, chain: rpcReader({ 1: ["https://a.test", "https://b.test"] }, nodes as Post) };
  const unsupported = await contractFacts("caip10:eip155:137:0xabcdef0123456789abcdef0123456789abcdef01", deps, path.join(tempDir(), "facts"));
  assert.deepEqual([unsupported.verified, unsupported.verified === false && unsupported.reason, unsupported.block, unsupported.codeHash], [false, "chain-unsupported", null, null]);
  const got = read(JSON.parse(JSON.stringify(unsupported)));
  assert.equal(filable(got.facts), false);
});

test("code that runs an address nothing pins is read as delegating, and is Level 1 with no function and no judge", async () => {
  const code = deployed(await compiledOf("Router"));
  const facts = read(await written(ROUTER, { [ROUTER]: { code, beacon: wordOf(addressOf(0xb1)) } }, { sourcify: { [ROUTER]: verifiedOf("Router") } })).facts;
  assert.deepEqual([facts.verified, facts.kind, facts.verified === false && facts.reason], [false, "delegating", "delegating"]);
  assert.equal(needsJudge(facts), false);
  const evaluation = unjudgedEvaluation(facts, { today: "2026-11-19" });
  assert.equal(evaluation.trustlessity.level, 1);
  assert.deepEqual(evaluation.ids, [ID(ROUTER)]);
  assert.equal(evaluation.summary, NOTES.delegating);
  assert.equal("functions" in evaluation, false);
});

test("a function Orivon's reader would skip is dropped from the facts, so the judge is never given it and no evaluation lists it", async () => {
  const compiled = await compileSource(verifiedOf("Deep", { "contracts/Deep.sol": DEEP_SOURCE }, "contracts/Deep.sol"), compilerLoader());
  const accounts = { [DEEP]: { code: deployed(compiled) } };
  const sourcify = { [DEEP]: verifiedOf("Deep", { "contracts/Deep.sol": DEEP_SOURCE }, "contracts/Deep.sol") };
  const onDisk = await written(DEEP, accounts, { sourcify });
  assert.deepEqual(onDisk.verified && onDisk.functions.map((f) => f.signature), ["bump(uint256)", "nested(uint256[][][][][])"]);
  assert.match((onDisk.verified && onDisk.functions[1] && "unreadable" in onDisk.functions[1] && String(onDisk.functions[1].unreadable)) || "", /nests deeper/);
  const got = read(onDisk);
  assert.deepEqual(got.unreadable, ["nested(uint256[][][][][])"]);
  const facts = got.facts;
  assert.ok(facts.verified);
  assert.deepEqual(facts.functions.map((f) => f.signature), ["bump(uint256)"]);
  assert.ok(facts.functions.every((f) => !("unreadable" in f)));
  const verdict = validateContractVerdict(explainAll(facts), facts);
  assert.deepEqual(verdict.issues, []);
  const evaluation = mergeContractEvaluation(facts, verdict.verdict!, { today: "2026-11-19" });
  assert.deepEqual(evaluation.functions?.map((f) => f.signature), ["bump(uint256)"]);
});

test("an unreadable function still has to be a function: its selector, its names and its marker are checked", () => {
  const signature = "nested(uint256[][][][][])";
  const unreadable = { selector: selectorOf(signature), signature, params: ["grid"], payable: false, unreadable: "nests deeper than 4 levels" };
  const store = JSON.parse(readFileSync(path.join(here, "fixtures", "contract", "store-facts.json"), "utf8"));
  const issues = (functions: unknown[]) => readContractFacts({ ...store, functions }).issues;
  assert.deepEqual(issues([unreadable]), []);
  assert.ok(issues([{ ...unreadable, selector: "0x12345678" }]).some((m) => m.startsWith("functions[0].selector:")), "the selector is the signature's hash even for a function nothing reads");
  assert.ok(issues([{ ...unreadable, unreadable: "" }]).some((m) => m.startsWith("functions[0].unreadable:")));
  assert.ok(issues([{ ...unreadable, params: [1] }]).some((m) => m.startsWith("functions[0].params[0]:")));
  assert.ok(issues([{ ...unreadable, params: ["a", "a"] }]).some((m) => m.startsWith("functions[0].params[1]:")));
});

test("the facts the command wrote from a recorded run of DAI are read, and merge with an answer that explains every call", () => {
  const recorded = JSON.parse(readFileSync(path.join(here, "fixtures", "contract", "dai-facts.json"), "utf8"));
  const got = read(recorded);
  assert.equal(got.facts.verified && got.facts.functions.length, 11);
  assert.ok(got.facts.verified);
  const verdict = validateContractVerdict(explainAll(got.facts), got.facts);
  assert.deepEqual(verdict.issues, []);
  const evaluation = mergeContractEvaluation(got.facts, verdict.verdict!, { today: "2026-11-19" });
  assert.deepEqual(evaluation.ids, ["caip10:eip155:1:0x6b175474e89094c44da98b954eedeac495271d0f"]);
  assert.equal(evaluation.functions?.length, 11);
});
