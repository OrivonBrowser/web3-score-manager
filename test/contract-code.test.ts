import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { caip10Of, classify, cloneDelegate, evmcodeOf, hasDelegatecall, pushedAddresses, stateFunctions, viewFunctions } from "../src/contract-code.ts";
import { BEACON_SLOT, IMPLEMENTATION_SLOT, ZERO_WORD, keccakHex } from "../src/name-call-chain.ts";
import { validateSource } from "../src/validate.ts";
import { selectorOf } from "../src/signature.ts";
import type { AbiEntry } from "../src/name-call-abi.ts";

// The kind of a contract, the identifier it is filed under and the calls a person may sign, computed from code, two storage words and an
// ABI. The identifiers are checked against the vector Orivon documents (docs/architecture/web3-score-provider.md, Code identifiers), and
// the calls against the selectors forge computed for the real OrivonStore build in test/fixtures/orivon-store-build.json.

const here = path.dirname(new URL(import.meta.url).pathname);
const HEAD = "363d3d373d3d3d363d73";
const TAIL = "5af43d82803e903d91602b57fd5bf3";
const DELEGATE = "8e77da0dab32efcc1c75e0bd0e17680ebe0b1414";
const IMPLEMENTATION = "faa23592aca10a6d8875b18ea86954e8eb6d8d72";
const CLONE = `0x${HEAD}${DELEGATE}${TAIL}`;
const VECTOR = "evmcode:eip155:1:0xff57f28f656c69868fdeb4be6c6384dcab4ca2063756ff519b823536d862b82b:0xfaa23592aca10a6d8875b18ea86954e8eb6d8d72";
const ADDRESS = "0x1111111111111111111111111111111111111111";
const word = (address: string): string => `0x${"0".repeat(24)}${address.slice(2)}`;
const PLAIN = `0x${"6080604052348015600e575f5ffd5b50".repeat(8)}`;

test("the clone of 0x8e77...1414 whose slot holds 0xfaa2...8d72 is filed under the vector Orivon documents", () => {
  const code = `${CLONE}${"5a".repeat(32)}`;
  assert.equal(evmcodeOf(1, code, word(`0x${IMPLEMENTATION}`)), VECTOR);
  const found = classify(1, ADDRESS, code, word(`0x${IMPLEMENTATION}`), ZERO_WORD);
  assert.equal(found.identifier, VECTOR, "the identifier is the browser's, whatever the kind");
  assert.equal(found.kind, "erc1967", "the code that runs is the slot's: the delegate forwards to it, and whoever may upgrade it can replace it");
  assert.equal(found.implementation, `0x${IMPLEMENTATION}`);
  assert.equal(found.delegate, `0x${DELEGATE}`, "the delegate is kept: its own source is what the clone runs first");
});

test("a clone whose slot is zero is a minimal proxy of its delegate, and the same clone with an address in the slot is not", () => {
  const plain = classify(1, ADDRESS, CLONE, ZERO_WORD, ZERO_WORD);
  assert.deepEqual(plain, { kind: "eip1167", identifier: `evmcode:eip155:1:${keccakHex(CLONE)}`, implementation: `0x${DELEGATE}` });
  assert.equal("delegate" in plain, false);
  const upgradeable = classify(1, ADDRESS, CLONE, word(`0x${IMPLEMENTATION}`), ZERO_WORD);
  assert.deepEqual(upgradeable, { kind: "erc1967", identifier: `evmcode:eip155:1:${keccakHex(CLONE)}:0x${IMPLEMENTATION}`, implementation: `0x${IMPLEMENTATION}`, delegate: `0x${DELEGATE}` });
});

test("two copies of one delegate share an identifier whatever bytes follow their 45, and a different delegate gets another", () => {
  const first = classify(1, ADDRESS, `${CLONE}${"01".repeat(32)}`, ZERO_WORD, ZERO_WORD);
  const second = classify(1, ADDRESS, `${CLONE}${"02".repeat(7)}`, ZERO_WORD, ZERO_WORD);
  assert.equal(first.identifier, `evmcode:eip155:1:${keccakHex(CLONE)}`);
  assert.equal(first.identifier, second.identifier);
  const other = classify(1, ADDRESS, `0x${HEAD}${"11".repeat(20)}${TAIL}`, ZERO_WORD, ZERO_WORD);
  assert.notEqual(other.identifier, first.identifier);
  assert.equal(other.implementation, `0x${"11".repeat(20)}`);
});

