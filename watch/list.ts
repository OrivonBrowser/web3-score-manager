import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { readRegularFile, writeFileAtomic } from "./fsutil.ts";
import { isEntryForm, isTarget, keyOf } from "./target.ts";
import type { Target } from "./target.ts";
import { SUBJECTS } from "../src/types.ts";
import type { Subject } from "../src/types.ts";

// What the owner asked of the watch beyond the provider's own evaluations: what to score that has no evaluation yet, and what to
// leave alone. The panel never writes it. It drops one request file for each press of a button, and the watch, which alone holds
// the tokens, checks each one and acts on it.

export interface Added extends Target {
  addedAt: string;
  /** The link as it was pasted. */
  pasted?: string;
}

export interface FollowList {
  added: Added[];
  /** Keys (`<type>:<target>`) the watch no longer scores by itself. Their published scores stay. */
  paused: string[];
}

export const emptyList = (): FollowList => ({ added: [], paused: [] });

const listFile = (stateDir: string): string => path.join(stateDir, "list.json");

/** Reads the list; a missing file is an empty list, and a damaged one is an error: forgetting what the owner paused would score it again. */
export function loadList(stateDir: string): FollowList {
  let text: string;
  try {
    text = readFileSync(listFile(stateDir), "utf8");
  } catch {
    return emptyList();
  }
  const raw = JSON.parse(text) as Partial<FollowList>;
  return {
    added: (raw.added ?? []).filter((a) => SUBJECTS.includes(a.type) && typeof a.target === "string"),
    paused: (raw.paused ?? []).filter((k) => typeof k === "string"),
  };
}

export function saveList(stateDir: string, list: FollowList): void {
  writeFileAtomic(listFile(stateDir), `${JSON.stringify(list, null, 2)}\n`);
}

/**
 * What a button of the panel asks for.
 * - `add`: score `type` and `target`, and keep scoring it when it can change;
 * - `check`: judge it now, even when nothing changed or its tries are used up;
 * - `pause`, `resume`: stop and restart scoring it by itself;
 * - `remove`: forget it, and with `deleteScore` take its published score back;
 * - `approve`, `discard`: what to do with a judgement that waits for the owner;
 * - `sweep`: ask every name now.
 */
export const ACTIONS = ["add", "check", "pause", "resume", "remove", "approve", "discard", "sweep"] as const;
export type Action = (typeof ACTIONS)[number];

export interface Request {
  id: string;
  at: string;
  action: Action;
  /** Every action but `sweep`. */
  type?: Subject;
  target?: string;
  /** With `add`. */
  pasted?: string;
  /** With `remove`. */
  deleteScore?: boolean;
}

const MAX_REQUEST_BYTES = 8 * 1024;
/** How many files one pass reads: the rest wait for the next, so a flood never fills the watch's memory. */
const MAX_FILES_PER_PASS = 200;
const REQUEST_FILE = /^[0-9]{13}-[0-9a-f-]{36}\.json$/;

/** A request as the panel sent it, or why it is none. The watch calls it on every file: the panel is not trusted to have done so. */
export function parseRequest(value: unknown): { request: Request } | { problem: string } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return { problem: "not an object" };
  const v = value as Record<string, unknown>;
  if (typeof v.id !== "string" || !/^[0-9a-f-]{36}$/.test(v.id) || typeof v.at !== "string" || Number.isNaN(Date.parse(v.at))) return { problem: "no id or time" };
  if (!ACTIONS.includes(v.action as Action)) return { problem: "unknown action" };
  const request: Request = { id: v.id, at: v.at, action: v.action as Action };
  if (request.action === "sweep") return { request };
  if (!SUBJECTS.includes(v.type as Subject) || typeof v.target !== "string" || v.target === "" || v.target.length > 400) return { problem: "no target" };
  request.type = v.type as Subject;
  request.target = v.target;
  if (!isEntryForm({ type: request.type, target: request.target })) return { problem: "not a target" };
  if (request.action === "add" && !isTarget({ type: request.type, target: request.target })) return { problem: "not something the watch can score" };
  if (typeof v.pasted === "string") request.pasted = v.pasted.slice(0, 2048);
  if (v.deleteScore === true) request.deleteScore = true;
  return { request };
}

/** Leaves one request for the watch: written beside, then renamed, so the watch never reads half of one. */
export function dropRequest(dir: string, asked: Omit<Request, "id" | "at">): Request {
  const request: Request = { id: randomUUID(), at: new Date().toISOString(), ...asked };
  const name = `${Date.parse(request.at)}-${request.id}.json`;
  mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${name}.tmp`);
  writeFileSync(tmp, `${JSON.stringify(request)}\n`, { mode: 0o640 });
  renameSync(tmp, path.join(dir, name));
  return request;
}

/** The requests still waiting, oldest first; the files stay. A file that is no request is listed in `bad`. */
export function readRequests(dir: string): { waiting: { file: string; request: Request }[]; bad: { file: string; problem: string }[] } {
  let names: string[] = [];
  try {
    names = readdirSync(dir).filter((n) => !n.startsWith(".")).sort().slice(0, MAX_FILES_PER_PASS);
  } catch {
    // no folder: no panel is installed
  }
  const waiting: { file: string; request: Request }[] = [];
  const bad: { file: string; problem: string }[] = [];
  for (const name of names) {
    const file = path.join(dir, name);
    const bytes = REQUEST_FILE.test(name) ? readRegularFile(file, MAX_REQUEST_BYTES) : null;
    let value: unknown;
    try {
      value = bytes === null ? undefined : JSON.parse(bytes.toString("utf8"));
    } catch {
      value = undefined;
    }
    const parsed = parseRequest(value);
    if ("request" in parsed) waiting.push({ file, request: parsed.request });
    else bad.push({ file, problem: parsed.problem });
  }
  return { waiting, bad };
}

/** Takes a request off the folder, done or refused: one left behind would start the watch again and again. */
export function dropFile(file: string): boolean {
  try {
    rmSync(file, { force: true, recursive: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * The list after `add`, `pause`, `resume` or `remove`; any other action leaves it as it is. `supplied` says that something else still
 * brings the target (the followed site that offers it, `watch/contracts.json`): removed with its score, it then stays paused, or the
 * watch would take it for new and score it again.
 */
export function applyToList(list: FollowList, request: Request, supplied = false): FollowList {
  if (request.type === undefined || request.target === undefined) return list;
  const target: Target = { type: request.type, target: request.target };
  const key = keyOf(target);
  const without = list.paused.filter((k) => k !== key);
  switch (request.action) {
    case "add":
      return {
        added: list.added.some((a) => keyOf(a) === key) ? list.added : [...list.added, { ...target, addedAt: request.at, ...(request.pasted === undefined ? {} : { pasted: request.pasted }) }],
        // Adding a site's integrations again brings back the ones that were removed one by one.
        paused: without.filter((k) => !(request.type === "integration" && k.startsWith(`${key}#`))),
      };
    case "pause":
      return { ...list, paused: [...without, key] };
    case "resume":
      return { ...list, paused: without };
    case "remove":
      // A name an evaluation still lists would be picked up again at the next sweep, so it stays paused until its score is gone too.
      return { added: list.added.filter((a) => keyOf(a) !== key), paused: request.deleteScore === true && !supplied ? without : [...without, key] };
    default:
      return list;
  }
}
