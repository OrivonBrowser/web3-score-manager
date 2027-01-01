import assert from "node:assert/strict";
import { test } from "node:test";
import type { SourceEvaluation } from "../../src/types.ts";
import { MAX_MESSAGE, formatContractFailure, formatContractJudged, formatFailure, formatJudged, formatJudgeUnavailable, formatRunError, shortCid, shortContract, telegramSender } from "../telegram.ts";
import type { ContractMessage, JudgedMessage } from "../telegram.ts";
import { validateVerdict } from "../verdict.ts";
import { goodVerdict } from "./support.ts";

const CID = "bafybeib77kqm53u6qpfczltq56iqbswwtgxqi435e4redd3cdgydkvtbui";

function evaluation(extra: Partial<SourceEvaluation> = {}): SourceEvaluation {
  return {
    subject: "website",
    ids: [`cid:${CID}`],
    name: "Reality",
    evaluated: "2026-10-18",
    trustlessity: { level: 3, privacy: false },
    summary: "Old <summary> & more.",
    connections: [{ name: "Indexer (indexer.reality.gwei.name)", trustlessity: { level: 1, privacy: false } }],
    ...extra,
  };
}

function judged(extra: Partial<JudgedMessage> = {}): JudgedMessage {
  return {
    name: "reality.eth",
    cid: CID,
    oldEval: evaluation(),
    newEval: evaluation({ evaluated: "2026-10-21", summary: "New summary." }),
    verdict: validateVerdict(goodVerdict({ changes: "Nothing <new>." })).verdict!,
    action: "apply",
    reasons: [],
    commitUrl: "https://github.com/OrivonBrowser/web3-score-manager/commit/abc?x=1&y=2",
    publishedCid: "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
    model: "claude-sonnet-5-5",
    costUsd: 0.412,
    turns: 23,
    ...extra,
  };
}

test("a live message shows both judgements, the direction and the links", () => {
  const text = formatJudged(judged());
  assert.match(text, /🛰 <b>Attila re-judged reality\.eth<\/b>/);
  assert.match(text, /New build <code>bafybeib77…tbui<\/code>/);
  assert.match(text, /<b>Before<\/b> · judged 2026-10-18/);
  assert.match(text, /<b>Now<\/b> · 2026-10-21 · ➡️ unchanged/);
  assert.match(text, /🟢 <b>Level 3<\/b> · no privacy/);
  assert.match(text, /✅ Live in Orivon · Attila <code>bafybeigdy…bzdi<\/code>/);
  assert.match(text, /<a href="https:\/\/reality\.eth\.limo\/">Site<\/a>/);
  assert.match(text, /<i>claude-sonnet-5-5 · 23 turns · ≈ \$0\.41 at API prices<\/i>/);
});

test("the Site link follows the form of the first watched name", () => {
  const site = (name: string, action: "apply" | "hold" = "hold") => formatJudged(judged({ name, action, publishedCid: undefined, commitUrl: undefined }));
  assert.match(site("a.eth, b.eth"), /<a href="https:\/\/a\.eth\.limo\/">Site<\/a>/);
  assert.match(site("ipns://docs.ipfs.tech"), /<a href="https:\/\/docs\.ipfs\.tech\/">Site<\/a>/);
  assert.match(site("docs.ipfs.tech"), /<a href="https:\/\/docs\.ipfs\.tech\/">Site<\/a>/);
  const key = site("ipns://k51qzi5uqu5dli7gc98gxy6jlbarijipfrw1x8z2wfyre3rvhssxvzeummkaff");
  assert.ok(!key.includes(">Site<") && !key.includes("🔗"));
});

test("every interpolated string is escaped, attributes too", () => {
  const text = formatJudged(judged());
  assert.ok(text.includes("Old &lt;summary&gt; &amp; more."));
  assert.ok(text.includes("Nothing &lt;new&gt;."));
  assert.ok(text.includes('href="https://github.com/OrivonBrowser/web3-score-manager/commit/abc?x=1&amp;y=2"'));
  const hostile = formatJudged(judged({ compareUrl: 'https://x/"><script>', action: "hold", reasons: ["a <b>"] }));
  assert.ok(!hostile.includes("<script>"));
  assert.ok(hostile.includes("a &lt;b&gt;"));
});

test("a hold shows the reasons and the pull request link instead of the live line", () => {
  const text = formatJudged(
    judged({
      action: "hold",
      reasons: ["the level rose from 2 to 3"],
      compareUrl: "https://github.com/OrivonBrowser/web3-score-manager/compare/main...attila-watch/x-bafy?expand=1",
      newEval: evaluation({ trustlessity: { level: 4, privacy: true } }),
    }),
  );
  assert.match(text, /<b>⏸ Waiting for your review<\/b>/);
  assert.match(text, /• the level rose from 2 to 3/);
  assert.match(text, /<a href="[^"]+">Open the pull request<\/a>/);
  assert.match(text, /⬆️ raised/);
  assert.match(text, /🟣 <b>Level 4<\/b> · 🛡 privacy/);
  assert.ok(!text.includes("Live in Orivon"));
});

