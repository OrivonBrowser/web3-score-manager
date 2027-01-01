import { SUBJECTS } from "../src/types.ts";
import type { SourceEvaluation, Subject } from "../src/types.ts";
import type { LoadedEvaluation } from "../src/source.ts";
import { MAX_NAMES, validateSource } from "../src/validate.ts";
import type { Config } from "./config.ts";
import { GitError, cliArgs, git, pushMain, resetToOrigin } from "./git.ts";
import type { FileChange } from "./git.ts";
import { failed, run } from "./proc.ts";

// The judgements that wait for the owner. Each is one commit on its own branch (`attila-watch/...`), so what the owner approves is
// exactly what the watch judged, whether they do it in the panel or on GitHub.

const PREFIX = "attila-watch/";
const REFS = `refs/remotes/origin/${PREFIX}`;
const SCORE_FILE = /^provider\/scores\/([a-z]+)\/[a-z0-9-]+\.json$/;

export interface Proposal {
  branch: string;
  sha: string;
  subject: Subject;
  /** Relative to the clone. */
  file: string;
  evaluation: SourceEvaluation;
  reasons: string[];
}

/** The reasons a judgement is held, from the line its commit carries. */
export function heldReasons(message: string): string[] {
  const line = /^Held for review: (.+?)\.?$/m.exec(message)?.[1];
  return line === undefined ? [] : line.split("; ").filter((r) => r !== "");
}

async function readProposal(config: Config, branch: string, sha: string): Promise<Proposal | undefined> {
  const files = (await git(config, ["show", "--format=", "--name-only", sha])).split("\n");
  for (const file of files) {
    const subject = SCORE_FILE.exec(file)?.[1] as Subject | undefined;
    if (subject === undefined || !SUBJECTS.includes(subject)) continue;
    let value: unknown;
    try {
      value = JSON.parse(await git(config, ["show", `${sha}:${file}`]));
    } catch {
      continue;
    }
    const { evaluation } = validateSource(value, file, subject);
    if (evaluation === undefined) continue;
    return { branch, sha, subject, file, evaluation, reasons: heldReasons(await git(config, ["show", "-s", "--format=%B", sha])) };
  }
  return undefined;
}

/** Every held judgement GitHub still has a branch for, by branch. One the owner merged or closed there, deleting its branch, is gone. */
export async function fetchProposals(config: Config): Promise<Map<string, Proposal>> {
  await git(config, ["fetch", "--prune", "origin", `+refs/heads/${PREFIX}*:${REFS}*`]);
  const out = new Map<string, Proposal>();
  for (const line of (await git(config, ["for-each-ref", "--format=%(refname) %(objectname)", REFS])).split("\n")) {
    const [ref, sha] = line.split(" ");
    if (ref === undefined || sha === undefined) continue;
    const branch = `${PREFIX}${ref.slice(REFS.length)}`;
    const proposal = await readProposal(config, branch, sha);
    if (proposal !== undefined) out.set(branch, proposal);
  }
  return out;
}

const dropBranch = (config: Config, branch: string): Promise<string> => git(config, ["push", "origin", "--delete", `refs/heads/${branch}`], 180_000);

/** Puts a held judgement on main as it was judged, and returns the commit. A score that changed since then is not overwritten. */
export async function approve(config: Config, proposal: Proposal): Promise<string> {
  try {
    try {
      await git(config, ["cherry-pick", proposal.sha]);
    } catch {
      await git(config, ["cherry-pick", "--abort"]).catch(() => {});
      throw new GitError("the published score changed since this was judged: verify it again instead");
    }
    const check = await run(config.nodeBin, cliArgs(config, "check"), { cwd: config.repoDir, timeoutMs: 120_000 });
    if (failed(check)) throw new GitError("with this judgement the scores no longer pass their own check: verify it again instead");
    const sha = await pushMain(config);
    await dropBranch(config, proposal.branch).catch(() => {});
    return sha;
  } catch (e) {
    await resetToOrigin(config).catch(() => {});
    throw e;
  }
}

/** Turns a held judgement down: its branch goes, which closes its pull request. */
export async function discard(config: Config, branch: string): Promise<void> {
  if (!branch.startsWith(PREFIX)) throw new GitError("not a held judgement");
  await dropBranch(config, branch);
}

/** `text`, an evaluation file, with one of its lists replaced and everything else as it was written. */
const withList = (text: string, key: "names" | "ids", list: string[]): string => `${JSON.stringify({ ...(JSON.parse(text) as Record<string, unknown>), [key]: list }, null, 2)}\n`;

/** What taking `name`, or the identifier `id`, out of the published scores changes: a file that then covers nothing is deleted. */
export function withoutTarget(evaluations: readonly LoadedEvaluation[], target: { name?: string; id?: string }, read: (file: string) => string): FileChange[] {
  const out: FileChange[] = [];
  for (const { file, evaluation } of evaluations) {
    const key = target.name === undefined ? "ids" : "names";
    const gone = target.name ?? target.id;
    const list = evaluation[key];
    if (gone === undefined || list?.includes(gone) !== true) continue;
    const kept = list.filter((one) => one !== gone);
    out.push({ file, content: kept.length === 0 ? null : withList(read(file), key, kept) });
  }
  return out;
}

/** An evaluation file that also lists `name`: the name serves the version this evaluation already covers. */
export function withName(item: LoadedEvaluation, name: string, read: (file: string) => string): FileChange {
  const names = item.evaluation.names ?? [];
  if (names.length >= MAX_NAMES) throw new GitError(`that version is already scored, under ${MAX_NAMES} other names, which is the most one score can list`);
  if (names.length > 0) return { file: item.file, content: withList(read(item.file), "names", [...names, name]) };
  const raw = JSON.parse(read(item.file)) as Record<string, unknown>;
  // An evaluation with no names gets the list right after its ids, where every other file has it.
  const out = Object.fromEntries(Object.entries(raw).flatMap(([k, v]) => (k === "ids" ? [[k, v], ["names", [name]]] : [[k, v]])));
  return { file: item.file, content: `${JSON.stringify(out, null, 2)}\n` };
}
