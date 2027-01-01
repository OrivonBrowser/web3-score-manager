import assert from "node:assert/strict";
import { test } from "node:test";
import type { FunctionExplanation } from "../../src/types.ts";
import { functionRisk, functionRisks, gateContract, riskDrops } from "../contract-gate.ts";

const fn = (selector: string, flags: { movesValue?: boolean; grantsPower?: boolean } = {}): FunctionExplanation => ({
  selector,
  signature: `f${selector.slice(2)}()`,
  params: [],
  does: "Change a setting",
  movesValue: flags.movesValue ?? false,
  grantsPower: flags.grantsPower ?? false,
});

const A = "0x00000001";
const B = "0x00000002";
const C = "0x00000003";
const evaluation = (level: number, functions: FunctionExplanation[]) => ({ trustlessity: { level, privacy: false }, functions });

test("the risk of an explained call follows the browser's rule: Low needs Level 3 and no flag, Medium a flag or Level 2, High the rest", () => {
  assert.equal(functionRisk(3, fn(A)), "low");
  assert.equal(functionRisk(5, fn(A)), "low");
  assert.equal(functionRisk(3, fn(A, { movesValue: true })), "medium");
  assert.equal(functionRisk(4, fn(A, { grantsPower: true })), "medium");
  assert.equal(functionRisk(2, fn(A)), "medium");
  assert.equal(functionRisk(2, fn(A, { movesValue: true })), "medium");
  assert.equal(functionRisk(1, fn(A)), "high");
  assert.equal(functionRisk(1, fn(A, { movesValue: true })), "high");
  assert.equal(functionRisk(3, undefined), "high");
  assert.equal(functionRisk(undefined, fn(A)), "high");
});

test("a function that holds a key the reader does not know is never Low", () => {
  const unknown = { ...fn(A), risk: "low" } as FunctionExplanation;
  assert.equal(functionRisk(3, unknown), "medium");
  assert.equal(functionRisk(1, unknown), "high");
});

test("functionRisks lists the explained selectors of an evaluation, and nothing for no evaluation", () => {
  assert.deepEqual([...functionRisks(evaluation(3, [fn(A), fn(B, { movesValue: true })]))], [[A, "low"], [B, "medium"]]);
  assert.deepEqual([...functionRisks(undefined)], []);
  assert.deepEqual([...functionRisks({ trustlessity: { level: 3, privacy: false } })], []);
});

test("riskDrops is empty when nothing reads lower", () => {
  const same = evaluation(3, [fn(A), fn(B, { movesValue: true })]);
  assert.deepEqual(riskDrops(same, evaluation(3, [fn(A), fn(B, { movesValue: true })])), []);
});

test("a call that is explained now and was not is a drop", () => {
  assert.deepEqual(riskDrops(evaluation(3, [fn(A)]), evaluation(3, [fn(A), fn(B, { movesValue: true })])), [B]);
  assert.deepEqual(riskDrops(evaluation(3, [fn(A)]), evaluation(3, [fn(A), fn(B)])), [B]);
});

test("a flag that goes is a drop, at any level of 2 or more", () => {
  assert.deepEqual(riskDrops(evaluation(3, [fn(A, { movesValue: true })]), evaluation(3, [fn(A)])), [A]);
  assert.deepEqual(riskDrops(evaluation(3, [fn(A, { movesValue: true, grantsPower: true })]), evaluation(3, [fn(A, { movesValue: true })])), []);
  assert.deepEqual(riskDrops(evaluation(3, [fn(A, { grantsPower: true })]), evaluation(3, [fn(A, { movesValue: true })])), []);
  assert.deepEqual(riskDrops(evaluation(2, [fn(A, { movesValue: true })]), evaluation(2, [fn(A, { movesValue: true })])), []);
});

test("a level that rises past 2 or past 3 lowers every call the rise reaches", () => {
  const functions = [fn(A), fn(B, { movesValue: true }), fn(C)];
  assert.deepEqual(riskDrops(evaluation(2, functions), evaluation(3, functions)), [A, C]);
  assert.deepEqual(riskDrops(evaluation(1, functions), evaluation(2, functions)), [A, B, C]);
  assert.deepEqual(riskDrops(evaluation(1, functions), evaluation(3, functions)), [A, B, C]);
  assert.deepEqual(riskDrops(evaluation(3, functions), evaluation(5, functions)), []);
  assert.deepEqual(riskDrops(evaluation(4, functions), evaluation(5, functions)), []);
});

test("a level that falls, a flag that appears and a call that is no longer explained are never drops", () => {
  const functions = [fn(A), fn(B)];
  assert.deepEqual(riskDrops(evaluation(3, functions), evaluation(2, functions)), []);
  assert.deepEqual(riskDrops(evaluation(3, functions), evaluation(1, functions)), []);
  assert.deepEqual(riskDrops(evaluation(3, functions), evaluation(3, [fn(A, { movesValue: true }), fn(B)])), []);
  assert.deepEqual(riskDrops(evaluation(3, functions), evaluation(3, [fn(A)])), []);
});

test("with no previous evaluation every call that reads below High is a drop", () => {
  assert.deepEqual(riskDrops(undefined, evaluation(3, [fn(A), fn(B, { movesValue: true })])), [A, B]);
  assert.deepEqual(riskDrops(undefined, evaluation(1, [fn(A)])), []);
  assert.deepEqual(riskDrops(undefined, evaluation(2, [fn(A, { movesValue: true })])), [A]);
  assert.deepEqual(riskDrops(undefined, evaluation(3, [])), []);
});

test("a drop in one call and a rise in another list only the first, in the next evaluation's order", () => {
  const previous = evaluation(3, [fn(A, { movesValue: true }), fn(B), fn(C, { grantsPower: true })]);
  const next = evaluation(3, [fn(C), fn(A), fn(B, { movesValue: true })]);
  assert.deepEqual(riskDrops(previous, next), [C, A]);
});

test("the first verdict on a contract always waits for the owner, whatever it says", () => {
  assert.deepEqual(gateContract(undefined, evaluation(3, [fn(A)])), { action: "hold", reasons: ["the first verdict on this contract waits for the owner"] });
  assert.equal(gateContract(undefined, evaluation(1, [])).action, "hold");
});

test("a later verdict lands by itself when no call reads lower, and a level that falls or a call that goes does not stop it", () => {
  const before = evaluation(3, [fn(A), fn(B, { movesValue: true })]);
  assert.deepEqual(gateContract(before, evaluation(3, [fn(A), fn(B, { movesValue: true })])), { action: "apply", reasons: [] });
  assert.equal(gateContract(before, evaluation(1, [])).action, "apply");
  assert.deepEqual(gateContract(evaluation(2, []), evaluation(4, [])), { action: "hold", reasons: ["the level rose from 2 to 4"] });
  assert.equal(gateContract(before, evaluation(2, [fn(A)])).action, "apply");
});

test("a later verdict with a call that reads lower waits, naming each call with its risk before and after", () => {
  const before = evaluation(2, [fn(A), fn(B, { movesValue: true })]);
  const got = gateContract(before, evaluation(3, [fn(A), fn(B, { movesValue: true }), fn(C)]));
  assert.equal(got.action, "hold");
  assert.deepEqual(got.reasons, ["the level rose from 2 to 3", `${A} (f00000001()): Medium before, Low now`, `${C} (f00000003()): High before, Low now`]);
  assert.deepEqual(gateContract(evaluation(1, [fn(A)]), evaluation(2, [fn(A)])).reasons, ["the level rose from 1 to 2", `${A} (f00000001()): High before, Medium now`]);
});
