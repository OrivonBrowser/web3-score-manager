import { canonicalise } from "./identifiers.ts";
import { MAX_NOTE, isMarkId, plainText } from "./mark-values.ts";
import { parseSignature, selectorOf } from "./signature.ts";
import type { ParsedSignature, TopLevelType } from "./signature.ts";
import { STANDARD, SUBJECTS, WARNING_KINDS, judgesContent } from "./types.ts";
import type { FunctionExplanation, Issue, Part, ProviderDescriptor, Security, SourceEvaluation, Subject, Trustlessity, Warning } from "./types.ts";

export const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** A lowercase ASCII host name (ENS or DNS, IDNA A-labels): two or more labels, at most 253 characters. */
const HOST_NAME = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** An IPNS key as the base36 CIDv1 of a libp2p key. */
const IPNS_KEY = /^k51[0-9a-z]{50,70}$/;

const IPNS_SCHEME = "ipns://";

/** The most names an evaluation lists: the 16 hosts a manifest can declare, its `domain` and 15 in `otherDomains`. */
export const MAX_NAMES = 16;

/** A name an evaluation may list: a host name, `ipns://<k51 key>` or `ipns://<DNSLink host>`. */
export function isWatchedName(name: string): boolean {
  if (name.startsWith(IPNS_SCHEME)) {
    const rest = name.slice(IPNS_SCHEME.length);
    return IPNS_KEY.test(rest) || isHost(rest);
  }
  return isHost(name);
}

/**
 * A host name whose last label is not all digits, which keeps IPv4 literals out, and is neither
 * `localhost` nor `orivon`, the loopback and internal origins no provider judges.
 */
function isHost(host: string): boolean {
  return host.length <= 253 && HOST_NAME.test(host) && !/(^|\.)[0-9]+$/.test(host) && !/(^|\.)(orivon|localhost)$/.test(host);
}

const SCALE: Record<Subject, { max: number; privacyAt: readonly number[] }> = {
  website: { max: 4, privacyAt: [4] },
  operation: { max: 5, privacyAt: [4, 5] },
  connection: { max: 3, privacyAt: [3] },
  integration: { max: 4, privacyAt: [4] },
};

const MAX_WARNINGS = 8;
const SECURITY_LEVELS = 4;
const JUDGES_CONTENT = "allowed only on a website or integration evaluation";

const PLAIN_TEXT = "must be plain text: no control, bidirectional, zero-width or unassigned character, and no separator but a plain space";
const EVIDENCE_PROTOCOLS = ["http:", "https:", "ipfs:", "ipns:"];

type Obj = Record<string, unknown>;

