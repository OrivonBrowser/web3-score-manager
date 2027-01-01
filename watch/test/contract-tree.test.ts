import assert from "node:assert/strict";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { ChainError } from "../../src/name-call-chain.ts";
import { tempDir } from "../../test/support.ts";
import { loadConfig } from "../config.ts";
import type { VerifiedFacts } from "../contract-input.ts";
import { encodeRead } from "../contract-proof.ts";
import type { Proof } from "../contract-proof.ts";
import { STATE_NOTE } from "../contract-state.ts";
import { NOTES, provenNote } from "../contract-merge.ts";
import { MAX_DEPENDENCIES, MAX_DEPTH, judgeTree, newTreeRun } from "../contract-tree.ts";
import { runContracts } from "../contract-run.ts";
import type { ContractEntry, ContractEnv, ContractOutcome } from "../contract-run.ts";
import type { CommitInput } from "../git.ts";
import type { JudgeRun } from "../judge.ts";
import type { Job } from "../sandbox.ts";
import { emptyState } from "../state.ts";
import { VIEWS, addr, explainAll, storeFacts } from "./contract-support.ts";

// The contracts a contract relies on, in the watch's step, with the network, the judge and git replaced by fakes: each contract of the
// fake chain is told apart by the byte its address repeats, holds the facts and the answer the test gives it, and a verdict names what
// it relies on by that byte.

const idOf = (byte: string): string => `caip10:eip155:1:${addr(byte)}`;
const ROOT = "c0";

interface Spec {
  /** The contract's name in its source. */
  name?: string;
  level?: number;
  /** The bytes of the contracts its verdict relies on. */
  relies?: string[];
  /** Changes the code hash, so the contract reads as upgraded. */
  hash?: string;
  /** An ERC-1967 proxy. */
  proxy?: boolean;
  /** The proofs the verdict names, and the level it gives for a power that is held after all. */
  proofs?: Proof[];
  levelIfHeld?: number;
  /** What the chain says in place of the facts, for a contract that is not read. */
  facts?: unknown;
}

interface Harness {
  env: ContractEnv;
  /** Each contract the judge read, in order. */
  judged: string[];
  /** The facts.json each run of the judge was given, by the byte of its contract. */
  given: Record<string, Record<string, unknown>>;
  landed: CommitInput[];
  held: CommitInput[];
  said: string[];
  /** The contracts of the fake chain, by byte. */
  chain: Record<string, Spec>;
  /** The result of a call, or the error it raises. */
  call: { now: (to: string, data: string) => string };
  io: { say: (message: string) => Promise<boolean>; persist: () => void };
  repoDir: string;
}

