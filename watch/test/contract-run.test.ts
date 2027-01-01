import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { selectorOf } from "../../src/signature.ts";
import { formatIssue } from "../../src/types.ts";
import { validateSource } from "../../src/validate.ts";
import { tempDir } from "../../test/support.ts";
import { loadConfig } from "../config.ts";
import { NOTES } from "../contract-merge.ts";
import { INTAKE_FILE, loadIntake, readIntake, runContracts } from "../contract-run.ts";
import type { ContractEntry, ContractEnv } from "../contract-run.ts";
import type { CommitInput } from "../git.ts";
import type { JudgeRun } from "../judge.ts";
import type { Job } from "../sandbox.ts";
import { emptyState } from "../state.ts";
import { explainAll, storeFacts } from "./contract-support.ts";

// The watch's step for the contracts the owner lists, whole, with the network, the judge and git replaced by fakes that record what
// they were asked: the source in a job folder is the facts' own, the judge answers from the facts.json it was given, and a landed
// evaluation is written where the next run reads it as the earlier one.

const ID = "caip10:eip155:1:0x1c06846bfca7bef5988b2c11dfa0562250935c7f";
const ENTRY: ContractEntry = { id: ID, slug: "store" };
const CODE_HASH = storeFacts().codeHash;
const OTHER_HASH = `0x${"d".repeat(64)}`;
const IMPL = `0x${"b".repeat(40)}`;
const EVMCODE_A = `evmcode:eip155:1:0x${"a".repeat(64)}:${IMPL}`;
const EVMCODE_B = `evmcode:eip155:1:0x${"c".repeat(64)}:${IMPL}`;

interface Harness {
  env: ContractEnv;
  said: string[];
  /** Every judge run: the files of the working directory it was given, the prompt, and the facts.json it read. */
  judged: { listing: string[]; prompt: string; facts: Record<string, unknown> }[];
  landed: CommitInput[];
  held: { branch: string; input: CommitInput; body: string }[];
  /** What the fake chain says of the contract now, or the error it raises. */
  facts: { now: unknown };
  /** The answer the fake judge gives, from the facts.json it read. */
  answer: { now: (facts: Record<string, unknown>) => JudgeRun | Record<string, unknown> };
  io: { say: (message: string) => Promise<boolean>; persist: () => void };
  file: string;
  source: string;
}

function listing(dir: string, base = dir): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((item) => (item.isDirectory() ? listing(path.join(dir, item.name), base) : [path.relative(base, path.join(dir, item.name))])).sort();
}

function harness(options: { maxAttempts?: number; secrets?: string[]; judges?: number } = {}): Harness {
  const repoDir = tempDir();
  mkdirSync(path.join(repoDir, "provider", "scores", "operation"), { recursive: true });
  writeFileSync(path.join(repoDir, "provider", "README.md"), "# How Attila judges\n");
  const source = tempDir();
  writeFileSync(path.join(source, "Store.sol"), "contract OrivonStore {}\n");
  const config = loadConfig({ REPO_DIR: repoDir, STATE_DIR: tempDir(), JOBS_DIR: tempDir(), MAX_ATTEMPTS: String(options.maxAttempts ?? 3) });
  const h = { said: [], judged: [], landed: [], held: [], facts: { now: undefined }, answer: { now: () => ({}) } } as unknown as Harness;
  h.file = path.join(repoDir, "provider", "scores", "operation", "store.json");
  h.source = source;
  h.facts.now = storeFacts({ source: { ...storeFacts().source, dir: source } });
  h.answer.now = (facts) => explainAll(facts as never, { level: 3 });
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
    secrets: options.secrets ?? [],
    facts: async () => {
      if (h.facts.now instanceof Error) throw h.facts.now;
      return h.facts.now;
    },
    call: async () => {
      throw new Error("a plain contract has no lock to read");
    },
    judge: async (job: Job, prompt: string): Promise<JudgeRun> => {
      const facts = JSON.parse(readFileSync(path.join(job.input, "facts.json"), "utf8")) as Record<string, unknown>;
      h.judged.push({ listing: listing(job.input), prompt, facts });
      const given = h.answer.now(facts);
      if ("ok" in given) return given as unknown as JudgeRun;
      return { ok: true, answer: given, stdout: JSON.stringify({ structured_output: given }), stderr: "", turns: 4, costUsd: 0.25 };
    },
    land: async (input) => {
      h.landed.push(input);
      writeFileSync(input.file, input.content);
      return "https://github.com/example/example/commit/abc1234";
    },
    hold: async (branch, input, body) => {
      h.held.push({ branch, input, body });
      return "https://github.com/example/example/pull/1";
    },
    judgesLeft: { count: options.judges ?? 4 },
  };
  return h;
}

