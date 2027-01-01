import type { AccountInfos, Account } from "./accounts.ts";
import { unknownAccount } from "./accounts.ts";
import type { Config } from "./config.ts";
import type { FollowList } from "./list.ts";
import { plainReason } from "./names.ts";
import type { NamesCache } from "./names.ts";
import type { Proposal } from "./review.ts";
import type { SiteState, State } from "./state.ts";
import { keyOf } from "./target.ts";
import { typesInfo } from "./types-info.ts";
import type { View, ViewAccount, ViewEntry, ViewEvent, ViewPart, ViewScore } from "./view.ts";
import { latestOf } from "../src/moved.ts";
import type { LoadedEvaluation } from "../src/source.ts";
import type { Part, SourceEvaluation, Subject } from "../src/types.ts";

// The panel's view, made from everything the watch knows. Pure: the same knowledge gives the same view.

export interface Known {
  config: Config;
  state: State;
  list: FollowList;
  names: NamesCache;
  evaluations: readonly LoadedEvaluation[];
  proposals: ReadonlyMap<string, Proposal>;
  accounts: readonly Account[];
  infos: AccountInfos;
  accountInUse: string | undefined;
  /** Keys still to verify, in order. */
  queue: readonly string[];
  /** Every key of what is being verified now: several names may serve one version. */
  current: readonly string[];
  /** The contracts `watch/contracts.json` lists. */
  contracts: readonly { id: string; slug?: string }[];
  events: readonly ViewEvent[];
  run: View["run"];
  providerName: string;
  cid?: string;
  publishedAt?: string;
}

const partOf = (p: Part): ViewPart => ({ name: p.name, level: p.trustlessity.level, privacy: p.trustlessity.privacy, ...(p.note === undefined ? {} : { note: p.note }) });

export function scoreOf(e: SourceEvaluation): ViewScore {
  return {
    level: e.trustlessity.level,
    privacy: e.trustlessity.privacy,
    evaluated: e.evaluated,
    name: e.name,
    ...(e.version === undefined ? {} : { version: e.version }),
    ...(e.summary === undefined ? {} : { summary: e.summary }),
    ...(e.operations === undefined ? {} : { operations: e.operations.map(partOf) }),
    ...(e.connections === undefined ? {} : { connections: e.connections.map(partOf) }),
    ...(e.evidence === undefined ? {} : { evidence: e.evidence }),
    ...(e.warnings === undefined ? {} : { warnings: e.warnings }),
    ...(e.security === undefined ? {} : { security: e.security }),
    ...(e.functions === undefined ? {} : { functions: e.functions.length }),
  };
}

