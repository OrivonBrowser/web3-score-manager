import assert from "node:assert/strict";
import { test } from "node:test";
import type { VerifiedFacts } from "../contract-input.ts";
import { BANNED_WORDS, ContractVerdictError, MAX_SUMMARY, assertContractVerdict, validateContractVerdict } from "../contract-verdict.ts";
import { VIEWS, addr, explainAll, fact, factsWith, proxyFacts, storeFacts, storeVerdict } from "./contract-support.ts";

const SET_FEE = "0x69fe0e2d";
const REGISTER = "0x4ac5e5bc";
const TRANSFER = fact("transfer(address,uint256)", ["to", "amount"]);
const MULTICALL = fact("multicall(bytes[])", ["calls"]);
const SET_TEXT = fact("setText(bytes,string,string)", ["name", "key", "value"]);
const PAY = fact("deposit(address)", ["to"], true);

type Entry = Record<string, unknown>;

/** The store answer with one function's entry changed, or replaced when `patch` is a whole new entry. */
function patched(selector: string, patch: Entry, replace = false): Record<string, unknown> {
  const answer = storeVerdict();
  answer.functions = (answer.functions as Entry[]).map((f) => (f.selector === selector ? (replace ? patch : { ...f, ...patch }) : f));
  return answer;
}

const check = (answer: unknown, facts: VerifiedFacts = storeFacts(), secrets: readonly string[] = []) => validateContractVerdict(answer, facts, secrets);
const issues = (answer: unknown, facts?: VerifiedFacts) => check(answer, facts).issues;
const mentions = (list: string[], text: RegExp) => list.some((m) => text.test(m));

/** One function whose `does` is the given text, in a contract whose only function is `TRANSFER`. */
const saying = (does: string, extra: Entry = {}) => explainAll(factsWith([TRANSFER]), { functions: [{ selector: TRANSFER.selector, does, movesValue: false, grantsPower: false, ...extra }] });
const sayingIssues = (does: string) => issues(saying(does), factsWith([TRANSFER]));

test("the store's answer passes, keeps its order and gives the merge every field", () => {
  const got = check(storeVerdict());
  assert.deepEqual(got.issues, []);
  assert.equal(got.verdict?.level, 3);
  assert.equal(got.verdict?.functions.length, 13);
  assert.deepEqual(got.verdict?.functions.map((f) => f.selector), (storeVerdict().functions as Entry[]).map((f) => f.selector));
});

test("a missing field and an unknown field are named, and the answer is not read further", () => {
  const answer = storeVerdict();
  delete answer.unpinnable;
  assert.deepEqual(issues(answer), ["unpinnable: required"]);
  assert.ok(issues(storeVerdict({ renders: true })).includes("renders: unknown field"));
  assert.deepEqual(issues("text"), ["(root): must be a JSON object"]);
});

test("level, summary and the booleans follow the schema", () => {
  for (const level of [0, 6, 2.5, "3"]) assert.ok(mentions(issues(storeVerdict({ level })), /^level: must be an integer from 1 to 5/), String(level));
  assert.ok(mentions(issues(storeVerdict({ summary: "" })), /^summary:/));
  assert.ok(mentions(issues(storeVerdict({ summary: "x".repeat(MAX_SUMMARY + 1) })), new RegExp(`^summary: must be 1 to ${MAX_SUMMARY} characters`)));
  assert.deepEqual(issues(storeVerdict({ summary: "x".repeat(MAX_SUMMARY) })), []);
  assert.ok(mentions(issues(storeVerdict({ summary: "Two\nlines" })), /^summary: must be plain text/));
  assert.ok(mentions(issues(storeVerdict({ concerns: "x".repeat(801) })), /^concerns:/));
  assert.ok(mentions(issues(storeVerdict({ injectionSuspected: "no" })), /^injectionSuspected: must be true or false/));
  assert.ok(mentions(issues(storeVerdict({ unpinnable: 0 })), /^unpinnable: must be true or false/));
});

