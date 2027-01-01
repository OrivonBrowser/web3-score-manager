import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { main } from "../src/commands.ts";
import { ChainError, IMPLEMENTATION_SLOT, rpcReader } from "../src/name-call-chain.ts";
import type { Post } from "../src/name-call-chain.ts";
import { declarationHash, readEntry } from "../src/name-call-declaration.ts";
import { evaluateEntries } from "../src/name-call-evaluate.ts";
import type { EntryVerdict } from "../src/name-call-evaluate.ts";
import { writeEvaluations } from "../src/name-call-evaluation.ts";
import { runNameCalls } from "../src/name-call-run.ts";
import { planNameCalls } from "../watch/name-calls.ts";
import { binds, compilerLoader, fetchVerified } from "../src/name-call-source.ts";
import { digestOf } from "../src/orivon-copies.ts";
import { validateSource } from "../src/validate.ts";
import { GOOD, SHELF, SHELF_FUNCTIONS, WRAPPER, build, codeHashOf, entryFor, wordOf, world } from "./name-calls-support.ts";
import type { Built } from "./name-calls-support.ts";
import { makeProvider, tempDir, writeJson } from "./support.ts";

// The watch's reading of a declared contract, against a made-up name system ("Example", in name-calls-support.ts) whose contracts are
// compiled here and whose chain and source service are answered by the test. No real contract is named. A declaration that is wrong
// about what a function does is a test vector: it must be refused, with the reason, and get no hash in an evaluation.

const here = path.dirname(new URL(import.meta.url).pathname);
const REGISTRY = `0x${"a1".padStart(40, "0")}`;
const WRAPPED = `0x${"a2".padStart(40, "0")}`;
const PROXY = `0x${"a3".padStart(40, "0")}`;
const IMPLEMENTATION = `0x${"a4".padStart(40, "0")}`;

const registry = (): Promise<Built> => build("ExampleNames", REGISTRY);
const codes = (verdict: EntryVerdict | undefined): string[] => (verdict?.reasons ?? []).map((reason) => reason.code);
const only = (verdicts: EntryVerdict[]): EntryVerdict => {
  assert.equal(verdicts.length, 1);
  return verdicts[0] as EntryVerdict;
};

const NAME = { role: "name", as: "label-bytes32" } as const;
const KEY = { role: "key" } as const;
const TEXT = { role: "value", as: "text" } as const;
const RECORD_NOW = { signature: "recordOf(bytes32,string)", args: ["name", "key"], returns: "text" } as const;

/** A set-record declaration of `signature`, which takes a name, a key and a value, read back by `recordOf`. */
const recordWrite = (signature: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ signature, shape: "set-record", args: [NAME, KEY, TEXT], now: RECORD_NOW, ...extra });

async function refusedFor(fn: Record<string, unknown>, ...expected: string[]): Promise<EntryVerdict> {
  const built = await registry();
  const verdict = only(await evaluateEntries([entryFor(built, [fn])], world([built])));
  assert.equal(verdict.verdict, "refused", `${String(fn.signature)} was confirmed`);
  for (const code of expected) assert.ok(codes(verdict).includes(code), `${String(fn.signature)}: expected ${code}, got ${codes(verdict).join(", ")}`);
  return verdict;
}

// Proves first: nothing of a verdict reaches an evaluation by hand. `writeEvaluations` is the only writer and takes the hash from the verdict.

test("a registry whose functions do what their shapes say is confirmed, with the hash of its entry and the block it was read at", async () => {
  const built = await registry();
  const entry = entryFor(built, Object.values(GOOD));
  const verdict = only(await evaluateEntries([entry], world([built], { block: 4321 })));
  assert.deepEqual(verdict.reasons, []);
  assert.equal(verdict.verdict, "confirmed");
  const read = readEntry(entry);
  assert.ok(read.ok);
  assert.equal(verdict.hash, declarationHash(read.entry));
  assert.match(verdict.hash ?? "", /^sha256:[0-9a-f]{64}$/);
  assert.equal(verdict.block?.number, 4321);
  assert.equal(verdict.source?.binding, "exact");
  assert.equal(verdict.source?.contract, "ExampleNames");
});

