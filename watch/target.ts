import { CID } from "multiformats/cid";
<<<<<<< HEAD
import { caip10Of } from "../src/contract-code.ts";
=======
import { contractIdOf } from "../src/contract-facts.ts";
>>>>>>> 4c654374d791e191433d57997e1bd4d082b01c9a
import { canonicalise } from "../src/identifiers.ts";
import { DEFAULT_NODES } from "../src/name-call-chain.ts";
import type { Subject } from "../src/types.ts";
import { isWatchedName } from "../src/validate.ts";

// What a pasted link stands for. Pure: the panel asks it to show what will happen, and the watch asks it again before it acts,
// so nothing is scored on the panel's word alone.

/**
 * One thing the watch can score. `target` is its canonical spelling:
 * - website: a watched name (`vitalik.eth`, `ipns://docs.example.org`, `ipns://k51...`), or `cid:<CIDv1>` for one fixed build;
 * - integration: the watched name or `cid:` of the site that offers it, all its integrations at once, or `builtin:<row>`;
 * - operation: a contract, `caip10:eip155:<chain>:0x<address>`.
 */
export interface Target {
  type: Subject;
  target: string;
}

export interface Option extends Target {
  /** What the owner reads beside the button. */
  title: string;
  explain: string;
  /** Scored again by itself whenever it changes. */
  periodic: boolean;
  /** The name is a DNS host: it can be scored only when it has a DNSLink record, which the caller looks up. */
  needsDnslink?: string;
}

export type Recognised = { ok: true; options: Option[] } | { ok: false; problem: string };

