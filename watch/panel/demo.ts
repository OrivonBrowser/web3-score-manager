import path from "node:path";
import { pathToFileURL } from "node:url";
import { writeFileAtomic } from "../fsutil.ts";
import type { EntryStatus, View, ViewEntry, ViewEvent, ViewScore, ViewType } from "../view.ts";
import type { Subject } from "../../src/types.ts";

// A made-up view with every status and type, so the panel can be run and looked at with no watch.

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const cid = (n: number): string => `bafybeig${(n * 2654435761 >>> 0).toString(36).padStart(8, "a").replace(/[01]/g, "q")}${"kx3qzv7mwyn2rtc4".repeat(3)}`.slice(0, 59);
const address = (n: number): string => `0x${(n * 2654435761 >>> 0).toString(16).padStart(8, "0").repeat(5)}`;

const scaleOf = (meanings: string[]): ViewType["levels"] => meanings.map((meaning, i) => ({ level: i + 1, meaning }));

const TYPES: ViewType[] = [
  {
    type: "website",
    label: "Website",
    plural: "Websites",
    description: "A site opened in Orivon. Its level says how much of it still depends on servers that somebody runs.",
    adding: "link",
    examples: ["vitalik.eth", "ipns://docs.example.org", "One fixed build on IPFS"],
    levels: scaleOf([
      "Web2: it needs servers of its owner to work at all.",
      "Web2.5: served from the decentralised web, but it leans on central services to do its job.",
      "Web2.5: mostly independent; a central service can still break or watch an important part.",
      "Web3: it works with no server that its owner or anybody else controls.",
    ]),
    privacy: "The privacy mark: the site tells nobody what you do in it.",
    identifiers: ["cid", "ens", "ipns"],
    published: 212,
    inside: 0,
  },
  {
    type: "integration",
    label: "Integration",
    plural: "Integrations",
    description: "Something a site adds to Orivon itself: a wallet, a node, a tunnel, a search engine.",
    adding: "link",
    examples: ["The integrations a .eth site offers", "An integration built into Orivon"],
    levels: scaleOf(["Web2: it relies on one company's servers.", "Web2.5: several servers, all chosen by someone else.", "Web2.5: you may choose or replace what it talks to.", "Web3: it checks everything it receives itself."]),
    privacy: "The privacy mark: it reveals nothing about you to the services it uses.",
    identifiers: ["cid", "builtin"],
    published: 64,
    inside: 0,
  },
  {
    type: "operation",
    label: "Contract",
    plural: "Contracts",
    description: "A smart contract, with each of its calls explained and rated.",
    adding: "link",
    examples: ["A token", "A name registry"],
    levels: scaleOf(["Somebody can take what you put in.", "Somebody can change how it behaves.", "Changes are delayed and announced.", "Only rules nobody can change, with outside data.", "Only rules nobody can change."]),
    privacy: "Contracts carry no privacy mark.",
    identifiers: ["caip10"],
    published: 18,
    inside: 431,
  },
  {
    type: "connection",
    label: "Connection",
    plural: "Connections",
    description: "A server or network a website talks to. It is rated inside the website that uses it.",
    adding: "inside",
    examples: ["An RPC endpoint", "A gateway"],
    levels: scaleOf(["Trusted blindly.", "Checked in part.", "Checked in full."]),
    privacy: "The privacy mark: it learns nothing about who asks.",
    identifiers: ["origin"],
    published: 0,
    inside: 188,
  },
];

const NAMES = ["reality", "zknox", "zlaser", "esteroids", "app.ens", "uniswap", "curve", "liquity", "vitalik", "tornado", "snapshot", "safe", "aave", "sushi", "balancer", "yearn", "gnosis", "kleros", "radicle", "nounsdao"];
const STATUS_CYCLE: EntryStatus[] = ["scored", "scored", "scored", "unchecked", "scored", "waiting", "scored", "scored", "failed", "scored", "paused", "scored", "unreachable", "scored"];

