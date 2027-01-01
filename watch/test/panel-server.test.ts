import assert from "node:assert/strict";
<<<<<<< HEAD
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
=======
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
>>>>>>> 4c654374d791e191433d57997e1bd4d082b01c9a
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { readRequests } from "../list.ts";
import { Throttle } from "../panel/auth.ts";
import { demoView, writeDemo } from "../panel/demo.ts";
import { createPanel, settingsFromEnv } from "../panel/server.ts";
import type { Settings } from "../panel/server.ts";

const PASSWORD = "correct horse battery";
const ORIGIN = "https://panel.example";
const root = mkdtempSync(path.join(tmpdir(), "panel-test-"));
const viewDir = path.join(root, "view");
const requestsDir = path.join(root, "requests");

const records: Record<string, string[][] | string> = {
  "_dnslink.dweb.example.org": [["dnslink=/ipfs/", "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi"]],
  "_dnslink.plain.example.org": [["v=spf1 -all"]],
  "_dnslink.gone.example.org": "ENOTFOUND",
  "_dnslink.broken.example.org": "ESERVFAIL",
};

const resolveTxt = async (name: string): Promise<string[][]> => {
  if (name === "_dnslink.slow.example.org") return new Promise(() => {});
  const answer = records[name] ?? "ENODATA";
  if (typeof answer === "string") throw Object.assign(new Error(answer), { code: answer });
  return answer;
};

const settings: Settings = { password: PASSWORD, viewDir, requestsDir, origin: ORIGIN, secureCookie: true, resolveTxt, dnsTimeoutMs: 50, loginCommand: "attila-login {account}" };

let base = "";
let session = "";
const server = createPanel(settings);
const listen = (s: typeof server): Promise<string> => new Promise((done) => s.listen(0, "127.0.0.1", () => done(`http://127.0.0.1:${(s.address() as AddressInfo).port}`)));

const call = (url: string, init: RequestInit & { headers?: Record<string, string> } = {}): Promise<Response> =>
  fetch(base + url, { redirect: "manual", ...init, headers: { cookie: session, ...init.headers } });

const post = (url: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> =>
  call(url, { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body), headers: { "content-type": "application/json", origin: ORIGIN, ...headers } });

/** A request whose path reaches the server as written: `fetch` would tidy it first. */
const raw = (url: string): Promise<{ status: number; body: string }> =>
  new Promise((done, fail) => {
    const { hostname, port } = new URL(base);
    const req = httpRequest({ hostname, port, path: url, headers: { cookie: session } }, (res) => {
      let body = "";
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () => done({ status: res.statusCode!, body }));
    });
    req.on("error", fail);
    req.end();
  });

before(async () => {
  base = await listen(server);
  const res = await post("/login", { password: PASSWORD });
  session = res.headers.get("set-cookie")!.split(";")[0]!;
});

beforeEach(() => {
  rmSync(requestsDir, { recursive: true, force: true });
  writeDemo(viewDir, demoView(Date.parse("2030-01-01T00:00:00Z")));
});

after(() => {
  server.close();
  server.closeAllConnections();
  rmSync(root, { recursive: true, force: true });
});

test("health needs no session", async () => {
  const res = await fetch(`${base}/healthz`);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "ok");
});

test("without a session a page goes to the sign-in, and the api says so", async () => {
  for (const url of ["/", "/app.js", "/dom.js", "/anything"]) {
    const res = await fetch(base + url, { redirect: "manual" });
    assert.equal(res.status, 302, url);
    assert.equal(res.headers.get("location"), "/login");
  }
  for (const url of ["/api/view", "/api/recognise?link=a.eth", "/api/nothing"]) assert.equal((await fetch(base + url)).status, 401, url);
  for (const url of ["/api/request", "/logout", "/"]) assert.equal((await fetch(base + url, { method: "POST", headers: { origin: ORIGIN } })).status, 401, url);
  for (const url of ["/login", "/login.js", "/style.css"]) assert.equal((await fetch(base + url)).status, 200, url);
});