function isObj(value: unknown): value is Obj {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

class Collector {
  readonly issues: Issue[] = [];
  readonly file: string;
  constructor(file: string) {
    this.file = file;
  }
  add(path: string, message: string): void {
    this.issues.push({ file: this.file, path, message });
  }
  unknownFields(obj: Obj, known: readonly string[], path: string): void {
    for (const key of Object.keys(obj)) {
      if (!known.includes(key)) this.add(path ? `${path}.${key}` : key, "unknown field");
    }
  }
  /**
   * A string a person reads: `min` to `max` characters (code points of its Unicode form C) of plain text, read by the rule
   * Orivon's reader applies to it (`plainText`), and returned in that form. Orivon drops a whole evaluation for one string
   * it refuses, so each is refused here.
   */
  string(obj: Obj, key: string, path: string, min: number, max: number, required: boolean): string | undefined {
    const value = obj[key];
    const at = path ? `${path}.${key}` : key;
    if (value === undefined) {
      if (required) this.add(at, "required");
      return undefined;
    }
    if (typeof value !== "string") return void this.add(at, "must be a string");
    const text = plainText(value, min, max);
    if (text === undefined) {
      const length = Array.from(value.normalize("NFC")).length;
      this.add(at, length < min || length > max ? (min === max ? `must be ${min} characters` : `must be ${min} to ${max} characters`) : PLAIN_TEXT);
    }
    return text;
  }
}

export function realDate(value: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(Date.UTC(y, mo - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === mo - 1 && date.getUTCDate() === d;
}

function trustlessity(c: Collector, value: unknown, subject: Subject, path: string): Trustlessity | undefined {
  if (value === undefined) return void c.add(path, "required");
  if (!isObj(value)) return void c.add(path, "must be an object");
  c.unknownFields(value, ["level", "privacy"], path);
  const scale = SCALE[subject];
  const { level, privacy } = value;
  let ok = true;
  if (typeof level !== "number" || !Number.isInteger(level) || level < 1 || level > scale.max) {
    c.add(`${path}.level`, `must be an integer from 1 to ${scale.max} on the ${subject} scale`);
    ok = false;
  }
  if (privacy !== undefined && typeof privacy !== "boolean") {
    c.add(`${path}.privacy`, "must be true or false");
    ok = false;
  } else if (privacy === true && ok && !scale.privacyAt.includes(level as number)) {
    c.add(`${path}.privacy`, `privacy is allowed only at ${subject} level ${scale.privacyAt.join(" and ")}`);
    ok = false;
  }
  return ok ? { level: level as number, privacy: privacy === true } : undefined;
}

function canonicalId(c: Collector, value: unknown, subject: Subject, path: string): string | undefined {
  if (typeof value !== "string") return void c.add(path, "must be a string");
  const result = canonicalise(value, subject);
  if (!result.ok) return void c.add(path, result.message);
  return result.id;
}

function parts(c: Collector, value: unknown, subject: Subject, path: string): Part[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) return void c.add(path, "must be an array");
  if (value.length > 32) c.add(path, "at most 32 parts");
  const out: Part[] = [];
  value.slice(0, 32).forEach((item, i) => {
    const at = `${path}[${i}]`;
    if (!isObj(item)) return void c.add(at, "must be an object");
    c.unknownFields(item, ["name", "trustlessity", "note", "id"], at);
    const name = c.string(item, "name", at, 1, 80, true);
    const level = trustlessity(c, item.trustlessity, subject, `${at}.trustlessity`);
    const note = c.string(item, "note", at, 0, 300, false);
    const id = item.id === undefined ? undefined : canonicalId(c, item.id, subject, `${at}.id`);
    if (name === undefined || level === undefined) return;
    const part: Part = { name, trustlessity: level };
    if (note !== undefined) part.note = note;
    if (id !== undefined) part.id = id;
    out.push(part);
  });
  return out;
}

function watchedNames(c: Collector, value: unknown, subject: Subject | undefined): string[] | undefined {
  if (value === undefined) return undefined;
  if (subject !== undefined && subject !== "website") return void c.add("names", "allowed only on a website evaluation");
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_NAMES) return void c.add("names", `must be an array of 1 to ${MAX_NAMES} names`);
  const out: string[] = [];
  value.forEach((item, i) => {
    if (typeof item !== "string" || !isWatchedName(item)) {
      return void c.add(`names[${i}]`, "must be a lowercase host name, ipns://<k51 key> or ipns://<DNSLink host>");
    }
    if (out.includes(item)) return void c.add(`names[${i}]`, `${item} is listed twice`);
    out.push(item);
  });
  return out;
}

function warnings(c: Collector, value: unknown, subject: Subject | undefined): Warning[] | undefined {
  if (value === undefined) return undefined;
  if (subject !== undefined && !judgesContent(subject)) return void c.add("warnings", JUDGES_CONTENT);
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_WARNINGS) {
    return void c.add("warnings", `must be an array of 1 to ${MAX_WARNINGS} warnings; leave the field out to warn of nothing`);
  }
  const out: Warning[] = [];
  value.forEach((item, i) => {
    const at = `warnings[${i}]`;
    if (!isObj(item)) return void c.add(at, "must be an object");
    c.unknownFields(item, ["kind", "note"], at);
    const kind = item.kind;
    const known = WARNING_KINDS.find((each) => each === kind);
    if (known === undefined) return void c.add(`${at}.kind`, `must be one of ${WARNING_KINDS.join(", ")}`);
    const note = c.string(item, "note", at, 0, MAX_NOTE, false);
    const warning: Warning = { kind: known };
    if (note !== undefined && note !== "") warning.note = note;
    out.push(warning);
  });
  return out;
}

const FUNCTION_KEYS = ["selector", "signature", "params", "does", "note", "calls", "show", "movesValue", "grantsPower"];
const SELECTOR = /^0x[0-9a-f]{8}$/;
const PARAM_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,31}$/;
const MAX_FUNCTIONS = 64;
const MAX_DOES = 100;
const MAX_FUNCTION_NOTE = 300;
export const MAX_PLACEHOLDERS = 4;
const SHOW_FORM = "dns-name";

