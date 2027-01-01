import { h, morph, settle } from "./dom.js";
import { details } from "./details.js";
import { history } from "./history.js";
import { list } from "./list.js";
import { detailsHref, href, model, route, state } from "./model.js";
import { overview } from "./overview.js";
import { types } from "./types.js";
import { plural, relative, when } from "./words.js";

const POLL_MS = 5000;
const OLD_MS = 4 * 60 * 60 * 1000;
const PAGE = 100;
const TABS = { overview: "Overview", list: "List", types: "Types", history: "History" };
const VIEWS = { overview, list, types, history };

const $ = (id) => document.getElementById(id);
const narrow = matchMedia("(max-width: 900px)");
const dialog = $("remove");
let etag;

// ---- drawing

function banners() {
  const out = [];
  const view = state.view;
  const banner = (key, cls, ...text) => out.push(h("p", { class: `banner ${cls}`, "data-key": key }, ...text));
  if (state.unreachableSince) {
    banner("offline", "warn", "The panel cannot be reached. ", view ? ["What you see was read ", when(new Date(state.lastAnswerAt).toISOString()), "."] : "Trying again.");
  }
  if (view && Date.now() - Date.parse(view.generatedAt) > OLD_MS) {
    banner("old", "warn", "This data is old: the bot last reported ", when(view.generatedAt), ".");
  }
  if (view?.pending.length) {
    banner(
      "pending",
      "info",
      view.run.active
        ? `${plural(view.pending.length, "request")} waiting. The bot takes ${view.pending.length === 1 ? "it" : "them"} after the current verification.`
        : `${plural(view.pending.length, "request")} waiting for the bot.`,
    );
  }
  return out;
}

function draw() {
  const { tab, params } = route();
  const focused = document.activeElement;
  morph(
    $("tabs"),
    Object.entries(TABS).map(([name, label]) => h("a", { href: href(name), "data-key": name, "aria-current": name === tab ? "page" : undefined }, label)),
  );
  morph($("banners"), banners());
  $("fresh").textContent = state.view && !state.unreachableSince ? `Reported ${relative(state.view.generatedAt)}` : "";
  document.title = `${TABS[tab]} - Attila`;

  const main = $("main");
  const panel = $("details");
  const key = state.view ? (params.get("key") ?? undefined) : undefined;
  if (!state.view) {
    morph(
      main,
      state.noReport
        ? [h("h1", { "data-key": "none" }, "The bot has not reported yet"), h("p", { "data-key": "why" }, state.noReport)]
        : [h("p", { class: "muted", "data-key": "loading" }, "Loading...")],
    );
  } else {
    const m = model();
    for (const selected of state.selected) if (!m.byKey.has(selected)) state.selected.delete(selected);
    if (main.dataset.tab !== tab) {
      main.replaceChildren();
      main.dataset.tab = tab;
    }
    morph(main, VIEWS[tab](m));
    settle(main);
    if (key !== undefined) {
      if (panel.dataset.open !== key) panel.replaceChildren();
      morph(panel, details(m, key));
    }
  }
  const opened = key !== undefined && panel.dataset.open !== key;
  panel.hidden = key === undefined;
  panel.dataset.open = key ?? "";
  document.body.classList.toggle("with-details", key !== undefined);
  main.inert = key !== undefined && narrow.matches;
  if (opened) {
    panel.scrollTop = 0;
    panel.querySelector("h2")?.focus({ preventScroll: true });
  } else if (focused?.isConnected && focused !== document.activeElement && focused !== document.body) {
    focused.focus({ preventScroll: true });
  }
}

// ---- asking the server

let polling;
let timer;

async function poll() {
  clearTimeout(timer);
  polling ??= (async () => {
    try {
      const res = await fetch("/api/view", { headers: etag && state.view ? { "if-none-match": etag } : {}, signal: AbortSignal.timeout(20000) });
      if (res.status === 401) return location.replace("/login");
      const lost = state.unreachableSince !== undefined;
      if (res.status === 200) {
        state.view = await res.json();
        etag = res.headers.get("etag") ?? undefined;
        state.noReport = undefined;
      } else if (res.status === 503) {
        const { problem } = await res.json();
        state.view = undefined;
        state.noReport =
          problem === "no report yet" ? "It writes its first report when it next runs. This page updates by itself." : "Its report cannot be read. It is written again after the next step.";
      } else if (res.status !== 304) throw new Error(`status ${res.status}`);
      state.unreachableSince = undefined;
      state.lastAnswerAt = Date.now();
      if (res.status !== 304 || lost || Date.now() - drawnAt > 30000) redraw();
    } catch {
      state.unreachableSince ??= Date.now();
      redraw();
    }
  })().finally(() => {
    polling = undefined;
  });
  await polling;
  clearTimeout(timer);
  if (!document.hidden) timer = setTimeout(poll, POLL_MS);
}