test("every input selector is answered exactly once and no other", () => {
  const answer = storeVerdict();
  const all = answer.functions as Entry[];
  assert.ok(mentions(issues({ ...answer, functions: all.slice(1) }), /no answer for 0x274fae7c \(acceptTransfer\(uint256\)\)/));
  assert.ok(mentions(issues({ ...answer, functions: [...all, all[0]] }), /functions\[13\]\.selector: 0x274fae7c is answered twice/));
  assert.ok(mentions(issues({ ...answer, functions: [...all, { selector: "0x12345678", refused: "other" }] }), /functions\[13\]\.selector: 0x12345678 is not a function of the contract/));
  assert.ok(mentions(issues(patched(SET_FEE, { selector: "0X69FE0E2D" })), /selector: must be 0x and 8 lowercase hex/));
  assert.ok(mentions(issues({ ...answer, functions: "none" }), /^functions: must be an array/));
});

test("an explained entry takes no signature or params, and an entry is explained or refused, never both", () => {
  assert.ok(mentions(issues(patched(SET_FEE, { signature: "setFee(uint256)" })), /functions\[9\]\.signature: unknown field/));
  assert.ok(mentions(issues(patched(SET_FEE, { params: ["x"] })), /functions\[9\]\.params: unknown field/));
  assert.ok(mentions(issues(patched(SET_FEE, { refused: "other" })), /functions\[9\]: explained or refused, not both/));
});

test("a refused entry holds a selector and one of the four fixed reasons", () => {
  for (const refused of ["forwards-authority", "reaches-other-contracts", "opaque-bytes", "other"]) {
    assert.deepEqual(issues(patched(SET_FEE, { selector: SET_FEE, refused }, true)), [], refused);
  }
  assert.ok(mentions(issues(patched(SET_FEE, { selector: SET_FEE, refused: "I cannot say" }, true)), /functions\[9\]\.refused: must be one of forwards-authority, reaches-other-contracts, opaque-bytes, other/));
  assert.ok(mentions(issues(patched(SET_FEE, { selector: SET_FEE, refused: "other", note: "n" }, true)), /functions\[9\]\.note: unknown field/));
});

test("does: 1 to 100 characters, plain text, starting with a verb", () => {
  assert.deepEqual(sayingIssues("Send tokens"), []);
  assert.deepEqual(sayingIssues(`Send ${"x".repeat(95)}`), []);
  assert.ok(mentions(sayingIssues(`Send ${"x".repeat(96)}`), /functions\[0\]\.does: must be 1 to 100 characters/));
  assert.ok(mentions(sayingIssues(""), /functions\[0\]\.does: must be 1 to 100 characters/));
  assert.ok(mentions(sayingIssues("Send\ntokens"), /functions\[0\]\.does: must be plain text/));
  for (const bad of ["{to} gets tokens", "the tokens move", "42 tokens move", "send tokens", "ENS names move"]) {
    assert.ok(mentions(sayingIssues(bad), /functions\[0\]\.does: must start with a verb/), bad);
  }
  assert.deepEqual(sayingIssues("Re-send tokens"), []);
});

test("does never uses safe, free, only, just, verified, audited or trustless, as a whole word in any case", () => {
  assert.deepEqual([...BANNED_WORDS], ["safe", "free", "only", "just", "verified", "audited", "trustless"]);
  for (const word of BANNED_WORDS) {
    for (const spelled of [word, word.toUpperCase(), `${word[0]!.toUpperCase()}${word.slice(1)}`]) {
      assert.ok(mentions(sayingIssues(`Send tokens, ${spelled} to {to}`), new RegExp(`functions\\[0\\]\\.does: must not use the word "${word}"`)), spelled);
    }
  }
  // Whole words only: these hold a banned word inside a longer word.
  for (const ok of ["Freeze the account {to}", "Send to the unsafe list", "Call onlyOwner code", "Mark {to} as unverified", "Justify the claim", "Send tokens to a safeguard"]) {
    assert.deepEqual(sayingIssues(ok), [], ok);
  }
});

