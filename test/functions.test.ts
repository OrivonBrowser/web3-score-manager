import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { compileProvider, renderSite, writeSite, MAX_BUCKET_BYTES, WARN_BUCKET_BYTES } from "../src/build.ts";
import { bucketOf } from "../src/bucket.ts";
import { main } from "../src/commands.ts";
import { selectorOf } from "../src/signature.ts";
import type { LoadedEvaluation } from "../src/source.ts";
import type { SourceEvaluation } from "../src/types.ts";
import { validateSource } from "../src/validate.ts";
import { makeProvider, tempDir, website } from "./support.ts";

const ID = "caip10:eip155:1:0x27264c6ae4ec65fd14c0fb55c2dc71eaa8956cb4";
const REGISTER = "register(string,address,address,bytes32)";

function register(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    selector: "0x787c7cf2",
    signature: REGISTER,
    params: ["label", "owner", "resolver", "secret"],
    does: "Buy {label}.v1.orivonid.eth for good for {owner}, paying its fixed DAI price",
    note: "Takes 800 DAI for 3 letters, 200 for 4, 10 for more, from the allowance you gave.",
    movesValue: true,
    grantsPower: false,
    ...extra,
  };
}

/** The number of top-level types: the commas outside every bracket, plus one. */
function topLevelTypes(signature: string): number {
  const list = signature.slice(signature.indexOf("(") + 1, -1);
  let depth = 0;
  let commas = 0;
  for (const ch of list) {
    if (ch === "(") depth += 1;
    else if (ch === ")") depth -= 1;
    else if (ch === "," && depth === 0) commas += 1;
  }
  return list === "" ? 0 : commas + 1;
}

/** A function whose selector is its signature's hash, so the only rule under test is the one the case breaks. */
function fn(signature: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  const count = topLevelTypes(signature);
  return {
    selector: selectorOf(signature),
    signature,
    params: Array.from({ length: count }, (_, i) => `p${i}`),
    does: "Does a thing",
    movesValue: false,
    grantsPower: false,
    ...extra,
  };
}

function operation(functions: unknown, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { subject: "operation", ids: [ID], name: "Orivon ID v1 registrar", evaluated: "2026-11-10", trustlessity: { level: 3 }, functions, ...extra };
}

const messages = (value: unknown) => validateSource(value, "f.json", "operation").issues.map((i) => `${i.path}: ${i.message}`);
const accepts = (functions: unknown) => assert.deepEqual(messages(operation(functions)), []);
const rejects = (functions: unknown, at: string) =>
  assert.ok(messages(operation(functions)).some((m) => m.startsWith(`${at}:`)), `expected an error at ${at}, got ${messages(operation(functions)).join(" | ")}`);

test("selectors are keccak-256 of the signature: vectors from the ABIs of the Orivon ID contracts and of ERC-20", () => {
  for (const [signature, selector] of [
    [REGISTER, "0x787c7cf2"],
    ["commit(bytes32)", "0xf14fcbc8"],
    ["approve(address,uint256)", "0x095ea7b3"],
    ["deployProxy(address,uint256,bytes)", "0x5d84121a"],
    ["setResolver(uint256,address)", "0xbc7b6d62"],
    ["transfer(address,uint256)", "0xa9059cbb"],
    ["multicall(bytes[])", "0xac9650d8"],
    ["setText(bytes,string,string)", "0xc7279f88"],
  ] as const) {
    assert.equal(selectorOf(signature), selector, signature);
    accepts([{ ...fn(signature), selector }]);
  }
});

test("an operation evaluation with a full functions list is accepted and carries every key", () => {
  const result = validateSource(operation([register()]), "f.json", "operation");
  assert.deepEqual(result.issues, []);
  assert.deepEqual(result.evaluation?.functions, [register()]);
  accepts([register({ note: undefined }), fn("commit(bytes32)")]);
});

test("functions is allowed only on an operation evaluation", () => {
  const onWebsite = validateSource(website({ functions: [register()] }), "f.json", "website").issues;
  assert.ok(onWebsite.some((i) => i.path === "functions" && /only on an operation/.test(i.message)), JSON.stringify(onWebsite));
  const onConnection = validateSource({ subject: "connection", ids: ["caip2:eip155:1"], name: "C", evaluated: "2026-10-03", trustlessity: { level: 2 }, functions: [register()] }, "f.json").issues;
  assert.ok(onConnection.some((i) => i.path === "functions"), JSON.stringify(onConnection));
});