for (const [name, fn] of Object.entries(GOOD)) {
  test(`${name} is confirmed alone as a ${fn.shape}`, async () => {
    const built = await registry();
    const verdict = only(await evaluateEntries([entryFor(built, [fn])], world([built])));
    assert.deepEqual(verdict.reasons, []);
    assert.equal(verdict.verdict, "confirmed");
  });
}

test("a wrapper that mints to the signer, burns the token and hands the name back is confirmed beside the shelf it calls", async () => {
  const wrapper = await build("ExampleWrapper", WRAPPED);
  const shelf = await build("ExampleShelf", SHELF);
  const verdicts = await evaluateEntries([entryFor(wrapper, Object.values(WRAPPER)), entryFor(shelf, SHELF_FUNCTIONS)], world([wrapper, shelf]));
  assert.deepEqual(verdicts.map((one) => one.reasons), [[], []]);
  assert.deepEqual(verdicts.map((one) => one.verdict), ["confirmed", "confirmed"]);
});

test("an unwrap that calls a contract the declaration does not give is refused", async () => {
  const wrapper = await build("ExampleWrapper", WRAPPED);
  const verdict = only(await evaluateEntries([entryFor(wrapper, [WRAPPER.unwrap])], world([wrapper])));
  assert.equal(verdict.verdict, "refused");
  assert.ok(codes(verdict).includes("calls-out"));
});

test("an unwrap that hands the name to an address other than the signer is refused", async () => {
  const wrapper = await build("ExampleWrapper", WRAPPED);
  const shelf = await build("ExampleShelf", SHELF);
  const elsewhere = { ...WRAPPER.unwrap, signature: "unwrapElsewhere(uint256)" };
  const verdicts = await evaluateEntries([entryFor(wrapper, [elsewhere]), entryFor(shelf, SHELF_FUNCTIONS)], world([wrapper, shelf]));
  assert.equal(verdicts[0]?.verdict, "refused");
  assert.ok(codes(verdicts[0]).includes("calls-out"));
});

test("a wrap that makes the token for an account other than the signer is refused", async () => {
  const wrapper = await build("ExampleWrapper", WRAPPED);
  const verdict = only(await evaluateEntries([entryFor(wrapper, [{ ...WRAPPER.wrap, signature: "wrapForOther(bytes32)" }])], world([wrapper])));
  assert.equal(verdict.verdict, "refused");
  assert.ok(codes(verdict).includes("effect-missing"));
});

// A wrong declaration: the shape says one thing, the code does another.

test("a record write claimed for a function that moves tokens is refused, and its entry gets no hash in an evaluation", async () => {
  const verdict = await refusedFor(recordWrite("tipRecord(bytes32,string,string)"), "calls-out");
  const dir = makeProvider([]);
  assert.deepEqual(writeEvaluations(dir, [verdict], "2026-11-13"), []);
  assert.equal(existsSync(path.join(dir, "scores", "operation")), false);
});

test("a record write that sends coin is refused for the call it makes", async () => {
  const verdict = await refusedFor(recordWrite("payRecord(bytes32,string,string)"), "forbidden-operation");
  assert.ok(verdict.reasons.some((reason) => reason.detail.includes("sends-value")));
});

test("a record write that spends a balance of the signer is refused as a write to other state", async () => {
  await refusedFor(recordWrite("spendRecord(bytes32,string,string)"), "writes-other-state");
});

test("a record write that changes who holds the name is refused as a write to other state", async () => {
  await refusedFor(recordWrite("hijackRecord(bytes32,string,string)"), "writes-other-state");
});

test("a record write that forwards the call data to another contract is refused", async () => {
  const verdict = await refusedFor(recordWrite("forwardRecord(bytes32,string,string)"), "forbidden-operation");
  assert.ok(verdict.reasons.some((reason) => reason.detail.includes("delegatecall")));
});

test("a record write that calls out in assembly is refused", async () => {
  const verdict = await refusedFor(recordWrite("assemblyRecord(bytes32,string,string)"), "forbidden-operation");
  assert.ok(verdict.reasons.some((reason) => reason.detail.includes("low-level-call")));
});

test("a record write that stores the key where the value should be is refused for the part it plays, and for the part it never uses", async () => {
  await refusedFor(recordWrite("swapRecord(bytes32,string,string)"), "value-role", "arg-unused");
});