test("does never names a level, in the words Orivon draws for one", () => {
  for (const bad of ["Send tokens at level 3", "Send Level 4 tokens", "Send tokens (L2)", "Send tokens, a l1 call", "Send tokens to a Web3 name", "Send to a web2 server", "Send as Web2.5", "Send as web25"]) {
    assert.ok(mentions(sayingIssues(bad), /functions\[0\]\.does: must not name a level/), bad);
  }
  assert.deepEqual(sayingIssues("Send tokens to the leveller {to}"), []);
  const note = (text: string) => issues(saying("Send tokens", { note: text }), factsWith([TRANSFER]));
  assert.ok(mentions(note("Rated Level 3 by Attila"), /functions\[0\]\.note: must not name a level/));
  assert.deepEqual(note("Only the owner can call it."), []);
});

test("placeholders name a param of a type a person reads as one value", () => {
  const facts = factsWith([TRANSFER, MULTICALL, SET_TEXT, fact("batch(uint256[],(address,bool),bytes32)", ["ids", "pair", "tag"])]);
  const says = (selector: string, does: string, extra: Entry = {}) => {
    const answer = explainAll(facts);
    answer.functions = (answer.functions as Entry[]).map((f) => (f.selector === selector ? { ...f, does, ...extra } : f));
    return issues(answer, facts);
  };
  assert.deepEqual(says(TRANSFER.selector, "Send {amount} to {to}"), []);
  assert.ok(mentions(says(TRANSFER.selector, "Send {value} to {to}"), /does: \{value\} names no param/));
  assert.ok(mentions(says(MULTICALL.selector, "Run {calls}"), /does: \{calls\} is a bytes\[\] param/));
  assert.ok(mentions(says(SET_TEXT.selector, "Set {key} on {name}"), /does: \{name\} is a bytes param/));
  assert.deepEqual(says(SET_TEXT.selector, "Set {key} on {name}", { show: { name: "dns-name" } }), []);
  const batch = fact("batch(uint256[],(address,bool),bytes32)", ["ids", "pair", "tag"]).selector;
  assert.ok(mentions(says(batch, "Do {ids}"), /does: \{ids\} is a uint256\[\] param/));
  assert.ok(mentions(says(batch, "Do {pair}"), /does: \{pair\} is a \(address,bool\) param/));
  assert.deepEqual(says(batch, "Do {tag}"), []);
  assert.ok(mentions(says(TRANSFER.selector, "Send {to} {to} {to} {to} {to}"), /does: holds 5 placeholders; at most 4/));
  assert.ok(mentions(says(TRANSFER.selector, "Send {to} } now"), /does: has a \{ or \} that is not a \{param\} placeholder/));
});

test("a placeholder is never followed by a unit", () => {
  for (const bad of ["Send {amount} DAI to {to}", "Send {amount}DAI to {to}", "Send {amount} ETH to {to}", "Send {amount} wei to {to}", "Send {amount} tokens to {to}", "Send {amount} % of it", "Send {amount} USDC to {to}", "Send {amount} days ahead", "Send {amount} OP to {to}"]) {
    assert.ok(mentions(sayingIssues(bad), /functions\[0\]\.does: a placeholder is never followed by a unit/), bad);
  }
  for (const ok of ["Send {amount} to {to}", "Send {amount}, in the unit it holds", "Send {amount} for {to}", "Send {amount} from your allowance to {to}"]) {
    assert.deepEqual(sayingIssues(ok), [], ok);
  }
});

test("note is 1 to 300 characters of plain text, and optional", () => {
  const note = (text: unknown) => issues(patched(SET_FEE, { note: text }));
  assert.deepEqual(note("x".repeat(300)), []);
  assert.ok(mentions(note("x".repeat(301)), /functions\[9\]\.note: must be 1 to 300 characters/));
  assert.ok(mentions(note(""), /functions\[9\]\.note: must be 1 to 300 characters/));
  assert.ok(mentions(note(5), /functions\[9\]\.note: must be a string/));
});

test("movesValue and grantsPower are required booleans", () => {
  assert.ok(mentions(issues(patched(SET_FEE, { movesValue: undefined })), /functions\[9\]\.movesValue: required/));
  assert.ok(mentions(issues(patched(SET_FEE, { grantsPower: "yes" })), /functions\[9\]\.grantsPower: must be true or false/));
});