function harness(chain: Record<string, Spec>, options: { judges?: number } = {}): Harness {
  const repoDir = tempDir();
  mkdirSync(path.join(repoDir, "provider", "scores", "operation"), { recursive: true });
  writeFileSync(path.join(repoDir, "provider", "README.md"), "# How Attila judges\n");
  const source = tempDir();
  writeFileSync(path.join(source, "Store.sol"), "contract OrivonStore {}\n");
  const config = loadConfig({ REPO_DIR: repoDir, STATE_DIR: tempDir(), JOBS_DIR: tempDir(), MAX_ATTEMPTS: "3" });
  const h = { judged: [], given: {}, landed: [], held: [], said: [], chain, call: { now: () => `0x${"0".repeat(63)}1` }, repoDir } as unknown as Harness;
  const byteOf = (id: string): string => id.slice(-2);
  h.io = {
    say: async (message) => {
      h.said.push(message);
      return true;
    },
    persist: () => {},
  };
  h.env = {
    config,
    state: emptyState(),
    secrets: [],
    async facts(id) {
      const byte = byteOf(id);
      const spec = h.chain[byte] as Spec;
      if (spec.facts !== undefined) return spec.facts instanceof Error ? Promise.reject(spec.facts) : spec.facts;
      const code = `0x${(spec.hash ?? byte).repeat(32)}`;
      const own = { ...storeFacts().source, dir: source, contractName: spec.name ?? "Contract" };
      const proxy = spec.proxy !== true ? {} : { kind: "erc1967", identifier: `evmcode:eip155:1:${code}:${addr("bb")}`, implementation: addr("bb") };
      return storeFacts({ id, identifier: id, codeHash: code, source: own, views: VIEWS, addresses: (spec.relies ?? []).map((b) => ({ address: addr(b), from: "constant" })), ...proxy });
    },
    call: async (_chain, to, data) => h.call.now(to, data),
    async judge(job: Job): Promise<JudgeRun> {
      const facts = JSON.parse(readFileSync(path.join(job.input, "facts.json"), "utf8")) as VerifiedFacts;
      h.judged.push(byteOf(facts.id));
      h.given[byteOf(facts.id)] = JSON.parse(readFileSync(path.join(job.input, "facts.json"), "utf8")) as Record<string, unknown>;
      const spec = h.chain[byteOf(facts.id)] as Spec;
      const answer = explainAll(facts, { level: spec.level ?? 4, reliesOn: (spec.relies ?? []).map((b) => ({ address: addr(b), why: "It reads it to decide who may act." })), ...(spec.proofs === undefined ? {} : { proofs: spec.proofs, levelIfHeld: spec.levelIfHeld ?? 2 }) });
      return { ok: true, answer, stdout: JSON.stringify({ structured_output: answer }), stderr: "", turns: 3, costUsd: 0.2 };
    },
    land: async (input) => {
      h.landed.push(input);
      writeFileSync(input.file, input.content);
      return "https://github.com/example/example/commit/abc1234";
    },
    hold: async (_branch, input) => {
      h.held.push(input);
      return "https://github.com/example/example/pull/1";
    },
    judgesLeft: { count: options.judges ?? 20 },
  };
  return h;
}

const entry = (byte = ROOT, slug = "root"): ContractEntry => ({ id: idOf(byte), slug });
const run = (h: Harness, entries: ContractEntry[] = [entry()]) => runContracts(h.env, entries, h.io);
const filed = (h: Harness): string[] => h.held.map((i) => path.basename(i.file, ".json"));
const evaluationOf = (h: Harness, slug: string) => {
  const input = h.held.findLast((i) => path.basename(i.file, ".json") === slug) ?? h.landed.findLast((i) => path.basename(i.file, ".json") === slug);
  assert.ok(input, `${slug} was filed`);
  return JSON.parse(input.content) as { name: string; ids: string[]; summary: string; trustlessity: { level: number } };
};
const stateOf = (h: Harness, byte: string) => h.env.state.contracts[idOf(byte)];
const slugOf = (name: string, byte: string): string => `${name}-${byte.repeat(4)}`;

test("a contract is no higher than the lowest level of the contracts it relies on, and its summary names that one", async () => {
  const h = harness({ [ROOT]: { name: "Root", level: 4, relies: ["a1", "a2"] }, a1: { name: "Registry", level: 3 }, a2: { name: "Oracle", level: 2 } });
  await run(h);
  assert.deepEqual(h.judged, [ROOT, "a1", "a2"]);
  assert.deepEqual(filed(h), [slugOf("registry", "a1"), slugOf("oracle", "a2"), "root"], "what it relies on is filed first, under a name and an address of its own");
  const root = evaluationOf(h, "root");
  assert.equal(root.trustlessity.level, 2);
  assert.match(root.summary, /Level capped at 2 by Oracle \(0xa2a2\.\.\.a2a2\)\./);
  assert.equal(evaluationOf(h, slugOf("registry", "a1")).trustlessity.level, 3, "each is judged by its own code and by what it relies on");
  assert.deepEqual([stateOf(h, ROOT)?.slug, stateOf(h, ROOT)?.level, stateOf(h, ROOT)?.relies, stateOf(h, ROOT)?.via], ["root", 2, [idOf("a1"), idOf("a2")], `${idOf("a1")}@3,${idOf("a2")}@2`]);
  assert.equal(h.said.length, 3, "the first verdict of each new file waits for the owner, and the owner is told of each");
});

