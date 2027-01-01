import assert from "node:assert/strict";
import { test } from "node:test";
import { ChainError, rpcCaller } from "../../src/name-call-chain.ts";
import type { CallReader, Post } from "../../src/name-call-chain.ts";
import { selectorOf } from "../../src/signature.ts";
import { checkProof, checkProofs, encodeRead, sameResult } from "../contract-proof.ts";
import type { Proof } from "../contract-proof.ts";

// The reads that show nobody holds a power (the upgrade of a proxy, or any other): the call data the judge's words become, the comparison
// with what it said (an exact result or a mask), and the two nodes that must give it at the block of the facts.

const word = (n: bigint): string => n.toString(16).padStart(64, "0");
const ADDRESS = `0x${"ab".repeat(20)}`;
const AT = { chain: 1, address: "0xdd1dece58eb7a5cebf8c1e0834b7ed4096e7ed20", block: 26448445 };
const ROLE_COUNT: Proof = { power: "upgrade", reads: [{ signature: "roleCount(uint256)", args: ["0"], expect: "1" }], why: "one holder of the registrar role, none of the upgrade role or an admin role" };

test("a read becomes the selector and one 32-byte word for each argument, in the form the type is written", () => {
  assert.equal(encodeRead("roleCount(uint256)", ["0"]), `${selectorOf("roleCount(uint256)")}${word(0n)}`);
  assert.equal(encodeRead("roleCount(uint256)", ["0x10"]), `${selectorOf("roleCount(uint256)")}${word(16n)}`, "a number may be written in hex");
  assert.equal(encodeRead("owner()", []), selectorOf("owner()"));
  assert.equal(encodeRead("hasRole(address,bool,bytes32)", [ADDRESS, "true", `0x${"cd".repeat(32)}`]), `${selectorOf("hasRole(address,bool,bytes32)")}${"0".repeat(24)}${"ab".repeat(20)}${word(1n)}${"cd".repeat(32)}`);
  assert.equal(encodeRead("tag(bytes4)", ["0x01020304"]), `${selectorOf("tag(bytes4)")}01020304${"0".repeat(56)}`, "bytesN is padded on the right");
  assert.equal(encodeRead("delta(int8)", ["-1"]), `${selectorOf("delta(int8)")}${"f".repeat(64)}`, "a negative number is two's complement");
  assert.equal(encodeRead("flag(bool)", ["false"]), `${selectorOf("flag(bool)")}${word(0n)}`);
});

test("an argument that is not what its type says, and a type a read cannot take, are refused", () => {
  const refused = (signature: string, args: string[]): string => {
    try {
      encodeRead(signature, args);
    } catch (e) {
      return (e as Error).message;
    }
    return "";
  };
  assert.match(refused("roleCount(uint256)", []), /takes 1 argument/);
  assert.match(refused("roleCount(uint256)", ["1", "2"]), /takes 1 argument/);
  assert.match(refused("roleCount(uint256)", ["-1"]), /not a uint256/);
  assert.match(refused("roleCount(uint256)", ["1.5"]), /not a uint256/);
  assert.match(refused("roleCount(uint256)", [`${2n ** 256n}`]), /not a uint256/);
  assert.match(refused("small(uint8)", ["256"]), /not a uint8/);
  assert.match(refused("delta(int8)", ["128"]), /not a int8/);
  assert.match(refused("who(address)", ["0xAB"]), /not an address/);
  assert.match(refused("who(address)", [ADDRESS.toUpperCase()]), /not an address/);
  assert.match(refused("flag(bool)", ["1"]), /not a bool/);
  assert.match(refused("tag(bytes4)", ["0x0102"]), /not a bytes4/);
  for (const signature of ["name(string)", "blob(bytes)", "list(uint256[])", "pair((uint256,bool))", "fixed(uint256[2])"]) assert.match(refused(signature, ["x"]), /cannot be given in a read/, signature);
  assert.match(refused("not a signature", []), /./);
});

test("an expectation is an exact result in hex, or a decimal for a result that is one number", () => {
  assert.equal(sameResult("1", `0x${word(1n)}`), true);
  assert.equal(sameResult("1", `0x${word(2n)}`), false);
  assert.equal(sameResult("0", "0x"), false, "no result is not a number");
  assert.equal(sameResult("1", `0x${word(1n)}00`), false, "a number is exactly one word");
  assert.equal(sameResult(`0x${word(1n)}`, `0x${word(1n)}`), true);
  assert.equal(sameResult(`0x${word(1n)}`, `0x${word(2n)}`), false);
  assert.equal(sameResult("0x", "0x"), true, "a function that returns nothing");
  assert.equal(sameResult("0xAB", "0xab"), false, "the expectation is written in lower case, as the result is");
  assert.equal(sameResult(`${2n ** 255n}`, `0x8${"0".repeat(63)}`), true, "a number past 2^53 is compared whole");
});