test("a record write whose value goes to another key than the read returns is refused", async () => {
  await refusedFor(recordWrite("otherRecord(bytes32,string,string)"), "now-not-written");
});

test("a record write whose read answers from another variable than the one it writes is refused", async () => {
  await refusedFor(recordWrite("noteRecord(bytes32,string,string)", { now: { signature: "noteOf(bytes32,string)", args: ["name", "key"], returns: "text" } }), "now-not-written");
});

test("a give-name declared for the function that sets a manager is refused, because the read answers the holder", async () => {
  await refusedFor({ signature: "setManager(bytes32,address)", shape: "give-name", args: [NAME, { role: "account" }], now: GOOD.give.now }, "now-not-written");
});

test("a function that takes coin is refused", async () => {
  await refusedFor(recordWrite("payableRecord(bytes32,string,string)"), "function-payable");
});

test("a function that only reads is refused as a write", async () => {
  await refusedFor(recordWrite("readRecord(bytes32,string,string)"), "function-view");
});

test("a signature the contract does not have is refused", async () => {
  await refusedFor(recordWrite("setRecord(bytes32,string,string,uint256)"), "function-missing");
});

test("a part read from a type the argument does not have is refused", async () => {
  await refusedFor({ ...recordWrite("setRecord(bytes32,string,string)"), args: [NAME, KEY, { role: "value", as: "address" }], now: { ...RECORD_NOW, returns: "address" } }, "arg-type");
});

test("a function with more parameters than the declaration gives parts is refused", async () => {
  await refusedFor({ ...recordWrite("setRecord(bytes32,string,string)"), args: [NAME, KEY] }, "arg-count");
});

test("a shape that takes parts the function does not have is refused", async () => {
  await refusedFor({ signature: "claim(bytes32)", shape: "give-name", args: [NAME], now: GOOD.claim.now }, "shape-misfit");
});

test("a read the shape needs that is missing, unknown, of the wrong kind or reading the wrong parts is refused", async () => {
  await refusedFor({ ...recordWrite("setRecord(bytes32,string,string)"), now: undefined }, "read-missing");
  await refusedFor({ ...recordWrite("setRecord(bytes32,string,string)"), now: { ...RECORD_NOW, signature: "recordFor(bytes32,string)" } }, "read-signature");
  await refusedFor({ ...GOOD.setPrimary, now: { ...GOOD.setPrimary.now, returns: "address" } }, "read-kind");
  await refusedFor({ ...GOOD.claim, now: { ...GOOD.claim.now, args: ["signer"] } }, "read-args");
});

test("a read the shape does not use is refused", async () => {
  await refusedFor({ ...GOOD.claim, nameOf: { signature: "holderOf(bytes32)", args: ["name"], returns: "address" } }, "read-unneeded");
});

test("an entry that Orivon's loader would not read is refused with its reason and gets no hash", async () => {
  const built = await registry();
  const verdicts = await evaluateEntries(
    [
      entryFor(built, [GOOD.claim], { extra: true }),
      entryFor(built, [{ ...GOOD.claim, shape: "claim-everything" }]),
      entryFor(built, [GOOD.claim], { namespace: "example" }),
    ],
    world([built]),
  );
  for (const verdict of verdicts) {
    assert.equal(verdict.verdict, "refused");
    assert.equal(verdict.hash, undefined);
    assert.deepEqual(codes(verdict), ["declaration-form"]);
  }
});

// What the chain and the source service say.

test("a code hash that is not the one on the chain is refused before any source is read", async () => {
  const built = await registry();
  const verdict = only(await evaluateEntries([entryFor(built, [GOOD.claim], { codeHash: `0x${"cd".repeat(32)}` })], world([built])));
  assert.deepEqual(codes(verdict), ["code-hash"]);
  assert.equal(verdict.source, undefined);
});

test("code on the chain that is not what the verified source compiles to is refused", async () => {
  const built = await registry();
  const wrapper = await build("ExampleWrapper", REGISTRY);
  const verdict = only(await evaluateEntries([entryFor(built, [GOOD.claim], { codeHash: codeHashOf(wrapper) })], world([built], { code: { [REGISTRY]: wrapper.code } })));
  assert.deepEqual(codes(verdict), ["source-not-matching"]);
});