test("a proxy cut short by a byte, or with one byte of its head or tail changed, is plain code", () => {
  for (const code of [CLONE.slice(0, -2), `0xff${CLONE.slice(4)}`, `${CLONE.slice(0, -2)}f4`, `0x00${CLONE.slice(2)}`]) {
    assert.equal(cloneDelegate(code), undefined, code);
    assert.equal(classify(1, ADDRESS, code, ZERO_WORD, ZERO_WORD).kind, "plain", code);
  }
  assert.equal(cloneDelegate(CLONE), `0x${DELEGATE}`);
});

test("code behind an address in the ERC-1967 slot is filed under the hash of its whole code and that address", () => {
  const found = classify(1, ADDRESS, PLAIN, word(`0x${IMPLEMENTATION}`), ZERO_WORD);
  assert.equal(found.kind, "erc1967");
  assert.equal(found.identifier, `evmcode:eip155:1:${keccakHex(PLAIN)}:0x${IMPLEMENTATION}`);
  assert.equal(found.implementation, `0x${IMPLEMENTATION}`);
  assert.equal("delegate" in found, false, "only a clone has a delegate");
  assert.notEqual(found.identifier, classify(1, ADDRESS, `${PLAIN}00`, word(`0x${IMPLEMENTATION}`), ZERO_WORD).identifier);
  assert.notEqual(found.identifier, classify(137, ADDRESS, PLAIN, word(`0x${IMPLEMENTATION}`), ZERO_WORD).identifier);
});

test("code that cannot change is filed under its address, spelt in lower case", () => {
  const found = classify(1, "0xAbCdEf0123456789aBcDeF0123456789abCDef01", PLAIN, ZERO_WORD, ZERO_WORD);
  assert.deepEqual(found, { kind: "plain", identifier: "caip10:eip155:1:0xabcdef0123456789abcdef0123456789abcdef01" });
  assert.equal(caip10Of(10, ADDRESS), `caip10:eip155:10:${ADDRESS}`);
});

test("a beacon, or an implementation slot that is not an address, makes the contract delegating, whatever its code is", () => {
  const beacon = word(`0x${"22".repeat(20)}`);
  const junk = `0x01${"0".repeat(22)}${"22".repeat(20)}`;
  for (const code of [PLAIN, CLONE]) {
    for (const [slot, beaconWord] of [[ZERO_WORD, beacon], [junk, ZERO_WORD], [word(`0x${IMPLEMENTATION}`), beacon]] as const) {
      const found = classify(1, ADDRESS, code, slot, beaconWord);
      assert.deepEqual(found, { kind: "delegating", identifier: `caip10:eip155:1:${ADDRESS}` });
    }
  }
});

test("the slots the kind is read from are the two ERC-1967 ones", () => {
  const slotOf = (name: string): string => `0x${(BigInt(keccakHex(`0x${Buffer.from(name).toString("hex")}`)) - 1n).toString(16)}`;
  assert.equal(IMPLEMENTATION_SLOT, slotOf("eip1967.proxy.implementation"));
  assert.equal(BEACON_SLOT, slotOf("eip1967.proxy.beacon"));
});

test("DELEGATECALL is found in code, but not in the data of a PUSH or in the metadata at the end", () => {
  assert.equal(hasDelegatecall("0x5a5a5af4"), true);
  assert.equal(hasDelegatecall("0x60f45b"), false, "PUSH1 0xf4");
  assert.equal(hasDelegatecall(`0x7f${"f4".repeat(32)}5b`), false, "PUSH32 of f4 bytes");
  assert.equal(hasDelegatecall(`0x61f4f45af4`), true, "a real one after a PUSH2");
  const trailer = `a2${"f4".repeat(9)}000a`;
  assert.equal(hasDelegatecall(`0x5b${trailer}`), false, "an f4 byte inside a CBOR trailer");
  assert.equal(hasDelegatecall(`0x5bc2${"f4".repeat(9)}000a`), true, "the same bytes without a map header are code");
});