test("functions is a list of 1 to 64 entries", () => {
  rejects("register", "functions");
  rejects({}, "functions");
  rejects([], "functions");
  const many = (n: number) => Array.from({ length: n }, (_, i) => fn(`f${i}()`));
  accepts(many(64));
  rejects(many(65), "functions");
});

test("two functions with one selector are refused, the later one named", () => {
  const issues = messages(operation([register(), register()]));
  assert.ok(issues.some((m) => m.startsWith("functions[1].selector:") && /already explained by functions\[0\]/.test(m)), issues.join(" | "));
});

test("a key a function does not define is refused", () => {
  rejects([register({ risk: "high" })], "functions[0].risk");
  rejects([register(), "register"], "functions[1]");
});

test("selector: required, 0x and 8 lowercase hex, and the first 4 bytes of the signature's keccak-256", () => {
  const without = register();
  delete without.selector;
  rejects([without], "functions[0].selector");
  for (const selector of ["787c7cf2", "0x787C7CF2", "0x787c7cf", "0x787c7cf20", 0x787c7cf2, null]) {
    const issues = messages(operation([register({ selector })]));
    assert.ok(issues.some((m) => m.startsWith("functions[0].selector:") && /0x and 8 lowercase hex/.test(m)), `${String(selector)}: ${issues.join(" | ")}`);
  }
  const wrong = messages(operation([register({ selector: "0xdeadbeef" })]));
  assert.ok(wrong.some((m) => m.startsWith("functions[0].selector:") && m.includes(selectorOf(REGISTER)) && m.includes(`"${REGISTER}"`)), wrong.join(" | "));
  // A selector that fits another function's signature is still not this one's.
  rejects([register({ selector: "0xf14fcbc8" })], "functions[0].selector");
});

test("signature: the canonical forms are accepted", () => {
  for (const signature of [
    "f()",
    "totalSupply()",
    "$_f9(address)",
    `${"n".repeat(64)}()`,
    "f(address,bool,string,bytes,bytes1,bytes32,uint8,uint256,int8,int256)",
    "f(uint256[],bytes32[2],address[64],string[][])",
    "f(uint256[][][][])",
    "f((address,uint256)[],bytes[])",
    "f(((uint256)))",
    "f(((((uint8)))))",
    `f(${Array.from({ length: 16 }, () => "bool").join(",")})`,
  ]) accepts([fn(signature)]);
});

test("signature: a form that is not canonical is refused", () => {
  for (const signature of [
    "f",
    "(address)",
    "1f(address)",
    "f-g(address)",
    `${"n".repeat(65)}()`,
    "f(address",
    "f(address)x",
    "f(address) ",
    "f(address, uint256)",
    "f(address owner)",
    "f(address,)",
    "f(,address)",
    "f(uint)",
    "f(int)",
    "f(byte)",
    "f(uint7)",
    "f(uint264)",
    "f(uint0)",
    "f(uint08)",
    "f(int12)",
    "f(bytes0)",
    "f(bytes33)",
    "f(bytes01)",
    "f(address payable)",
    "f(uint256[0])",
    "f(uint256[65])",
    "f(uint256[1024])",
    "f(uint256[1025])",
    "f(uint256[01])",
    "f(uint256[x])",
    "f(uint256[)",
    "f(function)",
    "f(Address)",
    "f(())",
    "f((address,))",
    "f(uint256[][][][][])",
    "f((((((uint256))))))",
    "f((uint256[][][])[])",
    `f(${Array.from({ length: 17 }, () => "bool").join(",")})`,
    `f(${"uint256,".repeat(40)}bool)`,
  ]) rejects([{ ...fn("f()"), signature, selector: selectorOf(signature), params: [] }], "functions[0].signature");
});

test("signature: at most 256 characters", () => {
  const sixteen = `(${Array.from({ length: 16 }, () => "uint256[64]").join(",")})`;
  const exactly = `${"n".repeat(63)}${sixteen}`;
  assert.equal(exactly.length, 256);
  accepts([fn(exactly)]);
  const over = `${"n".repeat(64)}${sixteen}`;
  assert.equal(over.length, 257);
  rejects([fn(over)], "functions[0].signature");
});

