import assert from "node:assert/strict";
import { test } from "node:test";
import { compileProvider } from "../src/build.ts";
import { validateSource } from "../src/validate.ts";
import { SHA_A, makeProvider, website } from "./support.ts";

const ID = "caip10:eip155:1:0x1c06846bfca7bef5988b2c11dfa0562250935c7f";
const HASH = `0x${"6".repeat(64)}`;

function operation(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { subject: "operation", ids: [ID], name: "Store", evaluated: "2026-11-19", trustlessity: { level: 3 }, codeHash: HASH, ...extra };
}

const messages = (value: unknown, subject: "operation" | "website" = "operation") =>
  validateSource(value, "f.json", subject).issues.map((i) => `${i.path}: ${i.message}`);

test("a source operation evaluation may record the code hash it judged", () => {
  const result = validateSource(operation(), "f.json", "operation");
  assert.deepEqual(result.issues, []);
  assert.equal(result.evaluation?.codeHash, HASH);
});

test("the code hash is 0x and 64 lowercase hex characters", () => {
  for (const codeHash of ["6".repeat(64), `0x${"6".repeat(63)}`, `0x${"6".repeat(65)}`, `0x${"A".repeat(64)}`, 7, null]) {
    assert.ok(messages(operation({ codeHash })).some((m) => m.startsWith("codeHash:") && /0x and 64 lowercase hex/.test(m)), String(codeHash));
  }
});

test("the code hash is allowed only on an operation evaluation", () => {
  const issues = messages(website({ codeHash: HASH, ids: [SHA_A] }), "website");
  assert.ok(issues.some((m) => m.startsWith("codeHash:") && /only on an operation/.test(m)), issues.join(" | "));
});

test("build drops the code hash: it is source-only and never published", () => {
  const dir = makeProvider([["operation", "store", operation()]]);
  const files = compileProvider(dir);
  const bucket = [...files].find(([name]) => name.startsWith("score/operation/"));
  assert.ok(bucket, "the operation bucket is built");
  assert.ok(!bucket[1].includes("codeHash"));
  assert.ok(!bucket[1].includes(HASH));
  assert.ok(bucket[1].includes(ID));
});