test("a dependency held for the owner counts with the level it was given, and one that landed counts with its own", async () => {
  const h = harness({ [ROOT]: { name: "Root", level: 4, relies: ["a1"] }, a1: { name: "Registry", level: 2 } });
  await run(h);
  assert.equal(evaluationOf(h, "root").trustlessity.level, 2);
  const slug = slugOf("registry", "a1");
  // The owner merges the dependency's pull request, then the root is judged again for a new upgrade of itself.
  writeFileSync(path.join(h.repoDir, "provider", "scores", "operation", `${slug}.json`), (h.held.find((i) => path.basename(i.file, ".json") === slug) as CommitInput).content);
  h.chain[ROOT] = { name: "Root", level: 4, relies: ["a1"], hash: "e1" };
  h.held.length = 0;
  await run(h);
  assert.deepEqual(h.judged, [ROOT, "a1", ROOT], "the dependency stands, only the root is judged again");
  assert.equal(evaluationOf(h, "root").trustlessity.level, 2);
});

test("a contract that two contracts rely on is filed once", async () => {
  const h = harness({ [ROOT]: { name: "Root", level: 4, relies: ["a1"] }, c1: { name: "Other", level: 4, relies: ["a1"] }, a1: { name: "Registry", level: 3 } });
  await run(h, [entry(ROOT, "root"), entry("c1", "other")]);
  assert.deepEqual(h.judged, [ROOT, "a1", "c1"]);
  assert.deepEqual(filed(h), [slugOf("registry", "a1"), "root", "other"]);
  assert.equal(evaluationOf(h, "other").trustlessity.level, 3);
});

test("a contract that relies on itself, or on one that relies on it, is skipped: nothing is judged twice and nothing is capped by itself", async () => {
  const h = harness({ [ROOT]: { name: "Root", level: 4, relies: [ROOT, "a1"] }, a1: { name: "Registry", level: 3, relies: [ROOT] } });
  await run(h);
  assert.deepEqual(h.judged, [ROOT, "a1"]);
  assert.equal(evaluationOf(h, "root").trustlessity.level, 3);
  assert.equal(stateOf(h, "a1")?.via, "", "the contract that relies on it does not count for it");
  assert.deepEqual(stateOf(h, ROOT)?.relies, [idOf("a1")], "and neither does itself");
});

test(`what it relies on is walked ${MAX_DEPTH} steps down and no further`, async () => {
  const h = harness({ [ROOT]: { name: "Root", level: 4, relies: ["a1"] }, a1: { name: "One", level: 4, relies: ["a2"] }, a2: { name: "Two", level: 4, relies: ["a3"] }, a3: { name: "Three", level: 1 } });
  await run(h);
  assert.deepEqual(h.judged, [ROOT, "a1", "a2"]);
  assert.equal(evaluationOf(h, "root").trustlessity.level, 4, "what is further down than that does not cap it");
  assert.equal(stateOf(h, "a2")?.via, "");
});

test(`at most ${MAX_DEPENDENCIES} contracts are judged under one, and the ones it relies on itself come before those further down`, async () => {
  const direct = ["a1", "a2", "a3", "a4"];
  const chain: Record<string, Spec> = { [ROOT]: { name: "Root", level: 4, relies: direct } };
  for (const [i, byte] of direct.entries()) chain[byte] = { name: `Dep${i}`, level: 3, relies: [`${i}1`, `${i}2`, `${i}3`] };
  for (const i of direct.keys()) for (const n of [1, 2, 3]) chain[`${i}${n}`] = { name: `Leaf${i}${n}`, level: 3 };
  const h = harness(chain, { judges: 30 });
  await run(h);
  assert.deepEqual(h.judged, [ROOT, "a1", "01", "02", "03", "a2", "11", "a3", "a4"], "eight below the listed one, the four it relies on among them");
  assert.equal(stateOf(h, ROOT)?.via?.split(",").length, 4);
  assert.equal(stateOf(h, "a2")?.via?.split(",").length, 1, "what was not judged is not in the record of what it relied on");
});

