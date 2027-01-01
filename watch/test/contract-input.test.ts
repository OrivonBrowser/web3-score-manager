import assert from "node:assert/strict";
import { test } from "node:test";
import { readContractFacts } from "../contract-input.ts";
import { MAX_ADDRESSES, MAX_VIEWS } from "../../src/contract-facts.ts";
import { selectorOf } from "../../src/signature.ts";
import { VIEWS, addr, fact, proxyFacts, storeFacts, unverifiedFacts } from "./contract-support.ts";

const issuesOf = (value: unknown) => readContractFacts(value).issues;

test("the store's facts, made from its real build, are read whole", () => {
  const got = readContractFacts(storeFacts());
  assert.deepEqual(got.issues, []);
  assert.equal(got.facts?.verified, true);
  assert.equal(got.facts?.verified === true && got.facts.functions.length, 13);
});

test("facts of an unverified contract carry a reason and no source or functions", () => {
  const got = readContractFacts(unverifiedFacts("no-source"));
  assert.deepEqual(got.issues, []);
  assert.equal(got.facts?.verified, false);
  assert.deepEqual(issuesOf({ ...unverifiedFacts("no-source"), reason: "" }), ["reason: must be 1 to 120 characters"]);
});

test("a key the shape does not define, and a missing one, are named", () => {
  assert.ok(issuesOf({ ...storeFacts(), extra: 1 }).includes("extra: unknown field"));
  const { codeHash: _drop, ...without } = storeFacts();
  assert.ok(issuesOf(without).includes("codeHash: required"));
  assert.ok(issuesOf("text").length > 0);
});

test("id and identifier are the forms Orivon files a contract under", () => {
  assert.ok(issuesOf(storeFacts({ id: "caip10:eip155:1:0xABC" })).some((m) => m.startsWith("id:")));
  assert.ok(issuesOf(storeFacts({ id: "evmcode:eip155:1:0x" + "a".repeat(64) })).some((m) => m.startsWith("id:")));
  assert.ok(issuesOf(storeFacts({ identifier: "sha256:" + "a".repeat(64) })).some((m) => m.startsWith("identifier:")));
  assert.deepEqual(issuesOf(storeFacts({ kind: "erc1967", identifier: `evmcode:eip155:1:0x${"a".repeat(64)}:0x${"b".repeat(40)}`, implementation: `0x${"b".repeat(40)}` })), []);
});

test("kind, chain, block, code hash and implementation are checked", () => {
  assert.ok(issuesOf(storeFacts({ kind: "beacon" })).some((m) => m.startsWith("kind:")));
  assert.ok(issuesOf(storeFacts({ chain: 0 })).some((m) => m.startsWith("chain:")));
  assert.ok(issuesOf(storeFacts({ block: -1 })).some((m) => m.startsWith("block:")));
  assert.ok(issuesOf(storeFacts({ codeHash: "0x12" })).some((m) => m.startsWith("codeHash:")));
  assert.ok(issuesOf(storeFacts({ implementation: "0x12" })).some((m) => m.startsWith("implementation:")));
});

test("the delegate of a minimal proxy is the address of an ERC-1967 proxy, and only of one", () => {
  const proxy = { kind: "erc1967", identifier: `evmcode:eip155:1:0x${"a".repeat(64)}:0x${"b".repeat(40)}`, implementation: `0x${"b".repeat(40)}` };
  assert.deepEqual(issuesOf(storeFacts({ ...proxy, delegate: `0x${"d".repeat(40)}` })), []);
  assert.deepEqual(issuesOf(unverifiedFacts("no-source", { ...proxy, delegate: `0x${"d".repeat(40)}` })), []);
  assert.ok(issuesOf(storeFacts({ ...proxy, delegate: "0x12" })).some((m) => m.startsWith("delegate:")));
  assert.ok(issuesOf(storeFacts({ ...proxy, delegate: `0x${"D".repeat(40)}` })).some((m) => m.startsWith("delegate:")));
  assert.ok(issuesOf(storeFacts({ delegate: `0x${"d".repeat(40)}` })).some((m) => m.startsWith("delegate:")), "a plain contract has no delegate");
  assert.ok(issuesOf(storeFacts({ kind: "eip1167", identifier: `evmcode:eip155:1:0x${"c".repeat(64)}`, implementation: `0x${"b".repeat(40)}`, delegate: `0x${"d".repeat(40)}` })).some((m) => m.startsWith("delegate:")), "a clone of a plain contract delegates by its implementation");
});