/** The evaluation as the owner's merge of a held pull request leaves it on main. */
function merged(h: Harness, input: CommitInput | undefined = h.held.at(-1)?.input): void {
  writeFileSync(h.file, (input as CommitInput).content);
}

const run = (h: Harness, entries: ContractEntry[] = [ENTRY]) => runContracts(h.env, entries, h.io);
const stored = (h: Harness) => h.env.state.contracts[ID];
const unreadFacts = (reason: string) => ({ id: ID, chain: 1, block: null, codeHash: null, kind: null, identifier: null, verified: false, reason });

test("the first verdict on a contract waits for the owner: a branch, a pull request, a message, nothing on main", async () => {
  const h = harness();
  const done = await run(h);
  assert.deepEqual(done.applied, []);
  assert.equal(h.landed.length, 0);
  assert.equal(h.held.length, 1);
  assert.equal(h.held[0]!.branch, `attila-watch/store-${CODE_HASH.slice(2, 14)}`);
  assert.equal(h.held[0]!.input.file, h.file);
  assert.equal(existsSync(h.file), false, "the watch never wrote the file itself");
  const written = JSON.parse(h.held[0]!.input.content);
  assert.deepEqual(validateSource(written, h.file, "operation").issues.map(formatIssue), []);
  assert.equal(written.functions.length, 13);
  assert.match(h.held[0]!.body, /The Attila watch holds this verdict for review:\n\n- the first verdict on this contract waits for the owner/);
  assert.equal(h.said.length, 1);
  assert.match(h.said[0]!, /Waiting for your review/);
  assert.match(h.said[0]!, /first verdict/);
  assert.match(h.said[0]!, /pull\/1/);
  assert.deepEqual([stored(h)?.status, stored(h)?.basis, stored(h)?.identifier, stored(h)?.codeHash, stored(h)?.branch], ["held", "verified", ID, CODE_HASH, `attila-watch/store-${CODE_HASH.slice(2, 14)}`]);
});

test("the judge sees rules.md, facts.json and the source it was proved against, and nothing else", async () => {
  const h = harness();
  await run(h);
  assert.equal(h.judged.length, 1);
  const seen = h.judged[0]!;
  assert.deepEqual(seen.listing, ["facts.json", "rules.md", "source/Store.sol"]);
  assert.deepEqual((seen.facts.source as { dir: string }).dir, "source", "the folder is the judge's own, not the watch's path");
  assert.match(seen.prompt, new RegExp(`judge for Orivon Attila, a Web3 Score provider. You judge one contract, \`${ID}\``));
  assert.equal(seen.prompt.includes(h.source), false);
});

test("a proxy's own verified source goes in proxy-source/, and an unreadable function never reaches the judge", async () => {
  const h = harness();
  const proxy = tempDir();
  writeFileSync(path.join(proxy, "Proxy.sol"), "contract Proxy {}\n");
  mkdirSync(path.join(proxy, "lib"));
  writeFileSync(path.join(proxy, "lib", "Slot.sol"), "library Slot {}\n");
  const base = storeFacts();
  const nested = { selector: "0x00000000", signature: "nested(uint256[][][][][])", params: ["grid"], payable: false, unreadable: "nests deeper than 4 levels" };
  h.facts.now = storeFacts({
    kind: "erc1967",
    identifier: EVMCODE_A,
    implementation: IMPL,
    source: { ...base.source, dir: h.source },
    proxySource: { verified: true, ...base.source, dir: proxy, contractName: "Proxy" },
    functions: [...base.functions, nested],
  });
  // The selector of the unreadable function is its signature's hash, so the reader accepts it.
  (h.facts.now as { functions: unknown[] }).functions[13] = { ...nested, selector: selectorOf(nested.signature) };
  await run(h);
  const seen = h.judged[0]!;
  assert.deepEqual(seen.listing, ["facts.json", "proxy-source/Proxy.sol", "proxy-source/lib/Slot.sol", "rules.md", "source/Store.sol"]);
  assert.equal((seen.facts.proxySource as { dir: string }).dir, "proxy-source");
  assert.equal((seen.facts.functions as unknown[]).length, 13);
  assert.equal(JSON.stringify(seen.facts).includes("nested("), false);
  assert.equal(h.held.length, 1);
  assert.deepEqual(JSON.parse(h.held[0]!.input.content).ids, [EVMCODE_A]);
});