test("a contract it relies on that has no code caps nothing", async () => {
  const noCode = { id: idOf("a1"), chain: 1, block: 1, codeHash: null, kind: null, identifier: null, verified: false, reason: "no-code" };
  const h = harness({ [ROOT]: { name: "Root", level: 4, relies: ["a1"] }, a1: { facts: noCode } });
  await run(h);
  assert.deepEqual(h.judged, [ROOT]);
  assert.equal(evaluationOf(h, "root").trustlessity.level, 4);
  assert.equal(stateOf(h, "a1"), undefined);
});

test("a contract it relies on that could not be read leaves it unfiled, and the judge is not asked for it again until that can be read", async () => {
  const unread = { id: idOf("a1"), chain: 1, block: null, codeHash: null, kind: null, identifier: null, verified: false, reason: "rpc-unread" };
  const h = harness({ [ROOT]: { name: "Root", level: 4, relies: ["a1"] }, a1: { name: "Registry", level: 2, facts: unread } });
  await run(h);
  assert.deepEqual(h.judged, [ROOT]);
  assert.deepEqual(h.held.concat(h.landed), [], "nothing is filed, and nothing is said but that it failed");
  assert.equal(stateOf(h, ROOT)?.status, "failed");
  assert.match(stateOf(h, ROOT)?.lastError ?? "", /waits for what it relies on: not read \(rpc-unread\)/);
  assert.deepEqual(stateOf(h, ROOT)?.relies, [idOf("a1")]);
  await run(h);
  assert.deepEqual(h.judged, [ROOT], "still unread: no second reading of the root");
  assert.equal(stateOf(h, ROOT)?.attempts, 1, "and no attempt used up");
  delete h.chain.a1?.facts;
  await run(h);
  assert.deepEqual(h.judged, [ROOT, "a1", ROOT]);
  assert.deepEqual(filed(h), [slugOf("registry", "a1"), "root"]);
  assert.equal(evaluationOf(h, "root").trustlessity.level, 2);
});

test("a contract it relies on whose judge fails is a failed try of that one, and the contract waits", async () => {
  const h = harness({ [ROOT]: { name: "Root", level: 4, relies: ["a1"] }, a1: { name: "Registry", level: 2 } });
  const judge = h.env.judge;
  h.env.judge = async (job, prompt) => (JSON.parse(readFileSync(path.join(job.input, "facts.json"), "utf8")).id === idOf("a1") ? { ok: false, error: "the judge failed", stdout: "", stderr: "", answer: undefined } as unknown as JudgeRun : judge(job, prompt));
  await run(h);
  assert.equal(stateOf(h, "a1")?.status, "failed");
  assert.equal(stateOf(h, ROOT)?.status, "failed");
  assert.deepEqual(h.held.concat(h.landed), []);
});

test("what stands is not judged again; a dependency that was upgraded is, and the contract that relies on it with it", async () => {
  const h = harness({ [ROOT]: { name: "Root", level: 4, relies: ["a1"] }, a1: { name: "Registry", level: 3 } });
  await run(h);
  assert.equal(evaluationOf(h, "root").trustlessity.level, 3);
  const said = h.said.length;
  await run(h);
  assert.deepEqual(h.judged, [ROOT, "a1"], "nothing changed: nothing judged, nothing said");
  assert.equal(h.said.length, said);
  h.chain.a1 = { name: "Registry", level: 2, hash: "f1" };
  await run(h);
  assert.deepEqual(h.judged, [ROOT, "a1", "a1", ROOT]);
  assert.equal(evaluationOf(h, "root").trustlessity.level, 2);
  assert.equal(stateOf(h, ROOT)?.via, `${idOf("a1")}@2`);
});