/** Text from a file as a message shows it: quoted, at most 80 characters, and nothing but printable ASCII. */
function printable(text: string): string {
  return JSON.stringify(text.slice(0, 80).replace(/[^\x20-\x7e]/g, "?"));
}

/** What `calls` is: the name of the one param of type `bytes[]`, or undefined when it breaks a rule (reported) or the function is unreadable already. */
function callsParam(c: Collector, value: unknown, at: string, params: string[] | undefined, parsed: ParsedSignature | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") return void c.add(at, "must be the name of one param of type bytes[]");
  if (params === undefined || parsed === undefined || !parsed.ok) return undefined;
  const index = params.indexOf(value);
  if (index < 0) return void c.add(at, `${printable(value)} names no param of the function`);
  const type = parsed.types[index]?.text;
  if (type !== "bytes[]") return void c.add(at, `${value} is a ${type} param; calls names a bytes[] param`);
  return value;
}

/** What `show` is: the object when every entry is sound, and the names whose entries are, which are the ones a `does` placeholder may use. */
function shownParams(
  c: Collector,
  value: unknown,
  at: string,
  params: string[] | undefined,
  parsed: ParsedSignature | undefined,
): { show?: Record<string, "dns-name">; usable: ReadonlySet<string> } {
  const usable = new Set<string>();
  if (value === undefined) return { usable };
  if (!isObj(value) || Object.keys(value).length === 0) {
    c.add(at, `must be an object mapping a param name to "${SHOW_FORM}"; leave the field out to show nothing`);
    return { usable };
  }
  const entries: [string, "dns-name"][] = [];
  for (const [name, form] of Object.entries(value)) {
    const where = PARAM_NAME.test(name) ? `${at}.${name}` : `${at}[${printable(name)}]`;
    let sound = true;
    if (form !== SHOW_FORM) {
      c.add(where, `must be "${SHOW_FORM}", the one form there is`);
      sound = false;
    }
    if (params !== undefined && parsed?.ok) {
      const index = params.indexOf(name);
      const type = parsed.types[index]?.text;
      if (index < 0) {
        c.add(where, `${printable(name)} names no param of the function`);
        sound = false;
      } else if (type !== "bytes") {
        c.add(where, `${name} is a ${type} param; ${SHOW_FORM} is for a bytes param`);
        sound = false;
      }
    } else sound = false;
    if (sound) {
      usable.add(name);
      entries.push([name, SHOW_FORM]);
    }
  }
  return entries.length === Object.keys(value).length ? { show: Object.fromEntries(entries), usable } : { usable };
}

/** The rule a `does` sentence breaks, or undefined: each `{name}` is a param a person reads as one value, and no other brace is there. */
export function placeholderProblem(does: string, params: string[], types: TopLevelType[], shown: ReadonlySet<string>): string | undefined {
  const named = [...does.matchAll(/\{([^{}]*)\}/g)];
  if (named.length > MAX_PLACEHOLDERS) return `holds ${named.length} placeholders; at most ${MAX_PLACEHOLDERS}`;
  for (const [, name = ""] of named) {
    const at = params.indexOf(name);
    if (at < 0) return `{${name}} names no param`;
    const type = types[at];
    if (type !== undefined && !type.fillable && !shown.has(name)) {
      return `{${name}} is a ${type.text} param; only an address, bool, string, uintN, intN, bytesN or a bytes param that show marks "${SHOW_FORM}" can fill a placeholder`;
    }
  }
  if (/[{}]/.test(does.replace(/\{[^{}]*\}/g, ""))) return "has a { or } that is not a {param} placeholder";
  return undefined;
}

