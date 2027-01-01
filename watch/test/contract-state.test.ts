import assert from "node:assert/strict";
import { test } from "node:test";
import { ChainError } from "../../src/name-call-chain.ts";
import type { CallReader } from "../../src/name-call-chain.ts";
import { selectorOf } from "../../src/signature.ts";
import { encodeRead } from "../contract-proof.ts";
import { MAX_STATE_READS, STATE_NOTE, readState } from "../contract-state.ts";
import { VIEWS, proxyFacts, storeFacts } from "./contract-support.ts";

// The state the judge is shown (provider/README.md, section How Attila judges a contract): what the views of the judged ABI give at the
// block of the facts, read from two nodes by the watch itself. It is chain data the watch read, never the source's word.

const word = (n: bigint): string => `0x${n.toString(16).padStart(64, "0")}`;

/** A reader that answers each question from a table of selector and first argument, and records what was asked. */
function reader(answers: (to: string, data: string) => string | Error): CallReader & { asked: { chain: number; to: string; data: string; block: number }[] } {
  const asked: { chain: number; to: string; data: string; block: number }[] = [];
  const call = (async (chain: number, to: string, data: string, block: number) => {
    asked.push({ chain, to, data, block });
    const answer = answers(to, data);
    if (answer instanceof Error) throw answer;
    return answer;
  }) as CallReader & { asked: typeof asked };
  call.asked = asked;
  return call;
}

const ID_ADDRESS = storeFacts().id.slice(storeFacts().id.lastIndexOf(":") + 1);

test("the views that take no argument and the views that take one uint256, called with 0, are read at the block of the facts on the contract itself", async () => {
  const call = reader((_to, data) => (data.startsWith(selectorOf("owner()")) ? word(0xabn) : word(3n)));
  const got = await readState(call, proxyFacts());
  assert.deepEqual(got, {
    block: storeFacts().block,
    note: STATE_NOTE,
    reads: [
      { signature: "roleCount(uint256)", args: ["0"], result: word(3n) },
      { signature: "owner()", args: [], result: word(0xabn) },
      { signature: "roles(uint256)", args: ["0"], result: word(3n) },
    ],
  });
  assert.deepEqual(
    call.asked.map((q) => [q.chain, q.to, q.data, q.block]).sort(),
    [
      [1, ID_ADDRESS, encodeRead("owner()", []), storeFacts().block],
      [1, ID_ADDRESS, encodeRead("roleCount(uint256)", ["0"]), storeFacts().block],
      [1, ID_ADDRESS, encodeRead("roles(uint256)", ["0"]), storeFacts().block],
    ].sort(),
    "hasRole(address,bool,bytes4) takes arguments the watch cannot choose: it is not read",
  );
  assert.match(STATE_NOTE, /chain data/);
  assert.match(STATE_NOTE, /not source/);
});

test("a plain contract's views are read like a proxy's", async () => {
  const got = await readState(reader(() => word(1n)), storeFacts({ views: VIEWS }));
  assert.equal(got?.reads.length, 3);
});

test(`at most ${MAX_STATE_READS} reads, the first of the views in the order the ABI lists them`, async () => {
  const views = Array.from({ length: 40 }, (_, i) => ({ selector: selectorOf(`v${i}()`), signature: `v${i}()`, outputs: ["uint256"] }));
  const call = reader(() => word(1n));
  const got = await readState(call, storeFacts({ views }));
  assert.equal(got?.reads.length, MAX_STATE_READS);
  assert.deepEqual(got?.reads.map((r) => r.signature), views.slice(0, MAX_STATE_READS).map((v) => v.signature));
  assert.equal(call.asked.length, MAX_STATE_READS);
});

test("a read that reverts, that the nodes answer differently, that gives nothing or that is too long is left out, and what is left is kept", async () => {
  const long = `0x${"ab".repeat(1025)}`;
  const views = [
    { selector: selectorOf("a()"), signature: "a()", outputs: ["uint256"] },
    { selector: selectorOf("b()"), signature: "b()", outputs: ["uint256"] },
    { selector: selectorOf("c()"), signature: "c()", outputs: ["uint256"] },
    { selector: selectorOf("d()"), signature: "d()", outputs: ["uint256"] },
    { selector: selectorOf("e()"), signature: "e()", outputs: ["uint256"] },
    { selector: selectorOf("f()"), signature: "f()", outputs: [] },
  ];
  const answers: Record<string, string | Error> = {
    [selectorOf("a()")]: new Error("execution reverted"),
    [selectorOf("b()")]: new ChainError("chain-disagrees", "the nodes answer eth_call differently at block 1"),
    [selectorOf("c()")]: "0x",
    [selectorOf("d()")]: long,
    [selectorOf("e()")]: word(7n),
    [selectorOf("f()")]: "0x",
  };
  const got = await readState(reader((_to, data) => answers[data.slice(0, 10)] as string | Error), storeFacts({ views }));
  assert.deepEqual(got?.reads.map((r) => r.signature), ["e()"], "a function that returns nothing shows nothing");
});

test("nothing read, nothing to show: no state at all", async () => {
  assert.equal(await readState(reader(() => new Error("down")), proxyFacts()), undefined);
  assert.equal(await readState(reader(() => word(1n)), storeFacts()), undefined, "no views listed");
  assert.equal(await readState(reader(() => word(1n)), storeFacts({ views: [] })), undefined);
  const call = reader(() => word(1n));
  await readState(call, storeFacts({ views: [{ selector: selectorOf("who(address)"), signature: "who(address)", outputs: ["uint256"] }] }));
  assert.equal(call.asked.length, 0, "a view with an argument other than a number the watch picks is never called");
});