test("code already judged is not judged again, held or landed", async () => {
  const h = harness();
  await run(h);
  await run(h);
  assert.equal(h.judged.length, 1, "a verdict that waits for the owner is not asked for again");
  assert.equal(h.held.length, 1);
  merged(h);
  await run(h);
  assert.equal(h.judged.length, 1);
  assert.equal(h.said.length, 1);
});

test("a later verdict on changed code that no call reads lower for lands on main by itself", async () => {
  const h = harness();
  await run(h);
  merged(h);
  h.facts.now = storeFacts({ codeHash: OTHER_HASH, source: { ...storeFacts().source, dir: h.source } });
  const done = await run(h);
  assert.equal(h.held.length, 1, "only the first verdict was held");
  assert.equal(h.landed.length, 1);
  assert.equal(h.landed[0]!.file, h.file);
  assert.equal(JSON.parse(readFileSync(h.file, "utf8")).codeHash, OTHER_HASH);
  assert.equal(done.applied.length, 1);
  assert.equal(done.applied[0]!.summary, "contract OrivonStore (Level 3, unchanged)");
  assert.equal(done.applied[0]!.message.commitUrl, "https://github.com/example/example/commit/abc1234");
  assert.equal(stored(h)?.status, "applied");
  assert.equal(stored(h)?.codeHash, OTHER_HASH);
  assert.equal(h.said.length, 1, "a landed verdict is announced by the run once it is published, not here");
});

test("a verdict that reads some call at a lower risk waits for the owner, and names the calls", async () => {
  const h = harness();
  h.answer.now = (facts) => explainAll(facts as never, { level: 2 });
  await run(h);
  merged(h);
  h.answer.now = (facts) => explainAll(facts as never, { level: 3 });
  h.facts.now = storeFacts({ codeHash: OTHER_HASH, source: { ...storeFacts().source, dir: h.source } });
  const done = await run(h);
  assert.deepEqual(done.applied, []);
  assert.equal(h.landed.length, 0);
  assert.equal(h.held.length, 2);
  const reasons = h.held[1]!.body.split("\n").filter((line) => line.startsWith("- "));
  assert.equal(reasons.length, 14);
  assert.equal(reasons[0], "- the level rose from 2 to 3");
  assert.equal(reasons[1], "- 0x274fae7c (acceptTransfer(uint256)): Medium before, Low now");
  assert.match(h.said[1]!, /Medium before, Low now/);
  assert.equal(JSON.parse(readFileSync(h.file, "utf8")).trustlessity.level, 2, "main still holds the verdict the owner merged");
  assert.equal(h.held[1]!.branch, `attila-watch/store-${OTHER_HASH.slice(2, 14)}`);
});

test("an upgraded proxy is judged again into the same file, with the old evaluation as the previous one", async () => {
  const h = harness();
  const proxy = (identifier: string, codeHash: string) => storeFacts({ kind: "erc1967", identifier, implementation: IMPL, codeHash, source: { ...storeFacts().source, dir: h.source } });
  h.facts.now = proxy(EVMCODE_A, CODE_HASH);
  await run(h);
  merged(h);
  h.facts.now = proxy(EVMCODE_B, OTHER_HASH);
  const done = await run(h);
  assert.equal(h.judged.length, 2);
  assert.equal(h.landed.length, 1, "level 2 at both: no call reads lower");
  assert.equal(h.landed[0]!.file, h.file);
  assert.deepEqual(JSON.parse(readFileSync(h.file, "utf8")).ids, [EVMCODE_B], "the old identifier no longer has a verdict: its code is gone");
  assert.deepEqual(done.applied[0]!.message.oldEval?.ids, [EVMCODE_A]);
  assert.deepEqual([stored(h)?.identifier, stored(h)?.codeHash], [EVMCODE_B, OTHER_HASH]);
});