export function demoView(now = Date.now()): View {
  const ago = (ms: number): string => new Date(now - ms).toISOString();
  const day = (ms: number): string => ago(ms).slice(0, 10);

  const scoreFor = (type: Subject, title: string, i: number): ViewScore => {
    const top = type === "operation" ? 5 : 4;
    const level = 1 + (i % top);
    return {
      level,
      privacy: level === top && type !== "operation",
      evaluated: day((1 + (i % 40)) * DAY),
      name: title,
      version: `1.${i % 9}.${i % 4}`,
      summary: "Loads its code from its own files. Reads the chain through a public endpoint that it does not check, so the endpoint could show a false balance.",
      operations: [
        { name: "Swap tokens", level: 4, privacy: false, note: "Signed by you and settled by a contract nobody can change." },
        { name: "Price list", level: 2, privacy: false, note: "Read from a server of the team." },
      ],
      connections: [
        { name: "Public RPC endpoint", level: 1, privacy: false, note: "Answers are shown as they arrive." },
        { name: "IPFS gateway", level: 3, privacy: true },
      ],
      evidence: ["https://example.org/audit/report-of-the-front-end.pdf", `ipfs://${cid(i)}/assets/index-9f2c1a.js`, "javascript:alert(1)"],
    };
  };

  const entries: ViewEntry[] = [];
  const add = (type: Subject, target: string, title: string, kind: string, status: EntryStatus, i: number, more: Partial<ViewEntry> = {}): ViewEntry => {
    const scored = !["waiting", "judging"].includes(status) && !(status === "failed" && i % 2 === 0);
    const entry: ViewEntry = {
      key: `${type}:${target}`,
      type,
      target,
      title,
      kind,
      status,
      periodic: status !== "unchecked",
      lastTry: ago((i % 50) * HOUR + HOUR),
      addedAt: ago((i % 90) * DAY),
      serving: target.startsWith("caip10") ? undefined : cid(i),
      openUrl: target.endsWith(".eth") ? `https://${target}.limo/` : undefined,
      ...(scored ? { score: scoreFor(type, title, i), scoredId: `cid:${cid(i)}`, fileUrl: "https://github.com/OrivonBrowser/web3-score-manager" } : {}),
      ...more,
    };
    entries.push(entry);
    return entry;
  };

  add("website", "reality.eth", "Reality.eth", "ENS name", "judging", 3);
  add("website", "esteroids.eth", "Esteroids", "ENS name", "review", 5, {
    reason: "The new version rises in level.",
    review: {
      score: { ...scoreFor("website", "Esteroids", 7), level: 3, summary: "The game no longer asks its team's server for the leaderboard: it reads it from the chain." },
      reasons: ["The level rises from 2 to 3.", "It adds the name play.esteroids.eth."],
      url: "https://github.com/OrivonBrowser/web3-score-manager/pull/12",
    },
  });
  add("operation", `caip10:eip155:1:${address(9)}`, "Dai Stablecoin", "Ethereum contract", "review", 9, {
    reason: "The first verdict on a contract always waits for you.",
    review: { score: { ...scoreFor("operation", "Dai Stablecoin", 4), level: 2, functions: 14 }, reasons: ["First verdict on this contract."], url: "https://github.com/OrivonBrowser/web3-score-manager/pull/13" },
  });
  add("website", "a-very-long-name-that-somebody-registered-to-see-what-breaks-in-narrow-layouts.eth", "A very long name that somebody registered to see what happens in a narrow layout when nothing can wrap", "ENS name", "scored", 11);
  add("website", "ipns://hostile.example.org", '<img src=x onerror="alert(1)"> Totally normal site', "DNS name", "failed", 13, {
    reason: "It did not render: the page stayed blank for 20 seconds.",
    attempts: 3,
    gaveUp: true,
    openUrl: "javascript:alert(1)",
  });
  add("website", "zknox.eth", "ZKNOX", "ENS name", "waiting", 14, { position: 1 });
  add("integration", "zlaser.eth", "zLaser integrations", "ENS name", "waiting", 15, { position: 2 });
  add("integration", "builtin:gnosis", "Gnosis light client", "Built into Orivon", "unchecked", 16, { periodic: false });

  for (let i = 0; i < 320; i++) {
    const status = STATUS_CYCLE[i % STATUS_CYCLE.length]!;
    const base = NAMES[i % NAMES.length]!;
    const name = entries.some((e) => e.target === `${base}.eth`) || i >= NAMES.length ? `${base}-${i}` : base;
    const more: Partial<ViewEntry> =
      status === "failed"
        ? { reason: "The build is larger than the bot accepts.", attempts: 2 }
        : status === "unreachable"
          ? { reason: "No gateway answered for this name." }
          : status === "waiting"
            ? { position: 3 + Math.floor(i / STATUS_CYCLE.length) }
            : {};
    if (i % 9 === 4) add("integration", `${name}.eth`, `${name} wallet`, "ENS name", status, i + 20, more);
    else if (i % 11 === 6) add("operation", `caip10:eip155:1:${address(i + 20)}`, `${name} vault`, "Ethereum contract", status, i + 20, more);
    else if (i % 13 === 2) add("website", `cid:${cid(i)}`, `ipfs://${cid(i).slice(0, 16)}`, "Fixed build", status, i + 20, { ...more, periodic: false });
    else add("website", `${name}.eth`, `${name}.eth`, "ENS name", status, i + 20, more);
  }

  const events: ViewEvent[] = [];
  const kinds: ViewEvent["kind"][] = ["scored", "scored", "review", "failed", "added", "published", "approved", "paused", "resumed", "removed", "discarded", "stopped"];
  const text: Record<ViewEvent["kind"], string> = {
    scored: "was scored again after a new version.",
    review: "waits for you: the level rises.",
    failed: "could not be verified: it did not render.",
    added: "was added to the list.",
    removed: "was removed.",
    paused: "is no longer scored by itself.",
    resumed: "is scored by itself again.",
    approved: "was approved and published.",
    discarded: "had its new score discarded.",
    published: "Attila was published with the new scores.",
    stopped: "Every Claude account reached its limit.",
  };
  for (let i = 0; i < 90; i++) {
    const kind = kinds[i % kinds.length]!;
    const entry = entries[(i * 7) % entries.length]!;
    const global = kind === "published" || kind === "stopped";
    events.push({
      at: ago(i * 1.9 * HOUR + 4 * 60_000),
      kind,
      text: text[kind],
      ...(global ? {} : { key: entry.key, title: entry.title, type: entry.type }),
      ...(kind === "scored" ? { levelBefore: 2, levelAfter: i % 2 ? 2 : 3, url: "https://github.com/OrivonBrowser/web3-score-manager/commit/abc" } : {}),
    });
  }

  const win = (used: number, ms: number) => ({ used, resetsAt: new Date(now + ms).toISOString() });
  return {
    version: 1,
    generatedAt: ago(40_000),
    run: {
      active: true,
      startedAt: ago(20 * 60_000),
      current: { key: "website:reality.eth", title: "Reality.eth", type: "website", step: "judge", since: ago(4 * 60_000), account: "davide@example.org" },
      lastSweepAt: ago(HOUR),
      nextSweepAt: new Date(now + 2 * HOUR).toISOString(),
    },
    accounts: [
      { slug: "davide", label: "davide@example.org", state: "ready", inUse: true, windows: { five_hour: win(0.62, 2 * HOUR), seven_day: win(0.34, 4 * DAY) }, judged: 148 },
      { slug: "second", label: "second-account-with-a-long-address@somewhere.example.org", state: "limit", inUse: false, windows: { five_hour: win(1, 3 * HOUR), seven_day: win(0.93, 2 * DAY) }, resetsAt: new Date(now + 3 * HOUR).toISOString(), judged: 61, message: "You've hit your 5-hour limit." },
      { slug: "spare", label: "spare", state: "sign-in", inUse: false, windows: {}, judged: 3, message: "OAuth token has expired." },
    ],
    entries,
    events,
    types: TYPES,
    provider: { name: "Orivon Attila", address: "web3-score.orivon.eth", cid: cid(1), publishedAt: ago(5 * HOUR), pendingPublish: true, repoUrl: "https://github.com/OrivonBrowser/web3-score-manager" },
    maxAttempts: 3,
  };
}

export function writeDemo(viewDir: string, view: View = demoView()): void {
  writeFileAtomic(path.join(viewDir, "view.json"), `${JSON.stringify(view)}\n`);
}

const script = process.argv[1];
if (script !== undefined && import.meta.url === pathToFileURL(script).href) {
  const dir = process.argv[2];
  if (dir === undefined) {
    console.error("usage: node watch/panel/demo.ts <VIEW_DIR>");
    process.exitCode = 1;
  } else writeDemo(dir);
}
