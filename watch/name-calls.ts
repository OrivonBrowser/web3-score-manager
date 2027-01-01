import path from "node:path";
import type { Deps, EntryVerdict } from "../src/name-call-evaluate.ts";
import { planEvaluations } from "../src/name-call-evaluation.ts";
import { evaluateManifest, networkDeps } from "../src/name-call-run.ts";
import type { Config } from "./config.ts";
import { readRegularFile } from "./fsutil.ts";
import type { CommitInput } from "./git.ts";
import { clip, log } from "./log.ts";

// A watched build that is an Orivon app may declare, in its `.well-known/orivon.json`, the contracts of a name system its name-resolution integration
// uses. The watch reads them against their verified source and the chain on its own (src/name-call-evaluate.ts) and lists each confirmed
// hash in `nameCalls` of the contract's operation evaluation, in the commit that carries the build's judgement. No model is involved:
// the verdict, the hash and the evaluation come from code, and a declaration that fails the reading gets nothing.

const MANIFEST_MAX_BYTES = 1024 * 1024;
const REASONS_SHOWN = 3;

export interface NameCallPlan {
  /** The operation evaluations to commit: the whole new text of each file that changes. */
  files: { file: string; content: string }[];
  /** One line for each declared entry, for the commit, the pull request and the message to the owner. */
  lines: string[];
}

function linesOf(integration: string, verdicts: readonly EntryVerdict[]): string[] {
  return verdicts.map((verdict) => {
    const where = `${integration} ${verdict.namespace ?? "?"} ${verdict.address ?? `entry ${verdict.index}`}`;
    if (verdict.verdict === "confirmed") return clip(`${where}: confirmed (${verdict.functions ?? 0} calls, block ${verdict.block?.number ?? "?"})`, 200);
    const shown = verdict.reasons.slice(0, REASONS_SHOWN).map((reason) => `${reason.code}${reason.function === undefined ? "" : ` ${reason.function}`}`);
    const more = verdict.reasons.length > REASONS_SHOWN ? ` and ${verdict.reasons.length - REASONS_SHOWN} more` : "";
    return clip(`${where}: refused, ${shown.join(", ")}${more}`, 200);
  });
}

/**
 * The name calls a built site declares, read and turned into the evaluations that list the confirmed ones. Undefined when the build has no
 * readable `orivon.json` or declares no `contracts`. Nothing is written: the files are returned for the commit.
 */
export async function planNameCalls(
  config: Pick<Config, "repoDir" | "stateDir">,
  siteDir: string,
  today: string,
  deps: Deps = networkDeps({ cacheDir: path.join(config.stateDir, "solc"), log }),
): Promise<NameCallPlan | undefined> {
  const bytes = readRegularFile(path.join(siteDir, ".well-known", "orivon.json"), MANIFEST_MAX_BYTES);
  if (bytes === null) return undefined;
  let manifest: unknown;
  try {
    manifest = JSON.parse(bytes.toString("utf8"));
  } catch {
    log("the build's orivon.json is not JSON, so its name calls are not read");
    return undefined;
  }
  const reports = await evaluateManifest(manifest, undefined, deps);
  if (reports.length === 0) return undefined;
  const planned = planEvaluations(path.join(config.repoDir, "provider"), reports.flatMap((report) => report.entries), today);
  const files = new Map<string, string>();
  for (const one of planned) if (one.content !== undefined) files.set(one.file, one.content);
  return {
    files: [...files].map(([file, content]) => ({ file, content })),
    lines: reports.flatMap((report) => linesOf(report.integration, report.entries)),
  };
}

/**
 * The commit of a judgement with the name calls of the judged build added to it. A build that declares none, or whose declarations could not be
 * read at all (a node, the source service or a compiler is down), leaves the commit as it was: the judgement never fails for them.
 */
export async function attachNameCalls(
  config: Pick<Config, "repoDir" | "stateDir">,
  siteDir: string,
  today: string,
  input: CommitInput,
  deps?: Deps,
): Promise<{ input: CommitInput; lines: string[] }> {
  let plan: NameCallPlan | undefined;
  try {
    plan = await planNameCalls(config, siteDir, today, deps);
  } catch (e) {
    log(`the build's name calls could not be read: ${clip((e as Error).message, 150)}`);
    return { input, lines: [] };
  }
  if (plan === undefined) return { input, lines: [] };
  const body = `${input.body}\n\nName calls the build declares, read by the watch:\n${plan.lines.map((line) => `- ${line}`).join("\n")}`;
  return { input: { ...input, body, extra: [...(input.extra ?? []), ...plan.files] }, lines: plan.lines };
}