test("the source names its service, match and sources directory", () => {
  const source = storeFacts().source;
  assert.ok(issuesOf(storeFacts({ source: { ...source, service: "blockscout" } })).some((m) => m.startsWith("source.service:")));
  assert.ok(issuesOf(storeFacts({ source: { ...source, match: "full" } })).some((m) => m.startsWith("source.match:")));
  assert.ok(issuesOf(storeFacts({ source: { ...source, dir: "relative/dir" } })).some((m) => m.startsWith("source.dir:")));
  assert.ok(issuesOf(storeFacts({ source: undefined })).includes("source: required"));
});

test("each function's selector is its signature's hash and its params fit the signature", () => {
  const good = fact("transfer(address,uint256)", ["to", "amount"]);
  assert.deepEqual(issuesOf(storeFacts({ functions: [good] })), []);
  assert.ok(issuesOf(storeFacts({ functions: [{ ...good, selector: "0xdeadbeef" }] })).some((m) => m.startsWith("functions[0].selector:")));
  assert.ok(issuesOf(storeFacts({ functions: [{ ...good, params: ["to"] }] })).some((m) => m.startsWith("functions[0].params:")));
  assert.ok(issuesOf(storeFacts({ functions: [{ ...good, params: ["to", "to"] }] })).some((m) => m.startsWith("functions[0].params[1]:")));
  assert.ok(issuesOf(storeFacts({ functions: [{ ...good, signature: "transfer(uint)" }] })).some((m) => m.startsWith("functions[0].signature:")));
  assert.ok(issuesOf(storeFacts({ functions: [{ ...good, payable: "no" }] })).some((m) => m.startsWith("functions[0].payable:")));
  assert.ok(issuesOf(storeFacts({ functions: [good, good] })).some((m) => m.startsWith("functions[1].selector:")));
});

test("more functions than the judge can answer are a problem of the facts, not of the judge", () => {
  const many = Array.from({ length: 257 }, (_, i) => fact(`f${i}()`, []));
  assert.ok(issuesOf(storeFacts({ functions: many })).some((m) => m.startsWith("functions:")));
});

test("the addresses a contract holds are listed once each, in the form a chain gives them, with where each came from", () => {
  assert.deepEqual(storeFacts().addresses.map((a) => a.from), ["constant", "constant", "constant", "constant"]);
  const { addresses: _drop, ...without } = storeFacts();
  assert.ok(issuesOf(without).includes("addresses: required"));
  assert.ok(issuesOf(storeFacts({ addresses: "none" })).includes("addresses: must be an array"));
  assert.deepEqual(issuesOf(storeFacts({ addresses: [] })), []);
  assert.deepEqual(issuesOf(storeFacts({ addresses: [{ address: addr("11"), from: "immutable" }, { address: addr("22"), from: "constant" }] })), []);
  assert.ok(issuesOf(storeFacts({ addresses: [{ address: "0x12", from: "constant" }] })).includes("addresses[0].address: must be 0x and 40 lowercase hex characters"));
  assert.ok(issuesOf(storeFacts({ addresses: [{ address: addr("AB"), from: "constant" }] })).some((m) => m.startsWith("addresses[0].address:")));
  assert.ok(issuesOf(storeFacts({ addresses: [{ address: addr("11"), from: "storage" }] })).includes("addresses[0].from: must be one of constant, immutable"));
  assert.ok(issuesOf(storeFacts({ addresses: [{ address: addr("11") }] })).includes("addresses[0].from: required"));
  assert.ok(issuesOf(storeFacts({ addresses: [{ address: addr("11"), from: "constant", why: "x" }] })).includes("addresses[0].why: unknown field"));
  assert.ok(issuesOf(storeFacts({ addresses: [{ address: addr("11"), from: "constant" }, { address: addr("11"), from: "immutable" }] })).includes(`addresses[1].address: ${addr("11")} is listed twice`));
  const many = Array.from({ length: MAX_ADDRESSES + 1 }, (_, i) => ({ address: `0x${(i + 1).toString(16).padStart(40, "0")}`, from: "constant" }));
  assert.ok(issuesOf(storeFacts({ addresses: many })).includes(`addresses: at most ${MAX_ADDRESSES} addresses are listed`));
  assert.deepEqual(issuesOf(unverifiedFacts("no-source")), [], "an unverified contract lists none");
  assert.ok(issuesOf(unverifiedFacts("no-source", { addresses: [] })).includes("addresses: unknown field"));
});

