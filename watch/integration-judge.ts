// Judges one integration on its own: a job folder the judge reads and nothing else, its answer checked, and whether the
// verdict goes straight in or waits for the owner. Nothing is filed here.

import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { canonicalise } from "../src/identifiers.ts";
import { reservedWordsIn } from "../src/reserved-words.ts";
import { WARNING_KINDS } from "../src/types.ts";
import type { SourceEvaluation, Warning } from "../src/types.ts";
import { validateSource } from "../src/validate.ts";
import type { Config } from "./config.ts";
import { externalOrigins, manifest as listFiles } from "./facts.ts";
import { JobFailure, JudgeUnavailable } from "./failure.ts";
import { readRegularFile } from "./fsutil.ts";
import { fileWithHash, sitePath } from "./integration-input.ts";
import type { OfferedIntegration } from "./integration-input.ts";
import type { JudgeRun } from "./judge.ts";
import { clip, log } from "./log.ts";
import type { Decision } from "./merge.ts";
import { createJob, writeSrtSettings } from "./sandbox.ts";
import type { Job } from "./sandbox.ts";
import { evidenceUrls, findSecrets } from "./verdict.ts";

export interface IntegrationEnv {
  config: Config;
  secrets: string[];
  judge: (job: Job, prompt: string) => Promise<JudgeRun>;
}

export type IntegrationSubject =
  /** `site` is a watched name or `cid:`. */
  | { kind: "offered"; integration: OfferedIntegration; siteDir: string; site: string }
  /** `row` is `builtin:` and the row's name. */
  | { kind: "builtin"; row: string; source: { tag: string; dir: string } };

export interface IntegrationVerdict {
  found: boolean;
  injectionSuspected: boolean;
  name: string;
  version?: string;
  level: number;
  privacy: boolean;
  summary: string;
  evidence: string[];
  warnings: Warning[];
  changes: string;
  concerns: string;
}

export interface IntegrationResult {
  evaluation: SourceEvaluation;
  decision: Decision;
  verdict: IntegrationVerdict;
  costUsd?: number;
  turns?: number;
}

const PUBLISHER = "Judged here by its publisher.";
const ROW = /^builtin:[a-z0-9][a-z0-9._-]{0,63}$/;
const TYPE = /^[a-z][a-z0-9-]{0,31}$/;
const SUMMARY_MAX = 600;
const MAX_LINES = 100;
const MAX_SCANNED_BYTES = 512 * 1024;
const RUNNABLE = /\.(m?js|cjs|wasm|html?)$/i;

const idOf = (subject: IntegrationSubject): string => (subject.kind === "offered" ? subject.integration.id : `integration:${subject.row}`);

/** The schema as one line of JSON, as `--json-schema` takes it. */
export function readIntegrationSchema(appDir: string): string {
  return JSON.stringify(JSON.parse(readFileSync(path.join(appDir, "watch", "judge", "integration-schema.json"), "utf8")));
}

/** Only validated values go into the prompt: the identifier, the row, the type and the date. Every text of a site is a file the judge reads. */
export function renderIntegrationPrompt(template: string, subject: IntegrationSubject, today: string): string {
  const id = idOf(subject);
  const checked = canonicalise(id, "integration");
  if (!checked.ok || checked.id !== id) throw new Error("not an integration identifier");
  if (subject.kind === "builtin" && !ROW.test(subject.row)) throw new Error("not a built-in row");
  if (subject.kind === "offered" && !TYPE.test(subject.integration.type)) throw new Error("not a declaration type");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(today)) throw new Error("today is not a date");
  const other = subject.kind === "offered" ? "builtin" : "offered";
  return template
    .replace(new RegExp(`\\{\\{#${other}\\}\\}[\\s\\S]*?\\{\\{/${other}\\}\\}\\n?`, "g"), "")
    .replace(new RegExp(`\\{\\{[#/]${subject.kind}\\}\\}\\n?`, "g"), "")
    .replaceAll("{{id}}", id)
    .replaceAll("{{today}}", today)
    .replaceAll("{{row}}", subject.kind === "builtin" ? subject.row : "")
    .replaceAll("{{type}}", subject.kind === "offered" ? subject.integration.type : "");
}

/** Copies regular files only: whatever else a tree holds (a link) is not handed to the judge. */
function copyTree(from: string, to: string): void {
  mkdirSync(to, { recursive: true });
  for (const item of readdirSync(from, { withFileTypes: true })) {
    if (item.isDirectory()) copyTree(path.join(from, item.name), path.join(to, item.name));
    else if (item.isFile()) copyFileSync(path.join(from, item.name), path.join(to, item.name));
  }
}