test("a contract with no verified source is refused as unavailable", async () => {
  const built = await registry();
  const verdict = only(await evaluateEntries([entryFor(built, [GOOD.claim])], world([built], { unverified: [REGISTRY] })));
  assert.deepEqual(codes(verdict), ["source-unavailable"]);
});

test("an address with no code is refused", async () => {
  const built = await registry();
  const verdict = only(await evaluateEntries([entryFor(built, [GOOD.claim])], world([], {})));
  assert.deepEqual(codes(verdict), ["code-unread"]);
});

test("nodes that disagree refuse the entry and name the failure", async () => {
  const built = await registry();
  const deps = world([built]);
  deps.chain.pin = async () => {
    throw new ChainError("chain-disagrees", "the nodes name different blocks");
  };
  const verdict = only(await evaluateEntries([entryFor(built, [GOOD.claim])], deps));
  assert.deepEqual(codes(verdict), ["chain-disagrees"]);
});

async function proxied(extra: { proxy?: string; slot?: string; declared?: boolean; implementationHash?: string; world?: Parameters<typeof world>[1] } = {}): Promise<EntryVerdict> {
  const proxy = await build(extra.proxy ?? "ExampleProxy", PROXY);
  const behind = await registry().then((one) => ({ ...one, address: IMPLEMENTATION }));
  const entry = entryFor(proxy, [GOOD.claim], extra.declared === false ? {} : { implementation: { address: IMPLEMENTATION, codeHash: extra.implementationHash ?? codeHashOf(behind) } });
  const slots = { [`${PROXY}:${IMPLEMENTATION_SLOT}`]: extra.slot ?? wordOf(IMPLEMENTATION) };
  return only(await evaluateEntries([entry], world([proxy, behind], { slots, ...extra.world })));
}

test("a proxy whose slot, code and implementation are as declared is read through to the implementation", async () => {
  const verdict = await proxied();
  assert.deepEqual(verdict.reasons, []);
  assert.equal(verdict.verdict, "confirmed");
  assert.equal(verdict.source?.address, IMPLEMENTATION);
  assert.equal(verdict.proxy?.address, PROXY);
});

test("a proxy whose slot points to another implementation than declared is refused", async () => {
  assert.ok(codes(await proxied({ slot: wordOf(`0x${"b7".padStart(40, "0")}`) })).includes("implementation-slot"));
});

test("a proxy whose implementation code is not the declared hash is refused", async () => {
  assert.ok(codes(await proxied({ implementationHash: `0x${"ee".repeat(32)}` })).includes("implementation-code-hash"));
});

test("a proxy with functions of its own is refused, because a call may not reach the implementation", async () => {
  assert.ok(codes(await proxied({ proxy: "ExampleProxyWithAdmin" })).includes("proxy-has-functions"));
});

test("a contract that holds a proxy slot but declares no implementation is refused", async () => {
  assert.ok(codes(await proxied({ declared: false })).includes("undeclared-proxy"));
});

// The hash.

test("the hash of an entry is Orivon's own: the entries of the parity manifest hash to what Orivon's reader and canonical JSON make of them", () => {
  const manifest = JSON.parse(readFileSync(path.join(here, "fixtures", "name-call-parity-manifest.json"), "utf8")) as { integrations: { contracts: unknown[] }[] };
  const expected = JSON.parse(readFileSync(path.join(here, "fixtures", "name-call-parity-hashes.json"), "utf8")) as { hashes: string[] };
  const contracts = manifest.integrations[0]?.contracts ?? [];
  assert.equal(contracts.length, expected.hashes.length);
  const computed = contracts.map((raw, index) => {
    const read = readEntry(raw, `contracts[${index}]`);
    assert.ok(read.ok, read.ok ? "" : read.why);
    return declarationHash(read.entry);
  });
  assert.deepEqual(computed, expected.hashes);
});