test("the views of a contract are the reads a proof may name, each with its selector, canonical signature and output types", () => {
  assert.deepEqual(issuesOf(proxyFacts()), []);
  assert.deepEqual(issuesOf(storeFacts({ views: VIEWS })), [], "a plain contract lists its views too");
  assert.deepEqual(issuesOf(storeFacts({ views: [] })), []);
  assert.deepEqual(issuesOf(storeFacts({ kind: "eip1167", identifier: `evmcode:eip155:1:0x${"a".repeat(64)}`, views: VIEWS })), [], "and so does a minimal proxy");
  assert.ok(issuesOf(unverifiedFacts("no-source", { views: [] })).includes("views: unknown field"), "an unverified contract has no ABI to list");
  assert.deepEqual(issuesOf(proxyFacts({ views: [] })), []);
  assert.deepEqual(issuesOf(proxyFacts({ views: undefined })), [], "a proxy with no views names no read");
  assert.ok(issuesOf(proxyFacts({ views: "owner()" })).includes("views: must be an array"));
  const view = { selector: selectorOf("owner()"), signature: "owner()", outputs: ["address"] };
  assert.ok(issuesOf(proxyFacts({ views: [{ ...view, selector: "0x12345678" }] })).some((m) => m.startsWith("views[0].selector: is not the first 4 bytes")));
  assert.ok(issuesOf(proxyFacts({ views: [{ ...view, selector: "0x12" }] })).includes("views[0].selector: must be 0x and 8 lowercase hex characters"));
  assert.ok(issuesOf(proxyFacts({ views: [{ ...view, signature: "owner( )" }] })).some((m) => m.startsWith("views[0].signature:")));
  assert.ok(issuesOf(proxyFacts({ views: [{ ...view, outputs: "address" }] })).includes("views[0].outputs: must be an array of type names"));
  assert.ok(issuesOf(proxyFacts({ views: [{ ...view, outputs: [""] }] })).some((m) => m.startsWith("views[0].outputs[0]:")));
  assert.ok(issuesOf(proxyFacts({ views: [view, view] })).includes(`views[1].selector: ${view.selector} is listed twice`));
  assert.ok(issuesOf(proxyFacts({ views: [{ ...view, extra: 1 }] })).includes("views[0].extra: unknown field"));
  const many = Array.from({ length: MAX_VIEWS + 1 }, (_, i) => ({ selector: selectorOf(`f${i}()`), signature: `f${i}()`, outputs: [] }));
  assert.ok(issuesOf(proxyFacts({ views: many })).includes(`views: at most ${MAX_VIEWS} views are listed`));
});

test("what the watch read from the chain for the judge is never taken from a facts file: stateAtBlock is the watch's own", () => {
  assert.ok(issuesOf(storeFacts({ stateAtBlock: { block: 1, note: "x", reads: [] } })).includes("stateAtBlock: unknown field"));
});