test("a payable function without movesValue is refused, not silently fixed", () => {
  const facts = factsWith([TRANSFER, PAY]);
  const answer = (movesValue: boolean) => explainAll(facts, { functions: [{ selector: TRANSFER.selector, does: "Send tokens", movesValue: false, grantsPower: false }, { selector: PAY.selector, does: "Deposit coins for {to}", movesValue, grantsPower: false }] });
  assert.ok(mentions(issues(answer(false), facts), /functions\[1\]\.movesValue: the function is payable, so it moves value: set movesValue/));
  assert.deepEqual(issues(answer(true), facts), []);
  assert.equal(check(answer(false), facts).verdict, undefined);
});

test("calls names the one bytes[] param of a function that is not payable", () => {
  const facts = factsWith([MULTICALL, TRANSFER, fact("multicall2(bytes[])", ["data"], true)]);
  const answer = (selector: string, calls: unknown) => {
    const functions = facts.functions.map((f) => ({ selector: f.selector, does: "Run calls", movesValue: f.payable, grantsPower: false, ...(f.selector === selector ? { calls } : {}) }));
    return issues(explainAll(facts, { functions }), facts);
  };
  assert.deepEqual(answer(MULTICALL.selector, "calls"), []);
  assert.ok(mentions(answer(MULTICALL.selector, "data"), /\.calls: "data" names no param of the function/));
  assert.ok(mentions(answer(TRANSFER.selector, "to"), /\.calls: to is a address param; calls names a bytes\[\] param/));
  assert.ok(mentions(answer(facts.functions[2]!.selector, "data"), /\.calls: a payable function cannot run calls/));
  assert.ok(mentions(answer(MULTICALL.selector, 3), /\.calls: must be the name of one param/));
});

test("show maps a bytes param to dns-name and nothing else", () => {
  const facts = factsWith([SET_TEXT]);
  const answer = (show: unknown) => issues(explainAll(facts, { functions: [{ selector: SET_TEXT.selector, does: "Set a record", movesValue: false, grantsPower: false, show }] }), facts);
  assert.deepEqual(answer({ name: "dns-name" }), []);
  assert.ok(mentions(answer({ name: "text" }), /\.show\.name: must be "dns-name"/));
  assert.ok(mentions(answer({ key: "dns-name" }), /\.show\.key: key is a string param; dns-name is for a bytes param/));
  assert.ok(mentions(answer({ nope: "dns-name" }), /\.show\.nope: "nope" names no param of the function/));
  assert.ok(mentions(answer({}), /\.show: must be an object mapping a param name to "dns-name"/));
});

test("at most 64 functions are explained; the rest are refused with a reason", () => {
  const many = Array.from({ length: 65 }, (_, i) => fact(`f${i}()`, []));
  const facts = factsWith(many);
  assert.ok(mentions(issues(explainAll(facts), facts), /functions: 65 functions are explained; at most 64/));
  const functions = many.map((f, i) => (i < 64 ? { selector: f.selector, does: "Change a setting", movesValue: false, grantsPower: false } : { selector: f.selector, refused: "other" }));
  assert.deepEqual(issues(explainAll(facts, { functions }), facts), []);
});

test("evidence keeps web addresses and drops the rest with a note in concerns", () => {
  const got = check(storeVerdict({ evidence: ["https://github.com/orivon/orivon-store", "ipfs://bafy/x", "see below", "https://github.com/orivon/orivon-store"], concerns: "Unsure." }));
  assert.deepEqual(got.issues, []);
  assert.deepEqual(got.verdict?.evidence, ["https://github.com/orivon/orivon-store", "ipfs://bafy/x"]);
  assert.equal(got.verdict?.concerns, "Unsure. 1 evidence entry was not a web address and was dropped.");
  assert.ok(mentions(issues(storeVerdict({ evidence: Array.from({ length: 9 }, (_, i) => `https://a.example/${i}`) })), /^evidence: at most 8 entries/));
  assert.ok(mentions(issues(storeVerdict({ evidence: "https://a.example/" })), /^evidence: must be an array/));
});