test("the 20-byte operands of PUSH20 are listed once each, in order, outside the data of other pushes and the metadata at the end", () => {
  const [a, b, c] = ["11", "22", "33"].map((byte) => byte.repeat(20)) as [string, string, string];
  assert.deepEqual(pushedAddresses(`0x73${a}73${b}73${a}00`), [`0x${a}`, `0x${b}`], "twice is once, in the order of the first");
  assert.deepEqual(pushedAddresses(`0x7f73${c}${"00".repeat(11)}5b73${a}`), [`0x${a}`], "PUSH32 data that looks like a PUSH20 is data");
  assert.deepEqual(pushedAddresses(`0x5b${"73"}${a.slice(0, 38)}`), [], "a PUSH20 cut short by the end of the code has no operand");
  assert.deepEqual(pushedAddresses(`0x73${"ff".repeat(20)}73${"00".repeat(20)}`), [], "the 160-bit mask and the zero address are never an address anyone holds");
  assert.deepEqual(pushedAddresses(`0x5ba273${a}0016`), [], "an operand inside the CBOR metadata at the end is not code");
  assert.deepEqual(pushedAddresses(`0x5bc273${a}0016`), [`0x${a}`], "the same bytes without a map header are code");
  assert.deepEqual(pushedAddresses("0x"), []);
});

interface StoreBuild {
  runtimeCodeHash: string;
  methodIdentifiers: Record<string, string>;
  abi: AbiEntry[];
  runtime: string;
}
const STORE = JSON.parse(readFileSync(path.join(here, "fixtures", "orivon-store-build.json"), "utf8")) as StoreBuild;

test("the real OrivonStore build: its code hash is the one its deployment summary gives, and its code is plain with no delegate call", () => {
  assert.equal(keccakHex(STORE.runtime), STORE.runtimeCodeHash);
  assert.equal(classify(1, ADDRESS, STORE.runtime, ZERO_WORD, ZERO_WORD).kind, "plain");
  assert.equal(hasDelegatecall(STORE.runtime), false);
});

test("the real OrivonStore build: its 13 state-changing functions all appear, cancelTransfer among them, with forge's own selectors", () => {
  const found = stateFunctions(STORE.abi);
  assert.deepEqual(found.map((fn) => fn.signature.split("(")[0]).sort(), [
    "acceptTransfer", "cancelTransfer", "create", "lockFee", "offerTransfer", "register", "remove", "removeReview", "setDiamond", "setFee", "setHeart", "setReview", "update",
  ]);
  for (const fn of found) {
    assert.equal(fn.selector, `0x${STORE.methodIdentifiers[fn.signature]}`, fn.signature);
    assert.equal(fn.selector, selectorOf(fn.signature));
    assert.equal(fn.payable, false);
    assert.equal(fn.unreadable, undefined, fn.signature);
  }
  const cancel = found.find((fn) => fn.signature === "cancelTransfer(uint256)");
  assert.deepEqual(cancel, { selector: "0x59caecb5", signature: "cancelTransfer(uint256)", params: ["id"], payable: false });
  assert.deepEqual(found.find((fn) => fn.signature === "setReview(uint256,string,uint256,string)")?.params, ["id", "text", "version", "label"]);
  assert.deepEqual(found.find((fn) => fn.signature === "lockFee()")?.params, []);
});

test("the real OrivonStore build's offers read gives who it is for, who made it and when, and an offer's lifetime is a read of its own", () => {
  const views = viewFunctions(STORE.abi);
  assert.deepEqual(views.find((v) => v.signature === "offers(uint256)"), { selector: `0x${STORE.methodIdentifiers["offers(uint256)"]}`, signature: "offers(uint256)", outputs: ["bytes32", "address", "uint64"] });
  assert.deepEqual(views.find((v) => v.signature === "OFFER_LIFETIME()"), { selector: `0x${STORE.methodIdentifiers["OFFER_LIFETIME()"]}`, signature: "OFFER_LIFETIME()", outputs: ["uint256"] });
  assert.ok(STORE.abi.some((entry) => entry.type === "error" && entry.name === "OfferExpired"));
});

test("the real OrivonStore build holds the four contracts it relies on as constants: the ETH registry, the two Orivon ID registries and DAI", () => {
  assert.deepEqual(pushedAddresses(STORE.runtime), [
    "0xf60aba43e1f7f3dab1186ff03b561401c9df85e2",
    "0x84909f7e499c85dc47f9e4f5f068fd83b5a7c843",
    "0xdd1dece58eb7a5cebf8c1e0834b7ed4096e7ed20",
    "0x6b175474e89094c44da98b954eedeac495271d0f",
  ]);
});

