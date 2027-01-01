import { h } from "./dom.js";
import { href } from "./model.js";
import { levelText, plural } from "./words.js";

export function types(m) {
  return [
    h("h1", { "data-key": "title" }, "Types"),
    m.view.types.length === 0 && h("p", { class: "empty", "data-key": "empty" }, "No types are described yet."),
    h(
      "div",
      { class: "types", "data-key": "types" },
      m.view.types.map((type) =>
        h(
          "section",
          { "data-key": type.type },
          h("h2", null, type.label),
          h("p", null, type.description),
          h(
            "p",
            { class: "numbers" },
            (type.published > 0 || type.adding === "link") && h("a", { href: href("list", { type: type.type }) }, `${type.published} scored`),
            type.inside > 0 && h("span", null, `${plural(type.inside, "part")} judged inside websites`),
          ),
          h("p", { class: "how" }, type.adding === "link" ? "Add one by pasting its link on the Overview." : "Scored as a part of another type, not added by link."),
          h("h3", null, "Levels"),
          h("dl", { class: "scale" }, type.levels.map((l) => [h("dt", null, levelText(type.type, l.level)), h("dd", null, l.meaning)])),
          h("h3", null, "Privacy"),
          h("p", null, type.privacy),
          h("h3", null, "Filed under"),
          h("p", { class: "codes" }, type.identifiers.map((id) => h("code", null, id))),
          type.examples.length > 0 && [h("h3", null, "Examples"), h("ul", { class: "examples" }, type.examples.map((x) => h("li", null, x)))],
        ),
      ),
    ),
  ];
}