test("a contract filed before what it relies on was kept is judged again", async () => {
  const h = harness({ [ROOT]: { name: "Root", level: 4 } });
  await run(h);
  const before = stateOf(h, ROOT) as NonNullable<ReturnType<typeof stateOf>>;
  for (const key of ["slug", "name", "level", "relies", "via", "proofs"] as const) delete before[key];
  await run(h);
  assert.deepEqual(h.judged, [ROOT, ROOT]);
  assert.equal(stateOf(h, ROOT)?.via, "");
});

// A contract whose proofs hold is judged as its code, with the level the judge gave for a power nobody holds; one whose proofs do not
// hold is judged as the judge said for a power that is held, and an ERC-1967 proxy is capped at 2 and filed under its code.

const UPGRADE: Proof = { power: "upgrade", reads: [{ signature: "roleCount(uint256)", args: ["0"], expect: "1" }], why: "One holder of the registrar role, none of the upgrade role." };
const UNREGISTER: Proof = { power: "unregister", reads: [{ signature: "roleCount(uint256)", args: ["1"], expect: { mask: `0x${"f".repeat(64)}`, equals: `0x${"0".repeat(64)}` } }], why: "Nobody holds the role that may unregister." };
const word = (n: number): string => `0x${n.toString(16).padStart(64, "0")}`;
const unreadable = (): never => {
  throw new ChainError("chain-unread", "fewer than 2 nodes answered eth_call at block 1");
};

test("the judge is shown what the views gave at the block of the facts, as data the watch read, with the facts' own fields as they were", async () => {
  const h = harness({ [ROOT]: { name: "Root", level: 4 } });
  const seen: string[] = [];
  h.call.now = (to, data) => {
    seen.push(`${to} ${data}`);
    return word(5);
  };
  await run(h);
  const state = h.given[ROOT]?.stateAtBlock as { block: number; note: string; reads: { signature: string; args: string[]; result: string }[] };
  assert.deepEqual(state, { block: storeFacts().block, note: STATE_NOTE, reads: [{ signature: "roleCount(uint256)", args: ["0"], result: word(5) }, { signature: "owner()", args: [], result: word(5) }, { signature: "roles(uint256)", args: ["0"], result: word(5) }] });
  assert.deepEqual(seen.map((line) => line.split(" ")[0]), [addr(ROOT), addr(ROOT), addr(ROOT)], "asked of the contract itself");
  assert.equal(h.given[ROOT]?.kind, "plain");
});

test("no state, no stateAtBlock: a chain that cannot be read for the views leaves the judge the source and the facts alone", async () => {
  const h = harness({ [ROOT]: { name: "Root", level: 4 } });
  h.call.now = unreadable;
  await run(h);
  assert.equal("stateAtBlock" in (h.given[ROOT] as object), false);
  assert.equal(evaluationOf(h, "root").trustlessity.level, 4, "and it is judged all the same");
});

test("a proof that holds on the nodes: the proxy is judged as its code, filed under its address, with no cap, and the summary says so", async () => {
  const h = harness({ [ROOT]: { name: "Root", level: 4, proxy: true, proofs: [UPGRADE] } });
  const seen: string[] = [];
  h.call.now = (to, data) => {
    seen.push(`${to} ${data}`);
    return word(1);
  };
  await run(h);
  const root = evaluationOf(h, "root");
  assert.equal(root.trustlessity.level, 4);
  assert.deepEqual(root.ids, [idOf(ROOT)]);
  assert.ok(root.summary.includes(provenNote(["upgrade"], storeFacts().block)));
  assert.equal(seen.at(-1), `${addr(ROOT)} ${encodeRead("roleCount(uint256)", ["0"])}`, "the proof's one read, of the contract itself, made after the three reads of the state");
  assert.equal(seen.length, 4);
  assert.deepEqual(stateOf(h, ROOT)?.proofs, [{ ...UPGRADE, held: true }]);
});

