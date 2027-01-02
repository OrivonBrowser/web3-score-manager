import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { tempDir } from "../../test/support.ts";
import { dropRequest, readRequests } from "../list.ts";
import type { Request } from "../list.ts";
import type { RunParts } from "../engine.ts";
import { JudgeUnavailable } from "../failure.ts";
import { commitEvaluation, pushBranch, pushMain } from "../git.ts";
import { firstEvaluation, firstFile, mergeEvaluation, serialiseEvaluation } from "../merge.ts";
import { main } from "../run.ts";
import type { SiteEnv } from "../site-run.ts";
import type { View, ViewEntry } from "../view.ts";
import { git } from "./contract-e2e-support.ts";
import { goodVerdict, writeTree } from "./support.ts";

// Whole runs of the watch on a real local git repository: what the owner asks in the panel, what the names serve, the judging, the
// publication and the view. The network, the sandbox and the model are stand-ins.

const A = "bafybeib77kqm53u6qpfczltq56iqbswwtgxqi435e4redd3cdgydkvtbui";
const B = "bafybeieqer67ojhi6q3eiatmrcu3r3mqjehn7hwit2satqjfnljo65fb4q";
const C = "bafybeidgk6zu7rmjm4vhpn5d6ubf3mrxh5sbmbdcdkqmsnh4dsdrv3sbwa";

const evaluation = (names: string[] | undefined, cid: string, level: number, name: string): Record<string, unknown> => ({
  subject: "website",
  ids: [`cid:${cid}`],
  ...(names === undefined ? {} : { names }),
  name,
  evaluated: "2026-10-03",
  trustlessity: { level, privacy: false },
  summary: `${name}.`,
});

interface World {
  env: Record<string, string>;
  parts: RunParts;
  /** What each name serves now; an Error is what reading it throws. */
  serves: Record<string, string | Error>;
  /** The level the judge gives, by the name or address it is asked about; an Error is what the job throws. */
  levels: Record<string, number | Error>;
  held: Set<string>;
  judged: string[];
  published: string[][];
  said: string[];
  remote: string;
  ask: (r: Omit<Request, "id" | "at">) => void;
  run: () => Promise<View>;
  file: (rel: string) => Record<string, unknown> | undefined;
  branches: () => string[];
}