let drawnAt = 0;
function redraw() {
  drawnAt = Date.now();
  draw();
}

let toastTimer;
function toast(text, problem = false) {
  const box = $("toast");
  box.textContent = text;
  box.className = problem ? "show problem" : "show";
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (box.className = ""), problem ? 8000 : 3000);
}

/** Leaves one request for the bot and shows it at once. */
async function send(request, title) {
  try {
    const res = await fetch("/api/request", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(request) });
    if (res.status === 401) return location.replace("/login");
    if (!res.ok) {
      toast(res.status === 429 ? "Too many requests are waiting. Try again once the bot has taken some." : "The panel refused that request.", true);
      return false;
    }
    const done = await res.json();
    if (state.view) {
      const key = done.type === undefined ? undefined : `${done.type}:${done.target}`;
      const entry = key === undefined ? undefined : model().byKey.get(key);
      const pending = {
        id: done.id,
        at: done.at,
        action: done.action,
        ...(key === undefined ? {} : { key, title: entry?.title ?? title ?? done.target }),
        ...(done.deleteScore ? { deleteScore: true } : {}),
      };
      state.view = { ...state.view, pending: [...state.view.pending, pending] };
      etag = undefined;
      redraw();
    }
    return true;
  } catch {
    toast("The panel cannot be reached. Nothing was sent.", true);
    return false;
  }
}

const about = (action, entry, extra = {}) => send({ action, type: entry.type, target: entry.target, ...extra });

// ---- adding

let lookupNumber = 0;

async function lookUp() {
  const link = state.addText.trim();
  const number = ++lookupNumber;
  if (!link) {
    state.lookup = undefined;
    return redraw();
  }
  state.lookup = { busy: true, link };
  redraw();
  let next;
  try {
    const res = await fetch(`/api/recognise?link=${encodeURIComponent(link)}`, { signal: AbortSignal.timeout(20000) });
    if (res.status === 401) return location.replace("/login");
    const body = await res.json();
    next = body.ok ? { link, options: body.options, added: new Set() } : { link, problem: body.problem };
  } catch {
    next = { link, problem: "Could not ask the panel about that link. Try again." };
  }
  if (number !== lookupNumber) return;
  state.lookup = next;
  redraw();
}

// ---- removing

function askRemove(entries) {
  const one = entries.length === 1 ? entries[0] : undefined;
  const scored = entries.some((e) => e.score);
  const choice = (label, explain, deleteScore) =>
    h(
      "button",
      { type: "button", class: deleteScore ? "choice danger" : "choice", "data-choice": deleteScore ? "delete" : "keep" },
      h("b", null, label),
      h("span", null, explain),
    );
  const choices = scored
    ? [
        choice("Remove, keep the published score", "The bot stops verifying it. People using Orivon still see the score it has now.", false),
        choice("Remove and delete the score", "The score is taken back from what Attila publishes. Orivon then shows it as not scored.", true),
      ]
    : [choice("Remove", "The bot forgets it. Nothing was published for it.", true)];
  dialog.replaceChildren(
    h("h2", { id: "remove-title" }, one ? `Remove ${one.title}?` : `Remove ${entries.length} items?`),
    ...choices,
    h("form", { method: "dialog" }, h("button", { autofocus: true }, "Cancel")),
  );
  dialog.onclick = async (event) => {
    const picked = event.target.closest("[data-choice]");
    if (!picked) return;
    dialog.close();
    const extra = picked.dataset.choice === "delete" ? { deleteScore: true } : {};
    for (const entry of entries) {
      if (!(await about("remove", entry, extra))) return;
      state.selected.delete(entry.key);
    }
    redraw();
  };
  dialog.showModal();
}

// ---- events

const chosen = () => [...state.selected].map((key) => model().byKey.get(key)).filter(Boolean);
const entryOf = (node) => model().byKey.get(node.dataset.entry);

async function bulk(action, fits) {
  const entries = chosen().filter(fits);
  if (!entries.length) return toast("None of the selected ones can do that.");
  for (const entry of entries) if (!(await about(action, entry))) return;
  state.selected.clear();
  redraw();
  toast(`Asked for ${plural(entries.length, "item")}.`);
}

