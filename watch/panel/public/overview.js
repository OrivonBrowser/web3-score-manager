import { h, out } from "./dom.js";
import { asked, detailsHref, href, state } from "./model.js";
import { EVENT, PENDING, STEP, clock, duration, levelChip, plural, statusMark, typeLabel, when } from "./words.js";

const COUNTS = [
  ["judging", "being verified", ["judging"]],
  ["waiting", "to verify", ["waiting"]],
  ["scored", "scored", ["scored", "unchecked"]],
  ["review", "waiting for you", ["review"]],
  ["failed", "could not verify", ["failed", "unreachable"]],
  ["paused", "paused", ["paused"]],
];

function headline(m) {
  const { run, accounts } = m.view;
  if (run.stopped) {
    const free = accounts.map((a) => a.resetsAt).filter((at) => at && Date.parse(at) > Date.now()).sort()[0];
    return h(
      "div",
      { class: "headline warn", "data-key": "headline" },
      h("h1", null, free ? `Stopped: every Claude account is at its limit. The first is free again at ${clock(free)}.` : "Stopped: nothing more can be verified for now."),
      h("p", null, run.stopped),
    );
  }
  const current = run.current;
  let text;
  if (current) text = `Verifying ${current.title}: ${STEP[current.step] ?? current.step} (${duration(Date.now() - Date.parse(current.since))})`;
  else if (run.active) text = run.doing ?? "Working";
  else if (!run.nextSweepAt) text = "Idle.";
  else if (Date.parse(run.nextSweepAt) < Date.now()) text = "Idle. A full check is due.";
  else text = `Idle. Next full check about ${clock(run.nextSweepAt)}.`;
  return h(
    "div",
    { class: `headline ${current || run.active ? "busy" : "idle"}`, "data-key": "headline" },
    h("h1", null, text),
    h(
      "p",
      { class: "muted" },
      current?.account && `Using the account ${current.account}. `,
      run.lastSweepAt ? ["Last full check ", when(run.lastSweepAt), ". "] : "No full check yet. ",
      m.sweeping
        ? h("span", { class: "asked" }, PENDING.sweep)
        : h("button", { type: "button", class: "link", "data-action": "sweep", "data-key": "sweep" }, "Check every name now"),
    ),
  );
}

const addLabel = (option) =>
  option.type === "website" ? "Add website" : option.type === "operation" ? "Add contract" : option.target.startsWith("builtin:") ? "Add integration" : "Add its integrations";

function lookupResult(m) {
  const lookup = state.lookup;
  if (!lookup) return null;
  if (lookup.busy) return h("p", { class: "muted", "data-key": "looking" }, "Reading the link...");
  if (lookup.problem) return h("p", { class: "problem", "data-key": "problem", role: "alert" }, lookup.problem);
  return h(
    "div",
    { class: "options", "data-key": "options" },
    lookup.options.map((option) => {
      const entry = m.byKey.get(option.key);
      const request = asked(m, option.key);
      const just = lookup.added.has(option.key);
      return h(
        "div",
        { class: "option", "data-key": option.key },
        h("h3", null, option.title),
        h("p", null, option.explain),
        entry || just || option.exists
          ? h(
              "p",
              { class: "done" },
              just || request?.action === "add" ? "Added. It is waiting to be verified. " : "Already in the list. ",
              h("a", { href: detailsHref(option.key) }, "See it"),
            )
          : h("button", { type: "button", class: "primary", "data-action": "add", "data-option": option.key }, addLabel(option)),
      );
    }),
  );
}

function addBox(m) {
  return h(
    "section",
    { class: "add", "data-key": "add" },
    h(
      "form",
      { "data-form": "add" },
      h("label", { for: "add-link" }, "Add something to score"),
      h("p", { class: "hint muted" }, "A .eth name, an ipfs:// link, a website or a contract."),
      h(
        "div",
        { class: "field" },
        h("input", {
          id: "add-link",
          type: "text",
          "data-bind": "add",
          "data-value": state.addText,
          placeholder: matchMedia("(max-width: 600px)").matches ? "Paste a link" : "Paste a link: a .eth name, an ipfs:// link, a website, or a contract",
          autocomplete: "off",
          autocapitalize: "off",
          spellcheck: "false",
          maxlength: "2048",
        }),
        h("button", { type: "submit" }, "Look up"),
      ),
    ),
    lookupResult(m),
  );
}

