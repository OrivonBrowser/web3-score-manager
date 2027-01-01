import { readFileSync } from "node:fs";
import path from "node:path";
import { isWatchedName } from "../src/validate.ts";
import type { Config } from "./config.ts";
import { run } from "./proc.ts";

/**
 * Every flag of the judge's command line, in one place. Adjust here after a live test; the
 * orchestrator builds the rest of the command around them.
 */
export const JUDGE_ENV = [
  "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1",
  "DISABLE_AUTOUPDATER=1",
  "DISABLE_TELEMETRY=1",
  "DISABLE_ERROR_REPORTING=1",
];
export const JUDGE_SETTINGS = '{"disableAllHooks":true,"permissions":{"blockReadsOutsideWorkingDirectories":true}}';

/** The flags of `claude`, in the order the spec gives them. */
export function judgeFlags(model: string, maxTurns: number, schemaMin: string): string[] {
  return [
    "-p",
    "--model",
    model,
    "--restricted",
    "--tools",
    "Read,Grep,Glob",
    "--disallowedTools",
    "mcp__*",
    "--permission-mode",
    "dontAsk",
    "--strict-mcp-config",
    "--disable-slash-commands",
    "--no-session-persistence",
    "--max-turns",
    String(maxTurns),
    "--settings",
    JUDGE_SETTINGS,
    "--output-format",
    "json",
    "--json-schema",
    schemaMin,
  ];
}

export interface JudgePaths {
  /** The job directory. */
  dir: string;
  input: string;
}

export interface JudgeParams {
  name: string;
  cid: string;
  today: string;
  /** A site never judged: the prompt then says that there is no earlier evaluation. */
  first?: boolean;
}

/** The only words the prompt of a site never judged holds that the prompt of a judged one does not. */
export const NO_EARLIER_EVALUATION =
  "Attila has never judged this site: there is no `previous-evaluation.json` and no `previous/`, `facts.md` lists no added, removed or changed files, `sameAsBefore` is false, and `name` is the site's own name for itself, as its page shows it. `repositories.json` is there instead.\n\n";

/** The name and CID are values the watch has validated, never site text; they are the only things put into the prompt. */
export function renderPrompt(template: string, p: JudgeParams): string {
  const fixed = `ipfs://${p.cid}`;
  if (p.name !== fixed && !p.name.split(", ").every(isWatchedName)) throw new Error("the name is not a watched name");
  if (!/^[a-z0-9]{10,100}$/.test(p.cid)) throw new Error("the CID is not a plain lowercase string");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(p.today)) throw new Error("today is not a date");
  return template.replaceAll("{{earlier}}", p.first === true ? NO_EARLIER_EVALUATION : "").replaceAll("{{name}}", p.name).replaceAll("{{cid}}", p.cid).replaceAll("{{today}}", p.today);
}

/** The website judge's schema as one line of JSON, as `--json-schema` takes it. A contract's is `readContractSchema` (contract-judge.ts). */
export function readSchema(appDir: string): string {
  const file = path.join(appDir, "watch", "judge", "schema.json");
  return JSON.stringify(JSON.parse(readFileSync(file, "utf8")));
}

export function readTemplate(appDir: string): string {
  return readFileSync(path.join(appDir, "watch", "judge", "prompt.md"), "utf8");
}

/** The program and arguments that run the judge inside the sandbox as the judge user. */
export function judgeCommand(config: Config, job: JudgePaths, schemaMin: string): { command: string; args: string[] } {
  const args = [
    "-n",
    "-u",
    config.judgeUser,
    "--preserve-env=CLAUDE_CODE_OAUTH_TOKEN",
    "--",
    config.srtBin,
    "--settings",
    path.join(job.dir, "srt-judge.json"),
    "--",
    "env",
    `HOME=${job.dir}/home`,
    `TMPDIR=${job.dir}/tmp`,
    `CLAUDE_CONFIG_DIR=${job.dir}/home/.claude`,
    `CLAUDE_CODE_TMPDIR=${job.dir}/tmp`,
    ...JUDGE_ENV,
    "timeout",
    String(config.judgeTimeoutS),
    config.claudeBin,
    ...judgeFlags(config.model, config.maxTurns, schemaMin),
  ];
  return { command: "sudo", args };
}

/**
 * The judge's command with no sudo and no sandbox, on the signed-in account of the machine it runs on: for a dry run by hand
 * on a machine that has no judge user (contract-dry-run.ts). The flags are the same, so the answer is the one the sandboxed
 * judge would give; what is missing is the isolation, so only a contract the person running it chose is read this way.
 */
