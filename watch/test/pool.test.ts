import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { tempDir } from "../../test/support.ts";
import { accountsToTry, loadAccounts, readCheck } from "../accounts.ts";
import type { AccountInfo } from "../accounts.ts";
import { loadConfig } from "../config.ts";
import type { JudgeRun } from "../judge.ts";
import { organizationIn, labelFor, tokenIn } from "../login.ts";
import { Pool } from "../pool.ts";

const NOW = new Date("2027-01-01T12:00:00Z");
const token = (n: string): string => `sk-ant-oat01-${n.repeat(90)}`;
const good: JudgeRun = { ok: true, answer: {}, stdout: "{}", stderr: "" };
const limited: JudgeRun = { ok: false, unavailable: true, error: "the judge is unavailable (api_error: You've hit your weekly limit)", stdout: "", stderr: "" };
const ready = { state: "ready" as const, checkedAt: NOW.toISOString(), windows: {} };
const atLimit = { state: "limit" as const, checkedAt: NOW.toISOString(), resetsAt: "2027-01-03T23:00:00.000Z", windows: { seven_day: { used: 1, resetsAt: "2027-01-03T23:00:00.000Z" } } };

function setup(names: string[]) {
  const dir = tempDir();
  const accountsDir = path.join(dir, "accounts");
  mkdirSync(accountsDir);
  for (const n of names) writeFileSync(path.join(accountsDir, `${n}.json`), JSON.stringify({ label: n, token: token(n) }));
  return loadConfig({ STATE_DIR: dir, ACCOUNTS_DIR: accountsDir });
}
const job = { dir: "/j", input: "/j/input" };

test("the same job goes to the next account when one reaches its limit, and the limited one is not asked again before it ends", async () => {
  const used: string[] = [];
  const config = setup(["a", "b"]);
  const pool = new Pool(config, {
    now: () => NOW,
    judge: async (c) => {
      used.push(c.oauthToken!.at(-1)!);
      return c.oauthToken === token("a") ? limited : good;
    },
    check: async (_c, account) => (account.slug === "a" ? atLimit : ready),
  });
  assert.equal((await pool.judge(job, "p", "s")).ok, true);
  assert.deepEqual(used, ["a", "b"]);
  assert.equal((await pool.judge(job, "p", "s")).ok, true);
  assert.deepEqual(used, ["a", "b", "b"]);
  assert.equal(pool.infos.b?.judged, 2);
  const later = new Pool(config, { now: () => new Date("2027-01-04T00:00:00Z"), judge: async (c) => (used.push(c.oauthToken!.at(-1)!), good) });
  assert.equal(later.usable(), true);
  await later.judge(job, "p", "s");
  assert.ok(["a", "b"].includes(used.at(-1)!));
});

test("when no account can be used, the answer says why for each, and says so as unavailable", async () => {
  const told: string[] = [];
  const pool = new Pool(setup(["a", "b"]), { now: () => NOW, judge: async () => limited, check: async (_c, a) => (a.slug === "a" ? atLimit : { ...ready, state: "sign-in", message: "OAuth token has expired" }) });
  pool.onSignIn = async (account) => void told.push(account.label);
  const run = await pool.judge(job, "p", "s");
  assert.deepEqual([run.ok, run.unavailable], [false, true]);
  assert.match(run.error ?? "", /a: at its weekly limit, free again 2027-01-03 23:00 UTC; b: must be signed in again/);
  assert.deepEqual(told, ["b"]);
  assert.equal(pool.usable(), false);
});

test("an overload is tried once more on the same account; a fault of the job is returned at once", async () => {
  let calls = 0;
  const pool = new Pool(setup(["a"]), { now: () => NOW, judge: async () => (++calls === 1 ? limited : good), check: async () => ready });
  assert.equal((await pool.judge(job, "p", "s")).ok, true);
  assert.equal(calls, 2);
  const faulty = new Pool(setup(["a", "b"]), { now: () => NOW, judge: async () => (calls++, { ok: false, error: "the judge ran out of time", stdout: "", stderr: "" }), check: async () => ready });
  calls = 0;
  assert.equal((await faulty.judge(job, "p", "s")).error, "the judge ran out of time");
  assert.equal(calls, 1);
});

test("the account with the most room left is tried first, and an old window that ended does not count", () => {
  const info = (used: number, resetsAt: string): AccountInfo => ({ state: "ready", windows: { seven_day: { used, resetsAt } }, judged: 0 });
  const accounts = ["a", "b", "c"].map((slug) => ({ slug, label: slug, token: token(slug) }));
  const order = accountsToTry(accounts, { a: info(0.5, "2027-01-03T00:00:00Z"), b: info(0.2, "2027-01-03T00:00:00Z"), c: info(0.9, "2026-12-31T00:00:00Z") }, NOW);
  assert.deepEqual(order.map((a) => a.slug), ["c", "b", "a"]);
});