test("params: one name for each top-level type, 1 to 32 characters, all distinct", () => {
  const without = register();
  delete without.params;
  rejects([without], "functions[0].params");
  rejects([register({ params: "label" })], "functions[0].params");
  rejects([register({ params: ["label", "owner", "resolver"] })], "functions[0].params");
  rejects([register({ params: ["label", "owner", "resolver", "secret", "extra"] })], "functions[0].params");
  rejects([register({ params: ["label", "owner", "resolver", "label"] })], "functions[0].params[3]");
  for (const [index, name] of [[0, "1label"], [0, "la-bel"], [0, ""], [0, "l".repeat(33)], [0, 7], [0, "lábel"], [0, "$label"]] as const) {
    const params = ["label", "owner", "resolver", "secret"];
    params[index] = name as string;
    rejects([register({ params })], `functions[0].params[${index}]`);
  }
  accepts([register({ params: ["_label", "L".repeat(32), "arg2", "s_3"], does: "Buys a name" })]);
  accepts([fn("f()", { params: [] })]);
  rejects([fn("f()", { params: ["x"] })], "functions[0].params");
  // A tuple is one top-level type, so one name.
  accepts([fn("f((address,uint256)[],bytes[])")]);
  rejects([fn("f((address,uint256)[],bytes[])", { params: ["a", "b", "c"] })], "functions[0].params");
});

test("does: required, 1 to 100 characters of plain text on one line", () => {
  const without = register();
  delete without.does;
  rejects([without], "functions[0].does");
  rejects([register({ does: "" })], "functions[0].does");
  rejects([register({ does: 7 })], "functions[0].does");
  rejects([register({ does: "a".repeat(101) })], "functions[0].does");
  accepts([register({ does: "a".repeat(100) })]);
  rejects([register({ does: "Buy a name\nfor good" })], "functions[0].does");
  rejects([register({ does: "Buy a name for good" })], "functions[0].does");
  rejects([register({ does: "Buy a ‮name" })], "functions[0].does");
  rejects([register({ does: "Buy a​name" })], "functions[0].does");
});

test("does: a {name} placeholder names a param that is one value, at most 4, and no other brace is allowed", () => {
  const all = fn("f(address,bool,string,uint8,int256,bytes4,bytes,uint256[],(address,bool))", { params: ["a", "b", "c", "d", "e", "g", "h", "i", "j"] });
  accepts([{ ...all, does: "Sends {a} {b} {c} {d}" }]);
  accepts([{ ...all, does: "Sends {e} to {g} then {a} and {a}" }]);
  rejects([{ ...all, does: "Sends {zzz}" }], "functions[0].does");
  rejects([{ ...all, does: "Sends {h}" }], "functions[0].does");
  rejects([{ ...all, does: "Sends {i}" }], "functions[0].does");
  rejects([{ ...all, does: "Sends {j}" }], "functions[0].does");
  rejects([{ ...all, does: "Sends {a} {b} {c} {d} {e}" }], "functions[0].does");
  rejects([{ ...all, does: "Sends {a} {a} {a} {a} {a}" }], "functions[0].does");
  rejects([{ ...all, does: "Sends {}" }], "functions[0].does");
  rejects([{ ...all, does: "Sends { a }" }], "functions[0].does");
  rejects([{ ...all, does: "Sends {A}" }], "functions[0].does");
  rejects([{ ...all, does: "Sends {a" }], "functions[0].does");
  rejects([{ ...all, does: "Sends a}" }], "functions[0].does");
  rejects([{ ...all, does: "Sends {{a}}" }], "functions[0].does");
  rejects([{ ...all, does: "Sends {a}}" }], "functions[0].does");
  const named = messages(operation([{ ...all, does: "Sends {h}" }]));
  assert.ok(named.some((m) => m.includes("{h} is a bytes param")), named.join(" | "));
});

test("note: optional, 1 to 300 characters of plain text", () => {
  accepts([register({ note: "n".repeat(300) }), fn("commit(bytes32)", { note: "n" })]);
  rejects([register({ note: "" })], "functions[0].note");
  rejects([register({ note: "n".repeat(301) })], "functions[0].note");
  rejects([register({ note: 5 })], "functions[0].note");
  rejects([register({ note: "two\nlines" })], "functions[0].note");
  rejects([register({ note: "a‮b" })], "functions[0].note");
});