function counts(m) {
  return h(
    "ul",
    { class: "counts", "data-key": "counts" },
    COUNTS.map(([name, label, statuses]) => {
      const n = m.entries.filter((e) => statuses.includes(e.status)).length;
      return h(
        "li",
        { "data-key": name },
        h("a", { href: href("list", { status: statuses.join(",") }), class: n > 0 ? `s-${name}` : "zero" }, h("b", null, n), h("span", null, label)),
      );
    }),
  );
}

/** Approve and Discard, or what was already pressed. */
export function reviewButtons(m, entry) {
  const request = asked(m, entry.key);
  if (request) return h("p", { class: "asked" }, PENDING[request.action]);
  return h(
    "div",
    { class: "buttons" },
    h("button", { type: "button", class: "primary", "data-action": "approve", "data-entry": entry.key }, "Approve"),
    h("button", { type: "button", "data-action": "discard", "data-entry": entry.key }, "Discard"),
  );
}

export function comparison(m, entry) {
  return h(
    "p",
    { class: "compare" },
    h("span", null, "Published: ", levelChip(m.view, entry.type, entry.score?.level, entry.score?.privacy)),
    h("span", { "aria-hidden": "true" }, " → "),
    h("span", null, "Proposed: ", levelChip(m.view, entry.type, entry.review.score.level, entry.review.score.privacy)),
  );
}

function forYou(m) {
  const reviews = m.entries.filter((e) => e.status === "review" && e.review);
  if (!reviews.length) return null;
  return h(
    "section",
    { class: "foryou", "data-key": "foryou" },
    h("h2", null, `Waiting for you (${reviews.length})`),
    reviews.map((entry) =>
      h(
        "article",
        { "data-key": entry.key },
        h("h3", null, h("a", { href: detailsHref(entry.key) }, entry.title), h("span", { class: "muted" }, ` ${typeLabel(m.view, entry.type)}`)),
        comparison(m, entry),
        h("ul", { class: "reasons" }, entry.review.reasons.map((reason) => h("li", null, reason))),
        entry.review.score.summary && h("p", null, entry.review.score.summary),
        h("p", null, out(entry.review.url, "See the change on GitHub")),
        reviewButtons(m, entry),
      ),
    ),
  );
}

function queue(m) {
  const current = m.view.run.current;
  const first = m.entries.filter((e) => e.status === "judging");
  const askedNow = m.entries.filter((e) => e.status !== "judging" && e.status !== "waiting" && asked(m, e.key)?.action === "check");
  const waiting = m.entries.filter((e) => e.status === "waiting").sort((a, b) => (a.position ?? 1e9) - (b.position ?? 1e9));
  const rows = [...first, ...askedNow, ...waiting];
  const shown = rows.slice(0, 10);
  return h(
    "section",
    { "data-key": "queue" },
    h("h2", null, "Now and next"),
    rows.length === 0
      ? h("p", { class: "muted" }, "Nothing is waiting to be verified.")
      : h(
          "ol",
          { class: "queue" },
          shown.map((entry) => {
            const request = asked(m, entry.key);
            return h(
              "li",
              { "data-key": entry.key },
              h("a", { href: detailsHref(entry.key) }, entry.title),
              h("span", { class: "muted" }, typeLabel(m.view, entry.type)),
              entry.status === "judging"
                ? statusMark("judging", current?.key === entry.key ? `Now: ${STEP[current.step] ?? current.step}` : "Being verified")
                : h("span", { class: request ? "asked" : "muted" }, request ? PENDING[request.action] : entry.position ? `${entry.position} in line` : "Waiting"),
            );
          }),
        ),
    rows.length > shown.length && h("p", null, h("a", { href: href("list", { status: "waiting" }) }, `All ${plural(waiting.length, "waiting one")}`)),
  );
}