function world(items: Record<string, Record<string, unknown>>): World {
  const dir = tempDir();
  const remote = path.join(dir, "remote.git");
  const seed = path.join(dir, "seed");
  git(["init", "-q", "--bare", "--initial-branch=main", remote]);
  git(["init", "-q", "--initial-branch=main", seed]);
  const write = (rel: string, text: string): void => {
    mkdirSync(path.dirname(path.join(seed, rel)), { recursive: true });
    writeFileSync(path.join(seed, rel), text);
  };
  write("provider/provider.json", `${JSON.stringify({ standard: "orivon-web3-score/1", name: "Test Attila", bucketHexChars: 2 })}\n`);
  write("provider/README.md", "# Rules\n");
  for (const [rel, value] of Object.entries(items)) write(`provider/scores/${rel}.json`, `${JSON.stringify(value, null, 2)}\n`);
  git(["add", "-A"], seed);
  git(["commit", "-q", "-m", "A provider"], seed);
  git(["push", "-q", remote, "HEAD:main"], seed);

  const viewDir = path.join(dir, "view");
  const requestsDir = path.join(dir, "requests");
  mkdirSync(viewDir);
  const w = { serves: {}, levels: {}, held: new Set<string>(), judged: [], published: [], said: [], remote } as unknown as World;
  w.env = {
    REPO_DIR: path.join(dir, "data"), STATE_DIR: path.join(dir, "state"), JOBS_DIR: path.join(dir, "jobs"), VIEW_DIR: viewDir, REQUESTS_DIR: requestsDir,
    ACCOUNTS_DIR: path.join(dir, "accounts"), GIT_REMOTE: remote, GITHUB_REPO: "example/example", CID_FILE: path.join(dir, "attila.cid"), CRASH_PAUSE_S: "0", SWEEP_EVERY_MIN: "0",
  };
  w.ask = (r) => {
    dropRequest(requestsDir, r);
    // Requests are taken by the millisecond they were left in, and two of one millisecond have no order.
    for (const left = Date.now(); Date.now() === left; );
  };
  w.parts = {
    judge: async () => {
      throw new Error("no model in this test");
    },
    resolve: async (name) => {
      const now = w.serves[name];
      if (now === undefined) throw new Error("https://x.limo/ answered 404");
      if (now instanceof Error) throw now;
      return `cid:${now}`;
    },
    site: async (env: SiteEnv, group, now) => {
      const title = group.names[0] ?? group.id;
      w.judged.push(group.names.length > 0 ? group.names.join(",") : group.id);
      const level = w.levels[title] ?? 2;
      if (level instanceof Error) throw level;
      env.onStep("judge");
      const today = now.toISOString().slice(0, 10);
      const first = group.file === undefined;
      const old = group.file === undefined ? firstEvaluation(group.names, today) : JSON.parse(readFileSync(group.file, "utf8"));
      const verdict = goodVerdict({ level, name: `Site ${title.slice(0, 20)}`, operations: [], connections: [] }) as never;
      const merged = mergeEvaluation(old, verdict, group.id.slice(4), today);
      const file = group.file ?? firstFile(path.join(env.config.repoDir, "provider", "scores", "website"), group.names[0] ?? "fixed", existsSync);
      const hold = w.held.has(title);
      const input = { file, content: serialiseEvaluation(merged), subject: `Judge ${title}`, body: hold ? "Held for review: the level rose from 2 to 3." : "Level." };
      const message = { name: title, cid: group.id.slice(4), oldEval: old, newEval: merged, verdict, action: hold ? ("hold" as const) : ("apply" as const), reasons: hold ? ["the level rose from 2 to 3"] : [], model: "m", ...(first ? { first: true } : {}) };
      if (hold) {
        const branch = `attila-watch/${title.replace(/[^a-z0-9]/g, "-")}`;
        await pushBranch(env.config, branch, input, true);
        return { kind: "done", group, message, levelBefore: old.trustlessity.level, levelAfter: level, branch };
      }
      await commitEvaluation(env.config, input);
      await pushMain(env.config);
      return { kind: "done", group, message, levelBefore: old.trustlessity.level, levelAfter: level };
    },
    openPullRequest: async () => undefined,
    publish: async (_config, judged) => {
      w.published.push(judged);
      return { cid: `bafy${w.published.length}`, changed: true };
    },
    telegram: { send: async (m) => (w.said.push(m), true) },
  };
  w.run = async () => {
    const code = await main(w.env, w.parts);
    const view = JSON.parse(readFileSync(path.join(viewDir, "view.json"), "utf8")) as View;
    assert.equal(code, 0, view.run.stopped);
    assert.deepEqual(readRequests(requestsDir), { waiting: [], bad: [] }, "every request was taken");
    return view;
  };
  w.file = (rel) => {
    const shown = git(["--git-dir", remote, "ls-tree", "-r", "--name-only", "main"]).split("\n").includes(`provider/scores/${rel}.json`);
    return shown ? (JSON.parse(git(["--git-dir", remote, "show", `main:provider/scores/${rel}.json`])) as Record<string, unknown>) : undefined;
  };
  w.branches = () => git(["--git-dir", remote, "for-each-ref", "--format=%(refname:short)", "refs/heads"]).split("\n").filter((b) => b !== "main" && b !== "");
  return w;
}

const entry = (view: View, key: string): ViewEntry => {
  const found = view.entries.find((e) => e.key === key);
  assert.ok(found, `no entry ${key} among ${view.entries.map((e) => e.key).join(", ")}`);
  return found;
};

const two = () => world({ "website/a": evaluation(["a.eth"], A, 2, "Alpha"), "website/b": evaluation(["b.eth"], B, 3, "Beta") });

test("a full check judges what changed, leaves what did not, publishes once and shows both", async () => {
  const w = two();
  Object.assign(w.serves, { "a.eth": A, "b.eth": C });
  w.levels["b.eth"] = 2;
  const view = await w.run();
  assert.deepEqual(w.judged, ["b.eth"]);
  assert.equal(w.published.length, 1);
  assert.equal(entry(view, "website:a.eth").status, "scored");
  const b = entry(view, "website:b.eth");
  assert.deepEqual([b.status, b.score?.level, b.serving, b.scoredId], ["scored", 2, `cid:${C}`, `cid:${C}`]);
  assert.equal(view.run.active, false);
  assert.ok(view.run.lastFinishedAt !== undefined && view.run.lastSweepAt !== undefined);
  const scored = view.events.find((e) => e.kind === "scored");
  assert.deepEqual([scored?.levelBefore, scored?.levelAfter], [3, 2]);
});