test("movesValue and grantsPower: required, and true or false", () => {
  for (const key of ["movesValue", "grantsPower"]) {
    const without = register();
    delete without[key];
    const missing = messages(operation([without]));
    assert.ok(missing.some((m) => m.startsWith(`functions[0].${key}:`) && /required/.test(m)), missing.join(" | "));
    for (const value of ["true", 1, null, [true]]) rejects([register({ [key]: value })], `functions[0].${key}`);
  }
  const both = validateSource(operation([register({ movesValue: false, grantsPower: true })]), "f.json", "operation");
  assert.equal(both.evaluation?.functions?.[0]?.movesValue, false);
  assert.equal(both.evaluation?.functions?.[0]?.grantsPower, true);
});

test("each message names the function it is about", () => {
  const issues = validateSource(operation([fn("commit(bytes32)"), register({ selector: "0xdeadbeef", does: "" })]), "f.json", "operation").issues;
  assert.ok(issues.length >= 2);
  for (const issue of issues) assert.ok(issue.message.startsWith(`function "${REGISTER}": `), issue.message);
  assert.deepEqual(new Set(issues.map((i) => i.path)), new Set(["functions[1].selector", "functions[1].does"]));
});

test("a signature with a control or bidirectional character is shown escaped in a message", () => {
  const issues = messages(operation([register({ signature: "register(‮)", selector: "0x787c7cf2" })]));
  assert.ok(issues.length > 0);
  assert.ok(issues.every((m) => !/[‮\u0000-\u001f]/.test(m)), issues.join(" | "));
});

test("build carries functions into the entry, on an operation only", () => {
  const dir = makeProvider([
    ["operation", "registrar", operation([register(), fn("commit(bytes32)", { movesValue: false })])],
    ["operation", "dai", { subject: "operation", ids: ["caip10:eip155:1:0x6b175474e89094c44da98b954eedeac495271d0f"], name: "DAI", evaluated: "2026-11-10", trustlessity: { level: 3 } }],
  ]);
  const out = path.join(tempDir(), "o");
  writeSite(out, compileProvider(dir));
  const bucket = JSON.parse(readFileSync(path.join(out, "score", "operation", `${bucketOf(ID, 2)}.json`), "utf8"));
  const entry = bucket.entries.find((e: { id: string }) => e.id === ID);
  assert.deepEqual(entry.functions, [register(), fn("commit(bytes32)", { movesValue: false })]);
  assert.deepEqual(Object.keys(entry.functions[0]), ["selector", "signature", "params", "does", "note", "movesValue", "grantsPower"]);
  const dai = JSON.parse(readFileSync(path.join(out, "score", "operation", `${bucketOf("caip10:eip155:1:0x6b175474e89094c44da98b954eedeac495271d0f", 2)}.json`), "utf8"));
  assert.ok(!("functions" in dai.entries[0]));
});

test("an EVM address is filed in lowercase: the mixed-case spelling reaches the same bucket entry as the lowercase one", () => {
  const mixed = "caip10:eip155:1:0x27264C6AE4ec65fD14C0FB55C2Dc71eAa8956Cb4";
  // The vector the Orivon lookup is written against.
  assert.equal(createHash("sha256").update(ID, "utf8").digest("hex").slice(0, 8), "a52f4ff0");
  assert.equal(bucketOf(ID, 2), "a5");
  assert.notEqual(bucketOf(mixed, 2), "a5", "the test needs a spelling that would land elsewhere");
  const dir = makeProvider([["operation", "registrar", operation([register()], { ids: [mixed] })]]);
  const out = path.join(tempDir(), "o");
  writeSite(out, compileProvider(dir));
  const bucket = JSON.parse(readFileSync(path.join(out, "score", "operation", "a5.json"), "utf8"));
  assert.deepEqual(bucket.entries.map((e: { id: string }) => e.id), [ID]);
  assert.equal(readFileSync(path.join(out, "score", "operation", "a5.json"), "utf8").includes("0x27264C"), false);
});