/** Where a watched name opens in an ordinary browser. */
function openUrlOf(target: string): string | undefined {
  if (target.startsWith("cid:")) return `https://${target.slice(4)}.ipfs.dweb.link/`;
  if (target.startsWith("ipns://k51")) return `https://${target.slice(7)}.ipns.dweb.link/`;
  const host = target.replace(/^ipns:\/\//, "");
  if (!/^[a-z0-9.-]+$/.test(host)) return undefined;
  return host.endsWith(".eth") ? `https://${host}.limo/` : `https://${host}/`;
}

const websiteKind = (target: string): string => {
  if (/^(?:cid|sha256|arw|btmh|btih):/.test(target)) return "Fixed version";
  if (target.startsWith("ipns://k51")) return "IPNS name";
  return target.startsWith("ipns://") ? "Domain" : ".eth name";
};

const integrationKind = (target: string): string => {
  if (target.startsWith("builtin:std-")) return "Orivon standard";
  if (target.startsWith("builtin:")) return "Comes with Orivon";
  if (target.startsWith("sha256:")) return "One file";
  return "Offered by a site";
};

/** The owner's words for the watch's own failure text. */
export function plainFailure(text: string): string {
  const rules: [RegExp, string][] = [
    [/could not be reached to size|ipfs get|ran out of time|could not be fetched/i, "Its files could not be downloaded: too few computers on the IPFS network are sharing them."],
    [/too large \((.+?)\)/i, "It is too large to verify ($1)."],
    [/did not render/i, "Its newest version opens to a blank or broken page, so there is nothing to score."],
    [/judge ran out of time/i, "Reading it took longer than the time limit."],
  ];
  for (const [pattern, words] of rules) {
    const match = pattern.exec(text);
    if (match) return words.replace("$1", match[1] ?? "");
  }
  return text.length > 400 ? `${text.slice(0, 399)}…` : text;
}

type Draft = Omit<ViewEntry, "status"> & { status?: ViewEntry["status"] };

export function buildView(k: Known): View {
  const { config, state, list, names } = k;
  const repoUrl = `https://github.com/${config.githubRepo}`;
  const queue = new Map(k.queue.map((key, i) => [key, i + 1]));
  const current = new Set(k.current);
  const paused = new Set(list.paused);
  const added = new Map(list.added.map((a) => [keyOf(a), a]));
  const byType = (type: Subject): LoadedEvaluation[] => k.evaluations.filter((e) => e.subject === type);
  const fileUrl = (e: LoadedEvaluation): string => `${repoUrl}/blob/main/provider/scores/${e.subject}/${e.slug}.json`;
  const entries: ViewEntry[] = [];

  /** The status every type shares; `settled` is what it is when nothing is going on. */
  const put = (draft: Draft, last: SiteState | undefined, settled: ViewEntry["status"]): void => {
    const e: Draft = { ...draft };
    const addedAt = added.get(e.key)?.addedAt;
    if (addedAt !== undefined) e.addedAt = addedAt;
    if (last !== undefined && last.lastTry !== "") e.lastTry = last.lastTry;
    const proposal = last?.status === "held" && last.branch !== undefined ? k.proposals.get(last.branch) : undefined;
    const position = queue.get(e.key);
    if (current.has(e.key)) e.status = "judging";
    else if (position !== undefined) Object.assign(e, { status: "waiting", position });
    else if (paused.has(e.key)) e.status = "paused";
    else if (proposal !== undefined) {
      e.status = "review";
      e.review = { score: scoreOf(proposal.evaluation), reasons: proposal.reasons, url: `${repoUrl}/compare/main...${proposal.branch}` };
    } else if (e.status === undefined && last !== undefined && last.status !== "applied" && settled !== "scored") {
      e.status = "failed";
      e.attempts = last.attempts;
      e.gaveUp = last.status === "declined" || last.attempts >= config.maxAttempts;
      e.reason = last.status === "declined" ? "You discarded the score of this version. It is verified again when it changes." : plainFailure(last.lastError ?? "It could not be verified.");
    }
    entries.push({ ...e, status: e.status ?? settled });
  };

  // Websites: one entry for each name, then the versions no name serves.
  const websites = byType("website");
  const listing = new Map<string, LoadedEvaluation[]>();
  for (const item of websites) for (const name of item.evaluation.names ?? []) listing.set(name, [...(listing.get(name) ?? []), item]);
  const siteNames = new Set([...listing.keys(), ...list.added.filter((a) => a.type === "website" && !a.target.startsWith("cid:")).map((a) => a.target)]);
  const kept = list.added.map((a) => keyOf(a));
  for (const name of siteNames) {
    const items = listing.get(name) ?? [];
    const now = names.names[name];
    const covers = now?.now === undefined ? undefined : items.find((i) => i.evaluation.ids.includes(now.now!));
    const shown = covers ?? (items.length > 0 ? latestOf(items) : undefined);
    const url = openUrlOf(name);
    const ofBuild = (n: string): SiteState | undefined => (now?.now !== undefined && state.sites[n]?.cid === now.now ? state.sites[n] : undefined);
    // Another name of the same score may have brought this version to the owner first.
    const sameBuild = ofBuild(name) ?? (covers === undefined ? shown?.evaluation.names?.map(ofBuild).find((s) => s?.status === "held" || s?.status === "declined") : undefined);
    const draft: Draft = {
      key: `website:${name}`,
      type: "website",
      target: name,
      title: shown?.evaluation.name ?? name.replace(/^ipns:\/\//, ""),
      kind: websiteKind(name),
      periodic: !paused.has(`website:${name}`),
      ...(shown === undefined ? {} : { score: scoreOf(shown.evaluation), fileUrl: fileUrl(shown), scoredId: covers === undefined ? shown.evaluation.ids.at(-1)! : now!.now! }),
      ...(now?.now === undefined ? {} : { serving: now.now }),
      ...(url === undefined ? {} : { openUrl: url }),
    };
    if (now?.reason !== undefined) Object.assign(draft, { status: "unreachable", reason: plainReason(name, now.reason) });
    put(draft, sameBuild, covers !== undefined || (now === undefined && shown !== undefined) ? "scored" : "waiting");
  }
  for (const item of websites) {
    if ((item.evaluation.names?.length ?? 0) > 0) continue;
    const id = item.evaluation.ids.find((i) => i.startsWith("cid:")) ?? item.evaluation.ids[0]!;
    const url = id.startsWith("cid:") ? openUrlOf(id) : undefined;
    put(
      { key: `website:${id}`, type: "website", target: id, title: item.evaluation.name, kind: websiteKind(id), periodic: false, score: scoreOf(item.evaluation), fileUrl: fileUrl(item), scoredId: id, ...(url === undefined ? {} : { openUrl: url }) },
      state.sites[id],
      "unchecked",
    );
  }
  for (const a of list.added) {
    if (a.type !== "website" || !a.target.startsWith("cid:") || websites.some((w) => w.evaluation.ids.includes(a.target))) continue;
    put({ key: keyOf(a), type: "website", target: a.target, title: `ipfs://${a.target.slice(4, 20)}...`, kind: websiteKind(a.target), periodic: false, serving: a.target, openUrl: openUrlOf(a.target)! }, state.sites[a.target], "waiting");
  }

  // Integrations: every published one, then what was asked for and has no score yet.
  const integrations = byType("integration");
  const targetOfSlug = new Map(Object.entries(state.integrations).flatMap(([target, s]) => (s.slug === undefined ? [] : [[s.slug, target] as const])));
  const integrationTargets = new Set<string>();
  for (const item of integrations) {
    const builtin = item.evaluation.ids.find((i) => i.startsWith("integration:builtin:"));
    const target = targetOfSlug.get(item.slug) ?? builtin?.slice("integration:".length) ?? item.evaluation.ids.at(-1)!;
    integrationTargets.add(target);
    const site = target.includes("#") && !target.startsWith("integration:") ? target.slice(0, target.indexOf("#")) : undefined;
    const last = state.integrations[target];
    const followed = site !== undefined && added.has(`integration:${site}`);
    put(
      {
        key: `integration:${target}`,
        type: "integration",
        target,
        title: item.evaluation.name,
        kind: integrationKind(target),
        periodic: followed && !paused.has(`integration:${target}`) && !paused.has(`integration:${site}`),
        score: scoreOf(item.evaluation),
        fileUrl: fileUrl(item),
        scoredId: item.evaluation.ids.at(-1)!,
        ...(site === undefined || openUrlOf(site) === undefined ? {} : { openUrl: openUrlOf(site)! }),
      },
      last,
      followed ? (last !== undefined && last.status !== "applied" ? "waiting" : "scored") : "unchecked",
    );
  }
  for (const [target, s] of Object.entries(state.integrations)) {
    if (integrationTargets.has(target) || s.status === "applied") continue;
    integrationTargets.add(target);
    put({ key: `integration:${target}`, type: "integration", target, title: s.name ?? target, kind: integrationKind(target), periodic: target.includes("#") }, s, "waiting");
  }
  for (const a of list.added) {
    if (a.type !== "integration" || integrationTargets.has(a.target)) continue;
    const offer = state.offers[a.target];
    const url = openUrlOf(a.target);
    const now = a.target.startsWith("cid:") ? undefined : names.names[a.target];
    const title = a.target.startsWith("builtin:") ? a.target.slice(8) : `Integrations of ${a.target.replace(/^(?:ipns:\/\/|cid:)/, "")}`;
    const draft: Draft = { key: keyOf(a), type: "integration", target: a.target, title, kind: a.target.startsWith("builtin:") ? "Comes with Orivon" : "Site with integrations", periodic: !a.target.startsWith("builtin:") && !a.target.startsWith("cid:"), ...(url === undefined ? {} : { openUrl: url }) };
    if (offer?.problem !== undefined) Object.assign(draft, { status: "failed", reason: plainFailure(offer.problem), attempts: offer.attempts, gaveUp: offer.attempts >= config.maxAttempts });
    else if (now?.reason !== undefined) Object.assign(draft, { status: "unreachable", reason: plainReason(a.target, now.reason) });
    else if (offer !== undefined) draft.reason = `${offer.targets.length} found, each listed with its own score.`;
    put(draft, undefined, offer === undefined ? "waiting" : "scored");
  }

  // Contracts: the listed ones, the ones they rely on, and any other published.
  const operations = byType("operation");
  const contractTargets = new Set([...list.added.filter((a) => a.type === "operation").map((a) => a.target), ...k.contracts.map((c) => c.id), ...Object.keys(state.contracts)]);
  const shownSlugs = new Set<string>();
  const listed = new Set([...kept, ...k.contracts.map((c) => `operation:${c.id}`)]);
  for (const target of contractTargets) {
    const last = state.contracts[target];
    const slug = last?.slug ?? k.contracts.find((c) => c.id === target)?.slug;
    const item = operations.find((o) => o.slug === slug || o.evaluation.ids.includes(target));
    if (item !== undefined) shownSlugs.add(item.slug);
    const key = `operation:${target}`;
    const unread = names.names[target]?.reason;
    put(
      {
        ...(unread === undefined ? {} : { status: "unreachable" as const, reason: plainReason(target, unread) }),
        key,
        type: "operation",
        target,
        title: item?.evaluation.name ?? last?.name ?? target.slice(target.lastIndexOf(":") + 1),
        kind: listed.has(key) ? "Ethereum contract" : "Used by a scored contract",
        periodic: !paused.has(key),
        openUrl: `https://etherscan.io/address/${target.slice(target.lastIndexOf(":") + 1)}`,
        ...(item === undefined ? {} : { score: scoreOf(item.evaluation), fileUrl: fileUrl(item), scoredId: item.evaluation.ids[0]! }),
      },
      last === undefined ? undefined : { ...last, cid: last.identifier },
      item !== undefined && last?.status !== "failed" ? "scored" : "waiting",
    );
  }
  for (const item of operations) {
    if (shownSlugs.has(item.slug)) continue;
    const id = item.evaluation.ids[0]!;
    put({ key: `operation:${id}`, type: "operation", target: id, title: item.evaluation.name, kind: "Ethereum contract", periodic: false, score: scoreOf(item.evaluation), fileUrl: fileUrl(item), scoredId: id }, undefined, "unchecked");
  }

  // A type scored only inside others, and any the code learns later.
  for (const item of k.evaluations) {
    if (item.subject === "website" || item.subject === "integration" || item.subject === "operation") continue;
    const id = item.evaluation.ids[0]!;
    put({ key: `${item.subject}:${id}`, type: item.subject, target: id, title: item.evaluation.name, kind: "Published", periodic: false, score: scoreOf(item.evaluation), fileUrl: fileUrl(item), scoredId: id }, undefined, "unchecked");
  }

  entries.sort((a, b) => a.title.localeCompare(b.title, "en") || a.key.localeCompare(b.key, "en"));
  const accounts: ViewAccount[] = k.accounts.map((a) => {
    const info = k.infos[a.slug] ?? unknownAccount();
    return {
      slug: a.slug,
      label: a.label,
      state: info.state,
      inUse: k.accountInUse === a.slug,
      windows: info.windows,
      judged: info.judged,
      ...(info.resetsAt === undefined ? {} : { resetsAt: info.resetsAt }),
      ...(info.checkedAt === undefined ? {} : { checkedAt: info.checkedAt }),
      ...(info.lastUsedAt === undefined ? {} : { lastUsedAt: info.lastUsedAt }),
      ...(info.message === undefined ? {} : { message: info.message }),
    };
  });
  return {
    version: 1,
    generatedAt: new Date().toISOString(),
    run: k.run,
    accounts,
    entries,
    events: [...k.events],
    types: typesInfo(k.evaluations),
    provider: {
      name: k.providerName,
      address: config.providerAddress,
      pendingPublish: state.pendingPublish === true,
      repoUrl,
      ...(k.cid === undefined ? {} : { cid: k.cid }),
      ...(k.publishedAt === undefined ? {} : { publishedAt: k.publishedAt }),
    },
    maxAttempts: config.maxAttempts,
  };
}

/** When the timer starts the next full check: every `hours` hours, `minute` past, UTC. */
export function nextSweep(now: Date, hours: number, minute: number): string {
  const at = new Date(now);
  at.setUTCSeconds(0, 0);
  at.setUTCMinutes(minute);
  at.setUTCHours(Math.floor(now.getUTCHours() / hours) * hours);
  while (at.getTime() <= now.getTime()) at.setUTCHours(at.getUTCHours() + hours);
  return at.toISOString();
}