/** A call reader that answers from a table of `<address> <data>` and records each question. */
function reader(answers: Record<string, string | Error>): CallReader & { asked: { chain: number; to: string; data: string; block: number }[] } {
  const asked: { chain: number; to: string; data: string; block: number }[] = [];
  const call = (async (chain: number, to: string, data: string, block: number) => {
    asked.push({ chain, to, data, block });
    const answer = answers[`${to} ${data}`];
    if (answer === undefined) throw new ChainError("chain-unread", "fewer than 2 nodes answered eth_call");
    if (answer instanceof Error) throw answer;
    return answer;
  }) as CallReader & { asked: typeof asked };
  call.asked = asked;
  return call;
}

const ROLE_DATA = `${AT.address} ${selectorOf("roleCount(uint256)")}${word(0n)}`;

test("a proof holds when every read gives what the judge said, asked of the contract itself at the block of the facts", async () => {
  const call = reader({ [ROLE_DATA]: `0x${word(1n)}` });
  assert.deepEqual(await checkProof(call, AT, ROLE_COUNT), { held: true });
  assert.deepEqual(call.asked, [{ chain: 1, to: AT.address, data: `${selectorOf("roleCount(uint256)")}${word(0n)}`, block: AT.block }]);
});

test("a proof fails when a read gives another answer, and says which; the reads after it are not made", async () => {
  const lock: Proof = { ...ROLE_COUNT, reads: [...ROLE_COUNT.reads, { signature: "owner()", args: [], expect: `0x${"0".repeat(64)}` }] };
  const call = reader({ [ROLE_DATA]: `0x${word(1n + 2n ** 124n)}` });
  const got = await checkProof(call, AT, lock);
  assert.equal(got.held, false);
  assert.equal(got.held ? "" : got.why, `roleCount(0) gave 0x${word(1n + 2n ** 124n)}, not 1`);
  assert.equal(call.asked.length, 1);
});

test("a proof does not hold when the nodes disagree, when too few answer, or when the call reverts: no read is taken on trust", async () => {
  const disagree = await checkProof(reader({ [ROLE_DATA]: new ChainError("chain-disagrees", "the nodes answer eth_call differently at block 26448445") }), AT, ROLE_COUNT);
  assert.equal(disagree.held, false);
  assert.match(disagree.held ? "" : disagree.why, /roleCount\(0\): the nodes answer eth_call differently/);
  const silent = await checkProof(reader({}), AT, ROLE_COUNT);
  assert.equal(silent.held, false);
  assert.match(silent.held ? "" : silent.why, /fewer than 2 nodes/);
});

test("a read the call data cannot be made for is a proof that does not hold", async () => {
  const got = await checkProof(reader({}), AT, { power: "upgrade", reads: [{ signature: "roleCount(uint256)", args: ["x"], expect: "1" }], why: "x" });
  assert.equal(got.held, false);
  assert.match(got.held ? "" : got.why, /not a uint256/);
});

test("two nodes at one block: the call is made on both at that block, and the answers must be equal", async () => {
  const seen: { url: string; body: { method: string; params: unknown[] } }[] = [];
  const nodes = (answers: Record<string, unknown>): Post => async (url, body) => {
    seen.push({ url, body: body as never });
    const result = answers[url];
    if (result instanceof Error) throw result;
    return { result };
  };
  const call = rpcCaller({ 1: ["https://a.test", "https://b.test"] }, nodes({ "https://a.test": `0x${word(1n)}`, "https://b.test": `0x${word(1n).toUpperCase()}` }));
  assert.equal(await call(1, AT.address, "0x01020304", 26448445), `0x${word(1n)}`);
  assert.deepEqual(seen.map((s) => [s.url, s.body.method, s.body.params]), [
    ["https://a.test", "eth_call", [{ to: AT.address, data: "0x01020304" }, "0x193923d"]],
    ["https://b.test", "eth_call", [{ to: AT.address, data: "0x01020304" }, "0x193923d"]],
  ]);
  const apart = rpcCaller({ 1: ["https://a.test", "https://b.test"] }, nodes({ "https://a.test": `0x${word(1n)}`, "https://b.test": `0x${word(3n)}` }));
  await assert.rejects(apart(1, AT.address, "0x01020304", 26448445), (e: unknown) => e instanceof ChainError && e.code === "chain-disagrees");
  const alone = rpcCaller({ 1: ["https://a.test", "https://b.test"] }, nodes({ "https://a.test": `0x${word(1n)}`, "https://b.test": new Error("down") }));
  await assert.rejects(alone(1, AT.address, "0x01020304", 26448445), (e: unknown) => e instanceof ChainError && e.code === "chain-unread");
  await assert.rejects(rpcCaller({}, nodes({}))(5, AT.address, "0x", 1), (e: unknown) => e instanceof ChainError && e.code === "chain-unsupported");
});

