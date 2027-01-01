import type { AccountState, UsageWindow } from "./accounts.ts";
import type { Action } from "./list.ts";
import type { Subject } from "../src/types.ts";

// What the panel shows. The watch writes it to VIEW_DIR/view.json after every step; the panel only reads it. Nothing here is a
// secret: no token, and no text of a site longer than the judge's own words.

/**
 * - `judging`: being verified now;
 * - `waiting`: to verify: new, changed, or asked for again;
 * - `scored`: the version it serves now has a published score;
 * - `review`: judged, and waits for the owner to approve or discard it;
 * - `failed`: could not be verified (`reason`); `attempts` of `maxAttempts` used;
 * - `unreachable`: what it serves now could not be read (`reason`); its last score stays published;
 * - `paused`: the owner stopped scoring it by itself;
 * - `unchecked`: has a published score, and the watch does not ask it again by itself (a fixed version, a built-in integration).
 */
export const STATUSES = ["judging", "waiting", "scored", "review", "failed", "unreachable", "paused", "unchecked"] as const;
export type EntryStatus = (typeof STATUSES)[number];

/** The steps of one verification, in order. */
export const STEPS = ["download", "open", "judge", "save"] as const;
export type Step = (typeof STEPS)[number];

export interface ViewPart {
  name: string;
  level: number;
  privacy: boolean;
  note?: string;
}

/** A judgement: the published one, or the proposed one of an entry in `review`. */
export interface ViewScore {
  level: number;
  privacy: boolean;
  /** `YYYY-MM-DD`. */
  evaluated: string;
  name: string;
  version?: string;
  summary?: string;
  operations?: ViewPart[];
  connections?: ViewPart[];
  evidence?: string[];
  warnings?: { kind: string; note?: string }[];
  security?: { level: number; note?: string };
  /** How many calls of a contract are explained. */
  functions?: number;
}

export interface ViewEntry {
  /** `<type>:<target>`, unique. */
  key: string;
  type: Subject;
  target: string;
  /** What a person calls it: the evaluation's name, or the target when it has none yet. */
  title: string;
  /** A finer kind inside the type, for a filter: `Built into Orivon`, `ENS name`, `Ethereum contract`... */
  kind: string;
  status: EntryStatus;
  /** Whether the watch scores it again by itself when it changes. */
  periodic: boolean;
  /** The published score; absent when it has none yet. */
  score?: ViewScore;
  /** Why it is `failed`, `unreachable` or in `review`, in words for the owner. */
  reason?: string;
  attempts?: number;
  /** No more tries will be made until it changes or the owner asks. */
  gaveUp?: boolean;
  lastTry?: string;
  addedAt?: string;
  /** Its place among those to verify, from 1. */
  position?: number;
  /** The identifier of what it serves now, and of what the score covers. */
  serving?: string;
  scoredId?: string;
  /** Opens it in an ordinary browser. */
  openUrl?: string;
  /** The evaluation file on GitHub. */
  fileUrl?: string;
  /** The judgement that waits for the owner. */
  review?: { score: ViewScore; reasons: string[]; url: string };
}

export interface ViewAccount {
  slug: string;
  label: string;
  state: AccountState;
  /** The account the judge is using right now. */
  inUse: boolean;
  windows: Record<string, UsageWindow>;
  resetsAt?: string;
  checkedAt?: string;
  lastUsedAt?: string;
  judged: number;
  message?: string;
}

/** One line of what happened. */
export interface ViewEvent {
  at: string;
  kind: "scored" | "review" | "failed" | "added" | "removed" | "paused" | "resumed" | "approved" | "discarded" | "published" | "stopped";
  /** The entry it is about, when it is about one. */
  key?: string;
  title?: string;
  type?: Subject;
  /** In words for the owner: it goes on from `title` when there is one (`was scored again.`), and stands alone when there is none. */
  text: string;
  levelBefore?: number;
  levelAfter?: number;
  url?: string;
  account?: string;
}

/** One type of the standard, described for a person. Every subject the code knows is here, so a new one appears by itself. */
export interface ViewType {
  type: Subject;
  label: string;
  plural: string;
  description: string;
  /** `link`: the owner can paste one. `inside`: it is scored only as a part of another type, as `description` says. */
  adding: "link" | "inside";
  examples: string[];
  levels: { level: number; meaning: string }[];
  privacy: string;
  /** The identifier types a score of this type may be filed under. */
  identifiers: string[];
  /** Published evaluations of this type, and the parts of this type judged inside websites. */
  published: number;
  inside: number;
}

export interface View {
  version: 1;
  generatedAt: string;
  run: {
    active: boolean;
    startedAt?: string;
    /** What is being verified now. */
    current?: { key: string; title: string; type: Subject; step: Step; since: string; account?: string };
    /** In words: `Asking 295 names what they serve`. */
    doing?: string;
    lastFinishedAt?: string;
    lastSweepAt?: string;
    nextSweepAt?: string;
    /** Why the last run could not verify anything more: every account is at its limit, for instance. */
    stopped?: string;
  };
  accounts: ViewAccount[];
  entries: ViewEntry[];
  /** Newest first, at most 400. */
  events: ViewEvent[];
  types: ViewType[];
  provider: { name: string; address: string; cid?: string; publishedAt?: string; pendingPublish: boolean; repoUrl: string };
  maxAttempts: number;
}

/** What the panel's `/api/view` answers: the view, and the requests the watch has not taken yet. */
export interface PanelView extends View {
  pending: { id: string; at: string; action: Action; key?: string; title?: string; deleteScore?: boolean }[];
}