/** An evaluation whose bucket file is `bytes` bytes long, padded with `filler` (a two-byte letter pads two bytes a character). */
function sized(bytes: number, filler = "x"): { provider: Parameters<typeof renderSite>[0]; list: LoadedEvaluation[] } {
  const base: SourceEvaluation = { subject: "operation", ids: [ID], name: "Padded", evaluated: "2026-11-10", trustlessity: { level: 3, privacy: false } };
  const provider = { standard: "orivon-web3-score/1" as const, name: "Test", bucketHexChars: 2 };
  const size = (summary: string) => Buffer.byteLength(renderSite(provider, [{ file: "f", subject: "operation", slug: "s", evaluation: { ...base, summary } }]).get("score/operation/a5.json")!, "utf8");
  const pad = bytes - size("");
  const width = Buffer.byteLength(filler, "utf8");
  const summary = filler.repeat(Math.floor(pad / width)) + "x".repeat(pad % width);
  return { provider, list: [{ file: "f", subject: "operation", slug: "s", evaluation: { ...base, summary } }] };
}

test("the limits are 1 MiB and 512 KiB", () => {
  assert.equal(MAX_BUCKET_BYTES, 1048576);
  assert.equal(WARN_BUCKET_BYTES, 524288);
});

test("a bucket of exactly 1 MiB builds, with a warning; one byte over is refused naming the file", () => {
  const warned: string[] = [];
  const ok = sized(MAX_BUCKET_BYTES);
  const files = renderSite(ok.provider, ok.list, undefined, (text) => warned.push(text));
  assert.equal(Buffer.byteLength(files.get("score/operation/a5.json")!, "utf8"), MAX_BUCKET_BYTES);
  assert.equal(warned.length, 1);

  const over = sized(MAX_BUCKET_BYTES + 1);
  assert.throws(
    () => renderSite(over.provider, over.list),
    (e: Error) => /score\/operation\/a5\.json/.test(e.message) && /1048577 bytes/.test(e.message) && /1048576/.test(e.message),
  );
});

test("a bucket over 512 KiB warns, once, naming the file; at exactly 512 KiB it does not", () => {
  const quiet: string[] = [];
  const at = sized(WARN_BUCKET_BYTES);
  renderSite(at.provider, at.list, undefined, (text) => quiet.push(text));
  assert.deepEqual(quiet, []);

  const warned: string[] = [];
  const over = sized(WARN_BUCKET_BYTES + 1);
  const files = renderSite(over.provider, over.list, undefined, (text) => warned.push(text));
  assert.equal(warned.length, 1);
  assert.match(warned[0]!, /score\/operation\/a5\.json/);
  assert.ok(files.has("score/operation/a5.json"), "a warned bucket is still built");
});

test("the size is counted in bytes, not characters", () => {
  const over = sized(MAX_BUCKET_BYTES + 1, "\u00e9");
  assert.ok(over.list[0]!.evaluation.summary!.length < MAX_BUCKET_BYTES / 1.5);
  assert.throws(() => renderSite(over.provider, over.list), /1048577 bytes/);
});

/** Operation evaluations of 64 functions each, every id in bucket `0` of a one-character provider, until the bucket is `target` bytes or more. */
function crowdedProvider(target: number): string {
  const fill = (n: number) => fn(`f${n}(address,uint256)`, { does: "d".repeat(100), note: "n".repeat(300), params: ["to", "amount"] });
  const functions = Array.from({ length: 64 }, (_, i) => fill(i));
  const items: [string, string, unknown][] = [];
  let bytes = 0;
  let seed = 0;
  while (bytes < target) {
    let id: string;
    do id = `caip10:eip155:1:0x${(seed++).toString(16).padStart(40, "0")}`;
    while (bucketOf(id, 1) !== "0");
    const evaluation = operation(functions, { ids: [id] });
    items.push(["operation", `e${seed}`, evaluation]);
    bytes += Buffer.byteLength(JSON.stringify({ ...evaluation, id }, null, 2), "utf8") + 8;
  }
  return makeProvider(items, 1);
}

test("check refuses a bucket over 1 MiB and passes, with a warning, one over 512 KiB", async () => {
  const run = async (dir: string) => {
    let out = "";
    let err = "";
    const code = await main(["check", "--dir", dir], { out: (t) => (out += t), err: (t) => (err += t) });
    return { code, out, err };
  };
  const refused = await run(crowdedProvider(MAX_BUCKET_BYTES + 50_000));
  assert.equal(refused.code, 1);
  assert.match(refused.err, /score\/operation\/0\.json: \(bucket\): is \d+ bytes with \d+ entries, over the 1048576/);

  const warned = await run(crowdedProvider(WARN_BUCKET_BYTES + 50_000));
  assert.equal(warned.code, 0, warned.err);
  assert.match(warned.err, /warning: score\/operation\/0\.json is \d+ bytes/);
  assert.match(warned.out, /evaluations, valid/);
});