/** One entry of `functions`: every rule it breaks is reported, and the caller names the function in each message. */
function explainedFunction(c: Collector, item: unknown, at: string, seen: Map<string, string>): FunctionExplanation | undefined {
  if (!isObj(item)) return void c.add(at, "must be an object");
  c.unknownFields(item, FUNCTION_KEYS, at);

  const signature = c.string(item, "signature", at, 1, 256, true);
  const parsed = signature === undefined ? undefined : parseSignature(signature);
  if (parsed !== undefined && !parsed.ok) c.add(`${at}.signature`, parsed.message);

  let selector: string | undefined;
  if (item.selector === undefined) c.add(`${at}.selector`, "required");
  else if (typeof item.selector !== "string" || !SELECTOR.test(item.selector)) c.add(`${at}.selector`, "must be 0x and 8 lowercase hex characters");
  else {
    selector = item.selector;
    if (parsed?.ok && signature !== undefined && selector !== selectorOf(signature)) {
      c.add(`${at}.selector`, `is not the first 4 bytes of the keccak-256 of the signature, which are ${selectorOf(signature)}`);
    }
    const first = seen.get(selector);
    if (first !== undefined) c.add(`${at}.selector`, `${selector} is already explained by ${first}`);
    else seen.set(selector, at);
  }

  let params: string[] | undefined;
  if (item.params === undefined) c.add(`${at}.params`, "required");
  else if (!Array.isArray(item.params)) c.add(`${at}.params`, "must be an array of names, one for each top-level type of the signature");
  else {
    const names: string[] = [];
    item.params.forEach((name, i) => {
      if (typeof name !== "string" || !PARAM_NAME.test(name)) return void c.add(`${at}.params[${i}]`, "must be 1 to 32 characters of letters, digits and _, not starting with a digit");
      if (names.includes(name)) return void c.add(`${at}.params[${i}]`, `${name} is named twice`);
      names.push(name);
    });
    if (parsed?.ok && item.params.length !== parsed.types.length) {
      c.add(`${at}.params`, `must hold one name for each of the signature's ${parsed.types.length} top-level types, not ${item.params.length}`);
    } else if (names.length === item.params.length) params = names;
  }

  const calls = callsParam(c, item.calls, `${at}.calls`, params, parsed);
  const { show, usable } = shownParams(c, item.show, `${at}.show`, params, parsed);

  const does = c.string(item, "does", at, 1, MAX_DOES, true);
  if (does !== undefined && parsed?.ok && params !== undefined) {
    const problem = placeholderProblem(does, params, parsed.types, usable);
    if (problem !== undefined) c.add(`${at}.does`, problem);
  }
  const note = c.string(item, "note", at, 1, MAX_FUNCTION_NOTE, false);
  for (const key of ["movesValue", "grantsPower"] as const) {
    if (item[key] === undefined) c.add(`${at}.${key}`, "required");
    else if (typeof item[key] !== "boolean") c.add(`${at}.${key}`, "must be true or false");
  }
  if (signature === undefined || selector === undefined || params === undefined || does === undefined) return undefined;
  return {
    selector,
    signature,
    params,
    does,
    ...(note !== undefined && { note }),
    ...(calls !== undefined && { calls }),
    ...(show !== undefined && { show }),
    movesValue: item.movesValue === true,
    grantsPower: item.grantsPower === true,
  };
}

function functions(c: Collector, value: unknown, subject: Subject | undefined): FunctionExplanation[] | undefined {
  if (value === undefined) return undefined;
  if (subject !== undefined && subject !== "operation") return void c.add("functions", "allowed only on an operation evaluation");
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_FUNCTIONS) {
    return void c.add("functions", `must be an array of 1 to ${MAX_FUNCTIONS} functions; leave the field out to explain nothing`);
  }
  const out: FunctionExplanation[] = [];
  const seen = new Map<string, string>();
  value.forEach((item, i) => {
    const at = `functions[${i}]`;
    const start = c.issues.length;
    const explained = explainedFunction(c, item, at, seen);
    const named = isObj(item) && typeof item.signature === "string" ? `function ${printable(item.signature)}: ` : "";
    for (const issue of c.issues.slice(start)) issue.message = `${named}${issue.message}`;
    if (explained !== undefined) out.push(explained);
  });
  return out;
}

const CODE_HASH = /^0x[0-9a-f]{64}$/;

/** `codeHash`: the code the watch judged, kept in the source file so a later run can tell the code changed. It is never built into a bucket. */
function codeHash(c: Collector, value: unknown, subject: Subject | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (subject !== undefined && subject !== "operation") return void c.add("codeHash", "allowed only on an operation evaluation");
  if (typeof value !== "string" || !CODE_HASH.test(value)) return void c.add("codeHash", "must be 0x and 64 lowercase hex characters");
  return value;
}

export const MAX_NAME_CALLS = 16;
const NAME_CALL_HASH = /^sha256:[0-9a-f]{64}$/;

