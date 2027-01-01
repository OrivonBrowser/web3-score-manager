import assert from "node:assert/strict";
import { test } from "node:test";
import { tempDir } from "../../test/support.ts";
import { contractStanding, emptyState, loadState, markContractNotified, markNotified, recordContractDone, recordContractFailure, recordDone, recordFailure, runErrorDue, saveState, shouldSkip, shouldSkipContract } from "../state.ts";
import { writeTree } from "./support.ts";

const T = "2026-10-21T10:00:00Z";

test("a missing or damaged state file is an empty state", () => {
  const dir = tempDir();
  assert.deepEqual(loadState(dir), emptyState());
  writeTree(dir, { "state.json": "{not json" });
  assert.deepEqual(loadState(dir), emptyState());
});

test("state round-trips", () => {
  const dir = tempDir();
  const state = emptyState();
  recordDone(state, "a.eth", "cid:x", "held", T, "attila-watch/a-x");
  state.pendingPublish = true;
  saveState(dir, state);
  assert.deepEqual(loadState(dir), state);
});

test("held builds are skipped; failures only after the attempts are used; a new CID starts over", () => {
  const state = emptyState();
  recordDone(state, "a.eth", "cid:x", "held", T);
  assert.equal(shouldSkip(state, "a.eth", "cid:x", 3), true);
  assert.equal(shouldSkip(state, "a.eth", "cid:y", 3), false);
  assert.equal(shouldSkip(state, "other.eth", "cid:x", 3), false);

  recordFailure(state, "b.eth", "cid:x", "failed", "boom", T, 3);
  recordFailure(state, "b.eth", "cid:x", "rejected", "boom", T, 3);
  assert.equal(shouldSkip(state, "b.eth", "cid:x", 3), false);
  recordFailure(state, "b.eth", "cid:x", "failed", "boom", T, 3);
  assert.equal(shouldSkip(state, "b.eth", "cid:x", 3), true);
  assert.equal(shouldSkip(state, "b.eth", "cid:z", 3), false);
  assert.equal(recordFailure(state, "b.eth", "cid:z", "failed", "again", T, 3).attempts, 1);
});

test("a failure is announced the first time and when giving up, not in between", () => {
  const state = emptyState();
  const first = recordFailure(state, "a.eth", "cid:x", "failed", "e", T, 3);
  assert.deepEqual([first.notify, first.givingUp], [true, false]);
  markNotified(state, "a.eth");
  const second = recordFailure(state, "a.eth", "cid:x", "failed", "e", T, 3);
  assert.deepEqual([second.notify, second.attempts], [false, 2]);
  const last = recordFailure(state, "a.eth", "cid:x", "failed", "e", T, 3);
  assert.deepEqual([last.notify, last.givingUp], [true, true]);
});

test("a failure whose message was not sent is announced again", () => {
  const state = emptyState();
  recordFailure(state, "a.eth", "cid:x", "failed", "e", T, 5);
  assert.equal(recordFailure(state, "a.eth", "cid:x", "failed", "e", T, 5).notify, true);
});

test("a run-level crash is reported at most once in 24 hours", () => {
  const state = emptyState();
  const now = new Date("2026-10-21T12:00:00Z");
  assert.equal(runErrorDue(state, now), true);
  state.lastRunError = { at: "2026-10-21T03:00:00Z", message: "x" };
  assert.equal(runErrorDue(state, now), false);
  assert.equal(runErrorDue(state, new Date("2026-10-22T04:00:00Z")), true);
});

const ID = "caip10:eip155:1:0x1c06846bfca7bef5988b2c11dfa0562250935c7f";
const WHAT = { identifier: ID, codeHash: `0x${"a".repeat(64)}`, basis: "verified" };

test("the contracts' state round-trips, and an earlier state file with none loads", () => {
  const dir = tempDir();
  const state = emptyState();
  recordContractDone(state, ID, WHAT, "held", T, "attila-watch/store-aaaaaaaaaaaa");
  recordContractFailure(state, "caip10:eip155:1:0x00000000000000000000000000000000000000aa", WHAT, "boom", T, 3);
  saveState(dir, state);
  assert.deepEqual(loadState(dir), state);
  writeTree(dir, { "state.json": JSON.stringify({ sites: {} }) });
  assert.deepEqual(loadState(dir).contracts, {});
  writeTree(dir, { "state.json": JSON.stringify({ sites: {}, contracts: { [ID]: { identifier: ID, status: "applied" } } }) });
  assert.deepEqual(loadState(dir).contracts, {}, "an entry that lacks what it was judged for is not trusted");
});

test("a contract judged for this code, held or landed, is skipped; changed code, or a source that arrived, is not", () => {
  const state = emptyState();
  assert.equal(shouldSkipContract(state, ID, WHAT, 3), false);
  recordContractDone(state, ID, WHAT, "held", T);
  assert.equal(shouldSkipContract(state, ID, WHAT, 3), true);
  assert.equal(shouldSkipContract(state, ID, { ...WHAT, codeHash: `0x${"b".repeat(64)}` }, 3), false);
  assert.equal(shouldSkipContract(state, ID, { ...WHAT, identifier: `evmcode:eip155:1:0x${"c".repeat(64)}:0x${"d".repeat(40)}` }, 3), false);
  assert.equal(shouldSkipContract(state, ID, { ...WHAT, basis: "no-source" }, 3), false, "a verdict made without the source stands only until the source arrives");
  recordContractDone(state, ID, WHAT, "applied", T);
  assert.equal(shouldSkipContract(state, ID, WHAT, 3), true);
});