export function eventRow(m, event, time) {
  const named = event.title ?? event.key;
  return h(
    "li",
    { "data-key": `${event.at} ${event.kind} ${event.key ?? ""} ${event.text}` },
    h("span", { class: "time" }, time),
    h("span", { class: `kind k-${event.kind}` }, EVENT[event.kind] ?? event.kind),
    h(
      "span",
      { class: "what" },
      named && (event.key && m.byKey.has(event.key) ? h("a", { href: detailsHref(event.key) }, named) : h("b", null, named)),
      named && " ",
      h("span", null, event.text),
      event.levelAfter !== undefined &&
        h(
          "span",
          { class: "muted" },
          event.levelBefore === undefined || event.levelBefore === event.levelAfter ? ` Level ${event.levelAfter}.` : ` Level ${event.levelBefore} → ${event.levelAfter}.`,
        ),
      event.url && " ",
      event.url && out(event.url, "Open"),
    ),
  );
}

function recent(m) {
  return h(
    "section",
    { "data-key": "recent" },
    h("h2", null, "Recent"),
    m.view.events.length === 0
      ? h("p", { class: "muted" }, "Nothing has happened yet.")
      : h("ul", { class: "events" }, m.view.events.slice(0, 15).map((event) => eventRow(m, event, when(event.at)))),
    m.view.events.length > 15 && h("p", null, h("a", { href: href("history") }, "All history")),
  );
}

const ACCOUNT_STATE = { ready: "Ready", limit: "At its limit", "sign-in": "Needs sign-in", error: "Did not answer", unknown: "Not checked yet" };
const WINDOW = { five_hour: "5-hour", seven_day: "weekly" };

function usage(name, window) {
  const over = Date.parse(window.resetsAt) <= Date.now();
  const percent = over ? 0 : Math.round(Math.min(1, Math.max(0, window.used)) * 100);
  const label = WINDOW[name] ?? name.replaceAll("_", " ");
  return h(
    "div",
    { class: "usage", "data-key": name },
    h("span", null, label),
    h("progress", { max: "100", value: String(percent), class: percent >= 90 ? "full" : percent >= 70 ? "high" : "", "aria-label": `${label} usage` }),
    h("span", { class: "percent" }, `${percent}%`),
    h("span", { class: "muted" }, over ? "started over" : ["resets ", when(window.resetsAt)]),
  );
}

function accounts(m) {
  const command = m.view.loginCommand;
  return h(
    "section",
    { "data-key": "accounts" },
    h("h2", null, "Claude accounts"),
    m.view.accounts.length === 0 && h("p", { class: "muted" }, "No account is signed in."),
    h(
      "ul",
      { class: "accounts" },
      m.view.accounts.map((account) => {
        const windows = Object.entries(account.windows);
        const line = command?.replaceAll("{account}", account.label);
        return h(
          "li",
          { "data-key": account.slug },
          h(
            "p",
            { class: "account" },
            h("b", null, account.label),
            h(
              "span",
              { class: `state a-${account.state}` },
              ACCOUNT_STATE[account.state] ?? account.state,
              account.state === "limit" && account.resetsAt && `, free again at ${clock(account.resetsAt)}`,
            ),
            account.inUse && h("span", { class: "inuse" }, "In use"),
            h("span", { class: "muted" }, `${plural(account.judged, "verification")}`),
          ),
          windows.length ? windows.map(([name, window]) => usage(name, window)) : h("p", { class: "muted" }, "No usage figures yet."),
          account.message && account.state !== "ready" && h("p", { class: "muted" }, account.message),
          account.state === "sign-in" &&
            line &&
            h("p", { class: "command" }, "Sign in again: run ", h("code", null, line), " ", h("button", { type: "button", class: "link", "data-action": "copy", "data-copy": line }, "Copy")),
        );
      }),
    ),
  );
}

function published(m) {
  const { provider } = m.view;
  return h(
    "p",
    { class: "muted foot", "data-key": "published" },
    provider.publishedAt ? ["Scores published ", when(provider.publishedAt), ". "] : "Scores not published yet. ",
    provider.publishedAt && provider.pendingPublish && "Newer ones are waiting to be published. ",
    out(provider.repoUrl, "All the files on GitHub"),
  );
}

export function overview(m) {
  return [
    headline(m),
    addBox(m),
    counts(m),
    forYou(m),
    h("div", { class: "columns", "data-key": "columns" }, h("div", { "data-key": "left" }, queue(m), recent(m)), h("div", { "data-key": "right" }, accounts(m), published(m))),
  ];
}