test("an answer that holds a secret, in any text of it, is refused and never returned", () => {
  const leaked = patched(SET_FEE, { does: "Send tokens", note: "key sk-ant-oat01-abcdefghijklmnop" });
  assert.ok(mentions(issues(leaked), /holds something shaped like a secret/));
  assert.equal(check(leaked).verdict, undefined);
  const known = check(storeVerdict({ concerns: "it said hunter2hunter2" }), storeFacts(), ["hunter2hunter2"]);
  assert.ok(mentions(known.issues, /holds something shaped like a secret/));
  assert.deepEqual(check(storeVerdict({ concerns: "it said hunter2hunter2" }), storeFacts(), []).issues, []);
});

test("assertContractVerdict returns a good answer and throws every issue of a bad one", () => {
  assert.equal(assertContractVerdict(storeVerdict(), storeFacts()).level, 3);
  const bad = patched(SET_FEE, { does: "Send tokens, just once" });
  try {
    assertContractVerdict({ ...bad, level: 9 }, storeFacts());
    assert.fail("it should have thrown");
  } catch (e) {
    assert.ok(e instanceof ContractVerdictError);
    assert.equal(e.issues.length, 2);
    assert.match(e.message, /2 problems/);
    assert.match(e.message, /level: must be an integer/);
    assert.match(e.message, /must not use the word "just"/);
  }
});

test("the fixture flags register as moving value and setFee as not: the merge and gate tests rely on it", () => {
  const fns = storeVerdict().functions as Entry[];
  assert.equal(fns.find((f) => f.selector === REGISTER)?.movesValue, true);
  assert.equal(fns.find((f) => f.selector === SET_FEE)?.movesValue, false);
});

const R1 = "0xdd1dece58eb7a5cebf8c1e0834b7ed4096e7ed20";
const READ = { signature: "roleCount(uint256)", args: ["0"], expect: "1" };
const proof = (extra: Record<string, unknown> = {}) => ({ power: "upgrade", reads: [READ], why: "No holder of the upgrade role, and none of a role that grants it.", ...extra });
/** An answer with these proofs, and the level it says holds if one of them does not. */
const proving = (proofs: unknown, extra: Record<string, unknown> = {}) => storeVerdict({ proofs, levelIfHeld: 2, ...extra });
const proofIssues = (proofs: unknown, facts: VerifiedFacts = proxyFacts(), extra: Record<string, unknown> = {}) => issues(proving(proofs, extra), facts);

test("the contracts the code relies on are named from the addresses the facts list, each with a reason, and they come through whole", () => {
  const got = check(storeVerdict({ reliesOn: [{ address: R1, why: "Decides who owns a publisher name." }, { address: storeFacts().addresses[3]!.address, why: "The token the fee is paid in." }] }));
  assert.deepEqual(got.issues, []);
  assert.deepEqual(got.verdict?.reliesOn, [{ address: R1, why: "Decides who owns a publisher name." }, { address: "0x6b175474e89094c44da98b954eedeac495271d0f", why: "The token the fee is paid in." }]);
  assert.deepEqual(check(storeVerdict()).verdict?.reliesOn, []);
  const answer = storeVerdict();
  delete answer.reliesOn;
  assert.deepEqual(issues(answer), ["reliesOn: required"]);
});

test("a contract the facts do not list, a twin, a long reason and a ninth contract are refused", () => {
  assert.ok(mentions(issues(storeVerdict({ reliesOn: [{ address: addr("99"), why: "x" }] })), /^reliesOn\[0\]\.address: 0x9+ is not an address the code holds/));
  assert.ok(mentions(issues(storeVerdict({ reliesOn: [{ address: R1, why: "x" }, { address: R1, why: "y" }] })), /^reliesOn\[1\]\.address: .* is named twice/));
  assert.ok(mentions(issues(storeVerdict({ reliesOn: [{ address: R1, why: "x".repeat(201) }] })), /^reliesOn\[0\]\.why: must be 1 to 200 characters/));
  assert.ok(mentions(issues(storeVerdict({ reliesOn: [{ address: R1, why: "" }] })), /^reliesOn\[0\]\.why:/));
  assert.ok(mentions(issues(storeVerdict({ reliesOn: [{ address: R1, why: "Two\nlines" }] })), /^reliesOn\[0\]\.why: must be plain text/));
  assert.ok(mentions(issues(storeVerdict({ reliesOn: [{ address: R1, why: "x", level: 3 }] })), /^reliesOn\[0\]\.level: unknown field/));
  assert.ok(mentions(issues(storeVerdict({ reliesOn: [{ address: R1 }] })), /^reliesOn\[0\]\.why: must be a string/));
  assert.ok(mentions(issues(storeVerdict({ reliesOn: "R1" })), /^reliesOn: must be an array/));
  assert.ok(mentions(issues(storeVerdict({ reliesOn: ["R1"] })), /^reliesOn\[0\]: must be an object/));
  const nine = Array.from({ length: 9 }, (_, i) => ({ address: `0x${(i + 1).toString(16).padStart(40, "0")}`, why: "x" }));
  const facts = storeFacts({ addresses: nine.map((r) => ({ address: r.address, from: "constant" })) });
  assert.deepEqual(issues(storeVerdict({ reliesOn: nine.slice(0, 8) }), facts), []);
  assert.ok(mentions(issues(storeVerdict({ reliesOn: nine }), facts), /^reliesOn: at most 8 contracts/));
});

