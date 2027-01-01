import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { contractFacts, contractIdOf, networkFactsDeps } from "../src/contract-facts.ts";
import { DEFAULT_NODES, fetchPost, rpcCaller } from "../src/name-call-chain.ts";
import { loadConfig, secretsOf } from "./config.ts";
import { readContractSchema } from "./contract-judge.ts";
import { readLabel } from "./contract-proof.ts";
import type { ContractEnv, ContractEntry, ContractOutcome } from "./contract-run.ts";
import { MAX_DEPENDENCIES, judgeTree, newTreeRun } from "./contract-tree.ts";
import { directJudgeCommand, runJudge } from "./judge.ts";
import { log } from "./log.ts";
import { emptyState } from "./state.ts";
import { formatContractJudged } from "./telegram.ts";

// One contract and what it relies on through the watch's own step (contract-run.ts, contract-tree.ts) with the real facts and the real
// judge command, and nothing filed: for each contract the evaluation, the pull request text and the owner's message are written below
// --out/<slug>/, and summary.json lists them all, which may not be inside provider/. The judge runs with no sandbox, as the signed-in
// account of this machine, so use it by hand on a contract you chose.
//
//   node watch/contract-dry-run.ts <caip10:eip155:chain:0xaddress> --out <dir> [--slug <slug>] [--own]
//       [--rpc <url> --rpc <url>] [--sourcify <url>]... [--etherscan <url>] [--judges <n>]
//
// The last four point the facts at other nodes and services than the watch's own, such as a local chain and a stand-in for the
// source services (watch/test/contract-e2e-support.ts); a contract on a chain the watch has no nodes for needs --rpc twice. A
// --sourcify given twice is tried in order, the next one for a contract the one before holds no source for: a stand-in for the
// contract under test first, then the real service for what it relies on. --judges is how many contracts the judge may read
// (the listed one and the most it may rely on).

const USAGE = "usage: node watch/contract-dry-run.ts <caip10:eip155:chain:0xaddress> --out <dir> [--slug <slug>] [--own] [--rpc <url> --rpc <url>] [--sourcify <url>]... [--etherscan <url>] [--judges <n>]";

/** What a source service not holding the contract looks like, as opposed to one that could not be asked or a source that fails. */
const ABSENT = ["no-source", "etherscan-no-key"];