/** `nameCalls`: the hashes of the declarations this provider confirms, each once, in the form Orivon's reader takes. */
function nameCalls(c: Collector, value: unknown, subject: Subject | undefined): string[] | undefined {
  if (value === undefined) return undefined;
  if (subject !== undefined && subject !== "operation") return void c.add("nameCalls", "allowed only on an operation evaluation");
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_NAME_CALLS) {
    return void c.add("nameCalls", `must be an array of 1 to ${MAX_NAME_CALLS} hashes; leave the field out to confirm nothing`);
  }
  const out: string[] = [];
  value.forEach((item, i) => {
    if (typeof item !== "string" || !NAME_CALL_HASH.test(item)) return void c.add(`nameCalls[${i}]`, "must be sha256: and 64 lower-case hexadecimal digits");
    if (out.includes(item)) return void c.add(`nameCalls[${i}]`, `${item} is listed twice`);
    out.push(item);
  });
  return out;
}

function security(c: Collector, value: unknown, subject: Subject | undefined): Security | undefined {
  if (value === undefined) return undefined;
  if (subject !== undefined && !judgesContent(subject)) return void c.add("security", JUDGES_CONTENT);
  if (!isObj(value)) return void c.add("security", "must be an object: { level, note? }");
  c.unknownFields(value, ["level", "note"], "security");
  const level = value.level;
  const note = c.string(value, "note", "security", 0, MAX_NOTE, false);
  if (typeof level !== "number" || !Number.isInteger(level) || level < 1 || level > SECURITY_LEVELS) {
    return void c.add("security.level", `must be an integer from 1 to ${SECURITY_LEVELS}`);
  }
  return note !== undefined && note !== "" ? { level, note } : { level };
}

function markId(c: Collector, value: unknown, subject: Subject | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (subject !== undefined && !judgesContent(subject)) return void c.add("mark", JUDGES_CONTENT);
  if (!isMarkId(value)) return void c.add("mark", "must be the id of one of the provider's marks: a lower-case word of at most 24 characters");
  return value;
}

function evidence(c: Collector, value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) return void c.add("evidence", "must be an array");
  if (value.length > 10) c.add("evidence", "at most 10 entries");
  const out: string[] = [];
  value.slice(0, 10).forEach((item, i) => {
    const at = `evidence[${i}]`;
    if (typeof item !== "string") return void c.add(at, "must be a string");
    const address = plainText(item, 1, 2048);
    if (address === undefined || /\s/.test(address)) return void c.add(at, "must be one address of at most 2048 plain characters, with no space");
    let url: URL;
    try {
      url = new URL(address);
    } catch {
      return void c.add(at, "must be an absolute http, https, ipfs or ipns address");
    }
    if (!EVIDENCE_PROTOCOLS.includes(url.protocol) || (url.host === "" && url.pathname.replace(/^\/+/, "") === "")) {
      return void c.add(at, "must be an absolute http, https, ipfs or ipns address");
    }
    out.push(address);
  });
  return out;
}

export function validateProvider(value: unknown, file: string): { provider?: ProviderDescriptor; issues: Issue[] } {
  const c = new Collector(file);
  if (!isObj(value)) {
    c.add("(root)", "must be a JSON object");
    return { issues: c.issues };
  }
  c.unknownFields(value, ["standard", "name", "bucketHexChars", "about"], "");
  if (value.standard !== STANDARD) c.add("standard", `must be exactly "${STANDARD}"`);
  const name = c.string(value, "name", "", 1, 80, true);
  const n = value.bucketHexChars;
  // Orivon refuses wider buckets: most would hold one known site, so a request would name it.
  const nOk = n === 1 || n === 2;
  if (!nOk) c.add("bucketHexChars", "must be 1 or 2");
  const about = c.string(value, "about", "", 1, 2048, false);
  if (about !== undefined && /\s/.test(about)) c.add("about", "must be one address with no whitespace");
  if (c.issues.length > 0 || name === undefined || !nOk) return { issues: c.issues };
  const provider: ProviderDescriptor = { standard: STANDARD, name, bucketHexChars: n };
  if (about !== undefined) provider.about = about;
  return { provider, issues: [] };
}

