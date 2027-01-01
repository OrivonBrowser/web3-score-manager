import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { main } from "../src/commands.ts";
import { evmcodeOf } from "../src/contract-code.ts";
import { selectorOf } from "../src/signature.ts";
import { fetchEtherscan } from "../src/contract-etherscan.ts";
import { PROXY_SOURCE_DIR, SOURCE_DIR, UNREAD_REASONS, contractFacts, contractIdOf } from "../src/contract-facts.ts";
import type { ContractFacts, FactsDeps, VerifiedFacts } from "../src/contract-facts.ts";
import { keccakHex, rpcReader } from "../src/name-call-chain.ts";
import type { Post } from "../src/name-call-chain.ts";
import { fetchVerified } from "../src/name-call-source.ts";
import { BUNDLED } from "./name-calls-support.ts";
import { FLAT, KEY, SPLIT, addressOf, compiledOf, deployed, deployedImmutables, etherscanRecord, otherCode, otherMetadata, verifiedOf, wordOf, world } from "./contract-facts-support.ts";
import { tempDir } from "./support.ts";

// The watch's facts about a contract, against a made-up vault whose code is compiled here and whose chain and source services are answered
// by the test (test/contract-facts-support.ts). What a contract is, the identifier it is filed under, whether its source is the code that
// runs and which calls a person may sign are all computed; none is read from a service's word.

const here = path.dirname(new URL(import.meta.url).pathname);
const VAULT = addressOf(0xa1);
const IMPLEMENTATION = addressOf(0xa2);
const PROXY = addressOf(0xa3);
const ROUTER = addressOf(0xa4);
const CLONE = addressOf(0xa5);
const ID = (address: string, chain = 1): string => `caip10:eip155:${chain}:${address}`;
const out = (): string => path.join(tempDir(), "facts");

async function facts(id: string, deps: FactsDeps, dir = out()): Promise<{ facts: ContractFacts; dir: string }> {
  return { facts: await contractFacts(id, deps, dir), dir };
}

function verifiedFacts(found: ContractFacts): VerifiedFacts {
  assert.equal(found.verified, true, found.verified ? "" : `not verified: ${found.reason}`);
  return found as VerifiedFacts;
}

const readJson = (file: string): unknown => JSON.parse(readFileSync(file, "utf8"));

test("a contract whose source Sourcify holds is verified: the code, the kind, the identifier, the calls and the source files", async () => {
  const code = deployed(await compiledOf("Vault"));
  const w = world({ [VAULT]: { code } }, { sourcify: { [VAULT]: verifiedOf("Vault") } });
  const { facts: found, dir } = await facts(ID(VAULT), w.deps);
  const verified = verifiedFacts(found);
  assert.deepEqual(Object.keys(verified), ["id", "chain", "block", "codeHash", "kind", "identifier", "verified", "source", "functions", "addresses", "views", "delegatecall"]);
  assert.equal(verified.id, ID(VAULT));
  assert.equal(verified.chain, 1);
  assert.equal(verified.block, 4321);
  assert.equal(verified.codeHash, keccakHex(code));
  assert.equal(verified.kind, "plain");
  assert.equal(verified.identifier, ID(VAULT));
  assert.deepEqual(verified.source, { service: "sourcify", match: "exact", dir: path.join(dir, SOURCE_DIR), compiler: BUNDLED, contractName: "Vault" });
  assert.deepEqual(verified.functions.map((fn) => [fn.signature, fn.params, fn.payable]), [
    ["deposit()", [], true],
    ["sendMany((address,uint256)[],uint256)", ["items", "deadline"], false],
    ["withdraw(uint256)", ["amount"], false],
  ]);
  assert.equal(verified.delegatecall, false);
  assert.deepEqual(verified.addresses, [{ address: `0x${"7".repeat(40)}`, from: "immutable" }], "the address the deployment filled in; the compiler's own masks are not addresses");
  assert.deepEqual(verified.views?.map((v) => [v.signature, v.outputs]), [["balances(address)", ["uint256"]], ["owner()", ["address"]], ["ownerBalance()", ["uint256"]]], "the views of the ABI are listed for every contract: what a proof may read, and what the watch reads for the judge");
  assert.deepEqual(readJson(path.join(dir, "facts.json")), JSON.parse(JSON.stringify(verified)));
  assert.equal(readFileSync(path.join(dir, SOURCE_DIR, "contracts/Vault.sol"), "utf8"), SPLIT["contracts/Vault.sol"]);
  assert.equal(readFileSync(path.join(dir, SOURCE_DIR, "contracts/Item.sol"), "utf8"), SPLIT["contracts/Item.sol"]);
  assert.equal(existsSync(path.join(dir, PROXY_SOURCE_DIR)), false);
});

