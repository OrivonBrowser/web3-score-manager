import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { integrationIds } from "../../src/integration-ids.ts";
import { loadConfig } from "../config.ts";
import { bundleRoot, offeredBy, orivonSource } from "../integration-input.ts";
import { link, writeTree } from "./support.ts";

const temp = (): string => mkdtempSync(path.join(tmpdir(), "integration-input-"));
const hex = (text: string): string => createHash("sha256").update(text).digest("hex");

const FILES: Record<string, string> = { "node.js": "export const serve = () => 1;\n", "lib.js": "export const pure = 2;\n", "a b.html": "<p>x</p>\n" };
const DECLARATIONS = [
  { id: "eth", name: "A node", type: "network-node", codes: ["ETH_0_1"], entry: "node.js" },
  { id: "find", name: "A search", type: "search", url: "https://example.com/?q={query}" },
  { id: "pure", name: "A library", type: "library", library: "pure", module: "lib.js", hash: hex(FILES["lib.js"]!) },
];

/** A made-up build with a true published hash tree. */
function site(declarations: unknown = DECLARATIONS, files: Record<string, string> = FILES): string {
  const dir = temp();
  const all: Record<string, string> = { ...files, ".well-known/orivon.json": JSON.stringify({ integrations: declarations }) };
  writeTree(dir, all);
  const leaves = Object.keys(all).map((rel) => ({ path: `/${rel.split("/").map(encodeURIComponent).join("/")}`, content: Buffer.from(all[rel]!) }));
  writeFileSync(path.join(dir, ".well-known", "orivon-ddoc.json"), JSON.stringify({ bundleHash: bundleRoot(leaves), leaves: Object.fromEntries(leaves.map((l) => [l.path, "unused"])) }));
  return dir;
}

const problem = (dir: string): string => {
  const result = offeredBy(dir);
  assert.ok("problem" in result, "expected a problem");
  return result.problem;
};

test("the bundle hash is Orivon's: its first frozen vector", () => {
  const files = [
    { path: "/.well-known/orivon.json", content: '{"orivonApiVersion":0}' },
    { path: "/index.html", content: "<!doctype html><title>a</title>" },
    { path: "/app.js", content: "console.log(1)" },
  ].map((f) => ({ path: f.path, content: Buffer.from(f.content) }));
  assert.equal(bundleRoot(files), "sha256:2ff5baaa794301118be4270755686fd1438501332ab3b1a199af90815ca4c4fd");
});

test("each integration of a site has the identifier the ids command gives it", () => {
  const dir = site();
  const result = offeredBy(dir);
  assert.ok("offered" in result);
  assert.deepEqual(result.offered.map((o) => o.id), integrationIds(dir));
  assert.deepEqual(result.offered.map((o) => o.declarationId), ["eth", "find", "pure"]);
  assert.match(result.offered[0]!.id, /^integration:[0-9a-f]{64}#eth$/);
});

test("a hash tree that does not give the files' hash is refused", () => {
  const dir = site();
  writeFileSync(path.join(dir, "node.js"), "something else");
  assert.match(problem(dir), /do not give the bundle hash/);
});

test("a file identifier must be the hash of the file the declaration starts", () => {
  const other = site([{ ...DECLARATIONS[2], module: "node.js" }]);
  assert.match(problem(other), /does not give/);
  const absent = site([{ ...DECLARATIONS[2], hash: hex("not here") }]);
  assert.match(problem(absent), /does not give/);
});

test("a symlink is not followed", () => {
  const outside = temp();
  writeTree(outside, { "node.js": FILES["node.js"]!, "orivon.json": JSON.stringify({ integrations: DECLARATIONS }) });
  const file = site();
  rmSync(path.join(file, "node.js"));
  link(path.join(outside, "node.js"), path.join(file, "node.js"));
  assert.match(problem(file), /does not hold/);
  const manifest = site();
  rmSync(path.join(manifest, ".well-known", "orivon.json"));
  link(path.join(outside, "orivon.json"), path.join(manifest, ".well-known", "orivon.json"));
  assert.match(problem(manifest), /refused/);
  const ddoc = site();
  rmSync(path.join(ddoc, ".well-known", "orivon-ddoc.json"));
  link(path.join(file, ".well-known", "orivon-ddoc.json"), path.join(ddoc, ".well-known", "orivon-ddoc.json"));
  assert.match(problem(ddoc), /no hash tree/);
});

test("an oversized manifest, a repeated id and 17 declarations are problems", () => {
  const big = site();
  writeFileSync(path.join(big, ".well-known", "orivon.json"), `{"x":"${"a".repeat(1024 * 1024)}"}`);
  assert.match(problem(big), /refused/);
  assert.match(problem(site([DECLARATIONS[1], DECLARATIONS[1]])), /twice/);
  assert.match(problem(site(Array.from({ length: 17 }, (_, i) => ({ ...DECLARATIONS[1], id: `s${i}` })))), /more than 16/);
  assert.match(problem(site([])), /no integrations/);
  assert.match(problem(site([{ id: "x", type: "unheard-of" }])), /skips every/);
});

test("a declaration Orivon skips is left out, and a name that is not plain text is replaced by the id", () => {
  const result = offeredBy(site([{ id: "bad", type: "unheard-of" }, { ...DECLARATIONS[1], name: "a\u202eb" }]));
  assert.ok("offered" in result);
  assert.deepEqual(result.offered.map((o) => o.name), ["find"]);
});

/** A release tarball with the things the watch must leave out. */
function tarball(tag: string): Buffer {
  const root = temp();
  const top = `orivon-mvp-${tag}`;
  writeTree(path.join(root, top), {
    "src/main.ts": `export const tag = "${tag}";\n`,
    "src/big.ts": "a".repeat(600 * 1024),
    "src/blob.ts": "a\0b",
    "src/image.png": "png",
    "resources/wit/x.wit": "package x;\n",
    "resources/other/y.txt": "y",
    "docs/architecture/a.md": "# a\n",
    "docs/planning/b.md": "# b\n",
    "README.md": "# r\n",
    LICENSE: "l\n",
    "package.json": "{}",
  });
  link("/etc/passwd", path.join(root, top, "src", "link.ts"));
  link("/etc", path.join(root, top, "src", "etc"));
  writeFileSync(path.join(root, "evil.ts"), "evil");
  const out = path.join(temp(), "release.tar.gz");
  execFileSync("tar", ["-czf", out, "-C", root, "-P", "--transform", `s,^evil.ts$,${top}/../../escaped.ts,`, top, "evil.ts"]);
  return readFileSync(out);
}

function fakeFetch(tag: () => string, asked: string[]): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = String(input);
    asked.push(url);
    if (url.endsWith("/releases/latest")) return new Response(JSON.stringify({ tag_name: tag() }));
    return new Response(new Uint8Array(tarball(tag())));
  }) as typeof fetch;
}