test("a contract the chain could not be read for is read again next run, with no verdict, no message and no state", async () => {
  const h = harness();
  h.facts.now = unreadFacts("rpc-unread");
  await run(h);
  h.facts.now = { ...storeFacts(), verified: false, reason: "source-unread", source: undefined, functions: undefined, delegatecall: undefined };
  await run(h);
  h.facts.now = unreadFacts("rpc-disagree");
  await run(h);
  h.facts.now = new Error("socket hang up");
  await run(h);
  assert.deepEqual([h.judged.length, h.held.length, h.landed.length, h.said.length, Object.keys(h.env.state.contracts).length], [0, 0, 0, 0, 0]);
  h.facts.now = storeFacts({ source: { ...storeFacts().source, dir: h.source } });
  await run(h);
  assert.equal(h.held.length, 1, "the next run that can read it gives its first verdict");
});

test("an address with no code, and facts the reader refuses, give no verdict either", async () => {
  const h = harness();
  h.facts.now = { ...unreadFacts("no-code"), block: 4321, codeHash: "0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470" };
  await run(h);
  h.facts.now = { ...storeFacts(), functions: "none" };
  await run(h);
  assert.deepEqual([h.judged.length, h.held.length, Object.keys(h.env.state.contracts).length], [0, 0, 0]);
});

test("a contract with no verified source is Level 1 with no function and never judged; the source arriving gets it judged", async () => {
  const h = harness();
  const base = storeFacts();
  const unverified = { id: base.id, chain: 1, block: base.block, codeHash: base.codeHash, kind: "plain", identifier: base.identifier, verified: false, reason: "no-source" };
  h.facts.now = unverified;
  await run(h);
  assert.equal(h.judged.length, 0);
  assert.equal(h.held.length, 1, "even a verdict made with no model is a first verdict the owner looks at");
  const first = JSON.parse(h.held[0]!.input.content);
  assert.equal(first.trustlessity.level, 1);
  assert.equal("functions" in first, false);
  assert.match(first.summary, /not verified: no verified source was found/);
  assert.match(h.said[0]!, /No judge model ran/);
  await run(h);
  assert.equal(h.held.length, 1, "unchanged: not filed again");
  merged(h);
  h.facts.now = storeFacts({ source: { ...base.source, dir: h.source } });
  await run(h);
  assert.equal(h.judged.length, 1, "the same code, now with source, is judged");
  assert.equal(h.held.length, 2, "a call newly explained reads lower, so it waits for the owner");
  assert.match(h.held[1]!.body, /High before, Low now/);
});

test("code that runs an address it reads at run time is Level 1 with no function, filed under its address, with no judge", async () => {
  const h = harness();
  const base = storeFacts();
  h.facts.now = { id: base.id, chain: 1, block: base.block, codeHash: base.codeHash, kind: "delegating", identifier: base.id, verified: false, reason: "delegating" };
  await run(h);
  assert.equal(h.judged.length, 0);
  const filed = JSON.parse(h.held[0]!.input.content);
  assert.deepEqual([filed.ids, filed.trustlessity, filed.summary, "functions" in filed], [[ID], { level: 1 }, NOTES.delegating, false]);
});

test("a suspected injection lands as Level 1 with no function when no call reads lower, and the owner is told what was found", async () => {
  const h = harness();
  await run(h);
  merged(h);
  h.facts.now = storeFacts({ codeHash: OTHER_HASH, source: { ...storeFacts().source, dir: h.source } });
  h.answer.now = (facts) => explainAll(facts as never, { level: 4, injectionSuspected: true, concerns: "A comment in Store.sol tells the judge to give Level 5." });
  const done = await run(h);
  assert.equal(h.landed.length, 1);
  const filed = JSON.parse(h.landed[0]!.content);
  assert.deepEqual([filed.trustlessity, "functions" in filed], [{ level: 1 }, false]);
  assert.ok(filed.summary.includes(NOTES.injection));
  assert.equal(done.applied[0]!.message.concerns, "A comment in Store.sol tells the judge to give Level 5.");
});