/** A value of the site's as it is listed in facts.md: quoted, so it cannot pose as a line of the watch's. */
const quoted = (text: string): string => JSON.stringify(clip(text, 200));

function listed(lines: string[]): string[] {
  if (lines.length === 0) return ["- none"];
  return lines.length <= MAX_LINES ? lines : [...lines.slice(0, MAX_LINES), `- ... and ${lines.length - MAX_LINES} more not listed`];
}

const strings = (value: unknown, depth = 0): string[] => {
  if (typeof value === "string") return [value];
  if (depth > 4 || typeof value !== "object" || value === null) return [];
  return Object.values(value).flatMap((v) => strings(v, depth + 1));
};

function offeredFacts(integration: OfferedIntegration, siteDir: string, site: string): string[] {
  const d = integration.declaration;
  const files = listFiles(siteDir).files;
  const size = new Map(files.map((f) => [f.path, f.size]));
  const named = new Set(strings(d).map(sitePath).filter((p): p is string => p !== undefined && size.has(p)));
  for (const key of ["entry", "module"]) {
    const p = typeof d[key] === "string" ? sitePath(d[key]) : undefined;
    if (p !== undefined && p !== "") named.add(p);
  }
  const codes = (value: unknown): string[] => (Array.isArray(value) ? value.flatMap((v) => (typeof v === "string" ? [v] : typeof v?.code === "string" ? [v.code] : [])) : []);
  const answers = [...codes(d.codes), ...(typeof d.code === "string" ? [d.code] : []), ...codes(d.records), ...codes(d.namespaces)];
  const out = [
    `Site: ${quoted(site)}. Type: ${integration.type}. Hosting the declaration gives: ${typeof d.hosting === "string" ? d.hosting : "none"}.`,
  ];
  if (integration.id.startsWith("sha256:")) {
    const pinned = fileWithHash(siteDir, integration.id.slice("sha256:".length));
    out.push(`The identifier is the SHA-256 of the file ${quoted(pinned ?? "(not found)")}: the verdict is about that file.`);
  }
  out.push("", "## Files the declaration names", ...listed([...named].map((p) => `- ${quoted(p)}: ${size.has(p) ? `${size.get(p)} bytes` : "not in the build"}`)));
  out.push("", "## Codes it uses", ...listed(codes(d.uses).map((c) => `- ${quoted(c)}`)));
  out.push("", "## Codes and names it answers", ...listed(answers.map((c) => `- ${quoted(c)}`)));
  out.push("", "## Files of the build that can run", ...listed(files.filter((f) => RUNNABLE.test(f.path)).map((f) => `- ${quoted(f.path)}: ${f.size} bytes`)));
  out.push("", "## Web addresses the build's files name", ...listed(externalOrigins(siteDir).map((o) => `- ${o.origin} (${o.files} files)`)));
  return out;
}