const ACTIONS = {
  sweep: () => send({ action: "sweep" }),
  add: async (node) => {
    const option = state.lookup?.options.find((o) => o.key === node.dataset.option);
    if (!option) return;
    node.disabled = true;
    const lookup = state.lookup;
    if (await send({ action: "add", type: option.type, target: option.target, pasted: lookup.link }, option.title)) {
      lookup.added.add(option.key);
      redraw();
    }
    node.disabled = false;
  },
  approve: (node) => about("approve", entryOf(node)),
  discard: (node) => about("discard", entryOf(node)),
  check: (node) => about("check", entryOf(node)),
  pause: (node) => about("pause", entryOf(node)),
  resume: (node) => about("resume", entryOf(node)),
  remove: (node) => askRemove([entryOf(node)]),
  "bulk-check": () => bulk("check", (e) => e.status !== "judging" && e.status !== "review" && !e.isNew),
  "bulk-pause": () => bulk("pause", (e) => e.status !== "paused" && e.periodic),
  "bulk-resume": () => bulk("resume", (e) => e.status === "paused"),
  "bulk-remove": () => askRemove(chosen()),
  clear: () => {
    state.selected.clear();
    redraw();
  },
  more: () => {
    state.shown += PAGE;
    redraw();
  },
  copy: async (node) => {
    try {
      await navigator.clipboard.writeText(node.dataset.copy);
      toast("Copied.");
    } catch {
      toast("Could not copy. Select the text and copy it by hand.", true);
    }
  },
  skip: (node, event) => {
    event.preventDefault();
    $("main").focus();
  },
  signout: async () => {
    await fetch("/logout", { method: "POST" }).catch(() => {});
    location.replace("/login");
  },
};

document.addEventListener("click", (event) => {
  const node = event.target.closest("[data-action]");
  if (node) ACTIONS[node.dataset.action]?.(node, event);
});

document.addEventListener("submit", (event) => {
  if (event.target.dataset.form !== "add") return;
  event.preventDefault();
  lookUp();
});

function setParam(name, value) {
  const { tab, params } = route();
  if (value) params.set(name, value);
  else params.delete(name);
  state.shown = PAGE;
  // Replaced, not pushed: going back should leave the view, not undo the typing.
  window.history.replaceState(null, "", href(tab, Object.fromEntries(params)));
  redraw();
}

document.addEventListener("input", (event) => {
  const bind = event.target.dataset.bind;
  if (bind === "add") {
    state.addText = event.target.value;
    if (state.lookup && state.addText.trim() !== state.lookup.link) {
      lookupNumber++;
      state.lookup = undefined;
      redraw();
    }
  } else if (bind === "q") setParam("q", event.target.value);
});

document.addEventListener("paste", (event) => {
  if (event.target.dataset?.bind !== "add") return;
  setTimeout(() => {
    state.addText = event.target.value;
    lookUp();
  });
});

document.addEventListener("change", (event) => {
  const node = event.target;
  const bind = node.dataset.bind;
  if (["type", "status", "kind", "sort"].includes(bind)) setParam(bind, node.value);
  else if (bind === "pick") {
    if (node.checked) state.selected.add(node.dataset.entry);
    else state.selected.delete(node.dataset.entry);
    node.toggleAttribute("checked", node.checked);
    redraw();
  } else if (bind === "all") {
    const keys = [...$("main").querySelectorAll(".pick")].map((box) => box.dataset.entry);
    if (node.checked) for (const key of keys) state.selected.add(key);
    else state.selected.clear();
    redraw();
  }
});

let returnTo;
window.addEventListener("hashchange", (event) => {
  const before = new URL(event.oldURL).hash;
  const had = /[?&]key=/.test(before);
  const { tab, params } = route();
  if (!before.startsWith(`#/${tab}`)) {
    state.shown = PAGE;
    state.selected.clear();
    scrollTo(0, 0);
  }
  redraw();
  if (had && !params.has("key")) {
    const opener = returnTo && [...$("main").querySelectorAll("a[href]")].find((a) => a.getAttribute("href").includes(returnTo));
    (opener || $("main")).focus({ preventScroll: true });
  }
  returnTo = params.has("key") ? new URLSearchParams({ key: params.get("key") }).toString() : undefined;
});

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && !dialog.open && route().params.has("key")) location.hash = detailsHref(undefined);
});

document.addEventListener("visibilitychange", () => {
  if (!document.hidden) poll();
  else clearTimeout(timer);
});

narrow.addEventListener("change", redraw);

redraw();
poll();