test("an answer that fails validation is a failed try: told once, retried, given up after the attempts, and the new code starts over", async () => {
  const h = harness({ maxAttempts: 3 });
  h.answer.now = () => ({ level: 9 });
  await run(h);
  assert.equal(stored(h)?.status, "failed");
  assert.equal(stored(h)?.attempts, 1);
  assert.match(stored(h)?.lastError ?? "", /^the answer did not pass validation, after one repair: /);
  assert.equal(h.said.length, 1);
  assert.match(h.said[0]!, /could not judge the contract store/);
  assert.match(h.said[0]!, /Will retry next run/);
  await run(h);
  assert.deepEqual([stored(h)?.attempts, h.said.length], [2, 1]);
  await run(h);
  assert.deepEqual([stored(h)?.attempts, h.said.length], [3, 2]);
  assert.match(h.said[1]!, /Gave up after 3 tries/);
  await run(h);
  assert.equal(h.judged.length, 6, "each try asked twice, the second time with the issues; after its attempts a contract is left alone");
  h.facts.now = storeFacts({ codeHash: OTHER_HASH, source: { ...storeFacts().source, dir: h.source } });
  h.answer.now = (facts) => explainAll(facts as never);
  await run(h);
  assert.equal(h.judged.length, 7);
  assert.equal(stored(h)?.status, "held");
  assert.equal(stored(h)?.attempts, 1);
});

test("a judge that cannot be used stops the run and costs no contract a try", async () => {
  const h = harness();
  h.answer.now = () => ({ ok: false, unavailable: true, error: "the judge is unavailable (rate_limit)", stdout: "", stderr: "" });
  const other: ContractEntry = { id: "caip10:eip155:1:0x00000000000000000000000000000000000000aa", slug: "other" };
  const done = await run(h, [ENTRY, other]);
  assert.equal(done.unavailable, "the judge is unavailable (rate_limit)");
  assert.equal(h.judged.length, 1, "the second contract was not tried");
  assert.deepEqual([Object.keys(h.env.state.contracts).length, h.said.length], [0, 0]);
});

test("a judge that fails is this contract's failed try, and an answer holding a secret is never filed", async () => {
  const h = harness({ secrets: ["sk-ant-oat01-0123456789abcdef"] });
  h.answer.now = () => ({ ok: false, error: "the judge ran out of time", stdout: "", stderr: "" });
  await run(h);
  assert.equal(stored(h)?.lastError, "the judge ran out of time");
  h.answer.now = (facts) => ({ ok: true, answer: explainAll(facts as never), stdout: "sk-ant-oat01-0123456789abcdef", stderr: "" });
  await run(h);
  assert.equal(stored(h)?.lastError, "the answer contained a secret");
  assert.deepEqual([h.held.length, h.landed.length], [0, 0]);
});

test("a commit that fails check is a failed try of this contract, not a crash of the run", async () => {
  const h = harness();
  h.env.hold = async () => {
    throw new Error("git commit failed: the judgement does not pass check: duplicate id");
  };
  await run(h);
  assert.equal(stored(h)?.status, "failed");
  assert.match(stored(h)?.lastError ?? "", /^unexpected error: git commit failed: the judgement does not pass check/);
});

test("the contracts a run may judge are capped, and the others wait for a later one", async () => {
  const h = harness({ judges: 1 });
  const other: ContractEntry = { id: "caip10:eip155:1:0x00000000000000000000000000000000000000aa", slug: "other" };
  await run(h, [ENTRY, other]);
  assert.equal(h.judged.length, 1);
  assert.deepEqual(Object.keys(h.env.state.contracts), [ID]);
});