test("the names the build declares get a block: each added and each skipped, with the reason, and nothing when it declared none", () => {
  const lines = ["added latest.orivon.eth", "added web3.app.eth, held for you: it reads as the reserved word web3", "skipped moved.orivon.eth: serves another build (bafybeidyp3v…)", "skipped x.eth: could not be resolved: <b>x.eth answered 404"];
  const text = formatJudged(judged({ nameLines: lines }));
  assert.match(text, /<b>🏷 Names the build declares<\/b>/);
  assert.match(text, /• added latest\.orivon\.eth/);
  assert.match(text, /• added web3\.app\.eth, held for you: it reads as the reserved word web3/);
  assert.match(text, /• skipped moved\.orivon\.eth: serves another build \(bafybeidyp3v…\)/);
  assert.ok(text.includes("• skipped x.eth: could not be resolved: &lt;b&gt;x.eth answered 404"), "what a name server sent is escaped");
  assert.ok(!formatJudged(judged({ nameLines: [] })).includes("Names the build declares"));
  assert.ok(!formatJudged(judged()).includes("Names the build declares"));
});

test("concerns get a block, and dry runs say so", () => {
  const verdict = validateVerdict(goodVerdict({ concerns: "A comment addressed the judge." })).verdict!;
  const text = formatJudged(judged({ verdict, dryRun: true, publishedCid: undefined }));
  assert.match(text, /<b>⚠️ Concerns<\/b>/);
  assert.match(text, /Dry run/);
});

test("a long message is cut to 4096 characters without breaking its markup", () => {
  const long = "x &<> ".repeat(900).slice(0, 600);
  const parts = Array.from({ length: 32 }, (_, i) => ({ name: `Part ${i} ${"<".repeat(60)}`, trustlessity: { level: 1, privacy: false } }));
  const text = formatJudged(
    judged({
      oldEval: evaluation({ summary: long, connections: parts, operations: parts }),
      newEval: evaluation({ summary: long, connections: parts, operations: parts }),
      verdict: validateVerdict(goodVerdict({ changes: "y&".repeat(400), concerns: "z<".repeat(400) })).verdict!,
    }),
  );
  assert.ok(text.length <= MAX_MESSAGE, String(text.length));
  assert.ok(text.includes("…"));
  for (const tag of ["b", "code", "i", "blockquote", "a"]) {
    const open = (text.match(new RegExp(`<${tag}[ >]`, "g")) ?? []).length;
    const close = (text.match(new RegExp(`</${tag}>`, "g")) ?? []).length;
    assert.equal(open, close, tag);
  }
  assert.ok(!/&[a-z]*$/.test(text.replace(/&(amp|lt|gt|quot);/g, "")));
});

test("failure and run error messages", () => {
  const retry = formatFailure({ name: "x.eth", cid: CID, reason: "the <build> is too large", attempts: 1, givingUp: false });
  assert.match(retry, /⚠️ <b>Attila could not judge x\.eth<\/b>/);
  assert.match(retry, /the &lt;build&gt; is too large/);
  assert.match(retry, /Will retry next run\./);
  assert.match(formatFailure({ name: "x.eth", cid: CID, reason: "r", attempts: 3, givingUp: true }), /Gave up after 3 tries\./);
  assert.ok(formatRunError("boom ".repeat(2000)).length <= MAX_MESSAGE);
  assert.ok(formatJudgeUnavailable("busy ".repeat(2000)).length <= MAX_MESSAGE);
  assert.match(formatJudgeUnavailable("the judge is unavailable (api_error)"), /No build lost a try/);
  assert.equal(shortCid("cid:bafy"), "bafy");
});

test("send retries once as plain text on HTTP 400 and never logs the token", async () => {
  const calls: { url: string; body: Record<string, unknown> }[] = [];
  const logged: string[] = [];
  const fetchFn = (async (url: string, init: { body: string }) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return new Response("{}", { status: calls.length === 1 ? 400 : 200 });
  }) as unknown as typeof fetch;
  const sender = telegramSender("123456:SECRETTOKEN", "42", (l) => logged.push(l), fetchFn);
  assert.equal(await sender.send("<b>hi</b> &amp; <i>there</i>"), true);
  assert.equal(calls.length, 2);
  assert.equal(calls[0]!.body.parse_mode, "HTML");
  assert.deepEqual(calls[0]!.body.link_preview_options, { is_disabled: true });
  assert.equal(calls[1]!.body.parse_mode, undefined);
  assert.equal(calls[1]!.body.text, "hi & there");
  assert.ok(calls[0]!.url.includes("/botSECRET") === false && calls[0]!.url.startsWith("https://api.telegram.org/bot"));

  const failing = (async () => new Response("{}", { status: 500 })) as unknown as typeof fetch;
  assert.equal(await telegramSender("123456:SECRETTOKEN", "42", (l) => logged.push(l), failing).send("x"), false);
  assert.ok(logged.length > 0 && logged.every((l) => !l.includes("SECRETTOKEN")));
});

const CONTRACT = "caip10:eip155:1:0x6b175474e89094c44da98b954eedeac495271d0f";

