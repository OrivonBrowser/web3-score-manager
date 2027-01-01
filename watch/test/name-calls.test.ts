import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { declarationHash, readEntry } from "../../src/name-call-declaration.ts";
import { GOOD, build, entryFor, world } from "../../test/name-calls-support.ts";
import { tempDir, writeJson } from "../../test/support.ts";
import type { Config } from "../config.ts";
import { GitError, commitEvaluation } from "../git.ts";
import { attachNameCalls, planNameCalls } from "../name-calls.ts";

// The watch's step for a build that declares a name system's contracts: read from the build's orivon.json, confirmed against the contract's
// verified source and the chain (answered here by fakes), and carried into the commit of the build's judgement.

const REGISTRY = `0x${"a1".padStart(40, "0")}`;
const ID = `caip10:eip155:1:${REGISTRY}`;

/** A build directory whose `.well-known/orivon.json` holds `manifest`. */
function siteOf(manifest: unknown): string {
  const dir = tempDir();
  writeJson(path.join(dir, ".well-known", "orivon.json"), manifest);
  return dir;
}

const manifestOf = (contracts: unknown[]): unknown => ({ name: "example", integrations: [{ id: "example-names", type: "name-resolution", contracts }] });

/** A data clone, as the watch keeps one: a provider directory, here with `evaluations` as [slug, value]. */
function cloneOf(evaluations: [string, unknown][] = []): { repoDir: string; stateDir: string } {
  const repoDir = tempDir();
  writeJson(path.join(repoDir, "provider", "provider.json"), { standard: "orivon-web3-score/1", name: "Test", bucketHexChars: 2 });
  for (const [slug, value] of evaluations) writeJson(path.join(repoDir, "provider", "scores", "operation", `${slug}.json`), value);
  return { repoDir, stateDir: tempDir() };
}

const registry = () => build("ExampleNames", REGISTRY);
const TIP = { signature: "tipRecord(bytes32,string,string)", shape: "set-record", args: [{ role: "name", as: "label-bytes32" }, { role: "key" }, { role: "value", as: "text" }], now: { signature: "recordOf(bytes32,string)", args: ["name", "key"], returns: "text" } };

test("a build that declares contracts the watch confirms gets the operation evaluation that lists their hash", async () => {
  const built = await registry();
  const entry = entryFor(built, Object.values(GOOD));
  const clone = cloneOf();
  const plan = await planNameCalls(clone, siteOf(manifestOf([entry])), "2026-11-13", world([built]));
  assert.equal(plan?.files.length, 1);
  const file = plan?.files[0];
  assert.equal(file?.file, path.join(clone.repoDir, "provider", "scores", "operation", `name-calls-1-${REGISTRY.slice(2, 10)}.json`));
  const written = JSON.parse(file?.content ?? "{}") as { ids: string[]; nameCalls: string[]; trustlessity: { level: number } };
  const read = readEntry(entry);
  assert.ok(read.ok);
  assert.deepEqual(written.nameCalls, [declarationHash(read.entry)]);
  assert.deepEqual(written.ids, [ID]);
  assert.equal(written.trustlessity.level, 2);
  assert.match(plan?.lines[0] ?? "", /example-names \.example 0x0+a1: confirmed \(9 calls, block 1234\)/);
  assert.equal(existsSync(file?.file ?? ""), false, "the plan writes nothing");
});

test("a declaration that fails the reading gets no evaluation and a line with the reason", async () => {
  const built = await registry();
  const plan = await planNameCalls(cloneOf(), siteOf(manifestOf([entryFor(built, [TIP])])), "2026-11-13", world([built]));
  assert.deepEqual(plan?.files, []);
  assert.match(plan?.lines[0] ?? "", /refused, calls-out tipRecord\(bytes32,string,string\)/);
});

test("the hash goes into the evaluation the contract already has, which keeps what it says", async () => {
  const built = await registry();
  const clone = cloneOf([["registry", { subject: "operation", ids: [ID], name: "Example registry", evaluated: "2026-11-01", trustlessity: { level: 4 }, summary: "Kept." }]]);
  const plan = await planNameCalls(clone, siteOf(manifestOf([entryFor(built, [GOOD.claim])])), "2026-11-13", world([built]));
  assert.equal(plan?.files.length, 1);
  assert.equal(plan?.files[0]?.file, path.join(clone.repoDir, "provider", "scores", "operation", "registry.json"));
  const written = JSON.parse(plan?.files[0]?.content ?? "{}") as Record<string, unknown>;
  assert.equal(written.summary, "Kept.");
  assert.deepEqual(written.trustlessity, { level: 4 });
  assert.equal((written.nameCalls as string[]).length, 1);
});