test("the hash does not depend on the order of the keys of an entry", () => {
  const a = readEntry({ chainId: 1, address: `0x${"11".repeat(20)}`, codeHash: `0x${"22".repeat(32)}`, namespace: ".example", functions: [GOOD.claim] });
  const b = readEntry({ functions: [{ now: GOOD.claim.now, args: GOOD.claim.args, shape: "claim-name", signature: "claim(bytes32)" }], namespace: ".example", codeHash: `0x${"22".repeat(32)}`, address: `0x${"11".repeat(20)}`, chainId: 1 });
  assert.ok(a.ok && b.ok);
  assert.equal(declarationHash(a.entry), declarationHash(b.entry));
});

test("a change to any member of an entry changes its hash", () => {
  const base = { chainId: 1, address: `0x${"11".repeat(20)}`, codeHash: `0x${"22".repeat(32)}`, namespace: ".example", functions: [GOOD.claim] };
  const hashes = [
    base,
    { ...base, chainId: 10 },
    { ...base, address: `0x${"12".repeat(20)}` },
    { ...base, codeHash: `0x${"23".repeat(32)}` },
    { ...base, namespace: ".other" },
    { ...base, functions: [{ ...GOOD.claim, shape: "give-name", args: [NAME, { role: "account" }] }] },
    { ...base, functions: [{ ...GOOD.claim, now: { ...GOOD.claim.now, returns: "bytes32" } }] },
  ].map((raw) => {
    const read = readEntry(raw);
    assert.ok(read.ok, read.ok ? "" : read.why);
    return declarationHash(read.entry);
  });
  assert.equal(new Set(hashes).size, hashes.length);
});

test("canonical-json.ts is the file Orivon hashes declarations with: its digest is pinned", () => {
  const text = readFileSync(path.join(here, "..", "src", "canonical-json.ts"), "utf8");
  assert.equal(digestOf(text), "95b616b0be1fba59f7aa8e2402fb5eecac236006b45483e5cf9ccf2554df09cd");
});

// What is written.

test("a confirmed entry's hash is added to the operation evaluation of its contract, which keeps everything else it says", async () => {
  const built = await registry();
  const verdict = only(await evaluateEntries([entryFor(built, Object.values(GOOD))], world([built])));
  const id = `caip10:eip155:1:${REGISTRY}`;
  const dir = makeProvider([["operation", "registry", { subject: "operation", ids: [id], name: "Example registry", evaluated: "2026-11-01", trustlessity: { level: 4 }, summary: "Kept." }]]);
  const written = writeEvaluations(dir, [verdict], "2026-11-13");
  assert.deepEqual(written.map((one) => one.action), ["updated"]);
  const file = path.join(dir, "scores", "operation", "registry.json");
  const after = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  assert.deepEqual(after.nameCalls, [verdict.hash]);
  assert.equal(after.summary, "Kept.");
  assert.deepEqual(after.trustlessity, { level: 4 });
  assert.equal(after.evaluated, "2026-11-01");
  assert.deepEqual(validateSource(after, file, "operation").issues, []);
  assert.deepEqual(writeEvaluations(dir, [verdict], "2026-11-14").map((one) => one.action), ["unchanged"]);
});

test("a contract with no evaluation gets one, at level 2, listing the hash, and it is a valid evaluation", async () => {
  const built = await registry();
  const verdict = only(await evaluateEntries([entryFor(built, Object.values(GOOD))], world([built])));
  const dir = makeProvider([]);
  const [written] = writeEvaluations(dir, [verdict], "2026-11-13");
  assert.equal(written?.action, "created");
  assert.equal(path.basename(written?.file ?? ""), `name-calls-1-${REGISTRY.slice(2, 10)}.json`);
  const made = JSON.parse(readFileSync(written?.file ?? "", "utf8")) as Record<string, unknown>;
  assert.deepEqual(made.nameCalls, [verdict.hash]);
  assert.deepEqual(made.ids, [`caip10:eip155:1:${REGISTRY}`]);
  assert.deepEqual(made.trustlessity, { level: 2 });
  assert.equal(made.evaluated, "2026-11-13");
  assert.deepEqual(validateSource(made, written?.file ?? "", "operation").issues, []);
});