test("a proof names a power, reads of the views the facts list, and says what the judge expects them to give", () => {
  const got = check(proving([proof()]), proxyFacts());
  assert.deepEqual(got.issues, []);
  assert.deepEqual(got.verdict?.proofs, [proof()]);
  assert.equal(got.verdict?.levelIfHeld, 2);
  assert.equal(check(storeVerdict(), proxyFacts()).verdict?.proofs, undefined, "a contract need not name a proof");
  assert.equal(check(storeVerdict({ proofs: [] }), proxyFacts()).verdict?.proofs, undefined, "an empty list is no proof");
  const four = { power: "mint", reads: [READ, { signature: "owner()", args: [], expect: `0x${"0".repeat(64)}` }, { signature: "roles(uint256)", args: ["0x1"], expect: `0x${"0".repeat(63)}1${"0".repeat(64)}` }, { signature: "hasRole(address,bool,bytes4)", args: [addr("11"), "false", "0x01020304"], expect: `0x${"0".repeat(64)}` }], why: "x" };
  assert.deepEqual(proofIssues([four]), []);
});

test("a proof is for any contract, plain or proxy, with a read of a view the facts list; only the upgrade is a proxy's", () => {
  const plain = storeFacts({ views: VIEWS });
  assert.deepEqual(proofIssues([proof({ power: "unregister" })], plain), [], "a plain contract can have a power nobody holds");
  assert.deepEqual(proofIssues([proof({ power: "unregister" })], proxyFacts()), []);
  assert.deepEqual(issues(proving([proof({ power: "upgrade" })]), plain), ["proofs[0].power: upgrade is the upgrade of an ERC-1967 proxy, and this contract has none"]);
  assert.ok(mentions(proofIssues([proof({ reads: [{ signature: "setFee(uint256)", args: ["1"], expect: "1" }] })]), /^proofs\[0\]\.reads\[0\]\.signature: "setFee\(uint256\)" is not a view function of the contract/));
  assert.ok(mentions(proofIssues([proof({ reads: [READ, { signature: "nothing()", args: [], expect: "0x" }] })]), /^proofs\[0\]\.reads\[1\]\.signature: "nothing\(\)" is not a view function/));
  assert.ok(mentions(proofIssues([proof()], proxyFacts({ views: undefined })), /^proofs\[0\]\.reads\[0\]\.signature: "roleCount\(uint256\)" is not a view function/), "no views listed, no read to name");
});