test("build refuses the same bucket and writes nothing; over 512 KiB it builds and warns", async () => {
  const warnedDir = crowdedProvider(WARN_BUCKET_BYTES + 50_000);
  const built = path.join(tempDir(), "dist");
  let warning = "";
  assert.equal(await main(["build", "--dir", warnedDir, "--out", built], { out: () => {}, err: (t) => (warning += t) }), 0);
  assert.match(warning, /warning: score\/operation\/0\.json is \d+ bytes/);
  assert.ok(readFileSync(path.join(built, "score", "provider.json"), "utf8").length > 0);

  const dir = crowdedProvider(MAX_BUCKET_BYTES + 50_000);
  const out = path.join(tempDir(), "dist");
  let err = "";
  const code = await main(["build", "--dir", dir, "--out", out], { out: () => {}, err: (t) => (err += t) });
  assert.equal(code, 1);
  assert.match(err, /over the 1048576/);
  assert.throws(() => readFileSync(path.join(out, "score", "provider.json")));
});

// Phase 2: `calls` (a multicall's list of nested calls), `show` (a display hint) and the evmcode copy identifier.

const MULTICALL = "multicall(bytes[])";
const SET_TEXT = "setText(bytes,string,string)";
const SET_ADDRESS = "setAddress(bytes,uint256,bytes)";
const COPY_ID = "evmcode:eip155:1:0xff57f28f656c69868fdeb4be6c6384dcab4ca2063756ff519b823536d862b82b:0xfaa23592aca10a6d8875b18ea86954e8eb6d8d72";

const multicall = (extra: Record<string, unknown> = {}) => fn(MULTICALL, { params: ["calls"], calls: "calls", ...extra });
const setText = (extra: Record<string, unknown> = {}) => fn(SET_TEXT, { params: ["name", "key", "value"], does: "Set the text record {key} to {value}", show: { name: "dns-name" }, ...extra });

test("calls: the name of a bytes[] param is accepted and carried", () => {
  accepts([multicall()]);
  const result = validateSource(operation([multicall()]), "f.json", "operation");
  assert.deepEqual(result.issues, []);
  assert.equal(result.evaluation?.functions?.[0]?.calls, "calls");
  // Another param may be bytes[] too: it is the named one that counts.
  accepts([fn("f(bytes[],bytes[])", { params: ["first", "second"], calls: "second" })]);
  accepts([fn("f(address,bytes[])", { params: ["to", "data"], calls: "data", does: "Sends to {to}" })]);
});

test("calls: absent, it adds nothing to the entry", () => {
  const result = validateSource(operation([fn(MULTICALL, { params: ["calls"] })]), "f.json", "operation");
  assert.deepEqual(result.issues, []);
  assert.ok(!("calls" in result.evaluation!.functions![0]!));
});

test("calls: exactly one param name, as a string", () => {
  for (const calls of [7, true, null, ["calls"], ["calls", "calls"], {}, "", "calls "]) {
    rejects([multicall({ calls })], "functions[0].calls");
  }
});

test("calls: it names a param of the function", () => {
  const issues = messages(operation([multicall({ calls: "data" })]));
  assert.ok(issues.some((m) => m.startsWith("functions[0].calls:") && m.includes("data") && /names no param/.test(m)), issues.join(" | "));
  rejects([multicall({ calls: "Calls" })], "functions[0].calls");
});

test("calls: the param it names is of type bytes[], and no other type", () => {
  for (const type of ["bytes", "bytes32", "bytes32[]", "bytes[2]", "bytes[][]", "string[]", "string", "address[]", "uint256", "(bytes,bytes)[]", "bytes1[]"]) {
    const issues = messages(operation([fn(`f(${type})`, { params: ["calls"], calls: "calls" })]));
    assert.ok(issues.some((m) => m.startsWith("functions[0].calls:") && m.includes(type) && /bytes\[\]/.test(m)), `${type}: ${issues.join(" | ")}`);
  }
  // It is the named param's type that is read, not another param's.
  rejects([fn("f(bytes[],bytes)", { params: ["items", "extra"], calls: "extra" })], "functions[0].calls");
});