test("an immutable's value is filled in on chain and the source still matches: the compiler's own list of them is what is let through", async () => {
  const compiled = await compiledOf("Vault");
  const code = deployed(compiled, `0x${"c".repeat(40)}`);
  assert.notEqual(code, compiled.runtime);
  const { facts: found } = await facts(ID(VAULT), world({ [VAULT]: { code } }, { sourcify: { [VAULT]: verifiedOf("Vault") } }).deps);
  assert.equal(verifiedFacts(found).source.match, "exact");
});

test("the addresses the judged code holds are its PUSH20 constants, then the values of its immutables that are addresses, each once", async () => {
  const compiled = await compiledOf("Holder");
  const registry = addressOf(0xb1);
  const pinger = addressOf(0xb2);
  const code = deployedImmutables(compiled, { registry, pinger, limit: addressOf(7), nobody: `0x${"0".repeat(40)}` });
  const w = world({ [VAULT]: { code } }, { sourcify: { [VAULT]: verifiedOf("Holder") } });
  const { facts: found, dir } = await facts(ID(VAULT), w.deps);
  assert.deepEqual(verifiedFacts(found).addresses, [
    { address: "0xdd1dece58eb7a5cebf8c1e0834b7ed4096e7ed20", from: "constant" },
    { address: registry, from: "immutable" },
    { address: pinger, from: "immutable" },
  ], "an immutable that is a number, and one that is the zero address, are not listed");
  assert.deepEqual((readJson(path.join(dir, "facts.json")) as { addresses: unknown }).addresses, verifiedFacts(found).addresses);
  const same = deployedImmutables(compiled, { registry: "0xdd1dece58eb7a5cebf8c1e0834b7ed4096e7ed20", pinger, limit: addressOf(7), nobody: `0x${"0".repeat(40)}` });
  const twice = verifiedFacts((await facts(ID(VAULT), world({ [VAULT]: { code: same } }, { sourcify: { [VAULT]: verifiedOf("Holder") } }).deps)).facts);
  assert.deepEqual(twice.addresses.map((a) => [a.address, a.from]), [["0xdd1dece58eb7a5cebf8c1e0834b7ed4096e7ed20", "constant"], [pinger, "immutable"]], "an address held both ways is listed once, as the constant it is");
});