export const keyOf = (t: Target): string => `${t.type}:${t.target}`;

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
/** Block explorers, and the chain each one shows. */
const EXPLORERS: Readonly<Record<string, number>> = {
  "etherscan.io": 1,
  "eth.blockscout.com": 1,
  "optimistic.etherscan.io": 10,
  "bscscan.com": 56,
  "gnosisscan.io": 100,
  "polygonscan.com": 137,
  "basescan.org": 8453,
  "arbiscan.io": 42161,
};
/** Gateways whose address holds the real one: `<label>.ipfs.<host>` and `<host>/ipfs/<cid>` are read from any host. */
const ENS_GATEWAY = /^(.+\.eth)\.(?:limo|link)$/;
const SUBDOMAIN_GATEWAY = /^([a-z0-9-]+)\.(ipfs|ipns)\.[a-z0-9-]+\.[a-z0-9.-]+$/;
const PATH_GATEWAY = /^\/(ipfs|ipns)\/([^/?#]+)/;
const CODE_HOSTS = /^(?:www\.)?(?:github\.com|gitlab\.com|codeberg\.org)$/;
const BUILTIN = /^(?:integration:)?(builtin:[a-z0-9][a-z0-9._-]{0,63})$/;

const no = (problem: string): Recognised => ({ ok: false, problem });

function siteOptions(target: string, title: string, periodic: boolean, needsDnslink?: string): Recognised {
  const dns = needsDnslink === undefined ? {} : { needsDnslink };
  return {
    ok: true,
    options: [
      {
        type: "website",
        target,
        title,
        explain: periodic ? "The website. Scored now, and again each time it publishes a new version." : "This one version of a website. Scored once: a fixed version never changes.",
        periodic,
        ...dns,
      },
      {
        type: "integration",
        target,
        title: `Integrations of ${title}`,
        explain: periodic
          ? "What this site adds to Orivon (wallets, nodes, tunnels, search...), each with its own score. Scored now, and again when it changes."
          : "What this version of the site adds to Orivon, each with its own score. Scored once.",
        periodic,
        ...dns,
      },
    ],
  };
}

function fromCid(raw: string): Recognised {
  const id = canonicalise(`cid:${raw}`, "website");
  if (!id.ok) return no("That IPFS address is not complete: the part after ipfs:// is not a valid CID.");
  return siteOptions(id.id, `ipfs://${id.id.slice(4)}`, false);
}

function fromIpns(raw: string): Recognised {
  const name = `ipns://${raw.toLowerCase()}`;
  if (isWatchedName(name)) return raw.startsWith("k51") ? siteOptions(name, name, true) : siteOptions(name, raw.toLowerCase(), true, raw.toLowerCase());
  try {
    // A key in another spelling (k2k4..., 12D3Koo..., bafz...) is the same key: gateways print several.
    const key = CID.parse(raw);
    return no(`Paste this IPNS name in its k51... spelling; this one is ${key.toString().slice(0, 12)}...`);
  } catch {
    return no("That IPNS address is not one the bot can read.");
  }
}

function fromContract(address: string, chain: number): Recognised {
  if (DEFAULT_NODES[chain] === undefined) return no(`That contract is on chain ${chain}. The bot reads contracts on Ethereum mainnet only.`);
<<<<<<< HEAD
  const id = caip10Of(chain, address.toLowerCase());
=======
  const id = contractIdOf(`caip10:eip155:${chain}:${address.toLowerCase()}`).id;
>>>>>>> 4c654374d791e191433d57997e1bd4d082b01c9a
  return {
    ok: true,
    options: [{ type: "operation", target: id, title: address.toLowerCase(), explain: "A smart contract. Scored now, and again when the code it runs changes.", periodic: true }],
  };
}

/** What `link` can be scored as, or why it cannot. */
export function recognise(link: string): Recognised {
  const text = link.trim().replace(/^<|>$/g, "");
  if (text === "") return no("Paste a link first.");
  if (text.length > 2048 || /\s/.test(text)) return no("Paste one link at a time, with no spaces.");
  const builtin = BUILTIN.exec(text);
  if (builtin) {
    return { ok: true, options: [{ type: "integration", target: builtin[1]!, title: builtin[1]!.slice(8), explain: "An integration that comes with Orivon. Scored now, from the source of Orivon's newest release.", periodic: false }] };
  }
  if (ADDRESS.test(text)) return fromContract(text, 1);
  const account = /^(?:caip10:)?eip155:(\d{1,10}):(0x[0-9a-fA-F]{40})$/.exec(text);
  if (account) return fromContract(account[2]!, Number(account[1]));
  if (/^(?:magnet:|ar:\/\/|bzz:\/\/)/i.test(text)) return no("The bot cannot download torrents, Arweave or Swarm content yet, so it cannot score this.");
  const ipfs = /^(?:ipfs:\/\/|cid:|\/ipfs\/)([^/?#]+)/i.exec(text);
  if (ipfs) return fromCid(ipfs[1]!);
  const ipns = /^(?:ipns:\/\/|\/ipns\/)([^/?#]+)/i.exec(text);
  if (ipns) return ipns[1]!.toLowerCase().endsWith(".eth") ? recognise(ipns[1]!) : fromIpns(ipns[1]!);

  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    return no("That is not a link the bot can read.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:" && url.protocol !== "ens:") return no(`The bot cannot score a ${url.protocol}// link.`);
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  const explorer = EXPLORERS[host.replace(/^www\./, "")];
  if (explorer !== undefined) {
    const address = /0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/.exec(url.pathname)?.[0];
    return address === undefined ? no("Paste the page of one contract: its address must be in the link.") : fromContract(address, explorer);
  }
  if (CODE_HOSTS.test(host)) return no("That is source code, not something Orivon opens. Paste the address of the site itself: a .eth name, an ipfs:// link or its domain.");
  const ens = ENS_GATEWAY.exec(host);
  if (ens) return recognise(ens[1]!);
  const sub = SUBDOMAIN_GATEWAY.exec(host);
  // `docs.ipfs.tech` is a domain like any other: only a CID before `.ipfs.` makes the rest a gateway.
  if (sub && (sub[2] === "ipns" || canonicalise(`cid:${sub[1]!}`, "website").ok)) {
    if (sub[2] === "ipfs") return fromCid(sub[1]!);
    // A subdomain gateway writes a DNSLink host with its dots as dashes, and a dash as two.
    return fromIpns(sub[1]!.startsWith("k51") ? sub[1]! : sub[1]!.replaceAll("--", "\0").replaceAll("-", ".").replaceAll("\0", "-"));
  }
  const inPath = PATH_GATEWAY.exec(url.pathname);
  if (inPath) return inPath[1] === "ipfs" ? fromCid(inPath[2]!) : recognise(`ipns://${inPath[2]!}`);
  if (!isWatchedName(host)) return no("That is not an address the bot can read: paste a .eth name, an ipfs:// link, a domain or a contract.");
  if (host.endsWith(".eth")) return siteOptions(host, host, true);
  return siteOptions(`ipns://${host}`, host, true, host);
}

const DECLARATION_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** Whether `target` is written as some entry of the view may be: what every request is held to, whatever it asks. */
export function isEntryForm({ type, target }: Target): boolean {
  if (type === "integration") {
    if (BUILTIN.test(target) && target.startsWith("builtin:")) return true;
    const hash = target.indexOf("#");
    const site = hash === -1 ? target : target.slice(0, hash);
    const isSite = isWatchedName(site) || (site.startsWith("cid:") && canonicalise(site, "website").ok);
    if (isSite && (hash === -1 || DECLARATION_ID.test(target.slice(hash + 1)))) return true;
  }
  if (type === "website" && isWatchedName(target)) return true;
  const id = canonicalise(target, type);
  return id.ok && id.id === target;
}

/** Whether `t` is spelled as `recognise` spells it: what the watch asks of a request before it acts on it. */
export function isTarget(t: Target): boolean {
  const again = recognise(t.target);
  return again.ok && again.options.some((o) => o.type === t.type && o.target === t.target);
}