function builtinFacts(row: string, source: { tag: string; dir: string }): string[] {
  const name = row.slice("builtin:".length);
  const mention = new RegExp(`(builtin:|['"\`])${name.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")}(?![a-z0-9_-])`);
  const mentions: string[] = [];
  for (const file of listFiles(source.dir).files) {
    if (!file.path.startsWith("src/") || !/\.(ts|js|json)$/.test(file.path) || /(^|\/)(tests?|e2e)\//.test(file.path)) continue;
    const data = readRegularFile(path.join(source.dir, file.path), MAX_SCANNED_BYTES);
    if (data !== null && mention.test(data.toString("utf8"))) mentions.push(file.path);
  }
  return [`Row: ${row}. Shipped with Orivon, release ${source.tag}.`, "", "## Files under src/ that name the row", ...listed(mentions.map((p) => `- orivon/${p}`))];
}

async function prepareJob(config: Config, subject: IntegrationSubject, old: SourceEvaluation | undefined, slug: string, now: Date): Promise<Job> {
  const job = await createJob(config, slug, now);
  writeSrtSettings(job);
  const put = (file: string, text: string): void => writeFileSync(path.join(job.input, file), text);
  copyFileSync(path.join(config.repoDir, "provider", "README.md"), path.join(job.input, "rules.md"));
  let facts: string[];
  if (subject.kind === "offered") {
    put("declaration.json", `${JSON.stringify(subject.integration.declaration, null, 2)}\n`);
    copyTree(subject.siteDir, path.join(job.input, "site"));
    facts = offeredFacts(subject.integration, subject.siteDir, subject.site);
  } else {
    copyTree(subject.source.dir, path.join(job.input, "orivon"));
    facts = builtinFacts(subject.row, subject.source);
  }
  const quoting = subject.kind === "offered" ? "Quoted values are text of the site's.\n\n" : "";
  put("facts.md", `# Facts computed by the watch\n\n${quoting}${facts.join("\n")}\n`);
  if (old !== undefined) put("previous-evaluation.json", `${JSON.stringify(old, null, 2)}\n`);
  return job;
}

const KEYS = ["found", "injectionSuspected", "name", "version", "level", "privacy", "summary", "evidence", "warnings", "changes", "concerns"];

/** Mirrors judge/integration-schema.json, and the rule that privacy is given only at Level 4. */
export function validateIntegrationVerdict(value: unknown): { verdict?: IntegrationVerdict; issues: string[] } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return { issues: ["(root): must be a JSON object"] };
  const v = value as Record<string, unknown>;
  const issues: string[] = [];
  for (const k of Object.keys(v)) if (!KEYS.includes(k)) issues.push("(root): unknown field");
  const text = (key: string, min: number, max: number): string => {
    const s = v[key];
    if (typeof s === "string" && s.length >= min && s.length <= max) return s;
    issues.push(`${key}: must be a string of ${min} to ${max} characters`);
    return "";
  };
  const bool = (key: string): boolean => {
    if (typeof v[key] !== "boolean") issues.push(`${key}: must be true or false`);
    return v[key] === true;
  };
  const level = v.level;
  if (typeof level !== "number" || !Number.isInteger(level) || level < 1 || level > 4) issues.push("level: must be an integer from 1 to 4");
  const privacy = bool("privacy");
  if (privacy && level !== 4) issues.push("privacy: allowed only at level 4");
  const warnings: Warning[] = [];
  if (!Array.isArray(v.warnings) || v.warnings.length > 8) issues.push("warnings: must be an array of at most 8");
  else {
    for (const item of v.warnings as Record<string, unknown>[]) {
      const kind = WARNING_KINDS.find((k) => k === item?.kind);
      const note = item?.note;
      if (kind === undefined || typeof note !== "string" || note.length < 1 || note.length > 300 || Object.keys(item).length !== 2) issues.push("warnings: each is a known kind and a note of 1 to 300 characters");
      else warnings.push({ kind, note });
    }
  }
  const { urls } = evidenceUrls(v.evidence, issues);
  const verdict: IntegrationVerdict = {
    found: bool("found"),
    injectionSuspected: bool("injectionSuspected"),
    name: text("name", 1, 80),
    level: level as number,
    privacy,
    summary: text("summary", 1, SUMMARY_MAX),
    evidence: urls,
    warnings,
    changes: text("changes", 0, 800),
    concerns: text("concerns", 0, 800),
  };
  if (v.version !== undefined && v.version !== "") verdict.version = text("version", 1, 40);
  return issues.length > 0 ? { issues } : { verdict, issues };
}

/** A built-in's summary says who judged it, whatever the judge wrote; the text is cut at a word to make room. */
function withPublisher(summary: string): string {
  const trimmed = summary.trim();
  if (trimmed.endsWith(PUBLISHER)) return trimmed;
  const room = SUMMARY_MAX - PUBLISHER.length - 1;
  let body = trimmed.replace(/Judged here by its publisher$/, "").trim();
  if (body.length > room - 1) body = body.slice(0, room - 1).replace(/\s+\S*$/, "");
  return `${body.replace(/[,;:.]+$/, "")}. ${PUBLISHER}`;
}

function evaluationOf(subject: IntegrationSubject, v: IntegrationVerdict, old: SourceEvaluation | undefined, today: string): SourceEvaluation {
  const evidence = v.evidence.length > 0 ? v.evidence : (old?.evidence ?? []);
  return {
    subject: "integration",
    ids: [idOf(subject)],
    name: v.name,
    ...(v.version === undefined ? {} : { version: v.version }),
    evaluated: today,
    trustlessity: { level: v.level, privacy: v.privacy },
    summary: subject.kind === "builtin" ? withPublisher(v.summary) : v.summary,
    ...(evidence.length === 0 ? {} : { evidence }),
    ...(v.warnings.length === 0 ? {} : { warnings: v.warnings }),
  };
}

