import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { MANIFEST_MAX_BYTES, readSiteManifest } from "../manifest.ts";
import { declaredNamesOf } from "../declared-names.ts";
import { tempDir, writeJson } from "../../test/support.ts";

// A build's `.well-known/orivon.json` is read as hostile data, and what it declares is confirmed before it is listed.

const BUILD = "cid:bafybeigrz2dlt3mjuhwvhmfvvuqwzghjgbvvyicpvmoqe2wlu3azgp2pjy";
const OTHER = "cid:bafybeidyp3vmtzz3dcvxbnvrmmoyoo5hvj5mbtbwokfmktzjvaloefsypu";

/** A build folder whose manifest is `manifest`. */
function siteOf(manifest: unknown): string {
  const dir = tempDir();
  writeJson(path.join(dir, ".well-known", "orivon.json"), manifest);
  return dir;
}

const answers = (table: Record<string, string>) => async (name: string): Promise<string> => {
  const answer = table[name];
  if (answer === undefined) throw new Error(`${name} answered 404`);
  return answer;
};

test("a regular manifest is read as parsed, and a build with none says so", () => {
  const site = siteOf({ domain: "app.orivon.eth", otherDomains: ["app.orivonstack.eth"] });
  assert.deepEqual(readSiteManifest(site), { kind: "manifest", value: { domain: "app.orivon.eth", otherDomains: ["app.orivonstack.eth"] } });
  assert.deepEqual(readSiteManifest(tempDir()), { kind: "none" });
  const bare = tempDir();
  mkdirSync(path.join(bare, ".well-known"));
  assert.deepEqual(readSiteManifest(bare), { kind: "none" });
  assert.deepEqual(readSiteManifest(path.join(bare, "missing")), { kind: "none" });
});

test("a symlink, a folder, a big file and text that is not JSON are refused, whatever they point at", () => {
  const elsewhere = siteOf({ domain: "secret.eth" });
  const linkedFile = tempDir();
  mkdirSync(path.join(linkedFile, ".well-known"));
  symlinkSync(path.join(elsewhere, ".well-known", "orivon.json"), path.join(linkedFile, ".well-known", "orivon.json"));
  assert.match(JSON.stringify(readSiteManifest(linkedFile)), /not a regular file/);

  const linkedFolder = tempDir();
  symlinkSync(path.join(elsewhere, ".well-known"), path.join(linkedFolder, ".well-known"));
  assert.deepEqual(readSiteManifest(linkedFolder), { kind: "refused", reason: ".well-known is not a plain folder" });

  const folderAsFile = tempDir();
  mkdirSync(path.join(folderAsFile, ".well-known", "orivon.json"), { recursive: true });
  assert.match(JSON.stringify(readSiteManifest(folderAsFile)), /not a regular file/);

  const big = tempDir();
  mkdirSync(path.join(big, ".well-known"));
  writeFileSync(path.join(big, ".well-known", "orivon.json"), `{"domain":"a.eth","pad":"${"x".repeat(MANIFEST_MAX_BYTES)}"}`);
  assert.match(JSON.stringify(readSiteManifest(big)), /at most 1048576 bytes/);

  for (const text of ["{ not json", "", "\u0000", "[".repeat(200_000)]) {
    const broken = tempDir();
    mkdirSync(path.join(broken, ".well-known"));
    writeFileSync(path.join(broken, ".well-known", "orivon.json"), text);
    assert.deepEqual(readSiteManifest(broken), { kind: "refused", reason: "orivon.json is not JSON" });
  }
});

test("the names the manifest declares join the list when they resolve to the judged build", async () => {
  const site = siteOf({ domain: "app.orivonstack.eth", otherDomains: ["app.orivon.eth", "stale.orivon.eth", "web3.app.eth"], name: "ignored" });
  const plan = await declaredNamesOf(site, ["app.orivonstack.eth"], BUILD, answers({ "app.orivon.eth": BUILD, "stale.orivon.eth": OTHER, "web3.app.eth": BUILD }));
  assert.deepEqual(plan?.names, ["app.orivonstack.eth", "app.orivon.eth", "web3.app.eth"]);
  assert.deepEqual(plan?.added, ["app.orivon.eth", "web3.app.eth"]);
  assert.deepEqual(plan?.skipped.map(({ name }) => name), ["stale.orivon.eth"]);
  assert.deepEqual(plan?.held.map(({ name }) => name), ["web3.app.eth"]);
});

test("a build with no manifest has nothing to say; one the watch will not read adds nothing and says why", async () => {
  const resolve = answers({});
  assert.equal(await declaredNamesOf(tempDir(), ["a.eth"], BUILD, resolve), undefined);
  const linked = tempDir();
  symlinkSync(siteOf({ domain: "a.eth" }), path.join(linked, ".well-known"));
  const plan = await declaredNamesOf(linked, ["a.eth"], BUILD, resolve);
  assert.deepEqual(plan?.added, []);
  assert.deepEqual(plan?.names, ["a.eth"]);
  assert.deepEqual(plan?.notes, ["the build's .well-known is not a plain folder, so its declared names were not read"]);
});

test("a resolver that breaks leaves the judgement as it was", async () => {
  const plan = await declaredNamesOf(siteOf({ otherDomains: ["a.eth"] }), ["b.eth"], BUILD, async () => {
    throw new Error("socket hang up");
  });
  assert.deepEqual(plan?.added, []);
  assert.deepEqual(plan?.skipped, [{ name: "a.eth", reason: "could not be resolved: socket hang up" }]);
});
