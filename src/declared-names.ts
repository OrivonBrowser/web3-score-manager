import { domainToUnicode } from "node:url";
import type { Resolve } from "./moved.ts";
import { reservedWordsIn } from "./reserved-words.ts";
import { MAX_NAMES, isWatchedName } from "./validate.ts";

// The names a judged build declares in its `.well-known/orivon.json`: `domain`, the site's home, and `otherDomains`, up to 15 more ENS
// names or DNS hosts, in URL host spelling, that serve the same content. The manifest is written by the site, so a declaration is only
// a hint of where to look: a name is listed when Attila resolves it and it serves the judged build, never because the manifest says so.
// Pure but for the resolver it is given.

/** The most entries Orivon's manifest reader accepts in `otherDomains`. */
export const MAX_OTHER_DOMAINS = 15;

const IPNS_SCHEME = "ipns://";
const RESOLVE_PARALLEL = 4;

/** The reason for a skipped name is read by a person and may carry text a name server sent: printable ASCII, cut short. */
const short = (text: string, max = 120): string => {
  const flat = text.replace(/[^\x20-\x7e]+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

/** What a manifest declares, as far as it could be read. */
export interface Declared {
  /** `domain` first, then `otherDomains`: each a plain host that `isWatchedName` accepts, once. */
  hosts: string[];
  /** Entries that are not a name Attila can watch (not a string, not host spelling, an IP address, `localhost`, `.orivon`). */
  invalid: number;
  /** Why part of the manifest was left unread. */
  notes: string[];
}

/** A host as a manifest spells it. An `ipns://` entry is no host, so Orivon's reader would refuse the manifest; it is not read here either. */
const isHost = (entry: string): boolean => isWatchedName(entry) && !entry.startsWith(IPNS_SCHEME);

/**
 * `domain` and `otherDomains` of an already parsed manifest, and nothing else. Hostile data: a list that is not a list, or longer
 * than Orivon allows, is left unread (it would cost a lookup an entry), and each entry passes `isWatchedName` or is counted out.
 * Orivon's other rules (`otherDomains` only beside `domain`, no repeats) are not needed for safety, since each name is resolved.
 */
export function parseDeclared(manifest: unknown): Declared {
  const declared: Declared = { hosts: [], invalid: 0, notes: [] };
  if (typeof manifest !== "object" || manifest === null || Array.isArray(manifest)) {
    declared.notes.push("the manifest is not a JSON object");
    return declared;
  }
  const fields = manifest as Record<string, unknown>;
  const take = (entry: unknown): void => {
    if (typeof entry !== "string" || !isHost(entry)) declared.invalid++;
    else if (!declared.hosts.includes(entry)) declared.hosts.push(entry);
  };
  if (Object.hasOwn(fields, "domain")) take(fields.domain);
  if (Object.hasOwn(fields, "otherDomains")) {
    const list = fields.otherDomains;
    if (!Array.isArray(list)) declared.notes.push("otherDomains is not a list, so none was read");
    else if (list.length > MAX_OTHER_DOMAINS) declared.notes.push(`otherDomains lists ${list.length} entries, more than the ${MAX_OTHER_DOMAINS} Orivon accepts, so none was read`);
    else for (const entry of list) take(entry);
  }
  return declared;
}

/** How an evaluation lists a declared host: an ENS name as it is, a DNS host as `ipns://<host>` (provider/README.md, How to check a site). */
export const nameOf = (host: string): string => (host.endsWith(".eth") ? host : `${IPNS_SCHEME}${host}`);

/** Whether `listed` already holds the host in either form. */
const isListed = (listed: readonly string[], host: string): boolean => listed.includes(host) || listed.includes(`${IPNS_SCHEME}${host}`);

/**
 * The words Orivon draws itself (`Web3`, `Warning`, ...) that a name reads as, by the rule a mark's label is held to
 * (reserved-words.ts): as it is written, and as a person is shown it, with an IDNA label decoded.
 */
export function lookalikeWords(name: string): string[] {
  const host = name.startsWith(IPNS_SCHEME) ? name.slice(IPNS_SCHEME.length) : name;
  return [...new Set([host, domainToUnicode(host)].flatMap((text) => reservedWordsIn(text)))];
}

export interface NameNote {
  name: string;
  reason: string;
}

/** What the declaration comes to for one evaluation. */
export interface DeclaredPlan {
  /** The names the evaluation lists once `added` are put in: its own, then the new ones. */
  names: string[];
  /** Names that resolve to the judged build and fit under the limit. */
  added: string[];
  /** The part of `added` that reads as a reserved word: never added by the watch itself, so the judgement waits for the owner. */
  held: NameNote[];
  skipped: NameNote[];
  invalid: number;
  notes: string[];
}

/** `work` over `items`, `size` at a time, the answers in the order of the items. */
export async function inPool<T, R>(items: readonly T[], size: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const at = next++;
      out[at] = await work(items[at]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, worker));
  return out;
}

/**
 * Which of the declared names an evaluation that lists `listed` takes for the build `build` (a canonical `cid:` identifier).
 * A name the evaluation lists is left as it is. Every other one is resolved with `resolve`, the resolver of the watch's own
 * `moved` check, and is added only when it serves `build`; one that serves another build, or cannot be resolved, is skipped
 * with the reason. The names that resolve go in as far as `max` allows, in declared order, and the rest are skipped.
 */
export async function planDeclaredNames(listed: readonly string[], declared: Declared, build: string, resolve: Resolve, max = MAX_NAMES): Promise<DeclaredPlan> {
  const unlisted = declared.hosts.filter((host) => !isListed(listed, host)).map(nameOf);
  const answers = await inPool(unlisted, RESOLVE_PARALLEL, async (name): Promise<string | undefined> => {
    try {
      const now = await resolve(name);
      return now === build ? undefined : `serves another build (${now.replace(/^cid:/, "").slice(0, 12)}…)`;
    } catch (e) {
      return `could not be resolved: ${short(e instanceof Error ? e.message : String(e))}`;
    }
  });
  const plan: DeclaredPlan = { names: [...listed], added: [], held: [], skipped: [], invalid: declared.invalid, notes: [...declared.notes] };
  unlisted.forEach((name, at) => {
    const refusal = answers[at];
    if (refusal !== undefined) return void plan.skipped.push({ name, reason: refusal });
    if (plan.names.length >= max) return void plan.skipped.push({ name, reason: `the evaluation already lists ${max} names` });
    plan.names.push(name);
    plan.added.push(name);
    const words = lookalikeWords(name);
    if (words.length > 0) plan.held.push({ name, reason: `reads as the reserved word${words.length === 1 ? "" : "s"} ${words.join(", ")}` });
  });
  return plan;
}

/** The plan in words, one line each, for the owner: the message, the commit and the command. Empty when there is nothing to say. */
export function describePlan(plan: DeclaredPlan): string[] {
  const held = new Map(plan.held.map((note) => [note.name, note.reason]));
  return [
    ...plan.added.map((name) => (held.has(name) ? `added ${name}, held for you: it ${held.get(name)}` : `added ${name}`)),
    ...plan.skipped.map(({ name, reason }) => `skipped ${name}: ${reason}`),
    ...(plan.invalid > 0 ? [`${plan.invalid} declared ${plan.invalid === 1 ? "entry is" : "entries are"} not a name Attila can watch`] : []),
    ...plan.notes,
  ];
}

/** Why the judgement waits for the owner, one reason for each added name that reads as a reserved word. */
export const holdReasons = (plan: DeclaredPlan): string[] => plan.held.map(({ name, reason }) => `the build declares ${name}, which ${reason}`);