test("a refused entry writes nothing, even beside a confirmed one", async () => {
  const built = await registry();
  const verdicts = await evaluateEntries([entryFor(built, [GOOD.claim]), entryFor(built, [recordWrite("tipRecord(bytes32,string,string)")], { chainId: 10 })], world([built]));
  assert.deepEqual(verdicts.map((one) => one.verdict), ["confirmed", "refused"]);
  const dir = makeProvider([]);
  const written = writeEvaluations(dir, verdicts, "2026-11-13");
  assert.equal(written.length, 1);
  const file = JSON.parse(readFileSync(written[0]?.file ?? "", "utf8")) as { nameCalls: string[] };
  assert.deepEqual(file.nameCalls, [verdicts[0]?.hash]);
});

// The command.

function manifestOf(contracts: unknown[]): string {
  const file = path.join(tempDir(), "orivon.json");
  writeJson(file, { name: "example", integrations: [{ id: "example-names", type: "name-resolution", contracts }, { id: "other", type: "name-resolution" }] });
  return file;
}

test("the run reads the manifest's integration, reports each entry and with write lists the confirmed hash", async () => {
  const built = await registry();
  const manifest = manifestOf([entryFor(built, Object.values(GOOD))]);
  const dir = makeProvider([]);
  const lines: string[] = [];
  const report = await runNameCalls({ manifest, dir, write: true, date: "2026-11-13", log: (line) => lines.push(line) }, { ...world([built]), log: (line) => lines.push(line) });
  assert.equal(report.integrations.length, 1);
  assert.equal(report.integrations[0]?.integration, "example-names");
  assert.equal(report.integrations[0]?.entries[0]?.verdict, "confirmed");
  assert.equal(report.written.length, 1);
  assert.ok(lines.some((line) => line.includes("confirmed at block")));
});

test("the command exits 1 when an entry is refused, names the reason on stderr and writes nothing", async () => {
  const built = await registry();
  const manifest = manifestOf([entryFor(built, [GOOD.claim], { codeHash: `0x${"cd".repeat(32)}` })]);
  const dir = makeProvider([]);
  let out = "";
  let err = "";
  const deps = world([built]);
  const report = await runNameCalls({ manifest, dir, write: true, date: "2026-11-13", log: (line) => void (err += `${line}\n`) }, { ...deps, log: (line) => void (err += `${line}\n`) });
  out = JSON.stringify(report);
  assert.equal(report.written.length, 0);
  assert.ok(err.includes("refused: code-hash"));
  assert.ok(out.includes('"verdict":"refused"'));
  assert.equal(existsSync(path.join(dir, "scores", "operation")), false);
});

test("the command refuses a manifest with no contracts to read, and a date that is not one", async () => {
  const file = path.join(tempDir(), "orivon.json");
  writeJson(file, { name: "example", integrations: [{ id: "plain", type: "name-resolution" }] });
  let err = "";
  const code = await main(["name-calls", file], { out: () => undefined, err: (text) => void (err += text) });
  assert.equal(code, 1);
  assert.match(err, /declares no name-resolution integration with contracts/);
  const bad = await main(["name-calls", file, "--date", "2026-13-40"], { out: () => undefined, err: (text) => void (err += text) });
  assert.equal(bad, 1);
  assert.match(err, /--date must be a real date/);
});

test("the watch reads a build's declarations from its .well-known/orivon.json, where a site publishes its manifest", async () => {
  const built = await registry();
  const site = tempDir();
  writeJson(path.join(site, ".well-known", "orivon.json"), { name: "example", integrations: [{ id: "example-names", type: "name-resolution", contracts: [entryFor(built, Object.values(GOOD))] }] });
  const repoDir = tempDir();
  writeJson(path.join(repoDir, "provider", "provider.json"), { standard: "orivon-web3-score/1", name: "Test", bucketHexChars: 2 });
  const plan = await planNameCalls({ repoDir, stateDir: tempDir() }, site, "2026-11-13", { ...world([built]), log: () => undefined });
  assert.ok(plan !== undefined);
  assert.equal(plan.files.length, 1);
  assert.ok(plan.lines.length > 0);
});

// The chain reader, answered by fake nodes.

const BLOCK_HASH = `0x${"12".repeat(32)}`;