test("a pasted site is judged for the first time, filed, published and then followed", async () => {
  const w = two();
  Object.assign(w.serves, { "a.eth": A, "b.eth": B, "new.site.eth": C });
  w.levels["new.site.eth"] = 3;
  w.ask({ action: "add", type: "website", target: "new.site.eth", pasted: "https://new.site.eth.limo/" });
  let view = await w.run();
  assert.deepEqual(w.judged, ["new.site.eth"]);
  assert.deepEqual(w.file("website/new-site")?.names, ["new.site.eth"]);
  const e = entry(view, "website:new.site.eth");
  assert.deepEqual([e.status, e.score?.level, e.periodic], ["scored", 3, true]);
  w.serves["new.site.eth"] = A.replace(/i$/, "a");
  w.serves["new.site.eth"] = B;
  view = await w.run();
  assert.equal(w.judged.length, 1, "it serves a version another score covers: no model is asked");
  assert.deepEqual(w.file("website/b")?.names, ["b.eth", "new.site.eth"]);
  assert.equal(entry(view, "website:new.site.eth").score?.level, 3);
});

test("one fixed version is judged once and never again by itself", async () => {
  const w = two();
  Object.assign(w.serves, { "a.eth": A, "b.eth": B });
  w.ask({ action: "add", type: "website", target: `cid:${C}` });
  const view = await w.run();
  assert.deepEqual(w.judged, [`cid:${C}`]);
  const e = entry(view, `website:cid:${C}`);
  assert.deepEqual([e.status, e.periodic], ["unchecked", false]);
  await w.run();
  assert.equal(w.judged.length, 1);
});

test("a paused name is not judged when it changes, and is again once started", async () => {
  const w = two();
  Object.assign(w.serves, { "a.eth": C, "b.eth": B });
  w.ask({ action: "pause", type: "website", target: "a.eth" });
  let view = await w.run();
  assert.deepEqual(w.judged, []);
  assert.deepEqual([entry(view, "website:a.eth").status, entry(view, "website:a.eth").periodic], ["paused", false]);
  w.ask({ action: "resume", type: "website", target: "a.eth" });
  view = await w.run();
  assert.deepEqual(w.judged, ["a.eth"]);
  assert.equal(entry(view, "website:a.eth").status, "scored");
});

test("verify now judges an unchanged site, and one whose tries are used up", async () => {
  const w = two();
  Object.assign(w.serves, { "a.eth": A, "b.eth": C });
  w.env.MAX_ATTEMPTS = "1";
  w.levels["b.eth"] = new Error("ipfs get failed: timed out");
  let view = await w.run();
  const b = entry(view, "website:b.eth");
  assert.deepEqual([b.status, b.gaveUp], ["failed", true]);
  assert.match(b.reason ?? "", /could not be downloaded/);
  await w.run();
  assert.deepEqual(w.judged, ["b.eth"], "its one try is used up");
  w.levels["b.eth"] = 4;
  w.ask({ action: "check", type: "website", target: "b.eth" });
  w.ask({ action: "check", type: "website", target: "a.eth" });
  view = await w.run();
  assert.deepEqual(w.judged, ["b.eth", "b.eth", "a.eth"]);
  assert.equal(entry(view, "website:b.eth").score?.level, 4);
});

test("a held judgement waits, is shown with its proposed score, and lands as it was judged when approved", async () => {
  const w = two();
  Object.assign(w.serves, { "a.eth": C, "b.eth": B });
  w.levels["a.eth"] = 3;
  w.held.add("a.eth");
  let view = await w.run();
  const a = entry(view, "website:a.eth");
  assert.deepEqual([a.status, a.score?.level, a.review?.score.level, a.review?.reasons], ["review", 2, 3, ["the level rose from 2 to 3"]]);
  assert.equal(w.published.length, 0);
  assert.equal(w.branches().length, 1);
  w.ask({ action: "approve", type: "website", target: "a.eth" });
  view = await w.run();
  assert.deepEqual([entry(view, "website:a.eth").status, entry(view, "website:a.eth").score?.level], ["scored", 3]);
  assert.equal(w.published.length, 1);
  assert.deepEqual(w.branches(), []);
  assert.equal(w.judged.length, 1);
});