test("the one-word request is read for what is left, a limit, a refused token and a passing fault", () => {
  const event = (info: unknown, result: unknown): string => [{ type: "system" }, { type: "rate_limit_event", rate_limit_info: info }, { type: "result", ...(result as object) }].map((e) => JSON.stringify(e)).join("\n");
  const ok = readCheck(event({ status: "allowed", resetsAt: 1799017200, unifiedWindows: { seven_day: { utilization: 0.29, resetsAt: 1799017200 } } }, { is_error: false, result: "OK" }), NOW);
  assert.deepEqual([ok.state, ok.windows], ["ready", { seven_day: { used: 0.29, resetsAt: "2027-01-03T23:00:00.000Z" } }]);
  const limit = readCheck(event({ status: "rejected", resetsAt: 1799017200 }, { is_error: true, result: "You've hit your weekly limit · resets 11pm (UTC)" }), NOW);
  assert.deepEqual([limit.state, limit.resetsAt], ["limit", "2027-01-03T23:00:00.000Z"]);
  assert.equal(readCheck(JSON.stringify({ type: "result", is_error: true, result: "Failed to authenticate. API Error: 401 OAuth token has been revoked" }), NOW).state, "sign-in");
  assert.equal(readCheck(JSON.stringify({ type: "result", is_error: true, result: "API Error: 529 Overloaded" }), NOW).state, "error");
  assert.equal(readCheck("", NOW).state, "error");
});

test("with no account folder the single token is the account; two files with one token are one account", () => {
  assert.deepEqual(loadAccounts({ accountsDir: "/nowhere", oauthToken: token("z") }).map((a) => a.slug), ["default"]);
  const config = setup(["a"]);
  writeFileSync(path.join(config.accountsDir, "b.json"), JSON.stringify({ label: "b", token: token("a") }));
  writeFileSync(path.join(config.accountsDir, "c.json"), "not json");
  assert.deepEqual(loadAccounts(config).map((a) => a.slug), ["a"]);
});

test("the sign-in reads the token off the terminal, and the account from Claude's answer", () => {
  const shown = `\x1b[2J\x1b[32m✓\x1b[39m Long-lived authentication token created!\r\n\r\n \x1b[33m${token("q")}\x1b[39m\r\n\r\nStore this token securely.\x1b]0;claude\x07`;
  assert.equal(tokenIn(shown), token("q"));
  assert.equal(tokenIn("Paste code here if prompted > abc"), undefined);
  const org = organizationIn('"anthropic-organization-id": "12345678-1234-1234-1234-123456789abc",');
  assert.match(org ?? "", /^[0-9a-f]{64}$/);
  assert.equal(organizationIn("nothing"), undefined);
  assert.equal(labelFor("me@x.y", org, { [org!]: "other@x.y" }, []), "other@x.y", "the browser was signed in to another account");
  assert.equal(labelFor("me@x.y", "f".repeat(64), {}, []), "me@x.y");
  assert.equal(labelFor(undefined, undefined, {}, [{ label: "account-1", token: "", addedAt: "" }]), "account-2");
});

test("a job Claude refuses on a working account is that job's own failure, and no other account is spent on it", async () => {
  let calls = 0;
  const pool = new Pool(setup(["a", "b"]), { now: () => NOW, judge: async () => (calls++, { ...limited, error: "the judge is unavailable (api_error: refused)" }), check: async () => ready });
  const run = await pool.judge(job, "p", "s");
  assert.deepEqual([run.ok, run.unavailable, calls], [false, false, 2]);
  assert.match(run.error ?? "", /Claude would not read it \(.*refused/);
});

test("an account signed in while every other is at its limit is used by the run that is going", async () => {
  const config = setup(["a"]);
  const told: string[] = [];
  const pool = new Pool(config, { now: () => NOW, judge: async (c) => (c.oauthToken === token("a") ? limited : good), check: async () => atLimit });
  pool.onToken = (t) => void told.push(t);
  assert.equal((await pool.judge(job, "p", "s")).ok, false);
  assert.equal(pool.usable(), false);
  writeFileSync(path.join(config.accountsDir, "b.json"), JSON.stringify({ label: "b", token: token("b") }));
  assert.equal(pool.usable(), true);
  assert.equal((await pool.judge(job, "p", "s")).ok, true);
  assert.deepEqual(told, [token("b")]);
});
