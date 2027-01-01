import assert from "node:assert/strict";
import { test } from "node:test";
import { bucketOf } from "../src/bucket.ts";

const VECTORS: [string, string][] = [
  ["sha256:26054c511f3394b66c6a022a48d82e559d637ac4b111657482ec6b7a7447fbcf", "4c"],
  ["sha256:b6761c9738dab8dae6c3ac00c9d048e26992ebbd5f095601f1b8e4782ee24cb2", "da"],
  ["cid:bafybeieqer67ojhi6q3eiatmrcu3r3mqjehn7hwit2satqjfnljo65fb4q", "c6"],
  ["arw:7hY2dQxLwq0tZ5Nf_3vKpB8mR1cJ4sEoUaGiTkWnXyA", "68"],
  ["btmh:12200123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef", "26"],
  ["btih:0123456789abcdef0123456789abcdef01234567", "4f"],
  // The copy identifier of Orivon ID's resolver (R1): a clone of ENS's PermissionedResolver, tied to its implementation.
  ["evmcode:eip155:1:0xff57f28f656c69868fdeb4be6c6384dcab4ca2063756ff519b823536d862b82b:0xfaa23592aca10a6d8875b18ea86954e8eb6d8d72", "c7"],
];

test("bucket test vectors at 2 hex characters", () => {
  for (const [id, bucket] of VECTORS) assert.equal(bucketOf(id, 2), bucket);
});

test("bucket widths follow the full hash prefix", () => {
  assert.equal(bucketOf(VECTORS[0]![0], 8), "4c965259");
  assert.equal(bucketOf(VECTORS[1]![0], 4), "daf1");
  assert.equal(bucketOf(VECTORS[2]![0], 1), "c");
});

test("the evmcode vector hashes to c7727d07 and sits in bucket c7", () => {
  const id = "evmcode:eip155:1:0xff57f28f656c69868fdeb4be6c6384dcab4ca2063756ff519b823536d862b82b:0xfaa23592aca10a6d8875b18ea86954e8eb6d8d72";
  assert.equal(bucketOf(id, 8), "c7727d07");
  assert.equal(bucketOf(id, 2), "c7");
});
