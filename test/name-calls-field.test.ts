import assert from "node:assert/strict";
import { test } from "node:test";
import { renderSite } from "../src/build.ts";
import { bucketOf } from "../src/bucket.ts";
import type { LoadedEvaluation } from "../src/source.ts";
import type { SourceEvaluation } from "../src/types.ts";
import { validateSource } from "../src/validate.ts";
import { SHA_A, SHA_B } from "./support.ts";

const ID = "caip10:eip155:1:0x00000000000000000000000000000000000000aa";

const operation = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  subject: "operation",
  ids: [ID],
  name: "Example name registry",
  evaluated: "2026-11-13",
  trustlessity: { level: 3 },
  ...extra,
});

const messages = (value: unknown, dir: "operation" | "website" = "operation") => validateSource(value, "f.json", dir).issues.map((i) => `${i.path}: ${i.message}`);

test("an operation evaluation lists the declarations it confirms in nameCalls, as sha256 hashes", () => {
  assert.deepEqual(messages(operation({ nameCalls: [SHA_A, SHA_B] })), []);
  const read = validateSource(operation({ nameCalls: [SHA_A, SHA_B] }), "f.json", "operation").evaluation;
  assert.deepEqual(read?.nameCalls, [SHA_A, SHA_B]);
});

test("nameCalls is refused on another subject, when it is not a list of 1 to 16 distinct hashes, and when an entry is not sha256 and 64 lower-case hex digits", () => {
  const website = { subject: "website", ids: [SHA_A], name: "Example", evaluated: "2026-11-13", trustlessity: { level: 3, privacy: false }, nameCalls: [SHA_B] };
  assert.ok(messages(website, "website").some((m) => m.startsWith("nameCalls:")));
  for (const bad of ["x", [], {}, [SHA_A, SHA_A], [`sha256:${"A".repeat(64)}`], [`sha256:${"a".repeat(63)}`], [`${"a".repeat(64)}`], [7], Array.from({ length: 17 }, (_, i) => `sha256:${i.toString(16).padStart(64, "0")}`)]) {
    assert.ok(messages(operation({ nameCalls: bad })).some((m) => m.startsWith("nameCalls")), JSON.stringify(bad).slice(0, 60));
  }
  const sixteen = Array.from({ length: 16 }, (_, i) => `sha256:${i.toString(16).padStart(64, "0")}`);
  assert.deepEqual(messages(operation({ nameCalls: sixteen })), []);
});

test("the built bucket entry carries nameCalls, in the order the file lists them", () => {
  const read = validateSource(operation({ nameCalls: [SHA_B, SHA_A] }), "f.json", "operation").evaluation as SourceEvaluation;
  const loaded: LoadedEvaluation[] = [{ file: "f.json", slug: "f", subject: "operation", evaluation: read } as LoadedEvaluation];
  const site = renderSite({ standard: "orivon-web3-score/1", name: "T", bucketHexChars: 2 }, loaded);
  const bucket = JSON.parse(site.get(`score/operation/${bucketOf(ID, 2)}.json`) ?? "null") as { entries: { id: string; nameCalls?: string[] }[] };
  const entries = bucket.entries;
  assert.deepEqual(entries.find((e) => e.id === ID)?.nameCalls, [SHA_B, SHA_A]);
});