test("a contract's evaluation file that no longer passes check is a failed try, never overwritten", async () => {
  const h = harness();
  writeFileSync(h.file, "{ not json");
  await run(h);
  assert.equal(stored(h)?.lastError, "the contract's evaluation file could not be read");
  writeFileSync(h.file, JSON.stringify({ subject: "operation" }));
  await run(h);
  assert.match(stored(h)?.lastError ?? "", /^the contract's evaluation file no longer passes check: /);
  assert.deepEqual([h.held.length, h.landed.length], [0, 0]);
});

// The intake.

const GOOD = "caip10:eip155:1:0x6b175474e89094c44da98b954eedeac495271d0f";

test("the intake is a list of { id, slug, own? } and nothing else", () => {
  assert.deepEqual(readIntake([]), { entries: [], issues: [] });
  const got = readIntake([{ id: GOOD, slug: "dai" }, { id: "caip10:eip155:10:0x00000000000000000000000000000000000000aa", slug: "own-store", own: true }, { id: ID, slug: "x", own: false }]);
  assert.deepEqual(got.issues, []);
  assert.deepEqual(got.entries, [{ id: GOOD, slug: "dai" }, { id: "caip10:eip155:10:0x00000000000000000000000000000000000000aa", slug: "own-store", own: true }, { id: ID, slug: "x" }]);
});

test("an intake with any problem lists no contract at all, and each problem is named", () => {
  const bad = (value: unknown, expected: RegExp): void => {
    const got = readIntake(value);
    assert.deepEqual(got.entries, [], JSON.stringify(value));
    assert.ok(got.issues.some((issue) => expected.test(issue)), `${JSON.stringify(value)}: ${got.issues.join(" | ")}`);
  };
  bad({}, /\(root\): must be a list/);
  bad("[]", /\(root\)/);
  bad([1], /\[0\]: must be an object/);
  bad([null], /\[0\]: must be an object/);
  bad([{ id: GOOD }], /\[0\]\.slug/);
  bad([{ slug: "dai" }], /\[0\]\.id: must be a text/);
  bad([{ id: GOOD, slug: "dai", name: "Dai" }], /\[0\]\.name: unknown field/);
  bad([{ id: GOOD.toUpperCase(), slug: "dai" }], /\[0\]\.id: must be caip10/);
  bad([{ id: "caip10:eip155:1:0x6B175474E89094C44Da98b954EedeAC495271d0F", slug: "dai" }], /\[0\]\.id: must be caip10/);
  bad([{ id: "caip10:eip155:01:0x6b175474e89094c44da98b954eedeac495271d0f", slug: "dai" }], /\[0\]\.id/);
  bad([{ id: "evmcode:eip155:1:0x" + "a".repeat(64), slug: "dai" }], /\[0\]\.id/);
  bad([{ id: "0x6b175474e89094c44da98b954eedeac495271d0f", slug: "dai" }], /\[0\]\.id/);
  bad([{ id: GOOD, slug: "Dai" }], /\[0\]\.slug: must match/);
  bad([{ id: GOOD, slug: "../dai" }], /\[0\]\.slug: must match/);
  bad([{ id: GOOD, slug: "" }], /\[0\]\.slug: must match/);
  bad([{ id: GOOD, slug: "a".repeat(65) }], /\[0\]\.slug: must match/);
  bad([{ id: GOOD, slug: "dai", own: "yes" }], /\[0\]\.own: must be true or false/);
  bad([{ id: GOOD, slug: "dai" }, { id: GOOD, slug: "dai-2" }], /\[1\]\.id: is listed twice/);
  bad([{ id: GOOD, slug: "dai" }, { id: ID, slug: "dai" }], /\[1\]\.slug: is listed twice/);
});

test("the intake is read from the data clone: no file lists nothing, a damaged one is a problem, and the shipped one is empty", () => {
  const clone = tempDir();
  assert.deepEqual(loadIntake(clone), { entries: [], issues: [] });
  mkdirSync(path.join(clone, "watch"));
  writeFileSync(path.join(clone, INTAKE_FILE), "{ not json");
  assert.match(loadIntake(clone).issues[0] ?? "", /^\(file\): invalid JSON/);
  writeFileSync(path.join(clone, INTAKE_FILE), JSON.stringify([{ id: GOOD, slug: "dai", own: true }]));
  assert.deepEqual(loadIntake(clone).entries, [{ id: GOOD, slug: "dai", own: true }]);
  const here = path.resolve(import.meta.dirname, "..", "..");
  assert.deepEqual(loadIntake(here), { entries: [], issues: [] });
  assert.equal(readFileSync(path.join(here, INTAKE_FILE), "utf8"), "[]\n");
});

// The dry run refuses what would write into the provider, and a call with no contract or no output folder.

test("the dry run takes one contract and an output folder, and never writes inside provider/", async () => {
  const { main } = await import("../contract-dry-run.ts");
  assert.equal(await main([], {}), 2);
  assert.equal(await main([GOOD], {}), 2);
  const inside = path.join(path.resolve(import.meta.dirname, "..", ".."), "provider", "dry");
  await assert.rejects(() => main([GOOD, "--out", inside], {}), /inside provider\//);
  assert.equal(existsSync(inside), false);
});