test("a contract that failed is retried until it has used its attempts, then left alone until its code changes", () => {
  const state = emptyState();
  assert.deepEqual(recordContractFailure(state, ID, WHAT, "boom", T, 3), { attempts: 1, givingUp: false, notify: true });
  markContractNotified(state, ID);
  assert.equal(shouldSkipContract(state, ID, WHAT, 3), false);
  assert.deepEqual(recordContractFailure(state, ID, WHAT, "boom", T, 3), { attempts: 2, givingUp: false, notify: false });
  assert.deepEqual(recordContractFailure(state, ID, WHAT, "boom", T, 3), { attempts: 3, givingUp: true, notify: true });
  assert.equal(shouldSkipContract(state, ID, WHAT, 3), true);
  assert.equal(recordContractFailure(state, ID, { ...WHAT, codeHash: `0x${"b".repeat(64)}` }, "again", T, 3).attempts, 1);
});

const REGISTRY = "caip10:eip155:1:0xdd1dece58eb7a5cebf8c1e0834b7ed4096e7ed20";
const RECORD = {
  slug: "store",
  name: "OrivonStore",
  level: 3,
  relies: [REGISTRY],
  via: `${REGISTRY}@2`,
  proofs: [
    { power: "upgrade", reads: [{ signature: "roleCount(uint256)", args: ["0"], expect: "1" }], why: "No holder of the upgrade role.", held: true },
    { power: "unregister", reads: [{ signature: "roleCount(uint256)", args: ["1"], expect: { mask: `0x${"f".repeat(64)}`, equals: `0x${"0".repeat(64)}` } }], why: "No holder of the unregister role.", held: false },
  ],
};

test("what a verdict relied on, its level and its proofs are kept with the contract and round-trip", () => {
  const dir = tempDir();
  const state = emptyState();
  recordContractDone(state, ID, WHAT, "applied", T, undefined, RECORD);
  assert.deepEqual(state.contracts[ID], { ...WHAT, status: "applied", attempts: 1, firstSeen: T, lastTry: T, notified: true, ...RECORD });
  saveState(dir, state);
  assert.deepEqual(loadState(dir), state);
  recordContractDone(state, ID, WHAT, "applied", T, undefined, { slug: "store", name: "OrivonStore", level: 2, relies: [], via: "" });
  assert.equal(state.contracts[ID]?.proofs, undefined, "a later verdict that holds no proof keeps none of the earlier one");
  recordContractFailure(state, ID, WHAT, "boom", T, 3);
  assert.equal(state.contracts[ID]?.level, undefined, "a failure holds no verdict");
});

test("an entry's extras are read back only in the form they were written: anything else is left out, and the entry stays", () => {
  const dir = tempDir();
  const entry = { ...WHAT, status: "applied", attempts: 1, firstSeen: T, lastTry: T, notified: true };
  const bad = { level: 9, relies: "x", slug: 1, name: 4, via: 2, proofs: [{ power: "upgrade", reads: [{ signature: 1 }], why: "x", held: "yes" }] };
  writeTree(dir, { "state.json": JSON.stringify({ sites: {}, contracts: { [ID]: { ...entry, ...bad } } }) });
  assert.deepEqual(loadState(dir).contracts[ID], entry);
  writeTree(dir, { "state.json": JSON.stringify({ sites: {}, contracts: { [ID]: { ...entry, relies: [REGISTRY, 3] } } }) });
  assert.equal(loadState(dir).contracts[ID]?.relies, undefined, "a list with a thing that is not an id is not a list");
});

test("a list of proofs is kept whole or not at all: one that is half there is left out, and so is a mask that is half there", () => {
  const dir = tempDir();
  const entry = { ...WHAT, status: "applied", attempts: 1, firstSeen: T, lastTry: T, notified: true, ...RECORD };
  const read = (proofs: unknown) => {
    writeTree(dir, { "state.json": JSON.stringify({ sites: {}, contracts: { [ID]: { ...entry, proofs } } }) });
    return loadState(dir).contracts[ID]?.proofs;
  };
  assert.deepEqual(read(RECORD.proofs), RECORD.proofs);
  assert.equal(read([RECORD.proofs[0], { ...RECORD.proofs[1], held: "no" }]), undefined, "one bad proof drops the list: a list with one missing would read as a contract with fewer powers proven");
  assert.equal(read([{ ...RECORD.proofs[0], power: 4 }]), undefined);
  assert.equal(read([{ ...RECORD.proofs[0], reads: [{ signature: "x()", args: [], expect: { mask: "0xff" } }] }]), undefined, "a mask with no `equals`");
  assert.equal(read([{ ...RECORD.proofs[0], reads: [{ signature: "x()", args: [1], expect: "0" }] }]), undefined);
  assert.equal(read("upgrade"), undefined);
});

test("a verdict stands when it was made for this code, with its dependencies and level on record; one from before those were kept does not", () => {
  const state = emptyState();
  assert.equal(contractStanding(state, ID, WHAT, 3), undefined);
  recordContractDone(state, ID, WHAT, "applied", T);
  assert.equal(contractStanding(state, ID, WHAT, 3), undefined, "no dependencies on record: judged again, since a verdict now says what the contract relies on");
  recordContractDone(state, ID, WHAT, "held", T, undefined, RECORD);
  assert.deepEqual(contractStanding(state, ID, WHAT, 3), { ...RECORD, status: "held" });
  assert.equal(contractStanding(state, ID, { ...WHAT, codeHash: `0x${"b".repeat(64)}` }, 3), undefined);
  recordContractFailure(state, ID, WHAT, "boom", T, 3);
  recordContractFailure(state, ID, WHAT, "boom", T, 3);
  recordContractFailure(state, ID, WHAT, "boom", T, 3);
  assert.equal(contractStanding(state, ID, WHAT, 3), undefined, "a contract that gave up has no verdict to stand on");
});