export async function main(argv: string[], env: Record<string, string | undefined> = process.env): Promise<number> {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { out: { type: "string" }, slug: { type: "string" }, own: { type: "boolean" }, rpc: { type: "string", multiple: true }, sourcify: { type: "string", multiple: true }, etherscan: { type: "string" }, judges: { type: "string" } } });
  if (positionals.length !== 1 || values.out === undefined) {
    process.stderr.write(`${USAGE}\n`);
    return 2;
  }
  const { id, chain } = contractIdOf(positionals[0] as string);
  const out = path.resolve(values.out);
  const config = loadConfig({ ...env, STATE_DIR: path.join(out, "state"), JOBS_DIR: path.join(out, "jobs"), REPO_DIR: env.REPO_DIR ?? path.resolve(import.meta.dirname, ".."), ATTILA_WATCH_DRY_RUN: "1", KEEP_JOBS: "1000" });
  if (`${out}${path.sep}`.startsWith(`${path.join(config.repoDir, "provider")}${path.sep}`)) throw new Error("--out is inside provider/: a dry run never writes there");
  mkdirSync(out, { recursive: true });

  const judges = values.judges === undefined ? MAX_DEPENDENCIES + 1 : Number(values.judges);
  if (!Number.isInteger(judges) || judges < 1) {
    process.stderr.write(`${USAGE}\n`);
    return 2;
  }
  const nodes = values.rpc === undefined || values.rpc.length === 0 ? DEFAULT_NODES : { ...DEFAULT_NODES, [chain]: values.rpc };
  const sources: (string | undefined)[] = values.sourcify === undefined || values.sourcify.length === 0 ? [undefined] : values.sourcify;
  const entry: ContractEntry = { id, slug: values.slug ?? `dry-${id.slice(-8)}`, ...(values.own === true ? { own: true as const } : {}) };
  const keep = (slug: string, file: string, text: string): void => {
    mkdirSync(path.join(out, slug), { recursive: true });
    writeFileSync(path.join(out, slug, file), text);
  };
  const slugOf = (file: string): string => path.basename(file, ".json");
  const contracts: ContractEnv = {
    config,
    state: emptyState(),
    secrets: secretsOf(config),
    async facts(contract, dir) {
      let facts: Awaited<ReturnType<typeof contractFacts>> | undefined;
      for (const sourcify of sources) {
        const deps = networkFactsDeps(contractIdOf(contract).chain, { cacheDir: path.join(config.stateDir, "solc"), etherscanKey: config.etherscanApiKey, log, rpc: values.rpc, ...(sourcify === undefined ? {} : { sourcify }), ...(values.etherscan === undefined ? {} : { etherscan: values.etherscan }) });
        facts = await contractFacts(contract, deps, dir);
        if (facts.verified || !ABSENT.includes(facts.reason)) break;
      }
      return facts;
    },
    call: rpcCaller(nodes, fetchPost()),
    judge: (job, prompt) => runJudge(config, { dir: job.dir, input: job.input }, prompt, readContractSchema(config.appDir), directJudgeCommand),
    async land(input) {
      keep(slugOf(input.file), "evaluation.json", input.content);
      keep(slugOf(input.file), "commit.md", `${input.subject}\n\n${input.body}\n`);
      return "(dry run: nothing was committed)";
    },
    async hold(branch, input, body) {
      keep(slugOf(input.file), "evaluation.json", input.content);
      keep(slugOf(input.file), "pr.md", `branch: ${branch}\n\n# ${input.subject}\n\n${body}\n`);
      return undefined;
    },
    judgesLeft: { count: judges },
  };

  const outcomes: ContractOutcome[] = [];
  const walked = await judgeTree(contracts, newTreeRun([entry]), entry, new Date(), async (outcome) => void outcomes.push(outcome));
  const rows = outcomes.map((outcome) => {
    if (outcome.kind === "idle") return { id: outcome.id, slug: outcome.slug, kind: outcome.kind, why: outcome.why };
    if (outcome.kind === "failed") return { id: outcome.id, slug: outcome.slug, kind: outcome.kind, reason: outcome.reason, ...(outcome.costUsd === undefined ? {} : { costUsd: outcome.costUsd }) };
    const { message, record } = outcome;
    keep(outcome.slug, "telegram.html", `${formatContractJudged(message)}\n`);
    return {
      id: outcome.id,
      slug: outcome.slug,
      kind: outcome.kind,
      identifier: outcome.what.identifier,
      basis: outcome.what.basis,
      action: message.action,
      reasons: message.reasons,
      level: message.newEval.trustlessity.level,
      relies: record.relies,
      via: record.via,
      proofs: record.proofs === undefined ? "none named" : record.proofs.map((proof) => ({ power: proof.power, held: proof.held, reads: proof.reads.map((read) => ({ call: readLabel(read), expect: read.expect })), why: proof.why })),
      repaired: message.repaired === true,
      functions: { explained: message.explained, leftOut: message.refused },
      concerns: message.concerns,
      summary: message.newEval.summary,
      turns: message.turns,
      costUsd: message.costUsd,
    };
  });
  const root = rows.find((row) => row.id === id && row.kind === "done");
  const costUsd = rows.reduce((sum, row) => sum + ("costUsd" in row && typeof row.costUsd === "number" ? row.costUsd : 0), 0);
  const summary = { root: id, rootLevel: root !== undefined && "level" in root ? root.level : undefined, ...(walked.unavailable === undefined ? {} : { unavailable: walked.unavailable }), costUsd, contracts: rows, wrote: out };
  writeFileSync(path.join(out, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  return root === undefined ? 1 : 0;
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  process.exitCode = await main(process.argv.slice(2));
}