/** Nodes `a`, `b` and `c` that name finalized blocks 101, 100 and 102 and answer every read alike, unless `change` answers for a node (an Error makes it fail). */
function nodes(change: (url: string, method: string, params: unknown[]) => unknown = () => undefined): Post {
  const finalized: Record<string, number> = { a: 101, b: 100, c: 102 };
  return async (url, body) => {
    const { method, params } = body as { method: string; params: unknown[] };
    const changed = change(url, method, params);
    if (changed !== undefined) {
      if (changed instanceof Error) throw changed;
      return changed;
    }
    if (method === "eth_getBlockByNumber") {
      const number = params[0] === "finalized" ? (finalized[url] ?? 0) : Number(params[0]);
      return { result: { number: `0x${number.toString(16)}`, hash: BLOCK_HASH } };
    }
    if (method === "eth_getCode") return { result: "0x6001" };
    return { result: "0x01" };
  };
}

const chainOf = (post: Post) => rpcReader({ 1: ["a", "b", "c"] }, post);

test("the chain reader pins the lowest finalized block every node has, and reads the code and a slot at it", async () => {
  const reader = chainOf(nodes());
  assert.deepEqual(await reader.pin(1), { number: 100, hash: BLOCK_HASH, nodes: 3 });
  assert.equal(await reader.code(1, REGISTRY), "0x6001");
  assert.equal(await reader.storage(1, REGISTRY, IMPLEMENTATION_SLOT), `0x${"0".repeat(63)}1`);
});

test("the chain reader reads the block as it was asked for it: the parameters carry the pinned number", async () => {
  const asked: unknown[][] = [];
  const reader = chainOf(nodes((_url, method, params) => (method === "eth_getCode" ? void asked.push(params) : undefined)));
  await reader.code(1, REGISTRY);
  assert.deepEqual(asked.map((params) => params[1]), ["0x64", "0x64", "0x64"]);
});

test("the chain reader goes on with two nodes when the third is down, and refuses with one", async () => {
  const one = await chainOf(nodes((url) => (url === "c" ? new Error("down") : undefined))).pin(1);
  assert.equal(one.nodes, 2);
  const lonely = chainOf(nodes((url) => (url === "a" ? undefined : new Error("down"))));
  await assert.rejects(lonely.pin(1), (e: unknown) => e instanceof ChainError && e.code === "chain-unread");
});

test("the chain reader refuses nodes that name different blocks or answer a read differently", async () => {
  const forked = chainOf(nodes((url, method, params) => (url === "c" && method === "eth_getBlockByNumber" && params[0] === "0x64" ? { result: { number: "0x64", hash: `0x${"34".repeat(32)}` } } : undefined)));
  await assert.rejects(forked.pin(1), (e: unknown) => e instanceof ChainError && e.code === "chain-disagrees");
  const lying = chainOf(nodes((url, method) => (url === "b" && method === "eth_getCode" ? { result: "0x6002" } : undefined)));
  await assert.rejects(lying.code(1, REGISTRY), (e: unknown) => e instanceof ChainError && e.code === "chain-disagrees");
  const malformed = chainOf(nodes((url, method) => (url !== "a" && method === "eth_getCode" ? { result: "not hex" } : undefined)));
  await assert.rejects(malformed.code(1, REGISTRY), (e: unknown) => e instanceof ChainError && e.code === "chain-unread");
});

test("the chain reader does not read a chain it has no node for", async () => {
  await assert.rejects(chainOf(nodes()).pin(5), (e: unknown) => e instanceof ChainError && e.code === "chain-unsupported");
});

// The source service and the compilers.

const record = {
  match: "exact_match",
  compilation: { compilerVersion: "0.8.28+commit.7893614a", fullyQualifiedName: "Example.sol:ExampleNames", name: "ExampleNames" },
  stdJsonInput: { language: "Solidity", sources: { "Example.sol": { content: "contract ExampleNames {}" } }, settings: {} },
};