test("the view and pure functions of an ABI are listed with their signature, selector and output types, and a form Orivon cannot write is left out", () => {
  const abi: AbiEntry[] = [
    { type: "function", name: "roleCount", stateMutability: "view", inputs: [{ name: "id", type: "uint256" }], outputs: [{ name: "", type: "uint256" }] },
    { type: "function", name: "owner", stateMutability: "pure", inputs: [], outputs: [{ name: "", type: "address" }] },
    { type: "function", name: "pair", stateMutability: "view", inputs: [], outputs: [{ name: "a", type: "uint256" }, { name: "b", type: "bool" }] },
    { type: "function", name: "grid", stateMutability: "view", inputs: [{ name: "x", type: "uint256[][][][][]" }], outputs: [] },
    { type: "function", name: "bump", stateMutability: "nonpayable", inputs: [], outputs: [] },
    { type: "function", name: "pay", stateMutability: "payable", inputs: [], outputs: [] },
    { type: "event", name: "Bumped", inputs: [] },
  ];
  assert.deepEqual(viewFunctions(abi), [
    { selector: selectorOf("roleCount(uint256)"), signature: "roleCount(uint256)", outputs: ["uint256"] },
    { selector: selectorOf("owner()"), signature: "owner()", outputs: ["address"] },
    { selector: selectorOf("pair()"), signature: "pair()", outputs: ["uint256", "bool"] },
  ]);
});

test("a view, a pure function, an event, a constructor and the fallbacks are not calls a person signs", () => {
  const abi: AbiEntry[] = [
    { type: "function", name: "price", stateMutability: "view", inputs: [] },
    { type: "function", name: "twice", stateMutability: "pure", inputs: [{ name: "x", type: "uint256" }] },
    { type: "event", name: "Moved", inputs: [] },
    { type: "constructor", stateMutability: "nonpayable", inputs: [] },
    { type: "fallback", stateMutability: "payable" },
    { type: "receive", stateMutability: "payable" },
    { type: "function", name: "pay", stateMutability: "payable", inputs: [] },
  ];
  assert.deepEqual(stateFunctions(abi).map((fn) => [fn.signature, fn.payable]), [["pay()", true]]);
});

test("a tuple is written out, an unnamed or unusable parameter name becomes arg<n>, and a form Orivon would skip is marked", () => {
  const abi: AbiEntry[] = [
    {
      type: "function",
      name: "batch",
      stateMutability: "nonpayable",
      inputs: [
        { name: "", type: "tuple[]", components: [{ name: "to", type: "address" }, { name: "data", type: "bytes[2]" }] },
        { name: "_deadline", type: "uint256" },
        { name: "", type: "bool" },
        { name: "9lives", type: "uint8" },
        { name: "n".repeat(33), type: "bytes32" },
      ],
    },
    { type: "function", name: "hook", stateMutability: "nonpayable", inputs: [{ name: "cb", type: "function" }] },
    { type: "function", name: "deep", stateMutability: "nonpayable", inputs: [{ name: "x", type: "uint256[][][][][]" }] },
  ];
  const [batch, hook, deep] = stateFunctions(abi);
  assert.equal(batch?.signature, "batch((address,bytes[2])[],uint256,bool,uint8,bytes32)");
  assert.equal(batch?.selector, selectorOf("batch((address,bytes[2])[],uint256,bool,uint8,bytes32)"));
  assert.deepEqual(batch?.params, ["arg0", "_deadline", "arg2", "arg3", "arg4"]);
  assert.equal(batch?.unreadable, undefined);
  assert.match(hook?.unreadable ?? "", /function is not a type/);
  assert.match(deep?.unreadable ?? "", /nests deeper/);
});

test("a parameter named like an automatic name keeps the names different", () => {
  const abi: AbiEntry[] = [{ type: "function", name: "f", stateMutability: "nonpayable", inputs: [{ name: "", type: "uint256" }, { name: "arg0", type: "uint256" }] }];
  assert.deepEqual(stateFunctions(abi)[0]?.params, ["arg0", "arg0_"]);
});

test("a function entry built from facts is one Attila's own check accepts", () => {
  const [cancel] = stateFunctions(STORE.abi.filter((entry) => entry.name === "cancelTransfer"));
  assert.ok(cancel !== undefined);
  const evaluation = {
    subject: "operation",
    ids: [`caip10:eip155:1:${ADDRESS}`],
    name: "Example store",
    evaluated: "2026-11-19",
    trustlessity: { level: 2 },
    functions: [{ selector: cancel.selector, signature: cancel.signature, params: cancel.params, does: "Cancel the offer to hand over listing {id}", movesValue: false, grantsPower: false }],
  };
  const result = validateSource(evaluation, "example.json", "operation");
  assert.deepEqual(result.issues, []);
});