test("a source that matches but for the metadata at the end of the code is a partial match; a changed program is not a match", async () => {
  const code = deployed(await compiledOf("Vault"));
  const services = { sourcify: { [VAULT]: verifiedOf("Vault") } };
  const partial = await facts(ID(VAULT), world({ [VAULT]: { code: otherMetadata(code) } }, services).deps);
  assert.equal(verifiedFacts(partial.facts).source.match, "partial");
  const w = world({ [VAULT]: { code: otherCode(code) } }, services);
  const changed = await facts(ID(VAULT), w.deps);
  assert.deepEqual([changed.facts.verified, (changed.facts as { reason?: string }).reason], [false, "code-mismatch"]);
  assert.ok(w.log.some((line) => /differs from the chain's at byte 12/.test(line)), w.log.join("\n"));
  assert.equal(existsSync(path.join(changed.dir, SOURCE_DIR)), false, "no source is kept for code it does not reproduce");
  const longer = await facts(ID(VAULT), world({ [VAULT]: { code: `${code}00` } }, services).deps);
  assert.equal((longer.facts as { reason?: string }).reason, "code-mismatch");
});

test("a source that does not compile is `compile-failed`", async () => {
  const broken = verifiedOf("Vault", { "contracts/Vault.sol": "contract Vault { function f( }" });
  const { facts: found } = await facts(ID(VAULT), world({ [VAULT]: { code: deployed(await compiledOf("Vault")) } }, { sourcify: { [VAULT]: broken } }).deps);
  assert.deepEqual([found.verified, (found as { reason?: string }).reason], [false, "compile-failed"]);
});

test("with no Sourcify source and no Etherscan key the facts say so, and a Sourcify that cannot answer is not called a missing source", async () => {
  const code = deployed(await compiledOf("Vault"));
  const none = await facts(ID(VAULT), world({ [VAULT]: { code } }, {}, { key: false }).deps);
  assert.deepEqual(none.facts, { id: ID(VAULT), chain: 1, block: 4321, codeHash: keccakHex(code), kind: "plain", identifier: ID(VAULT), verified: false, reason: "etherscan-no-key" });
  const down = await facts(ID(VAULT), world({ [VAULT]: { code } }, { sourcify: { [VAULT]: "down" } }, { key: false }).deps);
  assert.equal((down.facts as { reason?: string }).reason, "source-unread");
});

test("Etherscan's source, in each form it writes one, is recompiled and compared like Sourcify's, and the key never leaves the request", async () => {
  const code = deployed(await compiledOf("Vault"));
  for (const form of ["flat", "standard-json", "files"] as const) {
    const w = world({ [VAULT]: { code } }, { etherscan: { [VAULT]: etherscanRecord(form, "Vault") } });
    const { facts: found, dir } = await facts(ID(VAULT), w.deps);
    const verified = verifiedFacts(found);
    // The code was deployed from the two-file project: a flattened copy compiles to the same program with other metadata.
    assert.deepEqual([verified.source.service, verified.source.match, verified.source.compiler, verified.source.contractName], ["etherscan", form === "flat" ? "partial" : "exact", BUNDLED, "Vault"], form);
    assert.deepEqual(verified.functions.map((fn) => fn.selector).length, 3, form);
    assert.ok(w.asked.some((url) => url.startsWith("https://etherscan.test/v2/api?chainid=1&module=contract&action=getsourcecode&address=") && url.endsWith(`&apikey=${KEY}`)), form);
    assert.ok(w.asked.some((url) => url.includes("sourcify.test")), "Sourcify is asked first");
    const text = `${readFileSync(path.join(dir, "facts.json"), "utf8")}${w.log.join("\n")}${JSON.stringify(found)}`;
    assert.equal(text.includes(KEY), false, form);
    assert.ok(existsSync(path.join(dir, SOURCE_DIR, form === "flat" ? "Vault.sol" : "contracts/Vault.sol")), form);
  }
});

test("Etherscan's refusals and its unverified and Vyper records are fixed reasons, with the key out of the log", async () => {
  const answers = readJson(path.join(here, "fixtures", "etherscan-answers.json")) as Record<string, { status: string; message: string; result: unknown }>;
  const code = deployed(await compiledOf("Vault"));
  const reasonFor = async (answer: { status: string; message: string; result: unknown }): Promise<{ reason: unknown; log: string }> => {
    const w = world({ [VAULT]: { code } }, { etherscan: { [VAULT]: answer } });
    const { facts: found } = await facts(ID(VAULT), w.deps);
    return { reason: (found as { reason?: string }).reason, log: w.log.join("\n") };
  };
  assert.equal((await reasonFor(answers.unverified as never)).reason, "no-source");
  assert.equal((await reasonFor(answers.vyper as never)).reason, "compile-failed");
  const refused = await reasonFor(answers.refused as never);
  assert.equal(refused.reason, "source-unread");
  assert.match(refused.log, /Invalid API Key/);
  const echoed = await reasonFor({ status: "0", message: "NOTOK", result: `Invalid API Key: ${KEY} is not a key` });
  assert.equal(echoed.log.includes(KEY), false);
  assert.match(echoed.log, /<key>/);
  assert.equal((await reasonFor(answers.limited as never)).reason, "source-unread");
});

test("fetchEtherscan reads the three forms, and a record with no source is none", async () => {
  const get = async (record: unknown) => async () => ({ status: 200, body: { status: "1", message: "OK", result: [record] } });
  const read = async (record: unknown) => fetchEtherscan("https://etherscan.test", KEY, 1, VAULT, await get(record));
  const flat = await read(etherscanRecord("flat", "Vault"));
  assert.deepEqual([flat?.fullyQualifiedName, flat?.compilerVersion, Object.keys(flat?.stdJsonInput.sources ?? {})], ["Vault", BUNDLED, ["Vault.sol"]]);
  assert.deepEqual(flat?.stdJsonInput.settings, { optimizer: { enabled: true, runs: 200 } });
  const files = await read({ ...etherscanRecord("files", "Vault"), EVMVersion: "paris", OptimizationUsed: "0", Runs: "0" });
  assert.deepEqual(Object.keys(files?.stdJsonInput.sources ?? {}), Object.keys(SPLIT));
  assert.deepEqual(files?.stdJsonInput.settings, { optimizer: { enabled: false, runs: 0 }, evmVersion: "paris" });
  const standard = await read(etherscanRecord("standard-json", "Vault"));
  assert.deepEqual(standard?.stdJsonInput.settings, { optimizer: { enabled: true, runs: 200 } });
  assert.equal(await read({ SourceCode: "  ", ContractName: "", CompilerVersion: "" }), undefined);
  await assert.rejects(() => read({ ...etherscanRecord("flat", "Vault"), SourceCode: "{{not json}}" }));
});

test("Sourcify's real record of a contract is read: the compiler, the contract and the files it names", async () => {
  const record = readJson(path.join(here, "fixtures", "sourcify-dai.json")) as { compilation: { compilerVersion: string }; match: string };
  const found = await fetchVerified("https://sourcify.test", 1, "0x6B175474E89094C44Da98b954EedeAC495271d0F", async () => ({ status: 200, body: record }));
  assert.equal(found?.compilerVersion, "0.5.12+commit.7709ece9");
  assert.equal(found?.name, "Dai");
  assert.equal(found?.fullyQualifiedName, "/nix/store/w5qm70gq7qwa3087hknnddpy3acn8fnp-dss/dapp/dss/src/dai.sol:Dai");
  assert.deepEqual(Object.keys(found?.stdJsonInput.sources ?? {}).map((file) => path.basename(file)), ["dai.sol", "lib.sol"]);
});

test("a source file named by a service is written below the folder, never outside it: `..`, a root, a scheme and a clash", async () => {
  const code = deployed(await compiledOf("Vault"));
  const files = { "../../escape.sol": SPLIT["contracts/Item.sol"] as string, "/nix/store/abc-vault/Vault.sol": FLAT, "project:/contracts/Vault.sol": FLAT, "contracts/Vault.sol": FLAT };
  const record = { ...verifiedOf("Vault", files, "contracts/Vault.sol") };
  const dir = out();
  const { facts: found } = await facts(ID(VAULT), world({ [VAULT]: { code } }, { sourcify: { [VAULT]: record } }).deps, dir);
  verifiedFacts(found);
  const root = path.join(dir, SOURCE_DIR);
  for (const place of ["escape.sol", "nix/store/abc-vault/Vault.sol", "contracts/Vault.sol", "contracts/Vault.sol.2"]) assert.ok(existsSync(path.join(root, place)), place);
  assert.equal(existsSync(path.join(dir, "..", "escape.sol")), false);
  assert.equal(existsSync(path.join(dir, "..", "..", "escape.sol")), false);
});

test("a minimal proxy is judged as its delegate: the delegate's source and calls, and the identifier of the code", async () => {
  const delegateCode = deployed(await compiledOf("Vault"));
  const clone = `0x363d3d373d3d3d363d73${VAULT.slice(2)}5af43d82803e903d91602b57fd5bf3`;
  const services = { sourcify: { [VAULT]: verifiedOf("Vault") } };
  const w = world({ [CLONE]: { code: clone }, [VAULT]: { code: delegateCode } }, services);
  const { facts: found, dir } = await facts(ID(CLONE), w.deps);
  const verified = verifiedFacts(found);
  assert.equal(verified.kind, "eip1167");
  assert.equal(verified.implementation, VAULT);
  assert.equal(verified.identifier, `evmcode:eip155:1:${keccakHex(clone)}`);
  assert.equal(verified.codeHash, keccakHex(clone));
  assert.equal(verified.functions.length, 3);
  assert.deepEqual(verified.views?.map((v) => v.signature), ["balances(address)", "owner()", "ownerBalance()"], "a minimal proxy lists its delegate's views, which it forwards");
  assert.equal(verified.proxySource, undefined);
  assert.equal(existsSync(path.join(dir, PROXY_SOURCE_DIR)), false);
  assert.ok(w.asked.every((url) => !url.includes(CLONE)), "the clone's own source is never asked for");
  assert.equal("delegate" in verified, false, "a minimal proxy of a plain contract has no second hop");
});

test("a minimal proxy whose ERC-1967 slot holds an address is judged as the code in the slot, with the delegate's own source beside it", async () => {
  // The delegate is a proxy logic: it forwards every call to the slot of the copy that runs it, as a UUPS proxy logic does.
  const delegateCode = deployed(await compiledOf("Proxy"));
  const implementationCode = deployed(await compiledOf("Implementation"));
  const clone = `0x363d3d373d3d3d363d73${PROXY.slice(2)}5af43d82803e903d91602b57fd5bf3`;
  const code = `${clone}${"5a".repeat(32)}`;
  const accounts = { [CLONE]: { code, implementation: IMPLEMENTATION }, [PROXY]: { code: delegateCode }, [IMPLEMENTATION]: { code: implementationCode } };
  const services = { sourcify: { [IMPLEMENTATION]: verifiedOf("Implementation"), [PROXY]: verifiedOf("Proxy") } };
  const w = world(accounts, services);
  const { facts: found, dir } = await facts(ID(CLONE), w.deps);
  const verified = verifiedFacts(found);
  assert.equal(verified.kind, "erc1967", "upgradeable: whoever may replace the slot's code changes what the copy runs");
  assert.equal(verified.identifier, `evmcode:eip155:1:${keccakHex(clone)}:${IMPLEMENTATION}`, "the identifier is the browser's, as for any copy");
  assert.equal(verified.codeHash, keccakHex(code));
  assert.equal(verified.implementation, IMPLEMENTATION);
  assert.equal(verified.delegate, PROXY);
  assert.equal(verified.source.contractName, "Implementation", "the source judged is the slot's, not the delegate's");
  assert.deepEqual(verified.functions.map((fn) => fn.signature), ["bump(uint256)", "bumpFor(address,uint256)"]);
  assert.deepEqual(verified.proxySource, { verified: true, service: "sourcify", match: "exact", dir: path.join(dir, PROXY_SOURCE_DIR), compiler: BUNDLED, contractName: "Proxy" }, "the delegate's own source is verified as a proxy's is");
  assert.ok(w.asked.some((url) => url.includes(PROXY)) && w.asked.some((url) => url.includes(IMPLEMENTATION)));
  assert.ok(w.asked.every((url) => !url.includes(CLONE)), "the copy's own source is never asked for: it has none");
  assert.deepEqual(readJson(path.join(dir, "facts.json")), JSON.parse(JSON.stringify(verified)));
  const bare = verifiedFacts((await facts(ID(CLONE), world(accounts, { sourcify: { [IMPLEMENTATION]: verifiedOf("Implementation") } }, { key: false }).deps)).facts);
  assert.deepEqual(bare.proxySource, { verified: false, reason: "etherscan-no-key" }, "a delegate with no verified source leaves the slot's verification as it is");
  assert.equal(bare.source.contractName, "Implementation");
  const hollow = verifiedFacts((await facts(ID(CLONE), world({ ...accounts, [PROXY]: { code: "0x" } }, services).deps)).facts);
  assert.deepEqual(hollow.proxySource, { verified: false, reason: "no-code" }, "a delegate with no code has nothing to verify");
  const unverified = (await facts(ID(CLONE), world(accounts, { sourcify: { [PROXY]: verifiedOf("Proxy") } }, { key: false }).deps)).facts;
  assert.deepEqual(unverified, { id: ID(CLONE), chain: 1, block: 4321, codeHash: keccakHex(code), kind: "erc1967", identifier: `evmcode:eip155:1:${keccakHex(clone)}:${IMPLEMENTATION}`, implementation: IMPLEMENTATION, delegate: PROXY, verified: false, reason: "etherscan-no-key" });
});

test("an ERC-1967 proxy is filed under its code and implementation; its source and calls are the implementation's, and its own is checked beside", async () => {
  const proxy = await compiledOf("Proxy");
  const proxyCode = deployed(proxy);
  const implementation = await compiledOf("Implementation");
  const accounts = { [PROXY]: { code: proxyCode, implementation: IMPLEMENTATION }, [IMPLEMENTATION]: { code: deployed(implementation) } };
  const w = world(accounts, { sourcify: { [IMPLEMENTATION]: verifiedOf("Implementation"), [PROXY]: verifiedOf("Proxy") } });
  const { facts: found, dir } = await facts(ID(PROXY), w.deps);
  const verified = verifiedFacts(found);
  assert.equal(verified.kind, "erc1967");
  assert.equal(verified.identifier, evmcodeOf(1, proxyCode, wordOf(IMPLEMENTATION)));
  assert.equal(verified.identifier, `evmcode:eip155:1:${keccakHex(proxyCode)}:${IMPLEMENTATION}`);
  assert.equal(verified.implementation, IMPLEMENTATION);
  assert.equal(verified.codeHash, keccakHex(proxyCode));
  assert.equal(verified.source.contractName, "Implementation");
  assert.equal(verified.source.dir, path.join(dir, SOURCE_DIR));
  assert.deepEqual(verified.functions.map((fn) => fn.signature), ["bump(uint256)", "bumpFor(address,uint256)"]);
  assert.deepEqual(verified.views, [{ selector: selectorOf("number()"), signature: "number()", outputs: ["uint256"] }], "the reads a verdict may name for the proxy are the implementation's views");
  assert.deepEqual(verified.addresses, [], "the addresses are the implementation's, not the proxy's");
  assert.equal(verified.delegatecall, false, "the hint is about the code that is judged: the implementation's");
  assert.deepEqual(verified.proxySource, { verified: true, service: "sourcify", match: "exact", dir: path.join(dir, PROXY_SOURCE_DIR), compiler: BUNDLED, contractName: "Proxy" });
  assert.ok(existsSync(path.join(dir, PROXY_SOURCE_DIR, "contracts/Vault.sol")));
  const unverifiedProxy = verifiedFacts((await facts(ID(PROXY), world(accounts, { sourcify: { [IMPLEMENTATION]: verifiedOf("Implementation") } }, { key: false }).deps)).facts);
  assert.deepEqual(unverifiedProxy.proxySource, { verified: false, reason: "etherscan-no-key" });
  assert.equal(unverifiedProxy.source.contractName, "Implementation", "an unverified proxy leaves the implementation's verification as it is");
});

test("an ERC-1967 proxy whose implementation has no verified source is unverified, and keeps what was read of it", async () => {
  const proxyCode = deployed(await compiledOf("Proxy"));
  const accounts = { [PROXY]: { code: proxyCode, implementation: IMPLEMENTATION }, [IMPLEMENTATION]: { code: deployed(await compiledOf("Implementation")) } };
  const { facts: found } = await facts(ID(PROXY), world(accounts, { sourcify: { [PROXY]: verifiedOf("Proxy") } }, { key: false }).deps);
  assert.deepEqual(found, {
    id: ID(PROXY), chain: 1, block: 4321, codeHash: keccakHex(proxyCode), kind: "erc1967", identifier: `evmcode:eip155:1:${keccakHex(proxyCode)}:${IMPLEMENTATION}`,
    implementation: IMPLEMENTATION, verified: false, reason: "etherscan-no-key",
  });
  const noCode = await facts(ID(PROXY), world({ [PROXY]: { code: proxyCode, implementation: IMPLEMENTATION } }, {}).deps);
  assert.equal((noCode.facts as { reason?: string }).reason, "no-code", "an implementation with no code");
});

test("code that runs an address nothing pins is delegating: no source is asked for, and no calls are listed", async () => {
  const code = deployed(await compiledOf("Router"));
  const beacon = wordOf(addressOf(0xb1));
  const junk = `0x01${"0".repeat(22)}${"22".repeat(20)}`;
  for (const account of [{ code, beacon }, { code, slot: junk }, { code, implementation: IMPLEMENTATION, beacon }]) {
    const w = world({ [ROUTER]: account }, { sourcify: { [ROUTER]: verifiedOf("Router") } });
    const { facts: found } = await facts(ID(ROUTER), w.deps);
    assert.deepEqual(found, { id: ID(ROUTER), chain: 1, block: 4321, codeHash: keccakHex(code), kind: "delegating", identifier: ID(ROUTER), verified: false, reason: "delegating" });
    assert.deepEqual(w.asked, []);
  }
});

test("a verified contract that delegates by an opcode carries the hint, which is not a verdict", async () => {
  const code = deployed(await compiledOf("Router"));
  const { facts: found } = await facts(ID(ROUTER), world({ [ROUTER]: { code } }, { sourcify: { [ROUTER]: verifiedOf("Router") } }).deps);
  const verified = verifiedFacts(found);
  assert.equal(verified.kind, "plain");
  assert.equal(verified.delegatecall, true);
  assert.deepEqual(verified.functions.map((fn) => fn.signature), ["run(bytes)"]);
});

test("an address with no code is not a contract, and the hash of no code is kept", async () => {
  const { facts: found } = await facts(ID(VAULT), world({}, {}).deps);
  assert.deepEqual(found, { id: ID(VAULT), chain: 1, block: 4321, codeHash: "0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470", kind: null, identifier: null, verified: false, reason: "no-code" });
});

test("a chain that cannot be read gives no verdict: the nodes' disagreement, too few nodes and a chain with none are fixed reasons", async () => {
  const hash = `0x${"cd".repeat(32)}`;
  const nodes = (codes: Record<string, string>): Post => async (url, body) => {
    const { method, params } = body as { method: string; params: unknown[] };
    if (method === "eth_getBlockByNumber") return { result: { number: "0x10", hash } };
    if (method === "eth_getCode") return { result: codes[url] ?? "0x" };
    return { result: `0x${"0".repeat(64)}` };
  };
  const code = deployed(await compiledOf("Vault"));
  const services = { sourcify: { [VAULT]: verifiedOf("Vault") } };
  const run = async (chain: ReturnType<typeof rpcReader>, id = ID(VAULT)): Promise<ContractFacts> => {
    const deps = { ...world({}, services).deps, chain };
    return (await facts(id, deps)).facts;
  };
  const disagree = await run(rpcReader({ 1: ["https://a.test", "https://b.test"] }, nodes({ "https://a.test": code, "https://b.test": otherCode(code) })));
  assert.deepEqual(disagree, { id: ID(VAULT), chain: 1, block: 16, codeHash: null, kind: null, identifier: null, verified: false, reason: "rpc-disagree" });
  const alone = await run(rpcReader({ 1: ["https://a.test"] }, nodes({ "https://a.test": code })));
  assert.equal((alone as { reason?: string }).reason, "rpc-unread");
  assert.equal(alone.block, null);
  const elsewhere = await run(rpcReader({ 1: ["https://a.test", "https://b.test"] }, nodes({})), ID(VAULT, 137));
  assert.deepEqual([elsewhere.chain, elsewhere.block, (elsewhere as { reason?: string }).reason], [137, null, "chain-unsupported"]);
  const agreed = await run(rpcReader({ 1: ["https://a.test", "https://b.test"] }, nodes({ "https://a.test": code, "https://b.test": code })));
  verifiedFacts(agreed);
});

test("an earlier run's source folders are removed when the new facts have none", async () => {
  const code = deployed(await compiledOf("Vault"));
  const dir = out();
  await facts(ID(VAULT), world({ [VAULT]: { code } }, { sourcify: { [VAULT]: verifiedOf("Vault") } }).deps, dir);
  assert.ok(existsSync(path.join(dir, SOURCE_DIR)));
  const again = await facts(ID(VAULT), world({ [VAULT]: { code } }, {}, { key: false }).deps, dir);
  assert.equal(again.facts.verified, false);
  assert.equal(existsSync(path.join(dir, SOURCE_DIR)), false);
  assert.equal((readJson(path.join(dir, "facts.json")) as { reason: string }).reason, "etherscan-no-key");
});

test("only an EVM contract identifier is read, and it is written in the one spelling a provider files it under", () => {
  assert.deepEqual(contractIdOf("caip10:eip155:10:0xAbCdEf0123456789aBcDeF0123456789abCDef01"), { id: "caip10:eip155:10:0xabcdef0123456789abcdef0123456789abcdef01", chain: 10, address: "0xabcdef0123456789abcdef0123456789abcdef01" });
  for (const bad of ["0xabcdef0123456789abcdef0123456789abcdef01", "caip10:eip155:01:0xabcdef0123456789abcdef0123456789abcdef01", "caip10:eip155:1:0xabc", "caip10:solana:1:abc", "evmcode:eip155:1:0x00", "caip10:eip155:99999999999999999999:0xabcdef0123456789abcdef0123456789abcdef01"]) {
    assert.throws(() => contractIdOf(bad), /is named caip10:eip155/, bad);
  }
});

test("the command takes one identifier and says what it is, before any network is touched", async () => {
  const run = async (args: string[]): Promise<{ code: number; out: string; err: string }> => {
    let outText = "";
    let errText = "";
    const code = await main(args, { out: (t) => void (outText += t), err: (t) => void (errText += t) });
    return { code, out: outText, err: errText };
  };
  const none = await run(["contract-facts"]);
  assert.equal(none.code, 1);
  assert.match(none.err, /takes one contract identifier/);
  const bad = await run(["contract-facts", "0x1234"]);
  assert.equal(bad.code, 1);
  assert.match(bad.err, /is named caip10:eip155/);
  const help = await run(["contract-facts", "--help"]);
  assert.equal(help.code, 0);
  assert.match(help.out, /contract-facts <caip10:eip155:chain:0xaddress> \[--out dir\] \[--rpc url\]\.\.\./);
  assert.match((await run(["--help"])).out, /web3-score contract-facts/);
});

test("the reasons that say something could not be read, and so carry no verdict, are listed for the reader", () => {
  assert.deepEqual([...UNREAD_REASONS].sort(), ["chain-unsupported", "rpc-disagree", "rpc-unread", "source-unread"]);
});