test("a discarded judgement is not made again for the same version, and is for the next", async () => {
  const w = two();
  Object.assign(w.serves, { "a.eth": C, "b.eth": B });
  w.held.add("a.eth");
  await w.run();
  w.ask({ action: "discard", type: "website", target: "a.eth" });
  const view = await w.run();
  assert.equal(w.judged.length, 1);
  assert.deepEqual(w.branches(), []);
  assert.match(entry(view, "website:a.eth").reason ?? "", /You discarded/);
  assert.equal(w.file("website/a")?.ids instanceof Array && (w.file("website/a")?.ids as string[]).length, 1);
});

test("remove keeps the published score unless it is asked to delete it too", async () => {
  const w = two();
  Object.assign(w.serves, { "a.eth": C, "b.eth": C.replace("sbwa", "sbwb") });
  w.serves["b.eth"] = B;
  w.ask({ action: "remove", type: "website", target: "a.eth" });
  w.ask({ action: "remove", type: "website", target: "b.eth", deleteScore: true });
  const view = await w.run();
  assert.deepEqual(w.judged, []);
  assert.ok(w.file("website/a") !== undefined);
  assert.equal(w.file("website/b"), undefined);
  assert.equal(entry(view, "website:a.eth").status, "paused");
  assert.equal(view.entries.some((e) => e.key === "website:b.eth"), false);
  assert.equal(w.published.length, 1);
});

test("a name that cannot be read keeps its score and says why in plain words", async () => {
  const w = two();
  Object.assign(w.serves, { "a.eth": new Error("https://a.eth.limo/ sent no X-Ipfs-Roots header"), "b.eth": B });
  const view = await w.run();
  const a = entry(view, "website:a.eth");
  assert.deepEqual([a.status, a.score?.level], ["unreachable", 2]);
  assert.match(a.reason ?? "", /Swarm/);
});

test("a request between two full checks does not ask every name again", async () => {
  const w = two();
  Object.assign(w.serves, { "a.eth": A, "b.eth": B, "c.eth": C });
  await w.run();
  w.env.SWEEP_EVERY_MIN = "150";
  const asked: string[] = [];
  const { resolve } = w.parts;
  w.parts.resolve = async (name) => (asked.push(name), resolve!(name));
  w.ask({ action: "add", type: "website", target: "c.eth" });
  const view = await w.run();
  assert.deepEqual(asked, ["c.eth"]);
  assert.equal(entry(view, "website:c.eth").status, "scored");
  assert.equal(entry(view, "website:a.eth").status, "scored");
  w.ask({ action: "sweep" });
  await w.run();
  assert.deepEqual(asked.slice(1).sort(), ["a.eth", "b.eth", "c.eth"]);
});

test("an approval that no longer applies is told, changes nothing and is not asked for ever", async () => {
  const w = two();
  Object.assign(w.serves, { "a.eth": A, "b.eth": B });
  w.ask({ action: "approve", type: "website", target: "a.eth" });
  const view = await w.run();
  assert.match(view.events.find((e) => e.kind === "failed")?.text ?? "", /could not be approved: nothing of it waits for you/);
  assert.equal(w.published.length, 0);
});

test("a file that is no request is thrown away", async () => {
  const w = two();
  Object.assign(w.serves, { "a.eth": A, "b.eth": B });
  mkdirSync(w.env.REQUESTS_DIR!, { recursive: true });
  writeFileSync(path.join(w.env.REQUESTS_DIR!, "x.json"), "{}");
  await w.run();
  assert.deepEqual(readdirSync(w.env.REQUESTS_DIR!), []);
});

/** What a site that offers one library integration looks like once downloaded. */
function offeringSite(dest: string, module: string): string {
  const hash = createHash("sha256").update(module).digest("hex");
  writeTree(dest, {
    "index.html": "<h1>Tools</h1>",
    "lib/add.wasm": module,
    ".well-known/orivon.json": JSON.stringify({ integrations: [{ type: "library", id: "add", name: "Adder", library: "lib.add@1.0.0", module: "lib/add.wasm", hash }] }),
  });
  return `sha256:${hash}`;
}