test("a forged and an expired cookie are no session", async () => {
  const forged = await fetch(`${base}/api/view`, { headers: { cookie: `__Host-attila=9999999999999.${"A".repeat(43)}` } });
  assert.equal(forged.status, 401);
  let time = Date.now();
  const other = createPanel({ ...settings, now: () => time });
  const url = await listen(other);
  const res = await fetch(`${url}/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: PASSWORD }) });
  const cookie = res.headers.get("set-cookie")!.split(";")[0]!;
  assert.equal((await fetch(`${url}/api/view`, { headers: { cookie } })).status, 200);
  time += 31 * 24 * 60 * 60 * 1000;
  assert.equal((await fetch(`${url}/api/view`, { headers: { cookie } })).status, 401);
  other.close();
  other.closeAllConnections();
});

test("sign-in sets a locked cookie; a wrong password is refused, then throttled", async () => {
  const other = createPanel({ ...settings, throttle: new Throttle({ perClient: 3 }) });
  const url = await listen(other);
  const login = (password: unknown, from = "9.9.9.9") =>
    fetch(`${url}/login`, { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": `1.1.1.1, ${from}` }, body: JSON.stringify({ password }) });
  const right = await login(PASSWORD);
  assert.equal(right.status, 200);
  assert.match(right.headers.get("set-cookie")!, /^__Host-attila=.*HttpOnly; SameSite=Strict; Max-Age=2592000; Secure$/);
  for (const password of ["wrong password here", 12, undefined]) assert.equal((await login(password)).status, 401);
  const stopped = await login(PASSWORD);
  assert.equal(stopped.status, 429);
  assert.ok(Number(stopped.headers.get("retry-after")) > 0);
  assert.equal((await login(PASSWORD, "8.8.8.8")).status, 200);
  assert.equal((await fetch(`${url}/login`, { method: "POST", body: `password=${PASSWORD}` })).status, 415);
  other.close();
  other.closeAllConnections();
});

test("signing out clears the cookie, and only from the panel's own origin", async () => {
  assert.equal((await post("/logout", {}, { origin: "https://evil.example" })).status, 403);
  const res = await post("/logout", {});
  assert.equal(res.status, 200);
  assert.match(res.headers.get("set-cookie")!, /^__Host-attila=;.*Max-Age=0/);
});

test("every answer carries the protective headers", async () => {
  for (const url of ["/", "/api/view", "/style.css", "/nothing", "/healthz"]) {
    const res = await call(url);
    assert.match(res.headers.get("content-security-policy")!, /default-src 'none'; script-src 'self'/, url);
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.equal(res.headers.get("referrer-policy"), "no-referrer");
    assert.equal(res.headers.get("x-robots-tag"), "noindex, nofollow");
    assert.equal(res.headers.get("cache-control"), "no-store");
  }
});

test("only the listed files are served, whatever the path says", async () => {
  assert.equal((await raw("/app.js")).status, 200);
  for (const url of ["/../server.ts", "/%2e%2e/server.ts", "/..%2fserver.ts", "/public/app.js", "//app.js", "/app.js/", "/server.ts", "/index.html", "/__proto__", "/constructor"]) {
    const res = await raw(url);
    assert.equal(res.status, 404, url);
    assert.ok(!res.body.includes("createPanel"), url);
  }
});

test("the view carries the waiting requests and the sign-in command, and answers 304", async () => {
  assert.equal((await post("/api/request", { action: "check", type: "website", target: "reality.eth" })).status, 200);
  const first = await call("/api/view");
  const view = (await first.json()) as { pending: { action: string; key: string; title: string }[]; loginCommand: string; entries: unknown[] };
  assert.equal(view.loginCommand, "attila-login {account}");
  assert.deepEqual(
    view.pending.map((p) => [p.action, p.key, p.title]),
    [["check", "website:reality.eth", "Reality.eth"]],
  );
  const etag = first.headers.get("etag")!;
  const again = await call("/api/view", { headers: { "if-none-match": etag } });
  assert.equal(again.status, 304);
  assert.equal(await again.text(), "");
  await post("/api/request", { action: "sweep" });
  assert.equal((await call("/api/view", { headers: { "if-none-match": etag } })).status, 200);
});

test("with no report, or a damaged one, the view says so", async () => {
  rmSync(viewDir, { recursive: true });
  const none = await call("/api/view");
  assert.equal(none.status, 503);
  assert.deepEqual(await none.json(), { problem: "no report yet" });
  writeDemo(viewDir);
  writeFileSync(path.join(viewDir, "view.json"), "{half");
  assert.deepEqual(await (await call("/api/view")).json(), { problem: "the report cannot be read" });
});

test("a request is read back by the watch as it was asked", async () => {
  const res = await post("/api/request", { action: "add", type: "website", target: "vitalik.eth", pasted: "https://vitalik.eth.limo", id: "mine", at: "never" });
  assert.equal(res.status, 200);
  const answered = (await res.json()) as { id: string };
  await new Promise((done) => setTimeout(done, 2));
  await post("/api/request", { action: "remove", type: "website", target: "vitalik.eth", deleteScore: true });
  const { waiting, bad } = readRequests(requestsDir);
  assert.deepEqual(bad, []);
  assert.deepEqual(
    waiting.map(({ request }) => [request.action, request.target, request.pasted, request.deleteScore]),
    [
      ["add", "vitalik.eth", "https://vitalik.eth.limo", undefined],
      ["remove", "vitalik.eth", undefined, true],
    ],
  );
  assert.equal(waiting[0]!.request.id, answered.id);
});

test("a request needs the panel's origin, JSON, a small body and a meaning", async () => {
  const good = { action: "sweep" };
  assert.equal((await post("/api/request", good, { origin: "https://evil.example" })).status, 403);
  assert.equal((await call("/api/request", { method: "POST", body: JSON.stringify(good), headers: { "content-type": "application/json" } })).status, 403);
  assert.equal((await post("/api/request", good, { "content-type": "text/plain" })).status, 415);
  assert.equal((await post("/api/request", { ...good, pad: "x".repeat(9000) })).status, 413);
  for (const body of ["{", "null", "[]", JSON.stringify({ action: "shell" }), JSON.stringify({ action: "add", type: "website", target: "not a target" })]) {
    assert.equal((await post("/api/request", body)).status, 400, body);
  }
  assert.deepEqual(readRequests(requestsDir).waiting, []);
});

test("no more than two hundred requests may wait", async () => {
  for (let i = 0; i < 200; i++) assert.equal((await post("/api/request", { action: "sweep" })).status, 200);
  assert.equal((await post("/api/request", { action: "sweep" })).status, 429);
  assert.equal(readdirSync(requestsDir).length, 200);
});

const recognise = async (link: string) =>
  (await (await call(`/api/recognise?link=${encodeURIComponent(link)}`)).json()) as { ok: boolean; problem?: string; options?: { key: string; exists?: boolean }[] };

test("a link says what it can be added as, and whether it is there already", async () => {
  const known = await recognise("reality.eth");
  assert.deepEqual(
    known.options!.map((o) => [o.key, o.exists]),
    [
      ["website:reality.eth", true],
      ["integration:reality.eth", undefined],
    ],
  );
  assert.equal((await recognise("magnet:?xt=urn:btih:abc")).ok, false);
});

test("a web domain needs a DNSLink record", async () => {
  assert.equal((await recognise("https://dweb.example.org/page")).ok, true);
  for (const host of ["plain.example.org", "gone.example.org", "none.example.org"]) {
    const answer = await recognise(host);
    assert.equal(answer.ok, false);
    assert.match(answer.problem!, /ordinary web site.*Level 1.*IPFS or under a \.eth name/);
  }
  for (const host of ["broken.example.org", "slow.example.org"]) {
    const answer = await recognise(host);
    assert.equal(answer.ok, false);
    assert.match(answer.problem!, /Could not look up/);
  }
});

test("it does not start without a password of twelve characters", () => {
  const file = path.join(root, "password");
  writeFileSync(file, "short\n");
  assert.throws(() => createPanel(settingsFromEnv({ PANEL_PASSWORD_FILE: file })), /12/);
  assert.throws(() => settingsFromEnv({}), /PANEL_PASSWORD_FILE/);
  writeFileSync(path.join(root, "password"), `${PASSWORD}\n`);
  const read = settingsFromEnv({ CREDENTIALS_DIRECTORY: root });
  assert.deepEqual([read.password, read.host, read.port, read.origin, read.secureCookie], [PASSWORD, "127.0.0.1", 8095, "https://attila.orivonstack.com", true]);
});
<<<<<<< HEAD

test("the panel loads neither the Solidity compiler nor the engine: it runs in little memory", () => {
  const seen = new Set<string>();
  const walk = (file: string): void => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const [, from] of readFileSync(file, "utf8").matchAll(/^import (?!type )[^;]*?from "(\.[^"]+)";/gm)) walk(path.resolve(path.dirname(file), from!));
  };
  walk(path.join(import.meta.dirname, "..", "panel", "server.ts"));
  const names = [...seen].map((f) => path.basename(f));
  for (const heavy of ["contract-facts.ts", "name-call-source.ts", "engine.ts", "git.ts"]) assert.equal(names.includes(heavy), false, heavy);
});
=======
>>>>>>> 4c654374d791e191433d57997e1bd4d082b01c9a
