import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { tempDir } from "../../test/support.ts";
import { spawnSync } from "node:child_process";
import { applyToList, dropRequest, emptyList, parseRequest, readRequests } from "../list.ts";
import { isEntryForm, isTarget, recognise } from "../target.ts";
import { nextSweep } from "../view-build.ts";

const CID = "bafybeib77kqm53u6qpfczltq56iqbswwtgxqi435e4redd3cdgydkvtbui";
const KEY = "k51qzi5uqu5dgtwmsgn9hnlo4oj2zkg6dealewvsaq9h9gwd454si59i0vpl0s";
const ADDRESS = "0x6B175474E89094C44Da98b954EedeAC495271d0F";
const first = (link: string): string => {
  const r = recognise(link);
  return r.ok ? `${r.options[0]!.type}:${r.options[0]!.target}` : `no: ${r.problem}`;
};

test("every way a person may paste one site comes to the same name", () => {
  for (const link of ["vitalik.eth", "https://vitalik.eth.limo/general/2024.html", "http://VITALIK.eth.link", "ipns://vitalik.eth", "https://vitalik.eth/", " <https://vitalik.eth.limo> ", "https://ipfs.io/ipns/vitalik.eth/"]) assert.equal(first(link), "website:vitalik.eth", link);
  for (const link of [`ipfs://${CID}`, `ipfs://${CID}/index.html`, `https://ipfs.io/ipfs/${CID}/`, `https://${CID}.ipfs.dweb.link/a`, `cid:${CID}`]) assert.equal(first(link), `website:cid:${CID}`, link);
  for (const link of ["docs.ipfs.tech", "https://docs.ipfs.tech/concepts/", "https://docs-ipfs-tech.ipns.dweb.link/"]) assert.equal(first(link), "website:ipns://docs.ipfs.tech", link);
  for (const link of [`ipns://${KEY}`, `https://${KEY}.ipns.dweb.link/`, `https://ipfs.io/ipns/${KEY}`]) assert.equal(first(link), `website:ipns://${KEY}`, link);
  for (const link of [ADDRESS, `eip155:1:${ADDRESS}`, `https://etherscan.io/address/${ADDRESS}#code`, `https://etherscan.io/token/${ADDRESS}`]) assert.equal(first(link), `operation:caip10:eip155:1:${ADDRESS.toLowerCase()}`, link);
  assert.equal(first("builtin:ethfs"), "integration:builtin:ethfs");
  assert.equal(first("integration:builtin:std-eth_0_1"), "integration:builtin:std-eth_0_1");
});

test("a site can also be followed for its integrations, and a domain asks for its DNSLink first", () => {
  const r = recognise("store.example.eth");
  assert.deepEqual(r.ok && r.options.map((o) => [o.type, o.periodic, o.needsDnslink]), [["website", true, undefined], ["integration", true, undefined]]);
  const d = recognise("https://docs.ipfs.tech");
  assert.deepEqual(d.ok && d.options.map((o) => o.needsDnslink), ["docs.ipfs.tech", "docs.ipfs.tech"]);
});

test("what cannot be scored says why", () => {
  for (const [link, why] of [
    ["", /Paste a link/], ["two words", /one link/], ["magnet:?xt=urn:btih:abc", /torrents/], ["https://github.com/a/b", /source code/], [`https://basescan.org/address/${ADDRESS}`, /chain 8453/],
    ["https://etherscan.io/", /one contract/], ["http://127.0.0.1:8080", /not an address/], ["http://localhost/", /not an address/], ["ipfs://nonsense", /not a valid CID/], ["javascript:alert(1)", /./], ["file:///etc/passwd", /./],
  ] as const) {
    const r = recognise(link);
    assert.equal(r.ok, false, link);
    assert.match(r.ok ? "" : r.problem, why, link);
  }
});

test("only the spelling recognise gives is a target", () => {
  assert.equal(isTarget({ type: "website", target: "vitalik.eth" }), true);
  assert.equal(isTarget({ type: "website", target: "docs.ipfs.tech" }), false);
  assert.equal(isTarget({ type: "website", target: "ipns://docs.ipfs.tech" }), true);
  assert.equal(isTarget({ type: "operation", target: "vitalik.eth" }), false);
  assert.equal(isTarget({ type: "connection", target: "vitalik.eth" }), false);
  assert.equal(isTarget({ type: "website", target: "https://vitalik.eth.limo/" }), false);
});

