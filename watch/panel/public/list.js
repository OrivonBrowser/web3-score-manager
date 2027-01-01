import { h } from "./dom.js";
import { asked, detailsHref, judgedAt, route, state } from "./model.js";
import { PENDING, STATUS, levelChip, plural, statusMark, typeLabel, when } from "./words.js";

const SORTS = { name: "Name", level: "Level", judged: "Last verified" };
const STATUS_ORDER = Object.keys(STATUS);

const byName = (a, b) => a.title.localeCompare(b.title);

function filtered(m) {
  const { params } = route();
  const words = (params.get("q") ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  const statuses = params.get("status")?.split(",");
  const type = params.get("type");
  const kind = params.get("kind");
  const rows = m.entries.filter(
    (e) =>
      (!statuses || statuses.includes(e.status)) &&
      (!type || e.type === type) &&
      (!kind || e.kind === kind) &&
      words.every((w) => `${e.title} ${e.target}`.toLowerCase().includes(w)),
  );
  const sort = params.get("sort") ?? "name";
  if (sort === "level") rows.sort((a, b) => (b.score?.level ?? 0) - (a.score?.level ?? 0) || byName(a, b));
  else if (sort === "judged") rows.sort((a, b) => (Date.parse(judgedAt(b) ?? 0) || 0) - (Date.parse(judgedAt(a) ?? 0) || 0) || byName(a, b));
  else rows.sort(byName);
  return rows;
}

function select(name, label, value, options) {
  if (value && !options.some(([v]) => v === value)) options.push([value, value.split(",").map((v) => STATUS[v] ?? v).join(" or ")]);
  return h(
    "label",
    { "data-key": name },
    h("span", null, label),
    h("select", { "data-bind": name, "data-value": value }, options.map(([v, text]) => h("option", { value: v, "data-key": v || "all" }, text))),
  );
}

function filters(m) {
  const { params } = route();
  const unique = (pick) => [...new Set(m.entries.map(pick))];
  const types = unique((e) => e.type).map((t) => [t, typeLabel(m.view, t)]);
  const statuses = unique((e) => e.status).sort((a, b) => STATUS_ORDER.indexOf(a) - STATUS_ORDER.indexOf(b));
  const kinds = unique((e) => e.kind).sort().map((k) => [k, k]);
  return h(
    "div",
    { class: "filters", "data-key": "filters" },
    h(
      "label",
      { "data-key": "q", class: "search" },
      h("span", null, "Search"),
      h("input", { type: "search", "data-bind": "q", "data-value": params.get("q") ?? "", placeholder: "Name or address", autocomplete: "off", spellcheck: "false" }),
    ),
    select("type", "Type", params.get("type") ?? "", [["", "All types"], ...types]),
    select("status", "Status", params.get("status") ?? "", [["", "Any status"], ...statuses.map((s) => [s, STATUS[s] ?? s])]),
    select("kind", "Kind", params.get("kind") ?? "", [["", "All kinds"], ...kinds]),
    select("sort", "Sort by", params.get("sort") ?? "name", Object.entries(SORTS)),
  );
}

function row(m, entry) {
  const request = asked(m, entry.key);
  const judged = judgedAt(entry);
  return h(
    "li",
    { "data-key": entry.key, class: route().params.get("key") === entry.key ? "row current" : "row" },
    h("input", { type: "checkbox", class: "pick", "data-bind": "pick", "data-entry": entry.key, checked: state.selected.has(entry.key), "aria-label": `Select ${entry.title}` }),
    h(
      "span",
      { class: "name" },
      h("a", { href: detailsHref(entry.key), "data-open": entry.key }, entry.title),
      entry.target !== entry.title && h("code", null, entry.target),
    ),
    h("span", { class: "type" }, typeLabel(m.view, entry.type)),
    h("span", { class: "lv" }, levelChip(m.view, entry.type, entry.score?.level, entry.score?.privacy)),
    h("span", { class: "st" }, statusMark(entry.status), request && h("span", { class: "asked" }, PENDING[request.action])),
    h("span", { class: "judged muted" }, judged ? when(judged.length === 10 ? `${judged}T12:00:00Z` : judged) : "not yet"),
    h(
      "span",
      { class: "auto muted", title: entry.periodic ? "Verified again by itself when it changes" : "Not verified again by itself" },
      entry.periodic && entry.status !== "paused" ? "Automatic" : "Manual",
    ),
  );
}

function bulk(rows) {
  const n = state.selected.size;
  const all = rows.length > 0 && rows.every((e) => state.selected.has(e.key));
  return h(
    "div",
    { class: n ? "bulk on" : "bulk", "data-key": "bulk" },
    h("label", { class: "all" }, h("input", { type: "checkbox", "data-bind": "all", checked: all }), n ? `${n} selected` : `Select all ${rows.length}`),
    n > 0 && [
      h("button", { type: "button", "data-action": "bulk-check" }, "Verify now"),
      h("button", { type: "button", "data-action": "bulk-pause" }, "Stop"),
      h("button", { type: "button", "data-action": "bulk-resume" }, "Start again"),
      h("button", { type: "button", class: "danger", "data-action": "bulk-remove" }, "Remove"),
      h("button", { type: "button", class: "link", "data-action": "clear" }, "Clear"),
    ],
  );
}

export function list(m) {
  const rows = filtered(m);
  const shown = rows.slice(0, state.shown);
  return [
    h("h1", { "data-key": "title" }, "List"),
    filters(m),
    h("p", { class: "muted", "data-key": "count", role: "status" }, rows.length === m.entries.length ? plural(rows.length, "item") : `${rows.length} of ${plural(m.entries.length, "item")}`),
    rows.length === 0
      ? h(
          "p",
          { class: "empty", "data-key": "empty" },
          m.entries.length === 0 ? "Nothing is in the list yet. Add something on the Overview." : "Nothing matches. Change the search or the filters.",
        )
      : [
          bulk(rows),
          h(
            "div",
            { class: "row head", "data-key": "head", "aria-hidden": "true" },
            ["", "Name", "Type", "Level", "Status", "Verified", "Updates"].map((t) => h("span", null, t)),
          ),
          h("ul", { class: "rows", "data-key": "rows" }, shown.map((entry) => row(m, entry))),
          rows.length > shown.length &&
            h("button", { type: "button", class: "more", "data-key": "more", "data-action": "more" }, `Show more (${rows.length - shown.length} left)`),
        ],
  ];
}