const walk = (dir: string): string[] =>
  readdirSync(dir, { recursive: true, withFileTypes: true }).filter((d) => !d.isDirectory()).map((d) => path.relative(dir, path.join(d.parentPath, d.name))).sort();

test("an archive with a path that climbs out is refused whole, and nothing of it is kept", async () => {
  const base = temp();
  const config = loadConfig({ ORIVON_SOURCE_DIR: path.join(base, "source") });
  let tag = "v1";
  const asked: string[] = [];
  const deps = { fetch: fakeFetch(() => tag, asked) };
  // tar refuses the member that climbs out and exits with an error.
  await assert.rejects(orivonSource(config, deps), /could not be unpacked/);
  assert.ok(!existsSync(path.join(base, "escaped.ts")) && !existsSync(path.join(base, "source", "escaped.ts")));
  assert.deepEqual(readdirSync(path.join(base, "source")), []);
});

test("a release is kept without links, large or binary files, downloaded once a tag, two tags kept", async () => {
  const base = temp();
  const config = loadConfig({ ORIVON_SOURCE_DIR: path.join(base, "source") });
  let tag = "v1";
  const asked: string[] = [];
  const clean = (async (input: string | URL | Request) => {
    const url = String(input);
    asked.push(url);
    if (url.endsWith("/releases/latest")) return new Response(JSON.stringify({ tag_name: tag }));
    const root = temp();
    const top = `orivon-mvp-${tag}`;
    writeTree(path.join(root, top), { "src/main.ts": "x\n", "src/big.ts": "a".repeat(600 * 1024), "src/blob.ts": "a\0b", "src/image.png": "png", "resources/wit/x.wit": "p\n", "resources/other/y.txt": "y", "docs/architecture/a.md": "a\n", "docs/planning/b.md": "b\n", "README.md": "r\n", LICENSE: "l\n", "package.json": "{}" });
    link("/etc/passwd", path.join(root, top, "src", "link.ts"));
    link("/etc", path.join(root, top, "src", "etc"));
    const out = path.join(temp(), "r.tar.gz");
    execFileSync("tar", ["-czf", out, "-C", root, top]);
    return new Response(new Uint8Array(readFileSync(out)));
  }) as typeof fetch;
  const first = await orivonSource(config, { fetch: clean });
  assert.equal(first.tag, "v1");
  assert.deepEqual(walk(first.dir), ["LICENSE", "README.md", "docs/architecture/a.md", "resources/wit/x.wit", "src/main.ts"]);
  assert.match(asked[1]!, /^https:\/\/codeload\.github\.com\/OrivonBrowser\/orivon-mvp\/tar\.gz\/refs\/tags\/v1$/);
  await orivonSource(config, { fetch: clean });
  assert.equal(asked.length, 3, "a tag that is held is not downloaded again");
  for (const next of ["v2", "v3"]) {
    tag = next;
    await new Promise((resolve) => setTimeout(resolve, 20));
    await orivonSource(config, { fetch: clean });
  }
  assert.deepEqual(readdirSync(path.join(base, "source")).sort(), ["v2", "v3"]);
});

test("a tag that is not a folder name is refused", async () => {
  const config = loadConfig({ ORIVON_SOURCE_DIR: path.join(temp(), "source") });
  await assert.rejects(orivonSource(config, { fetch: fakeFetch(() => "../x", []) }), /no tag/);
});