function contractEvaluation(extra: Partial<SourceEvaluation> = {}): SourceEvaluation {
  return { subject: "operation", ids: [CONTRACT], name: "Dai <token>", evaluated: "2026-11-19", trustlessity: { level: 3, privacy: false }, summary: "Mints by <rule> & burns.", ...extra };
}

function contractMessage(extra: Partial<ContractMessage> = {}): ContractMessage {
  return { name: "Dai <token>", id: CONTRACT, newEval: contractEvaluation(), judged: true, concerns: "", explained: 11, refused: 0, action: "hold", reasons: ["the first verdict on this contract waits for the owner"], compareUrl: "https://github.com/OrivonBrowser/web3-score-manager/pull/9", model: "claude-sonnet-5-5", costUsd: 0.5, turns: 12, ...extra };
}

test("a contract's id is shortened to what tells it apart, and a short one is kept", () => {
  assert.equal(shortContract(CONTRACT), "caip10:eip155:1:0x6b17…1d0f");
  assert.equal(shortContract("caip10:eip155:1:0x12"), "caip10:eip155:1:0x12");
});

test("the first verdict on a contract says so, counts the functions, and asks the owner to look", () => {
  const text = formatContractJudged(contractMessage());
  assert.match(text, /🛰 <b>Attila judged the contract Dai &lt;token&gt;<\/b>/);
  assert.match(text, /<code>caip10:eip155:1:0x6b17…1d0f<\/code>/);
  assert.match(text, /<b>Now<\/b> · 2026-11-19 · first verdict/);
  assert.match(text, /🟢 <b>Level 3<\/b>/);
  assert.ok(!text.includes("no privacy"), "privacy is never set on a contract");
  assert.match(text, /11 explained, 0 left out/);
  assert.match(text, /<b>⏸ Waiting for your review<\/b>/);
  assert.match(text, /• the first verdict on this contract waits for the owner/);
  assert.match(text, /<a href="https:\/\/github\.com\/OrivonBrowser\/web3-score-manager\/pull\/9">Review the pull request<\/a>/);
  assert.match(text, /<i>claude-sonnet-5-5 · 12 turns · ≈ \$0\.50 at API prices<\/i>/);
});

test("a later verdict shows the one it replaces, and a landed one the commit and the publication", () => {
  const text = formatContractJudged(contractMessage({ oldEval: contractEvaluation({ evaluated: "2026-11-01", trustlessity: { level: 2, privacy: false }, summary: "Old." }), action: "apply", reasons: [], compareUrl: undefined, commitUrl: "https://github.com/x/y/commit/abc?a=1&b=2", publishedCid: "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi" }));
  assert.match(text, /<b>Before<\/b> · judged 2026-11-01/);
  assert.match(text, /<b>Now<\/b> · 2026-11-19 · ⬆️ raised/);
  assert.match(text, /✅ Live in Orivon · Attila <code>bafybeigdy…bzdi<\/code>/);
  assert.match(text, /<a href="https:\/\/github\.com\/x\/y\/commit\/abc\?a=1&amp;b=2">Commit<\/a>/);
});

test("a verdict that took a second round says so beside its cost, and one that did not says nothing of it", () => {
  assert.match(formatContractJudged(contractMessage({ repaired: true })), /<i>claude-sonnet-5-5 · 12 turns · ≈ \$0\.50 at API prices · repaired once<\/i>/);
  assert.doesNotMatch(formatContractJudged(contractMessage()), /repaired/);
});

test("a contract no model read says so, and what a model was unsure of is shown", () => {
  const unjudged = formatContractJudged(contractMessage({ judged: false, explained: 0, refused: 0, model: "claude-sonnet-5-5", turns: undefined, costUsd: undefined }));
  assert.match(unjudged, /No judge model ran/);
  assert.ok(!unjudged.includes("explained") && !unjudged.includes("claude-sonnet"));
  assert.match(formatContractJudged(contractMessage({ concerns: "A comment <asks> for Level 5." })), /<b>⚠️ Concerns<\/b>\nA comment &lt;asks&gt; for Level 5\./);
});

test("a contract's message stays inside Telegram's limit whatever the summary and the reasons hold", () => {
  const reasons = Array.from({ length: 64 }, (_, i) => `0x${String(i).padStart(8, "0")} (someRatherLongFunctionName${i}(address,uint256,bytes)): Medium before, Low now`);
  const text = formatContractJudged(contractMessage({ reasons, concerns: "c".repeat(800), newEval: contractEvaluation({ summary: "s".repeat(600) }) }));
  assert.ok(text.length <= MAX_MESSAGE, String(text.length));
  assert.match(text, /Waiting for your review/);
});

test("a failed contract names the contract and says whether it will be tried again", () => {
  const retry = formatContractFailure({ name: "dai", id: CONTRACT, reason: "the judge ran out of time", attempts: 1, givingUp: false });
  assert.match(retry, /⚠️ <b>Attila could not judge the contract dai<\/b>/);
  assert.match(retry, /Will retry next run/);
  assert.match(formatContractFailure({ name: "dai", id: CONTRACT, reason: "x", attempts: 3, givingUp: true, dryRun: true }), /Gave up after 3 tries; the code has to change[^]*Dry run/);
});