test("at most four proofs, each with a power in a few lowercase words, named once, one to four reads and a reason", () => {
  assert.deepEqual(proofIssues([proof(), proof({ power: "mint" }), proof({ power: "burn" }), proof({ power: "freeze" })]), []);
  assert.ok(mentions(proofIssues(Array.from({ length: 5 }, (_, i) => proof({ power: `power ${i}` }))), /^proofs: at most 4 proofs/));
  assert.ok(mentions(proofIssues([proof(), proof()]), /^proofs\[1\]\.power: upgrade is named twice/));
  for (const power of ["", "Upgrade", "up_grade", "mint ", "mint\nburn", "a".repeat(31), "1mint", "mint--burn"]) assert.ok(mentions(proofIssues([proof({ power })]), /^proofs\[0\]\.power:/), JSON.stringify(power));
  assert.deepEqual(proofIssues([proof({ power: "take-over" }), proof({ power: "mint without limit" })]), []);
  const one = READ;
  assert.ok(mentions(proofIssues([proof({ reads: [] })]), /^proofs\[0\]\.reads: must be 1 to 4 reads/));
  assert.ok(mentions(proofIssues([proof({ reads: Array.from({ length: 5 }, () => one) })]), /^proofs\[0\]\.reads: must be 1 to 4 reads/));
  assert.ok(mentions(proofIssues([proof({ reads: [{ ...one, args: [] }] })]), /^proofs\[0\]\.reads\[0\]\.args: roleCount\(uint256\) takes 1 argument, not 0/));
  assert.ok(mentions(proofIssues([proof({ reads: [{ ...one, args: ["-1"] }] })]), /^proofs\[0\]\.reads\[0\]\.args: "-1" is not a uint256/));
  assert.ok(mentions(proofIssues([proof({ reads: [{ ...one, args: [0] }] })]), /^proofs\[0\]\.reads\[0\]\.args: must be an array of texts/));
  assert.ok(mentions(proofIssues([proof({ reads: [{ ...one, extra: 1 }] })]), /^proofs\[0\]\.reads\[0\]\.extra: unknown field/));
  assert.ok(mentions(proofIssues([proof({ reads: [{ signature: one.signature, args: one.args }] })]), /^proofs\[0\]\.reads\[0\]\.expect: must be a string, or a mask/));
  assert.ok(mentions(proofIssues([proof({ why: "" })]), /^proofs\[0\]\.why: must be 1 to 300 characters/));
  assert.ok(mentions(proofIssues([proof({ why: "x".repeat(301) })]), /^proofs\[0\]\.why:/));
  assert.ok(mentions(proofIssues([proof({ why: "Two\nlines" })]), /^proofs\[0\]\.why: must be plain text/));
  assert.ok(mentions(proofIssues([{ ...proof(), extra: 1 }]), /^proofs\[0\]\.extra: unknown field/));
  assert.ok(mentions(proofIssues(["locked"]), /^proofs\[0\]: must be an object/));
  assert.ok(mentions(proofIssues("locked"), /^proofs: must be an array/));
});

test("what a read is expected to give is the whole result in lower-case hex, a decimal when the view returns one number, or a mask", () => {
  const read = (signature: string, args: string[], expect: unknown) => proofIssues([proof({ reads: [{ signature, args, expect }] })]);
  assert.deepEqual(read("roleCount(uint256)", ["0"], "1"), [], "a number");
  assert.deepEqual(read("roleCount(uint256)", ["0"], `0x${"0".repeat(63)}1`), [], "the same, in hex");
  assert.deepEqual(read("owner()", [], `0x${"0".repeat(64)}`), []);
  assert.ok(mentions(read("owner()", [], "0"), /^proofs\[0\]\.reads\[0\]\.expect: a decimal is for a view that returns one number; owner\(\) returns address: give the whole result in hex/));
  assert.ok(mentions(read("roles(uint256)", ["0"], "1"), /^proofs\[0\]\.reads\[0\]\.expect: a decimal is for a view that returns one number; roles\(uint256\) returns uint256,uint256/));
  assert.ok(mentions(read("roleCount(uint256)", ["0"], "0xAB"), /^proofs\[0\]\.reads\[0\]\.expect: must be a decimal number or 0x and lower-case hex/));
  assert.ok(mentions(read("roleCount(uint256)", ["0"], "0xabc"), /^proofs\[0\]\.reads\[0\]\.expect: must be a decimal number or 0x and lower-case hex/), "whole bytes");
  assert.ok(mentions(read("roleCount(uint256)", ["0"], "-1"), /^proofs\[0\]\.reads\[0\]\.expect:/));
  assert.ok(mentions(read("roleCount(uint256)", ["0"], "1".repeat(79)), /^proofs\[0\]\.reads\[0\]\.expect:/));
  assert.ok(mentions(read("roleCount(uint256)", ["0"], `0x${"ab".repeat(1025)}`), /^proofs\[0\]\.reads\[0\]\.expect:/));
  assert.ok(mentions(read("roleCount(uint256)", ["0"], 1), /^proofs\[0\]\.reads\[0\]\.expect: must be a string, or a mask/));
});

