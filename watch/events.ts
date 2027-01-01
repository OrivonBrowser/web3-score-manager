import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { ViewEvent } from "./view.ts";

/** How many events the panel is shown; the file is cut to it when it has grown to twice as many. */
export const MAX_EVENTS = 400;

const eventsFile = (stateDir: string): string => path.join(stateDir, "events.jsonl");

/** Newest first. A line that cannot be read is skipped. */
export function loadEvents(stateDir: string): ViewEvent[] {
  let text: string;
  try {
    text = readFileSync(eventsFile(stateDir), "utf8");
  } catch {
    return [];
  }
  const out: ViewEvent[] = [];
  for (const line of text.split("\n")) {
    if (line === "") continue;
    try {
      out.push(JSON.parse(line) as ViewEvent);
    } catch {
      // half a line from a run that was killed
    }
  }
  return out.reverse().slice(0, MAX_EVENTS);
}

export const hasEvents = (stateDir: string): boolean => existsSync(eventsFile(stateDir));

/** Replaces the file, oldest first in it. */
export function writeEvents(stateDir: string, newestFirst: readonly ViewEvent[]): void {
  writeFileSync(eventsFile(stateDir), [...newestFirst].reverse().map((e) => `${JSON.stringify(e)}\n`).join(""));
}

export function appendEvent(stateDir: string, event: ViewEvent): void {
  appendFileSync(eventsFile(stateDir), `${JSON.stringify(event)}\n`);
  const lines = readFileSync(eventsFile(stateDir), "utf8").split("\n").length;
  if (lines > 2 * MAX_EVENTS) writeEvents(stateDir, loadEvents(stateDir));
}

/** The events the repository's history holds, for a watch that kept none yet: one for each judgement it committed. `log` is `git log` with `%x1e%H%x1f%aI%x1f%s%x1f%b`. */
export function eventsFromHistory(log: string, repo: string): ViewEvent[] {
  const out: ViewEvent[] = [];
  for (const record of log.split("\x1e")) {
    const [sha, at, subject, body] = record.split("\x1f");
    const names = /^Judge (.+)'s new build /.exec(subject ?? "")?.[1];
    if (sha === undefined || at === undefined || names === undefined) continue;
    const levels = /Level (\d) -> (\d)/.exec(body ?? "");
    const first = names.split(", ")[0]!;
    out.push({
      at: new Date(at).toISOString(),
      kind: "scored",
      key: `website:${first}`,
      title: names,
      type: "website",
      text: "was scored again after a new version.",
      ...(levels ? { levelBefore: Number(levels[1]), levelAfter: Number(levels[2]) } : {}),
      url: `https://github.com/${repo}/commit/${sha.trim()}`,
    });
  }
  return out.slice(0, MAX_EVENTS);
}
