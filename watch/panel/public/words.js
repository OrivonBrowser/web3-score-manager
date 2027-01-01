// The words and times the page shows.

import { h } from "./dom.js";

export const STATUS = {
  judging: "Being verified",
  waiting: "To verify",
  review: "Waiting for you",
  failed: "Could not verify",
  unreachable: "Cannot be read now",
  paused: "Paused",
  scored: "Scored",
  unchecked: "Scored, not rechecked",
};

export const STEP = { download: "downloading it", open: "opening it", judge: "reading its code", save: "saving the result" };

export const EVENT = {
  scored: "Scored",
  review: "Needs you",
  failed: "Failed",
  added: "Added",
  removed: "Removed",
  paused: "Paused",
  resumed: "Started again",
  approved: "Approved",
  discarded: "Discarded",
  published: "Published",
  stopped: "Stopped",
};

export const PENDING = {
  add: "Added, will be verified",
  check: "Will be verified next",
  pause: "Stopping...",
  resume: "Starting again...",
  remove: "Removing...",
  approve: "Approving...",
  discard: "Discarding...",
  sweep: "Will check every name",
};

const sentence = (text) => text.charAt(0).toUpperCase() + text.slice(1);

export const typeInfo = (view, type) => view.types.find((t) => t.type === type);
export const typeLabel = (view, type) => typeInfo(view, type)?.label ?? sentence(type);

/** The word for a level: sites and integrations are read as Web2 to Web3, the other types by number alone. */
export function levelWord(type, level) {
  if (type !== "website" && type !== "integration") return "";
  return level >= 4 ? "Web3" : level >= 2 ? "Web2.5" : "Web2";
}

export function levelText(type, level) {
  const word = levelWord(type, level);
  return word === "" ? `Level ${level}` : `Level ${level} · ${word}`;
}

/** `low`, `mid` or `high`: where a level stands on its own type's scale. */
function tone(view, type, level) {
  const scale = (typeInfo(view, type)?.levels ?? []).map((l) => l.level);
  const top = scale.length ? Math.max(...scale) : 4;
  const bottom = scale.length ? Math.min(...scale) : 1;
  return level >= top ? "high" : level <= bottom ? "low" : "mid";
}

export function levelChip(view, type, level, privacy) {
  if (level === undefined) return h("span", { class: "muted" }, "No score");
  return h(
    "span",
    { class: "levels" },
    h("span", { class: `level ${tone(view, type, level)}` }, levelText(type, level)),
    privacy && h("span", { class: "private", title: typeInfo(view, type)?.privacy ?? "Privacy mark" }, "+ privacy"),
  );
}

export function statusMark(status, text) {
  return h("span", { class: `status s-${status}` }, h("i", { "aria-hidden": "true" }), text ?? STATUS[status] ?? sentence(status));
}

const exact = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const clockOnly = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });
const dayOnly = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short" });
const dayLong = new Intl.DateTimeFormat(undefined, { weekday: "long", day: "numeric", month: "long", year: "numeric" });

export function duration(ms) {
  const minutes = Math.round(Math.abs(ms) / 60000);
  if (minutes < 1) return "under 1 min";
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h`;
  const days = Math.round(hours / 24);
  return `${days} ${days === 1 ? "day" : "days"}`;
}

export function relative(iso) {
  const delta = Date.parse(iso) - Date.now();
  if (Math.abs(delta) >= 7 * 86400000) return dayOnly.format(new Date(iso));
  if (Math.abs(delta) < 45000) return "just now";
  return delta < 0 ? `${duration(delta)} ago` : `in ${duration(delta)}`;
}

/** The clock time, with the day when it is not today. */
export function clock(iso) {
  const date = new Date(iso);
  const today = date.toDateString() === new Date().toDateString();
  return today ? clockOnly.format(date) : `${dayOnly.format(date)}, ${clockOnly.format(date)}`;
}

export function when(iso, show = relative) {
  if (!iso || Number.isNaN(Date.parse(iso))) return h("span", { class: "muted" }, "never");
  return h("time", { datetime: iso, title: exact.format(new Date(iso)) }, show(iso));
}

export function day(iso) {
  const date = new Date(iso);
  const back = new Date();
  if (date.toDateString() === back.toDateString()) return "Today";
  back.setDate(back.getDate() - 1);
  return date.toDateString() === back.toDateString() ? "Yesterday" : dayLong.format(date);
}

export const timeOfDay = (iso) => clockOnly.format(new Date(iso));

export const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
