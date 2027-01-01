import { createHmac, scryptSync, timingSafeEqual } from "node:crypto";

// Who may use the panel: one password, a signed cookie that carries only its own end, and a limit on wrong guesses.

export const MIN_PASSWORD = 12;
export const SESSION_MS = 30 * 24 * 60 * 60 * 1000;

const LABEL = "attila panel session v1";

const MAX_PASSWORD = 256;

/** The password in a block of one size, so that two are compared in the same time whatever they hold; undefined for one that does not fit. */
function block(password: string): Buffer | undefined {
  const bytes = Buffer.from(password, "utf8");
  if (bytes.length > MAX_PASSWORD) return undefined;
  const out = Buffer.alloc(MAX_PASSWORD + 2);
  bytes.copy(out);
  out.writeUInt16BE(bytes.length, MAX_PASSWORD);
  return out;
}

export interface Auth {
  check(password: string): boolean;
  issue(now: number): string;
  valid(session: string, now: number): boolean;
}

/** The signing key comes from the password, so changing it ends every session. */
export function createAuth(password: string): Auth {
  if (password.length < MIN_PASSWORD) throw new Error(`the password must have at least ${MIN_PASSWORD} characters`);
  // Slow on purpose: a cookie that leaks must not be a fast way to try passwords.
  const key = scryptSync(password, LABEL, 32);
  const wanted = block(password);
  if (wanted === undefined) throw new Error(`the password must have at most ${MAX_PASSWORD} bytes`);
  const sign = (expires: string): Buffer => createHmac("sha256", key).update(expires).digest();
  return {
    check(given) {
      const tried = block(given);
      return tried !== undefined && timingSafeEqual(tried, wanted);
    },
    issue(now) {
      const expires = String(now + SESSION_MS);
      return `${expires}.${sign(expires).toString("base64url")}`;
    },
    valid(session, now) {
      const match = /^(\d{10,16})\.([A-Za-z0-9_-]{43})$/.exec(session);
      if (!match) return false;
      const given = Buffer.from(match[2]!, "base64url");
      const expected = sign(match[1]!);
      return given.length === expected.length && timingSafeEqual(given, expected) && Number(match[1]) > now;
    },
  };
}

export interface ThrottleLimits {
  perClient: number;
  windowMs: number;
  maxClients: number;
}

/**
 * Wrong passwords in the last window, for each address. Held in memory and bounded. There is no limit over all addresses: it would let
 * anyone keep the owner out, and the password the installer makes is past guessing.
 */
export class Throttle {
  readonly #limits: ThrottleLimits;
  readonly #clients = new Map<string, number[]>();

  constructor(limits: Partial<ThrottleLimits> = {}) {
    this.#limits = { perClient: 5, windowMs: 15 * 60 * 1000, maxClients: 1000, ...limits };
  }

  /** 0 when `client` may try now, else the seconds to wait. */
  retryAfter(client: string, now: number): number {
    const since = now - this.#limits.windowMs;
    const mine = (this.#clients.get(client) ?? []).filter((at) => at > since);
    return mine.length < this.#limits.perClient ? 0 : Math.max(1, Math.ceil((mine[0]! - since) / 1000));
  }

  fail(client: string, now: number): void {
    const since = now - this.#limits.windowMs;
    const mine = (this.#clients.get(client) ?? []).filter((at) => at > since);
    mine.push(now);
    this.#clients.delete(client);
    this.#clients.set(client, mine);
    if (this.#clients.size > this.#limits.maxClients) this.#clients.delete(this.#clients.keys().next().value!);
  }

  pass(client: string): void {
    this.#clients.delete(client);
  }

  get size(): number {
    return this.#clients.size;
  }
}

const LOOPBACK = /^(?:127\.|::1$|::ffff:127\.)/;

/** One network, not one address: whoever holds an IPv6 network holds 2^64 addresses of it. */
function networkOf(address: string): string {
  if (!address.includes(":") || address.startsWith("::ffff:")) return address;
  const [head = "", tail] = address.split("::");
  const left = head.split(":").filter((g) => g !== "");
  const right = (tail ?? "").split(":").filter((g) => g !== "");
  const groups = tail === undefined ? left : [...left, ...new Array<string>(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right];
  return `${groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "")).join(":")}::/64`;
}

/** The address a login comes from. A forwarded address is believed only from a proxy on this machine, and only the one it added. */
export function clientAddress(socket: string | undefined, forwarded: string | string[] | undefined): string {
  const peer = socket ?? "unknown";
  if (!LOOPBACK.test(peer)) return networkOf(peer);
  const last = [forwarded ?? []].flat().join(",").split(",").at(-1)?.trim();
  return last === undefined || last === "" ? peer : networkOf(last.slice(0, 64));
}

/** The `__Host-` prefix needs `Secure`, so a local run over plain HTTP goes without it. */
export const cookieName = (secure: boolean): string => (secure ? "__Host-attila" : "attila");

export function sessionCookie(value: string, maxAgeSeconds: number, secure: boolean): string {
  return `${cookieName(secure)}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSeconds}${secure ? "; Secure" : ""}`;
}

export function readCookies(header: string | undefined, name: string): string[] {
  return (header ?? "")
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part.startsWith(`${name}=`))
    .map((part) => part.slice(name.length + 1));
}