test("a mask is a hex mask and the hex it must give, as long as the result, with a bit set and nothing the mask hides", () => {
  const word = (hex: string) => `0x${hex.padStart(64, "0")}`;
  const mask = (expect: unknown, signature = "roleCount(uint256)", args = ["0"]) => proofIssues([proof({ reads: [{ signature, args, expect }] })]);
  assert.deepEqual(mask({ mask: word("f".repeat(33)), equals: word("0") }), [], "a mask of one word for a view that returns one");
  assert.deepEqual(mask({ mask: `0x${"f".repeat(128)}`, equals: `0x${"0".repeat(128)}` }, "roles(uint256)"), [], "two words for two numbers");
  assert.ok(mentions(mask({ mask: "0xff", equals: "0x00" }), /^proofs\[0\]\.reads\[0\]\.expect: roleCount\(uint256\) returns 32 bytes; the mask is 1: write it as long as the result/));
  assert.ok(mentions(mask({ mask: word("f"), equals: "0x00" }), /^proofs\[0\]\.reads\[0\]\.expect: equals is 1 bytes and mask 32: they must be as long as each other/));
  assert.ok(mentions(mask({ mask: word("0"), equals: word("0") }), /^proofs\[0\]\.reads\[0\]\.expect: mask has no bit set: it would show nothing/));
  assert.ok(mentions(mask({ mask: word("f0"), equals: word("0f") }), /^proofs\[0\]\.reads\[0\]\.expect: equals has a bit the mask hides, so no result can match/));
  assert.ok(mentions(mask({ mask: word("F"), equals: word("0") }), /^proofs\[0\]\.reads\[0\]\.expect: mask must be 0x and lower-case hex of whole bytes/));
  assert.ok(mentions(mask({ mask: word("f") }), /^proofs\[0\]\.reads\[0\]\.expect: must be a string, or a mask and equals/));
  assert.ok(mentions(mask({ mask: word("f"), equals: word("0"), more: 1 }), /^proofs\[0\]\.reads\[0\]\.expect\.more: unknown field/));
  assert.ok(mentions(mask({ mask: "0x", equals: "0x" }), /^proofs\[0\]\.reads\[0\]\.expect: mask must be 0x and lower-case hex of whole bytes/));
  assert.ok(mentions(mask({ mask: "0xff", equals: "0x00" }, "owner()", []), /^proofs\[0\]\.reads\[0\]\.expect: owner\(\) returns 32 bytes; the mask is 1/));
  assert.deepEqual(mask({ mask: "0xff", equals: "0x00" }, "nothing()", []).length > 0, true, "a view the facts do not list is refused first");
});

test("levelIfHeld is the level when a power is held: given with proofs, never above level, and never without them", () => {
  assert.deepEqual(issues(storeVerdict({ proofs: [proof({ power: "mint" })] }), proxyFacts()), ["levelIfHeld: required with proofs: the level if a power they name is held by someone"]);
  assert.ok(mentions(issues(proving([proof({ power: "mint" })], { levelIfHeld: 4 }), proxyFacts()), /^levelIfHeld: 4 is above level 3: it is the level if a power is held, which is never higher/));
  assert.deepEqual(issues(proving([proof({ power: "mint" })], { levelIfHeld: 3 }), proxyFacts()), [], "equal to level is allowed");
  for (const bad of [0, 6, 2.5, "2", null]) assert.ok(mentions(issues(proving([proof({ power: "mint" })], { levelIfHeld: bad }), proxyFacts()), /^levelIfHeld: must be an integer from 1 to 5/), JSON.stringify(bad));
  assert.deepEqual(issues(storeVerdict({ levelIfHeld: 2 })), ["levelIfHeld: only with proofs"]);
  assert.deepEqual(issues(storeVerdict({ levelIfHeld: 2, proofs: [] })), ["levelIfHeld: only with proofs"]);
});