test("the source service's record is read as a verified source, and anything less is none", async () => {
  const asked: string[] = [];
  const get = (status: number, body: unknown) => async (url: string) => {
    asked.push(url);
    return { status, body };
  };
  const found = await fetchVerified("https://sourcify.example/server", 1, REGISTRY, get(200, record));
  assert.deepEqual(asked, [`https://sourcify.example/server/v2/contract/1/${REGISTRY}?fields=compilation,stdJsonInput`], "the fields are ones the service names; match comes with every record");
  assert.equal(found?.name, "ExampleNames");
  assert.equal(found?.compilerVersion, "0.8.28+commit.7893614a");
  assert.equal(found?.url, `https://sourcify.example/server/v2/contract/1/${REGISTRY}`);
  assert.equal(await fetchVerified("https://sourcify.example/server", 1, REGISTRY, get(404, { error: "not found" })), undefined);
  assert.equal(await fetchVerified("https://sourcify.example/server", 1, REGISTRY, get(200, { match: "exact_match" })), undefined);
  assert.equal(await fetchVerified("https://sourcify.example/server", 1, REGISTRY, get(200, { ...record, stdJsonInput: { language: "Vyper", sources: {} } })), undefined);
  await assert.rejects(fetchVerified("https://sourcify.example/server", 1, REGISTRY, get(503, null)), /HTTP 503/);
});

function served(list: unknown, file: string): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0]) => {
    const url = String(input);
    if (url.endsWith("/list.json")) return new Response(JSON.stringify(list));
    if (url.endsWith(".js")) return new Response(file);
    return new Response("", { status: 404 });
  }) as typeof fetch;
}

test("a compiler is used only when its file is the one solc-bin lists, by SHA-256", async () => {
  const build = { path: "soljson-v0.8.1+commit.df193b15.js", longVersion: "0.8.1+commit.df193b15", sha256: `0x${"00".repeat(32)}` };
  const cache = tempDir();
  await assert.rejects(compilerLoader(cache, served({ builds: [build] }, "not the compiler"))("0.8.1+commit.df193b15"), /does not match its published SHA-256/);
  assert.equal(existsSync(path.join(cache, build.path)), false);
  await assert.rejects(compilerLoader(cache, served({ builds: [build] }, ""))("0.8.2+commit.661d1103"), /no compiler 0\.8\.2\+commit\.661d1103 is published/);
  const sneaky = { ...build, path: "../soljson-v0.8.1.js" };
  await assert.rejects(compilerLoader(cache, served({ builds: [sneaky] }, "x"))("0.8.1+commit.df193b15"), /no compiler/);
});

test("the compiler that came with the tool is used for its own version, without the network", async () => {
  const never = (async () => {
    throw new Error("the network was used");
  }) as unknown as typeof fetch;
  const built = await registry();
  const compiler = await compilerLoader(tempDir(), never)(built.verified.compilerVersion);
  assert.ok(compiler.version().startsWith("0.8.28"));
});

test("code is bound to a source when it is equal but for immutables, linked libraries and the metadata map, and for nothing else", () => {
  const compiled = { runtime: "0x60016002a1bb0002", masked: [] as { start: number; length: number }[] };
  assert.deepEqual(binds(compiled, "0x60016002a1bb0002"), { ok: true, exact: true });
  assert.deepEqual(binds(compiled, "0x60016002a1dd0002"), { ok: true, exact: false });
  assert.equal(binds(compiled, "0x60016003a1bb0002").ok, false);
  assert.equal(binds(compiled, "0x60016002a1bb00").ok, false);
  assert.deepEqual(binds({ ...compiled, masked: [{ start: 1, length: 1 }] }, "0x60ff6002a1bb0002"), { ok: true, exact: true });
  assert.equal(binds({ ...compiled, masked: [{ start: 1, length: 1 }] }, "0x60ff6003a1bb0002").ok, false);
});

test("a metadata span that is not a CBOR map, or whose length bytes differ, is tolerated no further than a code byte", () => {
  const compiled = { runtime: "0x60016002a1bb0002", masked: [] as { start: number; length: number }[] };
  assert.equal(binds(compiled, "0x60016002c1dd0002").ok, false);
  assert.equal(binds(compiled, "0x60016002a1bb0003").ok, false);
  assert.equal(binds({ runtime: "0x60016002c1bb0002", masked: [] }, "0x60016002c1dd0002").ok, false);
  assert.equal(binds({ runtime: "0x6001600200000000", masked: [] }, "0x6001600200000001").ok, false);
  assert.equal(binds({ runtime: "0x60016002a1bb0050", masked: [] }, "0x60016002a1dd0050").ok, false);
});