const integrationAnswer = (extra: Record<string, unknown> = {}) => ({
  found: true, injectionSuspected: false, name: "Adder", level: 4, privacy: true, summary: "Adds two numbers and reaches nothing.", evidence: ["https://github.com/example/adder"], warnings: [], changes: "It adds.", concerns: "", ...extra,
});

test("a site's integrations are each judged, filed under their own identifier, and judged again when they change", async () => {
  const w = two();
  Object.assign(w.serves, { "a.eth": A, "b.eth": B, "tools.eth": C });
  let module = "one";
  let level = 4;
  w.parts.fetchSite = async (_cid, dest) => void offeringSite(dest, module);
  w.parts.judge = async () => {
    const answer = integrationAnswer(level === 4 ? {} : { level, privacy: false });
    return { ok: true, answer, stdout: JSON.stringify({ structured_output: answer }), stderr: "" };
  };
  w.ask({ action: "add", type: "integration", target: "tools.eth" });
  let view = await w.run();
  const key = "integration:tools.eth#add";
  const e = entry(view, key);
  assert.deepEqual([e.status, e.score?.level, e.score?.privacy, e.periodic, e.title], ["scored", 4, true, true, "Adder"]);
  assert.equal(entry(view, "integration:tools.eth").status, "scored");
  const filed = () => readdirSync(path.join(w.env.REPO_DIR!, "provider", "scores", "integration"));
  assert.equal(filed().length, 1);
  await w.run();
  assert.equal(w.published.length, 1, "nothing changed, so nothing is judged again");
  module = "two";
  level = 3;
  w.serves["tools.eth"] = A.replace("bui", "bua");
  w.serves["tools.eth"] = B;
  view = await w.run();
  assert.equal(entry(view, key).score?.level, 3);
  assert.equal(filed().length, 1, "the new version joins the same score");
  assert.equal(view.events.filter((x) => x.kind === "scored" && x.key === key).length, 2);
});

test("a site that offers nothing says so, and is not downloaded for ever", async () => {
  const w = two();
  Object.assign(w.serves, { "a.eth": A, "b.eth": B, "plain.eth": C });
  w.env.MAX_ATTEMPTS = "2";
  let fetched = 0;
  w.parts.fetchSite = async (_cid, dest) => (fetched++, writeTree(dest, { "index.html": "<p>hi" }));
  w.ask({ action: "add", type: "integration", target: "plain.eth" });
  for (let i = 0; i < 4; i++) await w.run();
  const view = await w.run();
  assert.equal(fetched, 2);
  const e = entry(view, "integration:plain.eth");
  assert.deepEqual([e.status, e.gaveUp], ["failed", true]);
});

test("a built-in integration is judged from Orivon's source, and one with a warning waits for the owner", async () => {
  const w = two();
  Object.assign(w.serves, { "a.eth": A, "b.eth": B });
  const dir = tempDir();
  writeTree(dir, { "src/packages/ethfs/README.md": "EthFS", "README.md": "Orivon" });
  w.parts.source = async () => ({ tag: "v9.9.9", dir });
  const answer = integrationAnswer({ name: "EthFS", privacy: false, warnings: [{ kind: "other", note: "Says what it is not." }] });
  w.parts.judge = async () => ({ ok: true, answer, stdout: JSON.stringify({ structured_output: answer }), stderr: "" });
  w.ask({ action: "add", type: "integration", target: "builtin:ethfs" });
  let view = await w.run();
  const key = "integration:builtin:ethfs";
  assert.equal(entry(view, key).status, "review");
  assert.equal(entry(view, key).review?.score.warnings?.length, 1);
  w.ask({ action: "approve", type: "integration", target: "builtin:ethfs" });
  view = await w.run();
  assert.equal(entry(view, key).score?.level, 4);
  assert.match(entry(view, key).score?.summary ?? "", /Judged here by its publisher/);
});

