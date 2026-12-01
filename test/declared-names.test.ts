import assert from "node:assert/strict";
import { domainToASCII } from "node:url";
import { test } from "node:test";
import { describePlan, holdReasons, lookalikeWords, nameOf, parseDeclared, planDeclaredNames } from "../src/declared-names.ts";
import type { Declared } from "../src/declared-names.ts";
import { MAX_NAMES } from "../src/validate.ts";

// What a judged build declares in its manifest, which of it an evaluation takes, and what waits for the owner.

const BUILD = "cid:bafybeigrz2dlt3mjuhwvhmfvvuqwzghjgbvvyicpvmoqe2wlu3azgp2pjy";
const OTHER = "cid:bafybeidyp3vmtzz3dcvxbnvrmmoyoo5hvj5mbtbwokfmktzjvaloefsypu";

/** A resolver that answers from a table: a build id, or an error to throw. */
function resolver(table: Record<string, string | Error>): { resolve: (name: string) => Promise<string>; asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    resolve: async (name) => {
      asked.push(name);
      const answer = table[name];
      if (answer === undefined) throw new Error(`${name} answered 404`);
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
}

const declaring = (...hosts: string[]): Declared => ({ hosts, invalid: 0, notes: [] });

test("the reading takes domain and otherDomains and no other field", () => {
  const manifest = {
    orivonApiVersion: 0,
    id: "app",
    name: "App",
    domain: "app.orivonstack.eth",
    otherDomains: ["app.orivon.eth", "docs.example.org"],
    integrations: [{ type: "search", id: "mine", name: "ipns://not-read.eth" }],
    support: { issues: "https://other.eth/" },
  };
  assert.deepEqual(parseDeclared(manifest), { hosts: ["app.orivonstack.eth", "app.orivon.eth", "docs.example.org"], invalid: 0, notes: [] });
  assert.deepEqual(parseDeclared({ name: "App" }), { hosts: [], invalid: 0, notes: [] });
  assert.deepEqual(parseDeclared({ otherDomains: ["a.eth"] }), { hosts: ["a.eth"], invalid: 0, notes: [] }, "resolving, not the pairing with domain, is the check");
});

test("each entry is held to the rule of names: a bad one is counted and left out", () => {
  const read = parseDeclared({
    domain: "app.eth",
    otherDomains: ["ok.eth", "Upper.eth", "ipns://docs.example.org", "1.2.3.4", "x.localhost", "x.ipfs.orivon", "single", "a..eth", 5, null, { host: "x.eth" }, ["y.eth"], "ok.eth", "app.eth", `${"a".repeat(64)}.eth`],
  });
  assert.deepEqual(read.hosts, ["app.eth", "ok.eth"]);
  assert.equal(read.invalid, 12);
  assert.deepEqual(read.notes, []);
  assert.equal(parseDeclared({ domain: 7 }).invalid, 1);
});

test("a list that is not a list, or is longer than Orivon allows, is not read at all", () => {
  const many = Array.from({ length: 16 }, (_, i) => `n${i}.eth`);
  const long = parseDeclared({ domain: "app.eth", otherDomains: many });
  assert.deepEqual(long.hosts, ["app.eth"]);
  assert.match(long.notes[0] ?? "", /lists 16 entries, more than the 15 Orivon accepts, so none was read/);
  assert.deepEqual(parseDeclared({ otherDomains: many.slice(0, 15) }).hosts, many.slice(0, 15));
  for (const bad of ["a.eth", { 0: "a.eth", length: 1 }, 3, true, null]) {
    const read = parseDeclared({ domain: "app.eth", otherDomains: bad });
    assert.deepEqual(read.hosts, ["app.eth"]);
    assert.match(read.notes[0] ?? "", /is not a list/);
  }
  for (const notObject of [null, [], "app.eth", 5, true]) assert.match(parseDeclared(notObject).notes[0] ?? "", /not a JSON object/);
});

test("a manifest cannot reach a property it did not write", () => {
  const read = parseDeclared(JSON.parse('{"__proto__":{"domain":"x.eth"},"constructor":{"otherDomains":["y.eth"]}}') as unknown);
  assert.deepEqual(read, { hosts: [], invalid: 0, notes: [] });
});

test("an ENS name is listed as it is and a DNS host as ipns://<host>", () => {
  assert.equal(nameOf("share.orivon.eth"), "share.orivon.eth");
  assert.equal(nameOf("docs.ipfs.tech"), "ipns://docs.ipfs.tech");
});

test("a declared name joins the evaluation only when it resolves to the judged build", async () => {
  const { resolve, asked } = resolver({
    "latest.orivon.eth": BUILD,
    "moved.orivon.eth": OTHER,
    "ipns://docs.example.org": BUILD,
    "ipns://old.example.org": OTHER,
  });
  const plan = await planDeclaredNames(
    ["latest.orivonstack.eth"],
    declaring("latest.orivonstack.eth", "latest.orivon.eth", "moved.orivon.eth", "gone.orivon.eth", "docs.example.org", "old.example.org"),
    BUILD,
    resolve,
  );
  assert.deepEqual(plan.added, ["latest.orivon.eth", "ipns://docs.example.org"]);
  assert.deepEqual(plan.names, ["latest.orivonstack.eth", "latest.orivon.eth", "ipns://docs.example.org"]);
  assert.deepEqual(plan.skipped, [
    { name: "moved.orivon.eth", reason: "serves another build (bafybeidyp3v…)" },
    { name: "gone.orivon.eth", reason: "could not be resolved: gone.orivon.eth answered 404" },
    { name: "ipns://old.example.org", reason: "serves another build (bafybeidyp3v…)" },
  ]);
  assert.deepEqual(plan.held, []);
  assert.deepEqual(asked.sort(), ["gone.orivon.eth", "ipns://docs.example.org", "ipns://old.example.org", "latest.orivon.eth", "moved.orivon.eth"], "a listed name is not asked again");
});

test("a name the evaluation lists, in either form, is left alone and not resolved", async () => {
  const { resolve, asked } = resolver({});
  const plan = await planDeclaredNames(["a.eth", "ipns://docs.example.org"], declaring("a.eth", "docs.example.org"), BUILD, resolve);
  assert.deepEqual({ ...plan, names: undefined }, { names: undefined, added: [], held: [], skipped: [], invalid: 0, notes: [] });
  assert.deepEqual(asked, []);
  assert.deepEqual(describePlan(plan), []);
});

test("a resolver's error reaches the owner as one short line of printable text", async () => {
  const hostile = new Error(`the DNSLink record of x.example.org is dnslink=/ipns/${"z".repeat(300)}\n\u0007‮<b>bold</b>`);
  const { resolve } = resolver({ "ipns://x.example.org": hostile });
  const plan = await planDeclaredNames([], declaring("x.example.org"), BUILD, resolve);
  const reason = plan.skipped[0]?.reason ?? "";
  assert.ok(reason.startsWith("could not be resolved: the DNSLink record of x.example.org"));
  assert.ok(reason.length <= "could not be resolved: ".length + 120, String(reason.length));
  assert.match(reason, /^[\x20-\x7e]+…$/, "printable ASCII, then the mark of a cut");
});

test("names past the limit are skipped, after the ones that did not resolve have given up their room", async () => {
  const listed = Array.from({ length: MAX_NAMES - 2 }, (_, i) => `l${i}.eth`);
  const { resolve } = resolver({ "a.eth": BUILD, "b.eth": OTHER, "c.eth": BUILD, "d.eth": BUILD });
  const plan = await planDeclaredNames(listed, declaring("a.eth", "b.eth", "c.eth", "d.eth"), BUILD, resolve);
  assert.deepEqual(plan.added, ["a.eth", "c.eth"]);
  assert.equal(plan.names.length, MAX_NAMES);
  assert.deepEqual(plan.skipped, [
    { name: "b.eth", reason: "serves another build (bafybeidyp3v…)" },
    { name: "d.eth", reason: `the evaluation already lists ${MAX_NAMES} names` },
  ]);
  const full = await planDeclaredNames([...listed, "x.eth", "y.eth"], declaring("a.eth"), BUILD, resolve);
  assert.deepEqual(full.added, []);
  assert.deepEqual(full.skipped, [{ name: "a.eth", reason: `the evaluation already lists ${MAX_NAMES} names` }]);
});

test("a name that reads as a word Orivon draws itself is added for the owner to accept, never by the watch alone", async () => {
  const cyrillic = domainToASCII("wеb3.eth");
  assert.ok(cyrillic.startsWith("xn--"));
  const { resolve } = resolver({ "web3.app.eth": BUILD, [cyrillic]: BUILD, "fine.eth": BUILD, "warning.eth": OTHER });
  const plan = await planDeclaredNames(["app.eth"], declaring("web3.app.eth", cyrillic, "fine.eth", "warning.eth"), BUILD, resolve);
  assert.deepEqual(plan.added, ["web3.app.eth", cyrillic, "fine.eth"]);
  assert.deepEqual(plan.held, [
    { name: "web3.app.eth", reason: "reads as the reserved word web3" },
    { name: cyrillic, reason: "reads as the reserved word web3" },
  ]);
  assert.deepEqual(holdReasons(plan), [
    "the build declares web3.app.eth, which reads as the reserved word web3",
    `the build declares ${cyrillic}, which reads as the reserved word web3`,
  ]);
  const lines = describePlan(plan);
  assert.equal(lines[0], "added web3.app.eth, held for you: it reads as the reserved word web3");
  assert.equal(lines[2], "added fine.eth");
  assert.deepEqual(lines.slice(3), ["skipped warning.eth: serves another build (bafybeidyp3v…)"], "a name that does not serve the build is skipped, so nothing waits for it");
});

test("the lookalike rule is the one a mark's label is held to", () => {
  assert.deepEqual(lookalikeWords("web3.eth"), ["web3"]);
  assert.deepEqual(lookalikeWords("app.web-3.eth"), ["web3"]);
  assert.deepEqual(lookalikeWords("vveb3.eth"), ["web3"]);
  assert.deepEqual(lookalikeWords("ipns://warning.example.org"), ["warning"]);
  assert.deepEqual(lookalikeWords("unpr0tected.eth"), ["unprotected"]);
  assert.deepEqual(lookalikeWords(domainToASCII("ԜЕВ3.eth")), ["web3"]);
  for (const name of ["latest.orivon.eth", "webtorrent.orivon.eth", "docs.vpn.gnosis.eth", "ronan.eth", "docs.ipfs.tech", "ipns://explore.ipld.io", "webby.eth"]) {
    assert.deepEqual(lookalikeWords(name), [], name);
  }
  assert.deepEqual(lookalikeWords(`ipns://k51qzi5uqu5dgg58ve0xwfwjn6d1dz86uitecdddjs0uutw7zqcs6cw95yqevr`), []);
});

test("a long hostile name is read in bounded time", async () => {
  const label = `${"web3".repeat(15)}`;
  const started = Date.now();
  assert.deepEqual(lookalikeWords(`${label}.${label}.${label}.eth`), ["web3"]);
  assert.ok(Date.now() - started < 2000);
});