export function directJudgeCommand(config: Config, _job: JudgePaths, schemaMin: string): { command: string; args: string[] } {
  const home = process.env.HOME ?? "/";
  return { command: "env", args: [`HOME=${home}`, ...JUDGE_ENV, "timeout", String(config.judgeTimeoutS), config.claudeBin, ...judgeFlags(config.model, config.maxTurns, schemaMin)] };
}

export interface JudgeRun {
  ok: boolean;
  /** Why it did not produce an answer; never holds the answer. */
  error?: string;
  /** The judge could not be reached or used (usage limit, API error, sign-in), which says nothing about the site. */
  unavailable?: boolean;
  stdout: string;
  stderr: string;
  answer?: unknown;
  costUsd?: number;
  turns?: number;
}

/** The fields of Claude Code's JSON result that the watch reads. */
export interface JudgeOutput {
  structured_output?: unknown;
  is_error?: unknown;
  subtype?: unknown;
  terminal_reason?: unknown;
  result?: unknown;
  total_cost_usd?: unknown;
  num_turns?: unknown;
}

/** Claude Code's own words for a judge that cannot be used right now, whatever the site holds. */
const UNAVAILABLE_TEXT = /usage limit|rate limit|limit reached|hit your .*limit|out of (credits|usage)|overloaded|not logged in|please run \/login|invalid (api key|bearer|token)|authentication/i;

/**
 * Why a run without a structured answer failed, and whether the judge itself was at fault: an API
 * error, a limit or a sign-in problem fails every site the same way and must not use up a build's tries.
 */
export function judgeFailure(parsed: JudgeOutput, exitCode: number | null): { error: string; unavailable: boolean } {
  const reason = [parsed.terminal_reason, parsed.subtype].find((v) => typeof v === "string") as string | undefined;
  let why = reason?.slice(0, 60) ?? `exit code ${exitCode}`;
  const message = typeof parsed.result === "string" ? parsed.result : "";
  // On an error, `result` is Claude Code's own message ("Not logged in"); a long one may quote the site, so only a short one is kept.
  if (parsed.is_error === true && message !== "" && message.length <= 120) why += `: ${message}`;
  const unavailable = parsed.is_error === true && (reason === "api_error" || UNAVAILABLE_TEXT.test(message.slice(0, 400)));
  return unavailable ? { error: `the judge is unavailable (${why})`, unavailable } : { error: `the judge gave no structured answer (${why})`, unavailable };
}

/**
 * Runs the judge with the prompt on stdin and reads its structured answer from the JSON the CLI prints. The schema is the
 * one the prompt asks the answer in (the website's or a contract's); `build` is the sandboxed command unless a dry run says otherwise.
 */
export async function runJudge(config: Config, job: JudgePaths, prompt: string, schemaMin: string, build: typeof judgeCommand = judgeCommand): Promise<JudgeRun> {
  const { command, args } = build(config, job, schemaMin);
  const env: Record<string, string> = { PATH: process.env.PATH ?? "/usr/bin:/bin" };
  if (config.oauthToken !== undefined) env.CLAUDE_CODE_OAUTH_TOKEN = config.oauthToken;
  const result = await run(command, args, {
    cwd: job.input,
    env,
    stdin: prompt,
    timeoutMs: (config.judgeTimeoutS + 60) * 1000,
    maxStdout: 2 * 1024 * 1024,
    maxStderr: 64 * 1024,
  });
  const base = { stdout: result.stdout, stderr: result.stderr };
  if (result.spawnError) return { ok: false, error: "the judge could not be started", ...base };
  if (result.timedOut || result.code === 124) return { ok: false, error: "the judge ran out of time", ...base };
  if (result.stdoutTruncated) return { ok: false, error: "the judge's output was too large", ...base };
  let parsed: JudgeOutput;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    return { ok: false, error: `the judge exited with code ${result.code} and printed no JSON`, ...base };
  }
  const costUsd = typeof parsed.total_cost_usd === "number" ? parsed.total_cost_usd : undefined;
  const turns = typeof parsed.num_turns === "number" ? parsed.num_turns : undefined;
  if (parsed.structured_output === undefined || parsed.is_error === true) {
    return { ok: false, ...judgeFailure(parsed, result.code), costUsd, turns, ...base };
  }
  return { ok: true, answer: parsed.structured_output, costUsd, turns, ...base };
}