test("a contract is read when it is added and at each full check, and its first verdict waits for the owner", async () => {
  const w = two();
  Object.assign(w.serves, { "a.eth": A, "b.eth": B });
  const id = "caip10:eip155:1:0x1111111111111111111111111111111111111111";
  let read = 0;
  w.parts.facts = async () => (read++, { id, chain: 1, block: 1, codeHash: `0x${"d".repeat(64)}`, kind: "plain", identifier: id, verified: false, reason: "no-source" });
  w.ask({ action: "add", type: "operation", target: id });
  let view = await w.run();
  const key = `operation:${id}`;
  assert.deepEqual([entry(view, key).status, entry(view, key).review?.score.level], ["review", 1]);
  assert.match(entry(view, key).openUrl ?? "", /etherscan\.io\/address\/0x1111/);
  w.ask({ action: "approve", type: "operation", target: id });
  view = await w.run();
  assert.deepEqual([entry(view, key).status, entry(view, key).score?.level], ["scored", 1]);
  assert.equal(read, 2);
  w.env.SWEEP_EVERY_MIN = "150";
  w.ask({ action: "pause", type: "website", target: "a.eth" });
  await w.run();
  assert.equal(read, 2, "a run that only takes a request reads no contract");
});

test("when no account can be used the run stops, says so, and what waited is judged by a later run", async () => {
  const w = two();
  Object.assign(w.serves, { "a.eth": C, "b.eth": B });
  const site = w.parts.site!;
  delete w.parts.judge;
  w.parts.site = async (env, group, now) => {
    const run = await env.judge({ dir: "/j", input: "/j" } as never, "p");
    if (!run.ok) throw new JudgeUnavailable(run.error ?? "");
    return site(env, group, now);
  };
  mkdirSync(w.env.ACCOUNTS_DIR!);
  writeFileSync(path.join(w.env.ACCOUNTS_DIR!, "me.json"), JSON.stringify({ label: "me@example.org", token: `sk-ant-oat01-${"m".repeat(90)}` }));
  let limited = true;
  const soon = new Date(Date.now() + 3_600_000).toISOString();
  const answer = { ok: true, answer: {}, stdout: "{}", stderr: "" };
  w.parts.pool = {
    judge: async () => (limited ? { ...answer, ok: false, unavailable: true, error: "limit" } : answer),
    check: async () => (limited ? { state: "limit", checkedAt: new Date().toISOString(), resetsAt: soon, windows: {} } : { state: "ready", checkedAt: new Date().toISOString(), windows: {} }),
  };
  let view = await w.run();
  assert.match(view.run.stopped ?? "", /me@example\.org: at its usage limit/);
  assert.deepEqual([view.accounts[0]?.state, entry(view, "website:a.eth").status], ["limit", "waiting"]);
  assert.equal(JSON.stringify(view).includes("sk-ant-"), false, "no token is shown");
  limited = false;
  writeFileSync(path.join(w.env.ACCOUNTS_DIR!, "me.json"), JSON.stringify({ label: "me@example.org", token: `sk-ant-oat01-${"n".repeat(90)}`, addedAt: new Date(Date.now() + 1000).toISOString() }));
  view = await w.run();
  assert.equal(view.run.stopped, undefined);
  assert.equal(entry(view, "website:a.eth").status, "scored");
});

test("a score that landed is published by the next run when the one that made it died", async () => {
  const w = two();
  Object.assign(w.serves, { "a.eth": C, "b.eth": B });
  const publish = w.parts.publish!;
  w.parts.publish = async () => {
    throw new Error("the disk is full");
  };
  let view = await w.run();
  assert.equal(view.provider.pendingPublish, true);
  assert.equal(JSON.parse(readFileSync(path.join(w.env.STATE_DIR!, "state.json"), "utf8")).pendingPublish, true);
  w.parts.publish = publish;
  view = await w.run();
  assert.deepEqual(w.published, [[]]);
  assert.equal(view.provider.pendingPublish, false);
});

test("a fault nobody foresaw in one job leaves the others to be judged", async () => {
  const w = two();
  Object.assign(w.serves, { "a.eth": C, "b.eth": C.replace("qmsnh", "qmsnb"), "c.eth": A });
  w.parts.fetchSite = async () => {
    throw null;
  };
  w.ask({ action: "add", type: "integration", target: "c.eth" });
  const view = await w.run();
  assert.ok(w.judged.includes("a.eth"));
  assert.equal(view.run.active, false);
});