test("a proof that fails, or that the nodes cannot agree on: the proxy is capped at 2 under its code, as the judge said for a held power", async () => {
  for (const call of [() => word(2), () => { throw new ChainError("chain-disagrees", "the nodes answer eth_call differently at block 1"); }]) {
    const h = harness({ [ROOT]: { name: "Root", level: 4, proxy: true, proofs: [UPGRADE], levelIfHeld: 3 } });
    h.call.now = (_to, data) => (data.startsWith(encodeRead("roleCount(uint256)", ["0"]).slice(0, 10)) && h.judged.length > 0 ? call() : word(1));
    await run(h);
    const root = evaluationOf(h, "root");
    assert.equal(root.trustlessity.level, 2);
    assert.match(root.ids[0] ?? "", /^evmcode:/);
    assert.ok(root.summary.includes(NOTES.upgradeable));
    assert.equal(stateOf(h, ROOT)?.proofs?.[0]?.held, false);
  }
});

test("a plain contract with a proof that holds keeps the level the judge gave; one whose proof fails gets levelIfHeld, and says it did not hold", async () => {
  const h = harness({ [ROOT]: { name: "Root", level: 4, proofs: [UNREGISTER], levelIfHeld: 2 } });
  h.call.now = () => word(0);
  await run(h);
  assert.equal(evaluationOf(h, "root").trustlessity.level, 4);
  assert.ok(evaluationOf(h, "root").summary.includes(provenNote(["unregister"], storeFacts().block)));
  const failing = harness({ [ROOT]: { name: "Root", level: 4, proofs: [UNREGISTER], levelIfHeld: 2 } });
  failing.call.now = (_to, data) => (data === encodeRead("roleCount(uint256)", ["1"]) && failing.judged.length > 0 ? word(1) : word(0));
  await run(failing);
  const root = evaluationOf(failing, "root");
  assert.equal(root.trustlessity.level, 2);
  assert.equal(root.summary.includes("Held by nobody"), false);
  assert.match(failing.said[0] ?? "", /Not proven: unregister \(roleCount\(1\) gave 0x0+1, not a result that the mask/);
});

test("every proof is read again on every run: a different answer judges the contract again, a node that cannot be asked does not", async () => {
  const h = harness({ [ROOT]: { name: "Root", level: 4, proxy: true, proofs: [UPGRADE] } });
  await run(h);
  assert.equal(evaluationOf(h, "root").trustlessity.level, 4);
  await run(h);
  assert.deepEqual(h.judged, [ROOT], "the same answer: nothing is judged again");
  h.call.now = unreadable;
  await run(h);
  assert.deepEqual(h.judged, [ROOT], "no answer: the filing stays as it is and waits");
  assert.equal(stateOf(h, ROOT)?.proofs?.[0]?.held, true);
  h.call.now = () => word(0);
  await run(h);
  assert.deepEqual(h.judged, [ROOT, ROOT], "a different answer: judged again");
  assert.equal(stateOf(h, ROOT)?.proofs?.[0]?.held, false);
  assert.equal(evaluationOf(h, "root").trustlessity.level, 2);
});

test("with two proofs, one that stops holding judges the contract again, and one that cannot be read while it was held waits", async () => {
  const h = harness({ [ROOT]: { name: "Root", level: 4, proofs: [UNREGISTER, { ...UPGRADE, power: "mint" }], levelIfHeld: 3 } });
  h.call.now = (_to, data) => (data === encodeRead("roleCount(uint256)", ["0"]) && h.judged.length > 0 ? word(1) : word(0));
  await run(h);
  assert.deepEqual(stateOf(h, ROOT)?.proofs?.map((p) => [p.power, p.held]), [["unregister", true], ["mint", true]]);
  assert.equal(evaluationOf(h, "root").trustlessity.level, 4);
  h.call.now = (_to, data) => (data === encodeRead("roleCount(uint256)", ["1"]) ? unreadable() : word(1));
  await run(h);
  assert.deepEqual(h.judged, [ROOT], "one of them cannot be read: it waits as it is");
  h.call.now = (_to, data) => (data === encodeRead("roleCount(uint256)", ["0"]) ? word(2) : word(0));
  await run(h);
  assert.deepEqual(h.judged, [ROOT, ROOT], "the other one now says no: judged again");
  assert.deepEqual(stateOf(h, ROOT)?.proofs?.map((p) => [p.power, p.held]), [["unregister", true], ["mint", false]]);
  assert.equal(evaluationOf(h, "root").trustlessity.level, 3, "levelIfHeld: one power is held after all");
});

test("a proxy whose proof holds is still capped by what it relies on", async () => {
  const h = harness({ [ROOT]: { name: "Root", level: 4, proxy: true, proofs: [UPGRADE], relies: ["a1"] }, a1: { name: "Registry", level: 3 } });
  await run(h);
  const root = evaluationOf(h, "root");
  assert.equal(root.trustlessity.level, 3);
  assert.match(root.summary, /Level capped at 3 by Registry/);
  assert.deepEqual(root.ids, [idOf(ROOT)]);
});

test("a proxy's own implementation, which an upgradeable implementation holds as an immutable, is not something it relies on", async () => {
  const h = harness({ [ROOT]: { name: "Root", level: 4, proxy: true, proofs: [UPGRADE], relies: ["bb", "a1"] }, a1: { name: "Registry", level: 3 }, bb: { name: "Implementation", level: 1 } });
  await run(h);
  assert.deepEqual(h.judged, [ROOT, "a1"]);
  assert.deepEqual(stateOf(h, ROOT)?.relies, [idOf("a1")]);
});

// An answer that fails validation gets one more round, with the problems listed.

interface Ran {
  listing: string[];
  issues: string;
  previous: string;
  prompt: string;
}

/** The harness's judge, but its first `bad` answers have a level of 9, and each later run is recorded with the files it was given. */
function repairing(h: Harness, bad: number, costs = [0.3, 0.2]): { ran: Ran[] } {
  const record = { ran: [] as Ran[] };
  const judge = h.env.judge;
  let n = 0;
  h.env.judge = async (job, prompt) => {
    n += 1;
    const answered = await judge(job, prompt);
    const files = readdirSync(job.input);
    if (n > 1) record.ran.push({ listing: files.sort(), issues: files.includes("issues.md") ? readFileSync(path.join(job.input, "issues.md"), "utf8") : "", previous: files.includes("previous-answer.json") ? readFileSync(path.join(job.input, "previous-answer.json"), "utf8") : "", prompt });
    const answer = n <= bad ? { ...(answered.answer as object), level: 9 } : answered.answer;
    return { ...answered, answer, stdout: JSON.stringify({ structured_output: answer }), costUsd: costs[n - 1] ?? 0.1, turns: 3 + n };
  };
  return record;
}

test("an answer that fails validation gets one more round: the same job, the problems listed, the first answer beside them, and the repaired answer is used", async () => {
  const h = harness({ [ROOT]: { name: "Root", level: 4 } });
  const record = repairing(h, 1);
  await run(h);
  assert.deepEqual(h.judged, [ROOT, ROOT]);
  assert.equal(record.ran.length, 1);
  const second = record.ran[0] as Ran;
  assert.deepEqual(second.listing, ["facts.json", "issues.md", "previous-answer.json", "rules.md", "source"]);
  assert.match(second.issues, /^# What the watch refused in your previous answer\n\n- level: must be an integer from 1 to 5\n$/);
  assert.equal((JSON.parse(second.previous) as { level: number }).level, 9, "the answer as the judge gave it");
  assert.match(second.prompt, /previous-answer\.json/);
  assert.match(second.prompt, /issues\.md/);
  assert.match(second.prompt, new RegExp(`You judge one contract, \`${idOf(ROOT)}\``), "the whole job again, then the repair");
  assert.equal(evaluationOf(h, "root").trustlessity.level, 4);
  assert.match(h.said[0] ?? "", /9 turns/, "the turns of both runs");
  assert.match(h.said[0] ?? "", /\$0\.50 at API prices/, "and their cost");
  assert.match(h.said[0] ?? "", /repaired once/);
});

test("an answer that fails twice fails the contract, naming the problems of the second answer and the cost of both rounds; the judge is asked no third time", async () => {
  const h = harness({ [ROOT]: { name: "Root", level: 4 } });
  repairing(h, 2);
  const outcomes: ContractOutcome[] = [];
  await judgeTree(h.env, newTreeRun([entry()]), entry(), new Date(), async (o) => void outcomes.push(o));
  assert.deepEqual(h.judged, [ROOT, ROOT]);
  const failed = outcomes.find((o) => o.kind === "failed");
  assert.ok(failed?.kind === "failed");
  assert.match(failed.reason, /the answer did not pass validation, after one repair: level: must be an integer from 1 to 5/);
  assert.equal(failed.costUsd, 0.5);
  assert.deepEqual(h.held.concat(h.landed), []);
});

test("an answer that is valid the first time is not repaired, and a judge that fails or an answer that holds a secret is not asked again", async () => {
  const good = harness({ [ROOT]: { name: "Root", level: 4 } });
  await run(good);
  assert.deepEqual(good.judged, [ROOT]);
  const broken = harness({ [ROOT]: { name: "Root", level: 4 } });
  broken.env.judge = async () => ({ ok: false, error: "the judge failed", stdout: "", stderr: "" }) as JudgeRun;
  await run(broken);
  assert.equal(stateOf(broken, ROOT)?.status, "failed");
  const leaky = harness({ [ROOT]: { name: "Root", level: 4 } });
  leaky.env.secrets.push("sk-ant-oat01-this-is-a-secret-token");
  const judge = leaky.env.judge;
  let asked = 0;
  leaky.env.judge = async (job, prompt) => {
    asked += 1;
    const answered = await judge(job, prompt);
    const answer = { ...(answered.answer as object), summary: "sk-ant-oat01-this-is-a-secret-token", level: 9 };
    return { ...answered, answer, stdout: JSON.stringify({ structured_output: answer }) };
  };
  await run(leaky);
  assert.equal(asked, 1);
  assert.equal(stateOf(leaky, ROOT)?.status, "failed");
  assert.doesNotMatch(stateOf(leaky, ROOT)?.lastError ?? "", /sk-ant/);
});

test("a repair that lists the problems lists at most forty, and says how many more there were", async () => {
  const h = harness({ [ROOT]: { name: "Root", level: 4 } });
  const record = { issues: "" };
  const judge = h.env.judge;
  let n = 0;
  h.env.judge = async (job, prompt) => {
    n += 1;
    const answered = await judge(job, prompt);
    if (n === 2) record.issues = readFileSync(path.join(job.input, "issues.md"), "utf8");
    const answer = n === 1 ? { ...(answered.answer as { functions: unknown[] }), functions: (answered.answer as { functions: { selector: string }[] }).functions.map((f) => ({ ...f, does: "safe free level 3" })) } : answered.answer;
    return { ...answered, answer, stdout: JSON.stringify({ structured_output: answer }) };
  };
  await run(h);
  const lines = record.issues.split("\n").filter((l) => l.startsWith("- "));
  assert.ok(lines.length <= 41, String(lines.length));
  assert.match(record.issues, /- \(and \d+ more\)\n$/);
  assert.ok(lines.every((l) => l.length <= 410));
});
