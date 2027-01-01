import { readFileSync } from "node:fs";
import path from "node:path";
import { canonicalise } from "../src/identifiers.ts";
import { gatewayResolver } from "../src/moved.ts";
import type { NameState, Resolve } from "../src/moved.ts";
import type { Config } from "./config.ts";
import { writeFileAtomic } from "./fsutil.ts";

const IPNS_KEY = /^ipns:\/\/(k51[0-9a-z]+)$/;
const KEY_TIMEOUT_MS = 60_000;

/** What the watch's own IPFS node says an `ipns://k51...` name points at: no gateway is asked for a key. */
async function resolveKey(config: Pick<Config, "ipfsApi">, key: string, fetchFn: typeof fetch): Promise<string> {
  let response: Response;
  try {
    response = await fetchFn(`${config.ipfsApi}/api/v0/name/resolve?arg=/ipns/${key}&recursive=true`, { method: "POST", signal: AbortSignal.timeout(KEY_TIMEOUT_MS) });
  } catch {
    throw new Error("the IPFS node did not find where this name points");
  }
  const body = response.ok ? ((await response.json()) as { Path?: unknown }) : {};
  const root = typeof body.Path === "string" ? /^\/ipfs\/([^/]+)/.exec(body.Path)?.[1] : undefined;
  const id = root === undefined ? undefined : canonicalise(`cid:${root}`, "website");
  if (id?.ok !== true) throw new Error("the IPFS node did not find where this name points");
  return id.id;
}

/** The watch's resolver for every form of name: the gateway and DNSLink resolver, and its own IPFS node for an IPNS key. */
export function watchResolver(config: Config, fetchFn: typeof fetch = fetch): Resolve {
  const gateway = gatewayResolver(config.resolver, fetchFn, undefined, config.dnslinkResolver);
  return (name) => {
    const key = IPNS_KEY.exec(name)?.[1];
    return key === undefined ? gateway(name) : resolveKey(config, key, fetchFn);
  };
}

/** What a name served when it was last asked. */
export interface NameNow {
  /** `cid:...`; absent when it could not be read. */
  now?: string;
  reason?: string;
  at: string;
}

/** What every name served at the last full check, kept so that a run that answers one request still knows the others. */
export interface NamesCache {
  sweptAt?: string;
  names: Record<string, NameNow>;
}

export function loadNames(stateDir: string): NamesCache {
  try {
    const raw = JSON.parse(readFileSync(path.join(stateDir, "names.json"), "utf8")) as NamesCache;
    return { ...(typeof raw.sweptAt === "string" ? { sweptAt: raw.sweptAt } : {}), names: typeof raw.names === "object" && raw.names !== null ? raw.names : {} };
  } catch {
    return { names: {} };
  }
}

export function saveNames(stateDir: string, cache: NamesCache): void {
  writeFileAtomic(path.join(stateDir, "names.json"), `${JSON.stringify(cache)}\n`);
}

export function rememberStates(cache: NamesCache, states: readonly NameState[], judgedId: (s: NameState) => string | undefined, at: string): void {
  for (const s of states) {
    if (s.kind === "unresolved") cache.names[s.name] = { reason: s.reason, at };
    else {
      const now = s.kind === "moved" ? s.now : judgedId(s);
      cache.names[s.name] = { ...(now === undefined ? {} : { now }), at };
    }
  }
}

/** Plain words for why a name could not be read, for a person who never saw a gateway. */
export function plainReason(name: string, reason: string): string {
  if (/sent no X-Ipfs-Roots/.test(reason)) return "It does not point to an IPFS site (it may be on Swarm, which the bot cannot read yet).";
  if (/answered 404/.test(reason)) return "The name points to nothing now: its owner took the site down.";
  if (/answered 5\d\d|could not be reached|timeout|timed out|aborted/i.test(reason)) return "The name did not answer. It is asked again at the next full check.";
  if (/has no DNSLink record/.test(reason)) return `${name.replace(/^ipns:\/\//, "")} no longer says which IPFS site it serves.`;
  if (/no code at this address/.test(reason)) return "There is no contract at this address.";
  if (/^not read|^could not/.test(reason)) return "The Ethereum nodes did not answer alike. It is read again at the next full check.";
  if (/IPFS node did not find/.test(reason)) return "No computer on the IPFS network says where this name points now.";
  return reason.length > 200 ? `${reason.slice(0, 199)}…` : reason;
}