test("a version discarded for one name of a score is not judged again when its other name moves to it", async () => {
  const w = world({ "website/a": evaluation(["a.eth", "ipns://a.example"], A, 2, "Alpha") });
  Object.assign(w.serves, { "a.eth": C, "ipns://a.example": A });
  w.held.add("a.eth");
  await w.run();
  w.ask({ action: "discard", type: "website", target: "a.eth" });
  await w.run();
  w.serves["ipns://a.example"] = C;
  const view = await w.run();
  assert.equal(w.judged.length, 1);
  assert.match(entry(view, "website:ipns://a.example").reason ?? "", /You discarded/);
});

test("a fixed version that waits for the owner is in the panel, and can be approved there", async () => {
  const w = two();
  Object.assign(w.serves, { "a.eth": A, "b.eth": B });
  w.held.add(`cid:${C}`);
  w.ask({ action: "add", type: "website", target: `cid:${C}` });
  let view = await w.run();
  assert.equal(entry(view, `website:cid:${C}`).status, "review");
  w.ask({ action: "approve", type: "website", target: `cid:${C}` });
  view = await w.run();
  assert.equal(entry(view, `website:cid:${C}`).score?.level, 2);
});

test("adding a site's integrations, or verifying a name that could not be read, asks the name again between two full checks", async () => {
  const w = two();
  Object.assign(w.serves, { "a.eth": new Error("timeout"), "b.eth": B, "tools.eth": C });
  await w.run();
  w.env.SWEEP_EVERY_MIN = "150";
  w.parts.fetchSite = async (_cid, dest) => void offeringSite(dest, "one");
  w.parts.judge = async () => ({ ok: true, answer: integrationAnswer(), stdout: "{}", stderr: "" });
  w.serves["a.eth"] = C.replace("qmsnh", "qmsnb");
  w.ask({ action: "add", type: "integration", target: "tools.eth" });
  w.ask({ action: "check", type: "website", target: "a.eth" });
  const view = await w.run();
  assert.equal(entry(view, "integration:tools.eth#add").status, "scored");
  assert.equal(entry(view, "website:a.eth").status, "scored");
  assert.deepEqual(w.judged, ["a.eth"]);
});

test("an integration removed with its score is not scored again while its site is followed", async () => {
  const w = two();
  Object.assign(w.serves, { "a.eth": A, "b.eth": B, "tools.eth": C });
  w.parts.fetchSite = async (_cid, dest) => void offeringSite(dest, "one");
  let judged = 0;
  w.parts.judge = async () => (judged++, { ok: true, answer: integrationAnswer(), stdout: "{}", stderr: "" });
  w.ask({ action: "add", type: "integration", target: "tools.eth" });
  await w.run();
  w.ask({ action: "remove", type: "integration", target: "tools.eth#add", deleteScore: true });
  await w.run();
  await w.run();
  assert.equal(judged, 1);
  assert.deepEqual(readdirSync(path.join(w.env.REPO_DIR!, "provider", "scores")).filter((d) => d === "integration"), []);
});

test("a contract whose verdict was discarded is not judged again for the same code", async () => {
  const w = two();
  Object.assign(w.serves, { "a.eth": A, "b.eth": B });
  const id = "caip10:eip155:1:0x2222222222222222222222222222222222222222";
  w.parts.facts = async () => ({ id, chain: 1, block: 1, codeHash: `0x${"e".repeat(64)}`, kind: "plain", identifier: id, verified: false, reason: "no-source" });
  w.ask({ action: "add", type: "operation", target: id });
  await w.run();
  w.ask({ action: "discard", type: "operation", target: id });
  await w.run();
  const view = await w.run();
  assert.deepEqual(w.branches(), []);
  assert.match(entry(view, `operation:${id}`).reason ?? "", /You discarded/);
});

test("a dry run leaves the owner's requests for the real one", async () => {
  const w = two();
  Object.assign(w.serves, { "a.eth": A, "b.eth": B });
  w.ask({ action: "pause", type: "website", target: "a.eth" });
  assert.equal(await main({ ...w.env, ATTILA_WATCH_DRY_RUN: "1" }, w.parts), 0);
  assert.equal(readRequests(w.env.REQUESTS_DIR!).waiting.length, 1);
});