test("a request is written whole, read back oldest first, and a strange file is told apart", () => {
  const dir = path.join(tempDir(), "requests");
  dropRequest(dir, { action: "add", type: "website", target: "a.eth", pasted: "a.eth" });
  dropRequest(dir, { action: "sweep" });
  mkdirSync(path.join(dir, "folder"));
  writeFileSync(path.join(dir, `${Date.now()}-${"0".repeat(36)}.json`), JSON.stringify({ id: "0".repeat(36), at: new Date().toISOString(), action: "add", type: "website", target: "../../etc" }));
  const { waiting, bad } = readRequests(dir);
  assert.deepEqual(new Set(waiting.map((w) => w.request.action)), new Set(["add", "sweep"]));
  assert.equal(bad.length, 2);
  assert.ok("problem" in parseRequest({ id: "x" }));
  assert.ok("problem" in parseRequest([]));
});

test("the list: adding starts a paused one again, removing keeps it from coming back, deleting its score forgets it", () => {
  const at = "2027-01-01T00:00:00Z";
  const r = (action: "add" | "pause" | "resume" | "remove", deleteScore?: boolean) => ({ id: "", at, action, type: "website" as const, target: "a.eth", ...(deleteScore ? { deleteScore } : {}) });
  const added = applyToList(emptyList(), r("add"));
  assert.deepEqual(applyToList(added, r("add")).added.length, 1);
  const paused = applyToList(added, r("pause"));
  assert.deepEqual(paused.paused, ["website:a.eth"]);
  assert.deepEqual(applyToList(paused, r("add")).paused, []);
  assert.deepEqual(applyToList(added, r("remove")), { added: [], paused: ["website:a.eth"] });
  assert.deepEqual(applyToList(paused, r("remove", true)), { added: [], paused: [] });
});

test("the next full check follows the timer", () => {
  assert.equal(nextSweep(new Date("2027-01-01T12:10:00Z"), 3, 25), "2027-01-01T12:25:00.000Z");
  assert.equal(nextSweep(new Date("2027-01-01T12:30:00Z"), 3, 25), "2027-01-01T15:25:00.000Z");
  assert.equal(nextSweep(new Date("2027-01-01T23:59:00Z"), 3, 25), "2027-01-02T00:25:00.000Z");
});

test("every request names something an entry can be, whatever it asks", () => {
  const hex = "ab".repeat(32);
  for (const [type, target] of [["website", "a.eth"], ["website", `cid:${CID}`], ["website", `sha256:${hex}`], ["integration", "builtin:ethfs"], ["integration", "a.eth"], ["integration", "a.eth#swap-quotes"], ["integration", `cid:${CID}#x`], ["integration", `integration:${hex}#x`], ["integration", `sha256:${hex}`], ["operation", `caip10:eip155:1:${ADDRESS.toLowerCase()}`]] as const) assert.equal(isEntryForm({ type, target }), true, target);
  for (const [type, target] of [["operation", "caip10:x"], ["operation", "a.eth"], ["website", "../../etc/passwd"], ["website", "--help"], ["integration", "a.eth#../x"], ["integration", "builtin:../x"], ["connection", "a.eth"], ["website", "a.eth\nb"]] as const) assert.equal(isEntryForm({ type, target }), false, target);
  const request = (target: string) => parseRequest({ id: "0".repeat(36), at: "2027-01-01T00:00:00Z", action: "check", type: "operation", target });
  assert.ok("problem" in request("caip10:x"));
});

test("a named pipe or a flood of files in the folder does not stop the reader", { skip: spawnSync("mkfifo", ["--version"]).status !== 0 }, () => {
  const dir = path.join(tempDir(), "requests");
  mkdirSync(dir);
  spawnSync("mkfifo", [path.join(dir, `${Date.now()}-${"1".repeat(36)}.json`)]);
  assert.equal(readRequests(dir).bad.length, 1);
  for (let i = 0; i < 300; i++) writeFileSync(path.join(dir, `f${i}`), "x");
  const { waiting, bad } = readRequests(dir);
  assert.equal(waiting.length + bad.length, 200);
});

test("what a followed site or the repository still brings back stays paused when it is removed with its score", () => {
  const at = "2027-01-01T00:00:00Z";
  const one = { id: "", at, type: "integration" as const, target: "a.eth#x" };
  const removed = applyToList(emptyList(), { ...one, action: "remove", deleteScore: true }, true);
  assert.deepEqual(removed.paused, ["integration:a.eth#x"]);
  assert.deepEqual(applyToList(removed, { id: "", at, action: "add", type: "integration", target: "a.eth" }).paused, []);
});
