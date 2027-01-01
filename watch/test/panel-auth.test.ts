import assert from "node:assert/strict";
import { test } from "node:test";
import { SESSION_MS, Throttle, clientAddress, createAuth, readCookies, sessionCookie } from "../panel/auth.ts";

const NOW = 1_800_000_000_000;
const PASSWORD = "correct horse battery";

test("a password under twelve characters is refused", () => {
  assert.throws(() => createAuth("elevenchars"), /12/);
  assert.throws(() => createAuth(""), /12/);
});

test("the right password passes and a wrong one does not", () => {
  const auth = createAuth(PASSWORD);
  assert.equal(auth.check(PASSWORD), true);
  assert.equal(auth.check(`${PASSWORD} `), false);
  assert.equal(auth.check(""), false);
  assert.equal(auth.check(PASSWORD.slice(0, -1)), false);
  assert.equal(auth.check(`${PASSWORD}\0`), false, "what pads the block is not part of a password");
  assert.equal(auth.check("x".repeat(100_000)), false);
});

test("a session lasts thirty days and no longer", () => {
  const auth = createAuth(PASSWORD);
  const session = auth.issue(NOW);
  assert.equal(auth.valid(session, NOW), true);
  assert.equal(auth.valid(session, NOW + SESSION_MS - 1), true);
  assert.equal(auth.valid(session, NOW + SESSION_MS), false);
});

test("a forged or changed session is refused", () => {
  const auth = createAuth(PASSWORD);
  const [expires, mac] = auth.issue(NOW).split(".") as [string, string];
  assert.equal(auth.valid(`${Number(expires) + 1}.${mac}`, NOW), false);
  assert.equal(auth.valid(`${expires}.${"A".repeat(43)}`, NOW), false);
  assert.equal(auth.valid(expires, NOW), false);
  assert.equal(auth.valid("", NOW), false);
  assert.equal(auth.valid(`${expires}.${mac}x`, NOW), false);
});

test("a new password ends every session", () => {
  const session = createAuth(PASSWORD).issue(NOW);
  assert.equal(createAuth("another long password").valid(session, NOW), false);
});

test("one address is stopped after five wrong tries, and freed when the window passes", () => {
  const throttle = new Throttle({ windowMs: 60_000 });
  for (let i = 0; i < 5; i++) {
    assert.equal(throttle.retryAfter("a", NOW), 0);
    throttle.fail("a", NOW);
  }
  assert.equal(throttle.retryAfter("a", NOW), 60);
  assert.equal(throttle.retryAfter("b", NOW), 0);
  assert.equal(throttle.retryAfter("a", NOW + 60_001), 0);
});

test("guesses from elsewhere never keep the owner out, and one IPv6 network counts as one address", () => {
  const throttle = new Throttle();
  for (let i = 0; i < 5000; i++) throttle.fail(`10.0.${i >> 8}.${i & 255}`, NOW);
  assert.equal(throttle.retryAfter("192.0.2.1", NOW), 0);
  const at = (address: string): string => clientAddress("127.0.0.1", address);
  assert.equal(at("2001:db8:1:2:aaaa:bbbb:cccc:dddd"), at("2001:0db8:1:2::1"));
  assert.notEqual(at("2001:db8:1:2::1"), at("2001:db8:1:3::1"));
  assert.equal(at("2001:db8::1"), "2001:db8:0:0::/64");
  assert.equal(at("203.0.113.7"), "203.0.113.7");
});

test("the memory of addresses is bounded", () => {
  const throttle = new Throttle({ maxClients: 3 });
  for (let i = 0; i < 20; i++) throttle.fail(`address ${i}`, NOW);
  assert.equal(throttle.size, 3);
});

test("a forwarded address counts only behind a proxy on this machine, and only its last entry", () => {
  assert.equal(clientAddress("127.0.0.1", "1.1.1.1, 2.2.2.2"), "2.2.2.2");
  assert.equal(clientAddress("::ffff:127.0.0.1", ["1.1.1.1", "3.3.3.3"]), "3.3.3.3");
  assert.equal(clientAddress("::1", undefined), "::1");
  assert.equal(clientAddress("203.0.113.9", "1.1.1.1"), "203.0.113.9");
});

test("the cookie is locked down, and read back by its exact name", () => {
  const cookie = sessionCookie("v", 10, true);
  for (const part of ["__Host-attila=v", "Path=/", "HttpOnly", "SameSite=Strict", "Secure", "Max-Age=10"]) assert.ok(cookie.includes(part), part);
  assert.ok(!sessionCookie("v", 10, false).includes("Secure"));
  assert.deepEqual(readCookies("xattila=1; attila=2; attila=3", "attila"), ["2", "3"]);
  assert.deepEqual(readCookies(undefined, "attila"), []);
});
