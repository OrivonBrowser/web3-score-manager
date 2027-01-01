import { h } from "./dom.js";
import { route, state } from "./model.js";
import { eventRow } from "./overview.js";
import { EVENT, day, timeOfDay, typeLabel, when } from "./words.js";

export function history(m) {
  const { params } = route();
  const kind = params.get("kind") ?? "";
  const type = params.get("type") ?? "";
  const events = m.view.events.filter((e) => (!kind || e.kind === kind) && (!type || e.type === type));
  const days = new Map();
  for (const event of events.slice(0, state.shown)) {
    const name = day(event.at);
    days.set(name, [...(days.get(name) ?? []), event]);
  }
  const select = (name, label, value, all, options) =>
    h(
      "label",
      { "data-key": name },
      h("span", null, label),
      h("select", { "data-bind": name, "data-value": value }, [h("option", { value: "" }, all), options.map(([v, text]) => h("option", { value: v, "data-key": v }, text))]),
    );
  const present = (pick) => [...new Set(m.view.events.map(pick).filter(Boolean))];
  return [
    h("h1", { "data-key": "title" }, "History"),
    h(
      "div",
      { class: "filters", "data-key": "filters" },
      select("kind", "What happened", kind, "Everything", present((e) => e.kind).map((k) => [k, EVENT[k] ?? k])),
      select("type", "Type", type, "All types", present((e) => e.type).map((t) => [t, typeLabel(m.view, t)])),
    ),
    events.length === 0 && h("p", { class: "empty", "data-key": "empty" }, m.view.events.length === 0 ? "Nothing has happened yet." : "Nothing matches these filters."),
    [...days].map(([name, list]) =>
      h(
        "section",
        { "data-key": `day ${name}` },
        h("h2", null, name),
        h("ul", { class: "events" }, list.map((event) => eventRow(m, event, when(event.at, timeOfDay)))),
      ),
    ),
    events.length > state.shown && h("button", { type: "button", class: "more", "data-key": "more", "data-action": "more" }, `Show more (${events.length - state.shown} left)`),
  ];
}