test("a build with no readable manifest, or none that declares contracts, is left alone", async () => {
  const built = await registry();
  const deps = world([built]);
  const clone = cloneOf();
  assert.equal(await planNameCalls(clone, tempDir(), "2026-11-13", deps), undefined);
  const broken = tempDir();
  mkdirSync(path.join(broken, ".well-known"));
  writeFileSync(path.join(broken, ".well-known", "orivon.json"), "{ not json");
  assert.equal(await planNameCalls(clone, broken, "2026-11-13", deps), undefined);
  assert.equal(await planNameCalls(clone, siteOf({ name: "x", integrations: [{ id: "plain", type: "name-resolution" }, { id: "other", type: "library", contracts: [entryFor(built, [GOOD.claim])] }] }), "2026-11-13", deps), undefined);
  const linked = tempDir();
  const elsewhere = siteOf(manifestOf([entryFor(built, [GOOD.claim])]));
  mkdirSync(path.join(linked, ".well-known"));
  symlinkSync(path.join(elsewhere, ".well-known", "orivon.json"), path.join(linked, ".well-known", "orivon.json"));
  assert.equal(await planNameCalls(clone, linked, "2026-11-13", deps), undefined, "a symlink is not followed");
});

test("the judgement's commit carries the evaluations and their lines, and the same judgement without contracts is unchanged", async () => {
  const built = await registry();
  const clone = cloneOf();
  const input = { file: path.join(clone.repoDir, "provider", "scores", "website", "app.json"), content: "{}\n", subject: "Judge app", body: "Level 3 -> 3." };
  const attached = await attachNameCalls(clone, siteOf(manifestOf([entryFor(built, [GOOD.claim])])), "2026-11-13", input, world([built]));
  assert.equal(attached.input.extra?.length, 1);
  assert.equal(attached.input.file, input.file);
  assert.equal(attached.input.subject, "Judge app");
  assert.ok(attached.input.body.startsWith("Level 3 -> 3.\n\nName calls the build declares, read by the watch:\n- example-names .example"));
  assert.equal(attached.lines.length, 1);
  const bare = await attachNameCalls(clone, tempDir(), "2026-11-13", input, world([built]));
  assert.deepEqual(bare, { input, lines: [] });
});

test("a node or service that is down leaves the judgement's commit as it was", async () => {
  const built = await registry();
  const clone = cloneOf();
  const input = { file: path.join(clone.repoDir, "provider", "scores", "website", "app.json"), content: "{}\n", subject: "Judge app", body: "b" };
  const deps = world([built]);
  deps.chain.pin = async () => {
    throw new Error("socket hang up");
  };
  const attached = await attachNameCalls(clone, siteOf(manifestOf([entryFor(built, [GOOD.claim])])), "2026-11-13", input, deps);
  assert.deepEqual(attached, { input, lines: [] });
});

// The commit.

function repoWith(nodeBin: string): { config: Config; tracked: string; added: string } {
  const repoDir = tempDir();
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repoDir, stdio: "pipe" });
  git("init", "-q");
  const tracked = path.join(repoDir, "provider", "scores", "operation", "registry.json");
  mkdirSync(path.dirname(tracked), { recursive: true });
  writeFileSync(tracked, "original\n");
  git("add", ".");
  git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "start");
  const config = { repoDir, appDir: repoDir, nodeBin, gitName: "t", gitEmail: "t@example.com", githubToken: undefined, deployKey: undefined } as unknown as Config;
  return { config, tracked, added: path.join(repoDir, "provider", "scores", "website", "app.json") };
}

test("one commit holds the judged evaluation and the operation evaluations beside it, new directories included", async () => {
  const { config, tracked, added } = repoWith("/bin/true");
  const created = path.join(config.repoDir, "provider", "scores", "operation", "name-calls-1-000000a1.json");
  await commitEvaluation(config, { file: added, content: "{}\n", subject: "Judge app", body: "b", extra: [{ file: tracked, content: "changed\n" }, { file: created, content: "{}\n" }] });
  const names = execFileSync("git", ["show", "--name-only", "--format=", "HEAD"], { cwd: config.repoDir, encoding: "utf8" }).trim().split("\n").sort();
  assert.deepEqual(names, ["provider/scores/operation/name-calls-1-000000a1.json", "provider/scores/operation/registry.json", "provider/scores/website/app.json"]);
  assert.equal(readFileSync(tracked, "utf8"), "changed\n");
});

test("a commit that fails check undoes the extra files too", async () => {
  const { config, tracked, added } = repoWith("/bin/false");
  const created = path.join(config.repoDir, "provider", "scores", "operation", "name-calls-1-000000a1.json");
  await assert.rejects(commitEvaluation(config, { file: added, content: "{}\n", subject: "s", body: "b", extra: [{ file: tracked, content: "changed\n" }, { file: created, content: "{}\n" }] }), GitError);
  assert.equal(readFileSync(tracked, "utf8"), "original\n");
  assert.equal(existsSync(created), false);
  assert.equal(existsSync(added), false);
});