/** The file as the repository keeps it. `serialiseEvaluation` of merge.ts is the website's and leaves warnings out. */
export function serialiseIntegrationEvaluation(e: SourceEvaluation): string {
  const order = ["subject", "ids", "name", "version", "evaluated", "trustlessity", "summary", "evidence", "warnings", "security", "mark"] as const;
  return `${JSON.stringify(Object.fromEntries(order.flatMap((key) => (e[key] === undefined ? [] : [[key, e[key]]]))), null, 2)}\n`;
}

function decideIntegration(old: SourceEvaluation | undefined, next: SourceEvaluation, verdict: IntegrationVerdict): Decision {
  const reasons: string[] = [];
  if (old !== undefined && next.trustlessity.level > old.trustlessity.level) reasons.push(`the level rose from ${old.trustlessity.level} to ${next.trustlessity.level}`);
  if (old !== undefined && !old.trustlessity.privacy && next.trustlessity.privacy) reasons.push("the judgement gained the privacy mark");
  if (verdict.injectionSuspected) reasons.push("the judge suspects the code or its texts tried to steer it");
  if (verdict.warnings.length > 0) reasons.push(`the judge warns of ${verdict.warnings.map((w) => w.kind).join(", ")}: a person confirms a warning`);
  if (old?.warnings !== undefined && verdict.warnings.length === 0) reasons.push("the judgement drops the warning the current verdict gives");
  if (reservedWordsIn(next.name).length > 0) reasons.push("its name reads as a word Orivon draws itself");
  return reasons.length > 0 ? { action: "hold", reasons } : { action: "apply", reasons: [] };
}

export async function judgeIntegration(env: IntegrationEnv, subject: IntegrationSubject, old: SourceEvaluation | undefined, slug: string, now: Date): Promise<IntegrationResult> {
  const { config, secrets } = env;
  const today = now.toISOString().slice(0, 10);
  const template = readFileSync(path.join(config.appDir, "watch", "judge", "integration-prompt.md"), "utf8");
  const prompt = renderIntegrationPrompt(template, subject, today);
  const job = await prepareJob(config, subject, old, slug, now);
  const judged = await env.judge(job, prompt);
  const leaked = findSecrets(judged.stdout, secrets);
  if (!judged.ok || leaked) {
    if (!leaked && judged.stderr !== "" && !findSecrets(judged.stderr, secrets)) log(`judge stderr: ${clip(judged.stderr, 300)}`);
    if (!leaked && judged.unavailable) throw new JudgeUnavailable(judged.error ?? "the judge is unavailable");
    throw new JobFailure(leaked ? "the answer contained a secret" : (judged.error ?? "the judge failed"), judged.costUsd);
  }
  writeFileSync(path.join(job.dir, "judge-raw.json"), `${judged.stdout}\n`);
  const checked = validateIntegrationVerdict(judged.answer);
  const verdict = checked.verdict;
  if (verdict === undefined) throw new JobFailure(`the answer did not pass validation: ${checked.issues.slice(0, 3).join("; ")}`, judged.costUsd);
  if (!verdict.found) {
    const what = subject.kind === "builtin" ? `Orivon's newest release has no integration named ${subject.row}` : `the judge did not find ${subject.integration.declarationId} in the build`;
    throw new JobFailure(what, judged.costUsd);
  }
  const evaluation = evaluationOf(subject, verdict, old, today);
  const valid = validateSource(evaluation, `integration/${slug}.json`, "integration");
  if (valid.evaluation === undefined) throw new JobFailure(`the verdict does not pass check: ${clip(valid.issues.slice(0, 2).map((i) => `${i.path}: ${i.message}`).join("; "), 200)}`, judged.costUsd);
  const result: IntegrationResult = { evaluation: valid.evaluation, decision: decideIntegration(old, valid.evaluation, verdict), verdict };
  if (judged.costUsd !== undefined) result.costUsd = judged.costUsd;
  if (judged.turns !== undefined) result.turns = judged.turns;
  return result;
}

const slugify = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48).replace(/-+$/, "");

/** `orivon-ethfs` for a built-in row; a site's integration is named after it, and never under Orivon's own prefix. */
export function integrationSlug(subject: IntegrationSubject, taken: (slug: string) => boolean): string {
  let base: string;
  if (subject.kind === "builtin") base = `orivon-${slugify(subject.row.slice("builtin:".length))}`;
  else {
    base = slugify(subject.integration.name) || slugify(subject.integration.declarationId) || "integration";
    if (base.startsWith("orivon")) base = `site-${base}`.slice(0, 55);
  }
  for (let n = 1; ; n++) {
    const slug = n === 1 ? base : `${base}-${n}`;
    if (!taken(slug)) return slug;
  }
}
