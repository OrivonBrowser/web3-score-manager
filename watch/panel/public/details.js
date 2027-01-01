import { h, out, safeUrl } from "./dom.js";
import { asked, detailsHref } from "./model.js";
import { comparison, reviewButtons } from "./overview.js";
import { PENDING, levelChip, plural, statusMark, typeInfo, typeLabel, when } from "./words.js";

const section = (key, title, ...body) => h("section", { "data-key": key }, h("h3", null, title), ...body);

function parts(m, type, list) {
  return h(
    "ul",
    { class: "parts" },
    list.map((part) =>
      h(
        "li",
        null,
        h("span", { class: "partname" }, h("b", null, part.name), levelChip(m.view, type, part.level, part.privacy)),
        part.note && h("span", { class: "muted" }, part.note),
      ),
    ),
  );
}

function score(m, entry, given) {
  const meaning = typeInfo(m.view, entry.type)?.levels.find((l) => l.level === given.level)?.meaning;
  return [
    given.summary && h("p", { "data-key": "summary" }, given.summary),
    section(
      "level",
      "Level",
      h("p", null, levelChip(m.view, entry.type, given.level, given.privacy)),
      meaning && h("p", { class: "muted" }, meaning),
      given.privacy && h("p", { class: "muted" }, typeInfo(m.view, entry.type)?.privacy),
      given.security && h("p", null, `Security level ${given.security.level}`, given.security.note && `: ${given.security.note}`),
      given.functions !== undefined && h("p", null, `${plural(given.functions, "call")} of this contract explained.`),
    ),
    given.warnings?.length &&
      section("warnings", "Warnings", h("ul", { class: "warnings" }, given.warnings.map((w) => h("li", null, h("b", null, w.kind.replaceAll("-", " ")), w.note && `: ${w.note}`)))),
    given.operations?.length && section("operations", "Operations", parts(m, "operation", given.operations)),
    given.connections?.length && section("connections", "Connections", parts(m, "connection", given.connections)),
    given.evidence?.length && section("evidence", "Evidence", h("ul", { class: "evidence" }, given.evidence.map((url) => h("li", null, out(url, url))))),
  ];
}

function buttons(m, entry) {
  const request = asked(m, entry.key);
  const button = (action, label, cls) => h("button", { type: "button", class: cls, "data-action": action, "data-entry": entry.key, "data-key": action }, label);
  return h(
    "div",
    { class: "actions", "data-key": "actions" },
    request && h("p", { class: "asked", "data-key": "asked" }, PENDING[request.action]),
    entry.status !== "judging" && entry.status !== "review" && !entry.isNew && request?.action !== "check" && request?.action !== "remove" && button("check", "Verify now", "primary"),
    entry.status !== "paused" && entry.periodic && request?.action !== "pause" && request?.action !== "remove" && button("pause", "Stop scoring automatically"),
    entry.status === "paused" && request?.action !== "resume" && request?.action !== "remove" && button("resume", "Start again"),
    request?.action !== "remove" && button("remove", "Remove", "danger"),
  );
}

export function details(m, key) {
  const close = h("a", { class: "close", href: detailsHref(undefined), "data-key": "close" }, "Close");
  const entry = m.byKey.get(key);
  if (!entry) return [close, h("h2", { "data-key": "title", tabindex: "-1" }, "Not in the list"), h("p", { "data-key": "gone" }, "This is no longer in the list.")];
  const tries = entry.attempts !== undefined && (entry.status === "failed" || entry.gaveUp);
  const identifier = (label, value) =>
    value && [
      h("dt", null, label),
      h("dd", null, h("code", null, value), h("button", { type: "button", class: "link", "data-action": "copy", "data-copy": value }, "Copy")),
    ];
  return [
    close,
    h("h2", { "data-key": "title", tabindex: "-1" }, entry.title),
    h("p", { class: "meta", "data-key": "meta" }, h("span", null, `${typeLabel(m.view, entry.type)}, ${entry.kind}`), statusMark(entry.status)),
    entry.reason && h("p", { class: "reason", "data-key": "reason" }, entry.reason),
    tries &&
      h(
        "p",
        { class: "muted", "data-key": "tries" },
        `${entry.attempts} of ${m.view.maxAttempts} tries used.`,
        entry.gaveUp && " The bot will not try again until it changes or you ask.",
      ),
    buttons(m, entry),
    (safeUrl(entry.openUrl) || safeUrl(entry.fileUrl)) &&
      h("p", { class: "links", "data-key": "links" }, safeUrl(entry.openUrl) && out(entry.openUrl, "Open it"), safeUrl(entry.fileUrl) && out(entry.fileUrl, "Its file on GitHub")),
    entry.review &&
      section(
        "review",
        "Proposed score",
        comparison(m, entry),
        h("ul", { class: "reasons" }, entry.review.reasons.map((r) => h("li", null, r))),
        entry.review.score.summary && h("p", null, entry.review.score.summary),
        h("p", null, out(entry.review.url, "See the change on GitHub")),
        reviewButtons(m, entry),
      ),
    entry.score ? [entry.review && h("h3", { class: "published", "data-key": "published" }, "Published now"), score(m, entry, entry.score)] : h("p", { class: "muted", "data-key": "noscore" }, "It has no published score yet."),
    section(
      "facts",
      "Facts",
      h(
        "dl",
        null,
        entry.score && [h("dt", null, "Score dated"), h("dd", null, entry.score.evaluated)],
        entry.score?.version && [h("dt", null, "Its version"), h("dd", null, entry.score.version)],
        h("dt", null, "Last try"),
        h("dd", null, when(entry.lastTry)),
        entry.addedAt && [h("dt", null, "Added"), h("dd", null, when(entry.addedAt))],
        h("dt", null, "Updates"),
        h("dd", null, entry.periodic && entry.status !== "paused" ? "Verified again by itself when it changes" : "Only when you ask"),
        identifier("Address", entry.target),
        identifier("Version scored", entry.scoredId),
        identifier("Version served", entry.serving),
      ),
    ),
  ];
}
