// Building the page. Every string may come from a hostile site: it enters the page only as a text node or an attribute
// that cannot run, and an address becomes a link only when it is http or https.

export function h(tag, attrs, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attrs ?? {})) {
    if (value === undefined || value === null || value === false) continue;
    node.setAttribute(name, value === true ? "" : String(value));
  }
  for (const child of children.flat(Infinity)) {
    if (child === undefined || child === null || child === false || child === "") continue;
    node.append(child instanceof Node ? child : String(child));
  }
  return node;
}

export function safeUrl(url) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.href : undefined;
  } catch {
    return undefined;
  }
}

/** A link that leaves the panel, or plain text when the address is not one to follow. */
export function out(url, label, attrs = {}) {
  const href = safeUrl(url);
  return href === undefined
    ? h("span", attrs, label ?? url)
    : h("a", { ...attrs, href, target: "_blank", rel: "noopener noreferrer" }, label ?? url);
}

/** Makes `parent` hold `next`, keeping the nodes already there, so focus, scroll and open parts survive an update. */
export function morph(parent, next) {
  const old = new Map();
  for (const node of parent.childNodes) if (node.dataset?.key) old.set(node.dataset.key, node);
  let at = parent.firstChild;
  for (const wanted of next.flat(Infinity).filter(Boolean)) {
    const key = wanted.dataset?.key;
    const found = key ? old.get(key) : at && !at.dataset?.key ? at : undefined;
    if (found && found.nodeName === wanted.nodeName) {
      patch(found, wanted);
      if (found === at) at = at.nextSibling;
      else parent.insertBefore(found, at);
    } else parent.insertBefore(wanted, at);
  }
  while (at) {
    const after = at.nextSibling;
    at.remove();
    at = after;
  }
}

function patch(node, wanted) {
  if (node.nodeType !== Node.ELEMENT_NODE) {
    if (node.nodeValue !== wanted.nodeValue) node.nodeValue = wanted.nodeValue;
    return;
  }
  const keepsOpen = node.nodeName === "DETAILS";
  for (const { name } of [...node.attributes]) if (!wanted.hasAttribute(name) && !(keepsOpen && name === "open")) node.removeAttribute(name);
  for (const { name, value } of [...wanted.attributes]) if (node.getAttribute(name) !== value) node.setAttribute(name, value);
  morph(node, [...wanted.childNodes]);
  settle(node);
}

/** What the user can change holds its value apart from its attributes. */
export function settle(root) {
  const controls = root.matches?.("input, select") ? [root] : root.querySelectorAll("input, select");
  for (const control of controls) {
    if (control.type === "checkbox") control.checked = control.hasAttribute("checked");
    else if (control.nodeName === "SELECT") control.value = control.dataset.value ?? "";
    else if (control !== document.activeElement && control.dataset.value !== undefined) control.value = control.dataset.value;
  }
}