// A mask proves a power of one role when the result also counts the holders of others: `roleCount(0)` is one word, a nibble for the
// holders of each role, and the proof is about the nibbles of the roles that could upgrade it.

const WORD_MASK = `0x${"0".repeat(32)}${"f".repeat(32)}`;

test("a mask expectation holds when the result and the mask give the value, whatever the other bits are, and only for a result as long as the mask", () => {
  const mask = { mask: `0x${"f".repeat(2)}${"0".repeat(62)}`, equals: `0x${"0".repeat(64)}` };
  assert.equal(sameResult(mask, `0x${"00"}${"ab".repeat(31)}`), true, "the top byte is zero, the rest is not looked at");
  assert.equal(sameResult(mask, `0x${"01"}${"ab".repeat(31)}`), false, "a bit of the top byte is set");
  assert.equal(sameResult(mask, `0x${"00".repeat(33)}`), false, "a result longer than the mask is not what the mask was written for");
  assert.equal(sameResult(mask, `0x${"00".repeat(31)}`), false, "nor a shorter one");
  assert.equal(sameResult(mask, "0x"), false);
  const some = { mask: WORD_MASK, equals: `0x${"0".repeat(32)}${"0".repeat(31)}3` };
  assert.equal(sameResult(some, `0x${"ff".repeat(16)}${"0".repeat(31)}3`), true, "the low half is 3, the high half is not looked at");
  assert.equal(sameResult(some, `0x${"ff".repeat(16)}${"0".repeat(31)}2`), false);
  assert.equal(sameResult({ mask: "0x0f", equals: "0x03" }, "0xf3"), true, "a byte");
});

test("a proof with a mask asks the nodes and compares the masked result", async () => {
  const mask = { mask: `0x${"f".repeat(2)}${"0".repeat(62)}`, equals: `0x${"0".repeat(64)}` };
  const proof: Proof = { power: "unregister", reads: [{ signature: "roleCount(uint256)", args: ["0"], expect: mask }], why: "no holder of the unregister roles" };
  assert.deepEqual(await checkProof(reader({ [ROLE_DATA]: `0x00${"ab".repeat(31)}` }), AT, proof), { held: true });
  const held = await checkProof(reader({ [ROLE_DATA]: `0x01${"ab".repeat(31)}` }), AT, proof);
  assert.equal(held.held, false);
  assert.match(held.held ? "" : held.why, /^roleCount\(0\) gave 0x01abab/);
  assert.match(held.held ? "" : held.why, /not a result that the mask 0xff0+\.\.\. makes 0x0+\.\.\./);
});

test("every proof is checked on its own: one that fails does not stop the ones after it, and a read of a proof stops at its first failure", async () => {
  const other = { ...ROLE_COUNT, power: "mint", reads: [{ signature: "owner()", args: [], expect: `0x${"0".repeat(64)}` }, ...ROLE_COUNT.reads] };
  const call = reader({ [ROLE_DATA]: `0x${word(2n)}`, [`${AT.address} ${selectorOf("owner()")}`]: `0x${"0".repeat(64)}` });
  const got = await checkProofs(call, AT, [ROLE_COUNT, other]);
  assert.deepEqual(got.map((o) => o.held), [false, false]);
  assert.deepEqual(call.asked.map((q) => q.data.slice(0, 10)), [selectorOf("roleCount(uint256)"), selectorOf("owner()"), selectorOf("roleCount(uint256)")]);
  const ok = await checkProofs(reader({ [ROLE_DATA]: `0x${word(1n)}` }), AT, [ROLE_COUNT, ROLE_COUNT]);
  assert.deepEqual(ok, [{ held: true }, { held: true }]);
  assert.deepEqual(await checkProofs(reader({}), AT, []), []);
});

test("when one node disagrees with the others the proof is not read, and says so: it may pass at the next run", async () => {
  const got = await checkProof(reader({ [ROLE_DATA]: new ChainError("chain-disagrees", "the nodes answer eth_call differently at block 26448445") }), AT, ROLE_COUNT);
  assert.deepEqual([got.held, got.held ? undefined : got.unread], [false, true]);
});