test("calls: a function with no params or an unreadable signature cannot name one", () => {
  rejects([fn("f()", { params: [], calls: "calls" })], "functions[0].calls");
  rejects([{ ...multicall(), signature: "multicall(bytes[]", selector: "0xac9650d8" }], "functions[0].signature");
  rejects([{ ...multicall(), params: ["calls", "calls"] }], "functions[0].params");
});

test("show: dns-name on a bytes param is accepted and carried", () => {
  accepts([setText()]);
  const result = validateSource(operation([setText()]), "f.json", "operation");
  assert.deepEqual(result.issues, []);
  assert.deepEqual(result.evaluation?.functions?.[0]?.show, { name: "dns-name" });
  // Two bytes params may both be shown.
  accepts([fn("f(bytes,bytes)", { params: ["from", "to"], show: { from: "dns-name", to: "dns-name" } })]);
});

test("show: absent, it adds nothing to the entry", () => {
  const result = validateSource(operation([setText({ show: undefined })]), "f.json", "operation");
  assert.deepEqual(result.issues, []);
  assert.ok(!("show" in result.evaluation!.functions![0]!));
});

test("show: an object, not empty", () => {
  for (const show of ["dns-name", ["dns-name"], ["name"], null, 7, true, {}]) rejects([setText({ show })], "functions[0].show");
});

test("show: each key is a param of the function", () => {
  const issues = messages(operation([setText({ show: { name: "dns-name", label: "dns-name" } })]));
  assert.ok(issues.some((m) => m.startsWith("functions[0].show.label:") && /names no param/.test(m)), issues.join(" | "));
  rejects([setText({ show: { Name: "dns-name" } })], "functions[0].show.Name");
});

test("show: each param it names is of type bytes, and no other type", () => {
  for (const type of ["bytes32", "bytes1", "bytes[]", "string", "address", "uint256", "bytes[2]", "(bytes)"]) {
    const issues = messages(operation([fn(`f(${type})`, { params: ["name"], show: { name: "dns-name" }, does: "Does a thing" })]));
    assert.ok(issues.some((m) => m.startsWith("functions[0].show.name:") && m.includes(type) && /\bbytes\b/.test(m)), `${type}: ${issues.join(" | ")}`);
  }
  // One bad entry spoils the function even beside a good one.
  rejects([fn("f(bytes,string)", { params: ["name", "key"], show: { name: "dns-name", key: "dns-name" } })], "functions[0].show.key");
});

test("show: dns-name is the one form, and any other is refused", () => {
  for (const form of ["DNS-NAME", "dns-name ", "dns", "ens-name", "hex", "utf8", "", 7, true, null, ["dns-name"], { form: "dns-name" }]) {
    const issues = messages(operation([setText({ show: { name: form } })]));
    assert.ok(issues.some((m) => m.startsWith("functions[0].show.name:") && m.includes("dns-name")), `${JSON.stringify(form)}: ${issues.join(" | ")}`);
  }
});

test("show: a key that is not a plain param name does not spoil a message", () => {
  const issues = validateSource(operation([setText({ show: { "na\nme‮": "dns-name" } })]), "f.json", "operation").issues;
  assert.ok(issues.length > 0);
  for (const issue of issues) assert.ok(!/[‮\u0000-\u001f]/.test(`${issue.path}${issue.message}`), `${issue.path}: ${issue.message}`);
});

test("placeholders: a param shown as dns-name fills one, and no other bytes param does", () => {
  accepts([setText({ does: "Set {key} on {name}" })]);
  const both = fn("f(bytes,bytes)", { params: ["name", "blob"], show: { name: "dns-name" } });
  accepts([{ ...both, does: "Points {name} at the site" }]);
  const refused = messages(operation([{ ...both, does: "Points {blob} at the site" }]));
  assert.ok(refused.some((m) => m.startsWith("functions[0].does:") && m.includes("{blob} is a bytes param")), refused.join(" | "));
  // Without a hint a bytes param still fills nothing.
  const bare = messages(operation([setText({ show: undefined, does: "Set {key} on {name}" })]));
  assert.ok(bare.some((m) => m.startsWith("functions[0].does:") && m.includes("{name} is a bytes param")), bare.join(" | "));
  // The hint helps the param it names and no other type.
  rejects([fn("f(bytes[],bytes)", { params: ["items", "name"], show: { name: "dns-name" }, does: "Calls {items}" })], "functions[0].does");
});

