// The state of the page, the route in the address bar, and the view with the owner's own requests laid over it.

export const state = {
  /** The last view the server gave, or undefined before the first. */
  view: undefined,
  /** Why there is none, when the server said so. */
  noReport: undefined,
  /** When the server stopped answering, if it has. */
  unreachableSince: undefined,
  lastAnswerAt: undefined,
  addText: "",
  lookup: undefined,
  selected: new Set(),
  shown: 100,
};

export function route() {
  const match = /^#\/([a-z]+)(?:\?(.*))?$/.exec(location.hash);
  const tab = ["overview", "list", "types", "history"].includes(match?.[1]) ? match[1] : "overview";
  return { tab, params: new URLSearchParams(match?.[2] ?? "") };
}

export function href(tab, params = {}) {
  const query = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined && v !== "")).toString();
  return `#/${tab}${query ? `?${query}` : ""}`;
}

/** The same page with the details of `key` open, or closed when there is none. */
export function detailsHref(key) {
  const { tab, params } = route();
  if (key === undefined) params.delete("key");
  else params.set("key", key);
  return href(tab, Object.fromEntries(params));
}

let cache = { view: undefined, model: undefined };

/** Every entry the page shows, including the ones just added, and the waiting requests by entry. */
export function model() {
  const view = state.view;
  if (cache.view === view) return cache.model;
  const pending = new Map();
  for (const request of view.pending) {
    if (request.key === undefined) continue;
    const list = pending.get(request.key) ?? [];
    list.push(request);
    pending.set(request.key, list);
  }
  const entries = [...view.entries];
  const byKey = new Map(entries.map((e) => [e.key, e]));
  for (const request of view.pending) {
    if (request.action !== "add" || byKey.has(request.key)) continue;
    const colon = request.key.indexOf(":");
    const entry = {
      key: request.key,
      type: request.key.slice(0, colon),
      target: request.key.slice(colon + 1),
      title: request.title ?? request.key.slice(colon + 1),
      kind: "Just added",
      status: "waiting",
      periodic: false,
      isNew: true,
      addedAt: request.at,
    };
    entries.push(entry);
    byKey.set(entry.key, entry);
  }
  cache = { view, model: { view, entries, byKey, pending, sweeping: view.pending.some((p) => p.action === "sweep") } };
  return cache.model;
}

/** What was last asked about this entry and not yet taken. */
export const asked = (m, key) => m.pending.get(key)?.at(-1);

/** The moment an entry was last looked at. */
export function judgedAt(entry) {
  return entry.score?.evaluated ?? entry.lastTry;
}