/** `dirSubject` is the subject directory the file lives in; omit it for a file not yet placed. */
export function validateSource(
  value: unknown,
  file: string,
  dirSubject?: Subject,
): { evaluation?: SourceEvaluation; issues: Issue[] } {
  const c = new Collector(file);
  if (!isObj(value)) {
    c.add("(root)", "must be a JSON object");
    return { issues: c.issues };
  }
  c.unknownFields(
    value,
    ["subject", "ids", "names", "name", "version", "evaluated", "trustlessity", "summary", "operations", "connections", "evidence", "functions", "nameCalls", "codeHash", "warnings", "security", "mark"],
    "",
  );

  let subject: Subject | undefined;
  if (value.subject === undefined) c.add("subject", "required");
  else if (!SUBJECTS.includes(value.subject as Subject)) c.add("subject", `must be one of ${SUBJECTS.join(", ")}`);
  else if (dirSubject !== undefined && value.subject !== dirSubject) {
    c.add("subject", `is "${String(value.subject)}" but the file is under scores/${dirSubject}/`);
  } else subject = value.subject as Subject;

  const ids: string[] = [];
  if (value.ids === undefined) c.add("ids", "required");
  else if (!Array.isArray(value.ids)) c.add("ids", "must be an array");
  else {
    if (value.ids.length < 1 || value.ids.length > 8) c.add("ids", "must hold 1 to 8 identifiers");
    const seen = new Set<string>();
    value.ids.slice(0, 8).forEach((raw, i) => {
      const id = subject ? canonicalId(c, raw, subject, `ids[${i}]`) : undefined;
      if (id === undefined) return;
      if (seen.has(id)) return void c.add(`ids[${i}]`, `${id} is listed twice`);
      seen.add(id);
      ids.push(id);
    });
  }

  const watched = watchedNames(c, value.names, subject);
  const name = c.string(value, "name", "", 1, 80, true);
  const version = c.string(value, "version", "", 0, 40, false);
  const evaluated = c.string(value, "evaluated", "", 1, 10, true);
  if (evaluated !== undefined && !realDate(evaluated)) c.add("evaluated", "must be a real date, YYYY-MM-DD");
  const level = subject ? trustlessity(c, value.trustlessity, subject, "trustlessity") : undefined;
  const summary = c.string(value, "summary", "", 0, 600, false);

  let operations: Part[] | undefined;
  let connections: Part[] | undefined;
  if (value.operations !== undefined || value.connections !== undefined) {
    if (subject !== undefined && subject !== "website") {
      c.add(value.operations !== undefined ? "operations" : "connections", "allowed only on a website evaluation");
    } else {
      operations = parts(c, value.operations, "operation", "operations");
      connections = parts(c, value.connections, "connection", "connections");
    }
  }
  const links = evidence(c, value.evidence);
  const explained = functions(c, value.functions, subject);
  const confirmed = nameCalls(c, value.nameCalls, subject);
  const judgedCode = codeHash(c, value.codeHash, subject);
  const warned = warnings(c, value.warnings, subject);
  const secured = security(c, value.security, subject);
  const marked = markId(c, value.mark, subject);

  if (c.issues.length > 0 || !subject || !name || !evaluated || !level) return { issues: c.issues };
  const evaluation: SourceEvaluation = { subject, ids, name, evaluated, trustlessity: level };
  if (watched !== undefined) evaluation.names = watched;
  if (version !== undefined) evaluation.version = version;
  if (summary !== undefined) evaluation.summary = summary;
  if (operations !== undefined) evaluation.operations = operations;
  if (connections !== undefined) evaluation.connections = connections;
  if (links !== undefined) evaluation.evidence = links;
  if (explained !== undefined) evaluation.functions = explained;
  if (confirmed !== undefined) evaluation.nameCalls = confirmed;
  if (judgedCode !== undefined) evaluation.codeHash = judgedCode;
  if (warned !== undefined) evaluation.warnings = warned;
  if (secured !== undefined) evaluation.security = secured;
  if (marked !== undefined) evaluation.mark = marked;
  return { evaluation, issues: [] };
}

/**
 * An identifier listed by two evaluations is an error, reported on the later file. A name may be
 * listed by several: a new build of a full evaluation goes into a new file that lists the same names.
 */
export function findDuplicateIds(list: { file: string; evaluation: SourceEvaluation }[]): Issue[] {
  const issues: Issue[] = [];
  const owner = new Map<string, string>();
  for (const { file, evaluation } of list) {
    evaluation.ids.forEach((value, i) => {
      const first = owner.get(value);
      if (first !== undefined && first !== file) {
        issues.push({ file, path: `ids[${i}]`, message: `${value} is already listed by ${first}` });
      } else owner.set(value, file);
    });
  }
  return issues;
}