test("placeholders: a hint that is itself refused fills nothing", () => {
  const bad = messages(operation([setText({ show: { name: "ens-name" }, does: "Set {key} on {name}" })]));
  assert.ok(bad.some((m) => m.startsWith("functions[0].show.name:")), bad.join(" | "));
  assert.ok(bad.some((m) => m.startsWith("functions[0].does:")), bad.join(" | "));
  const notBytes = messages(operation([fn("f(bytes32)", { params: ["name"], show: { name: "dns-name" }, does: "Sets {name}" })]));
  assert.ok(notBytes.some((m) => m.startsWith("functions[0].show.name:")), notBytes.join(" | "));
});

test("the placeholder cap of 4 still holds with a shown param", () => {
  const f = fn("f(bytes,address,bool,string,uint8)", { params: ["a", "b", "c", "d", "e"], show: { a: "dns-name" } });
  accepts([{ ...f, does: "Sends {a} {b} {c} {d}" }]);
  rejects([{ ...f, does: "Sends {a} {b} {c} {d} {e}" }], "functions[0].does");
});

test("calls and show on one function, and the key set stays closed", () => {
  const both = fn("f(bytes,bytes[])", { params: ["name", "items"], calls: "items", show: { name: "dns-name" }, does: "Does {name}" });
  accepts([both]);
  const result = validateSource(operation([both]), "f.json", "operation");
  assert.deepEqual(Object.keys(result.evaluation!.functions![0]!), ["selector", "signature", "params", "does", "calls", "show", "movesValue", "grantsPower"]);
  rejects([register({ shows: { label: "dns-name" } })], "functions[0].shows");
});

test("each phase 2 message names the function it is about", () => {
  const issues = validateSource(operation([multicall({ calls: "data" }), setText({ show: { name: "hex" } })]), "f.json", "operation").issues;
  assert.deepEqual(issues.map((i) => i.path), ["functions[0].calls", "functions[1].show.name"]);
  assert.ok(issues[0]!.message.startsWith(`function "${MULTICALL}": `), issues[0]!.message);
  assert.ok(issues[1]!.message.startsWith(`function "${SET_TEXT}": `), issues[1]!.message);
});

test("calls and show are allowed only where functions are: an operation evaluation", () => {
  const onWebsite = validateSource(website({ functions: [multicall()] }), "f.json", "website").issues;
  assert.ok(onWebsite.some((i) => i.path === "functions" && /only on an operation/.test(i.message)), JSON.stringify(onWebsite));
});

test("the resolver copy: an evmcode id carries functions with calls and show through check and build, into bucket c7", async () => {
  const resolver = operation(
    [
      multicall({ does: "Make several record changes on this resolver at once, each checked against your roles" }),
      setText(),
      fn(SET_ADDRESS, { params: ["name", "coinType", "addressBytes"], does: "Set the address record for coin type {coinType}", show: { name: "dns-name" } }),
      fn("setContenthash(bytes,bytes)", { params: ["name", "hash"], does: "Set the content hash on this resolver", show: { name: "dns-name" } }),
    ],
    { ids: ["evmcode:eip155:1:0xFF57F28F656C69868FDEB4BE6C6384DCAB4CA2063756FF519B823536D862B82B:0xFAA23592ACA10A6D8875B18EA86954E8EB6D8D72"] },
  );
  const dir = makeProvider([["operation", "resolver-copy", resolver]]);
  let out = "";
  let err = "";
  assert.equal(await main(["check", "--dir", dir], { out: (t) => (out += t), err: (t) => (err += t) }), 0, err);
  const built = path.join(tempDir(), "o");
  writeSite(built, compileProvider(dir));
  assert.equal(bucketOf(COPY_ID, 2), "c7");
  const bucket = JSON.parse(readFileSync(path.join(built, "score", "operation", "c7.json"), "utf8"));
  assert.deepEqual(bucket.entries.map((e: { id: string }) => e.id), [COPY_ID]);
  const [first, second] = bucket.entries[0].functions;
  assert.equal(first.calls, "calls");
  assert.deepEqual(second.show, { name: "dns-name" });
  assert.deepEqual(Object.keys(first), ["selector", "signature", "params", "does", "calls", "movesValue", "grantsPower"]);
  assert.deepEqual(Object.keys(second), ["selector", "signature", "params", "does", "show", "movesValue", "grantsPower"]);
});
