import { spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import type { Server } from "node:http";
import { createServer as createNetServer } from "node:net";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import path from "node:path";
import solc from "solc";
import { contractFacts, networkFactsDeps } from "../../src/contract-facts.ts";
import { fetchPost, keccakHex, rpcCaller } from "../../src/name-call-chain.ts";
import { compilerLoader } from "../../src/name-call-source.ts";
import type { Compiler, CompilerLoader } from "../../src/name-call-source.ts";
import { tempDir } from "../../test/support.ts";
import type { ContractEntry } from "../contract-run.ts";
import { main } from "../run.ts";
import type { RunParts } from "../run.ts";
import type { JudgeRun } from "../judge.ts";

// The parts of the end-to-end test of the contract judging (contract-e2e.test.ts): a local chain (anvil), a local stand-in for the
// source services, a local bare git repository with a clone the watch works in, and the fakes for the judge, the pull request, Telegram
// and the publication. Everything else is the watch's own code, run as the watch runs it.

export const APP_DIR = path.resolve(import.meta.dirname, "..", "..");
const FIXTURES = path.join(import.meta.dirname, "fixtures");

export const readFixture = <T>(...parts: string[]): T => JSON.parse(readFileSync(path.join(FIXTURES, ...parts), "utf8")) as T;

/** Why the test cannot run on this machine, or undefined when it can. One line. */
export function skipReason(): string | undefined {
  if (process.env.ATTILA_E2E !== "1") return "set ATTILA_E2E=1 to run it (it needs anvil from Foundry)";
  const found = spawnSync(anvilBin(), ["--version"], { stdio: "ignore" });
  if (found.error !== undefined || found.status !== 0) return `anvil is not installed (looked for ${anvilBin()}); install Foundry to run it`;
  return undefined;
}

const anvilBin = (): string => process.env.ANVIL_BIN ?? "anvil";

// ---- compilers ----------------------------------------------------------------------------------------------------------------

const SOLC_CACHE = process.env.ATTILA_E2E_SOLC_CACHE ?? path.join(homedir(), ".cache", "attila-e2e-solc");
const held = new Map<string, Compiler>();

/**
 * The compiler of a version: the bundled one for its own, any other from SOLC_CACHE. A release not there yet is fetched once, through
 * the watch's own loader, which checks it against solc-bin's published SHA-256. The store pins solc 0.8.25 and the tool bundles
 * another, so the store's code can be recompiled only with that release.
 */
export const compilers: CompilerLoader = async (version) => {
  const known = held.get(version);
  if (known !== undefined) return known;
  let compiler: Compiler;
  if (solc.version().startsWith(`${version}.`) || solc.version() === version) compiler = solc;
  else {
    const file = path.join(SOLC_CACHE, `soljson-v${version}.js`);
    compiler = existsSync(file) ? solc.setupMethods(createRequire(import.meta.url)(file)) : await compilerLoader(SOLC_CACHE)(version);
  }
  held.set(version, compiler);
  return compiler;
};

/** The bundled compiler's release in the spelling a source service gives (`0.8.28+commit.7893614a`). */
export const bundledVersion = (): string => solc.version().replace(/\.Emscripten.*$/, "");

export interface Built {
  creation: string;
  runtime: string;
}

/** A standard JSON input compiled by `version`; every contract of it, by file and name. */
export async function compile(version: string, input: unknown): Promise<Record<string, Record<string, Built>>> {
  const compiler = await compilers(version);
  const request = { ...(input as object), settings: { ...((input as { settings?: object }).settings ?? {}), outputSelection: { "*": { "*": ["evm.bytecode.object", "evm.deployedBytecode.object"] } } } };
  const output = JSON.parse(compiler.compile(JSON.stringify(request))) as { errors?: { severity: string; formattedMessage: string }[]; contracts?: Record<string, Record<string, { evm: { bytecode: { object: string }; deployedBytecode: { object: string } } }>> };
  const failed = (output.errors ?? []).find((e) => e.severity === "error");
  if (failed !== undefined || output.contracts === undefined) throw new Error(`the test source does not compile: ${failed?.formattedMessage ?? "no output"}`);
  return Object.fromEntries(Object.entries(output.contracts).map(([file, byName]) => [file, Object.fromEntries(Object.entries(byName).map(([name, c]) => [name, { creation: `0x${c.evm.bytecode.object}`, runtime: `0x${c.evm.deployedBytecode.object}` }]))]));
}

// ---- the chain ----------------------------------------------------------------------------------------------------------------

export interface Chain {
  /** Two addresses of the one node: the watch asks two nodes and needs them to agree. */
  nodes: [string, string];
  rpc<T = unknown>(method: string, params?: unknown[]): Promise<T>;
  /** Sends a transaction from the first dev account and returns the address it created, when it created one. */
  send(tx: { to?: string; data: string }): Promise<string | undefined>;
  /** Deploys creation code (and constructor arguments) and returns the new address. */
  deploy(creation: string, ...addressArguments: string[]): Promise<string>;
  /** Mines past the 64 blocks anvil counts as not yet final, so the watch's pinned block holds every change made so far. */
  settle(): Promise<void>;
  setCode(address: string, code: string): Promise<void>;
  code(address: string): Promise<string>;
  stop(): Promise<void>;
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createNetServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });
}

const post = async (url: string, method: string, params: unknown[]): Promise<unknown> => {
  const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const reply = (await response.json()) as { result?: unknown; error?: { message?: string } };
  if (reply.error !== undefined) throw new Error(`${method}: ${reply.error.message ?? "an error"}`);
  return reply.result;
};

/**
 * A fresh anvil on chain id 1, on a free port: with no fork (the test reads nothing of mainnet), or a fork of the node at `fork` for a
 * dry run of a contract that relies on contracts that are really there. It is stopped by `stop()` and when this process exits. It
 * mines only when told: anvil's own automining runs after `eth_sendTransaction` has answered, so a receipt asked for at once
 * is sometimes not there yet (one send in a few hundred).
 */
export async function startChain(options: { fork?: string } = {}): Promise<Chain> {
  const port = await freePort();
  const forked = options.fork === undefined ? [] : ["--fork-url", options.fork, "--retries", "5"];
  const child: ChildProcess = spawn(anvilBin(), ["--chain-id", "1", "--host", "127.0.0.1", "--port", String(port), "--no-mining", "--silent", ...forked], { stdio: "ignore" });
  const kill = (): void => void child.kill("SIGTERM");
  process.once("exit", kill);
  const url = `http://127.0.0.1:${port}`;
  const rpc = <T>(method: string, params: unknown[] = []): Promise<T> => post(url, method, params) as Promise<T>;
  for (let waited = 0; ; waited += 100) {
    try {
      if ((await rpc<string>("eth_chainId")) === "0x1") break;
    } catch {
      // not listening yet
    }
    if (child.exitCode !== null || waited > 20_000) throw new Error("anvil did not start");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const sender = (await rpc<string[]>("eth_accounts"))[0] as string;
  const send: Chain["send"] = async (tx) => {
    const hash = await rpc<string>("eth_sendTransaction", [{ from: sender, gas: "0x7a1200", ...tx }]);
    await rpc("anvil_mine", ["0x1"]);
    const receipt = await rpc<{ status: string; contractAddress: string | null } | null>("eth_getTransactionReceipt", [hash]);
    if (receipt === null || receipt.status !== "0x1") throw new Error("a transaction of the test failed");
    return receipt.contractAddress ?? undefined;
  };
  return {
    nodes: [url, `${url}/?node=2`],
    rpc,
    send,
    async deploy(creation, ...addressArguments) {
      const address = await send({ data: `${creation}${addressArguments.map((a) => a.slice(2).toLowerCase().padStart(64, "0")).join("")}` });
      if (address === undefined) throw new Error("the deployment made no contract");
      return address.toLowerCase();
    },
    async settle() {
      await rpc("anvil_mine", ["0x46"]);
    },
    async setCode(address, code) {
      await rpc("anvil_setCode", [address, code]);
      await rpc("anvil_mine", ["0x46"]);
    },
    code: (address) => rpc<string>("eth_getCode", [address, "latest"]),
    async stop() {
      process.removeListener("exit", kill);
      if (child.exitCode !== null) return;
      const gone = new Promise<void>((resolve) => child.once("exit", () => resolve()));
      child.kill("SIGTERM");
      await gone;
    },
  };
}

/** The store, deployed through the CREATE2 deployer with the transaction its build wrote; the address and the code hash must be the build's. */
export async function deployStore(chain: Chain): Promise<{ address: string; runtime: string }> {
  const build = readFixture<{ to: string; data: string; address: string; runtimeCodeHash: string }>("e2e", "store-deploy.json");
  await chain.send({ to: build.to, data: build.data });
  const address = build.address.toLowerCase();
  const runtime = await chain.code(address);
  if (keccakHex(runtime) !== build.runtimeCodeHash) throw new Error(`the deployed store's code hash is ${keccakHex(runtime)}, not the build's ${build.runtimeCodeHash}`);
  return { address, runtime };
}

// ---- the source services ------------------------------------------------------------------------------------------------------

/** What a source service answers for a verified contract: the compiler, the contract and the standard JSON input it compiles from. */
export interface SourceRecord {
  compilerVersion: string;
  fullyQualifiedName: string;
  name: string;
  stdJsonInput: unknown;
}

export interface Standin {
  /** Sourcify's base address (`<base>/v2/contract/<chain>/<address>`). */
  sourcify: string;
  /** Etherscan's API address. */
  etherscan: string;
  /** The contract at `address` has this verified source; `undefined` takes it away. */
  hold(address: string, record: SourceRecord | undefined): void;
  /** Every address asked of either service, in order, as `<service> <address>`. */
  asked: string[];
  stop(): Promise<void>;
}

/** Sourcify's contract endpoint and Etherscan's `getsourcecode`, for the sources the test holds, and "not found" or "not verified" for the rest. */
export async function startStandin(): Promise<Standin> {
  const sources = new Map<string, SourceRecord>();
  const asked: string[] = [];
  const server: Server = createHttpServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://stand-in.test");
    const json = (status: number, body: unknown): void => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    };
    const sourcify = /^\/server\/v2\/contract\/(\d+)\/(0x[0-9a-fA-F]{40})$/.exec(url.pathname);
    if (sourcify !== null) {
      const address = (sourcify[2] as string).toLowerCase();
      asked.push(`sourcify ${address}`);
      const record = sources.get(address);
      if (record === undefined) return json(404, { customCode: "contract_not_found", message: `Contract ${address} is not verified` });
      return json(200, {
        match: "exact_match",
        chainId: sourcify[1],
        address,
        compilation: { compilerVersion: record.compilerVersion, fullyQualifiedName: record.fullyQualifiedName, name: record.name },
        stdJsonInput: record.stdJsonInput,
      });
    }
    if (url.pathname === "/etherscan/v2/api") {
      const address = (url.searchParams.get("address") ?? "").toLowerCase();
      asked.push(`etherscan ${address}`);
      if (url.searchParams.get("apikey") !== E2E_ETHERSCAN_KEY) return json(200, { status: "0", message: "NOTOK", result: "Invalid API Key" });
      return json(200, { status: "1", message: "OK", result: [{ SourceCode: "", ABI: "Contract source code not verified", ContractName: "", CompilerVersion: "" }] });
    }
    return json(404, { message: "not found" });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  return {
    sourcify: `http://127.0.0.1:${port}/server`,
    etherscan: `http://127.0.0.1:${port}/etherscan/v2/api`,
    hold: (address, record) => void (record === undefined ? sources.delete(address.toLowerCase()) : sources.set(address.toLowerCase(), record)),
    asked,
    stop: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

export const E2E_ETHERSCAN_KEY = "e2e-etherscan-key";

// ---- git ----------------------------------------------------------------------------------------------------------------------

const GIT_ENV = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  HOME: process.env.HOME ?? "/",
  GIT_AUTHOR_NAME: "Owner",
  GIT_AUTHOR_EMAIL: "owner@example.test",
  GIT_COMMITTER_NAME: "Owner",
  GIT_COMMITTER_EMAIL: "owner@example.test",
  GIT_TERMINAL_PROMPT: "0",
};

export function git(args: string[], cwd?: string): string {
  const result = spawnSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.trim().split("\n").pop() ?? ""}`);
  return result.stdout.trim();
}

/** A repository's refs, files and history as they are in the bare repository the watch pushes to. */
export const bare = {
  rev: (remote: string, ref: string): string => git(["--git-dir", remote, "rev-parse", ref]),
  has: (remote: string, ref: string): boolean => spawnSync("git", ["--git-dir", remote, "rev-parse", "--verify", "--quiet", ref], { env: GIT_ENV }).status === 0,
  branches: (remote: string): string[] => git(["--git-dir", remote, "for-each-ref", "--format=%(refname:short)", "refs/heads"]).split("\n").filter((b) => b !== "").sort(),
  show: (remote: string, ref: string, file: string): string => git(["--git-dir", remote, "show", `${ref}:${file}`]),
  subject: (remote: string, ref: string): string => git(["--git-dir", remote, "log", "-1", "--format=%s", ref]),
  parents: (remote: string, ref: string): string[] => git(["--git-dir", remote, "log", "-1", "--format=%P", ref]).split(" ").filter((p) => p !== ""),
  count: (remote: string, ref: string): number => Number(git(["--git-dir", remote, "rev-list", "--count", ref])),
};

/** The owner merges a held branch on GitHub: a merge commit on main. */
export function ownerMerges(remote: string, branch: string): void {
  const work = path.join(tempDir(), "owner");
  git(["clone", "-q", remote, work]);
  git(["merge", "-q", "--no-ff", "-m", `Merge ${branch}`, `origin/${branch}`], work);
  git(["push", "-q", "origin", "HEAD:main"], work);
}

/** Runs the repository's own `check` on a branch of the bare repository, in a clone of its own. */
export function checkBranch(remote: string, branch: string): { ok: boolean; output: string } {
  const work = path.join(tempDir(), "branch");
  git(["clone", "-q", "--branch", branch, remote, work]);
  const result = spawnSync(process.execPath, [path.join(APP_DIR, "src", "cli.ts"), "check", "--dir", path.join(work, "provider")], { encoding: "utf8" });
  return { ok: result.status === 0, output: `${result.stdout}${result.stderr}`.trim() };
}

// ---- the fakes ----------------------------------------------------------------------------------------------------------------

export interface Fakes {
  /** Every message sent to the owner. */
  said: string[];
  /** Every pull request the watch asked for. */
  pulls: { branch: string; title: string; body: string }[];
  /** Every publication the run made after verdicts landed: the lines of its summary. */
  published: string[][];
  /** Every run of the judge: the contract it read, the files it was given and the start of the rules it was given. */
  judged: { id: string; contract: string; listing: string[]; rules: string }[];
}

function listing(dir: string, base = dir): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((item) => (item.isDirectory() ? listing(path.join(dir, item.name), base) : [path.relative(base, path.join(dir, item.name))])).sort();
}

/** The fixture verdict for each contract the test has a judge answer for, by the contract name in the facts. */
const VERDICTS: Record<string, unknown> = {
  OrivonStore: readFixture("contract", "store-verdict.json"),
  Forwarder: readFixture("e2e", "forwarder-verdict.json"),
  Registry: readFixture("e2e", "registry-verdict.json"),
};

export interface World {
  dir: string;
  /** The bare repository the watch pushes to and the owner merges in. */
  remote: string;
  repoDir: string;
  stateDir: string;
  env: Record<string, string>;
  parts: RunParts;
  fakes: Fakes;
  /** What the fake judge answers, by the contract's name in the source: a test changes the answer of its own world. */
  verdicts: Record<string, unknown>;
  /** Answers the fake judge gives first, one for each run, before it falls back to `verdicts`: a test makes an answer that fails validation. */
  queue: Record<string, unknown[]>;
  logs: string[];
}

export interface Services {
  chain: Chain;
  standin: Standin;
}

/**
 * A data repository with a minimal provider and the contracts the owner lists, a bare remote it was pushed to, and the settings and
 * stand-ins of one run of the watch. Nothing the watch does here leaves this folder but a request to the local chain and stand-in.
 */
export function newWorld(services: Services, entries: ContractEntry[]): World {
  const dir = tempDir();
  const remote = path.join(dir, "remote.git");
  const seed = path.join(dir, "seed");
  git(["init", "-q", "--bare", "--initial-branch=main", remote]);
  git(["init", "-q", "--initial-branch=main", seed]);
  const write = (file: string, text: string): void => {
    mkdirSync(path.dirname(path.join(seed, file)), { recursive: true });
    writeFileSync(path.join(seed, file), text);
  };
  write("provider/provider.json", `${JSON.stringify({ standard: "orivon-web3-score/1", name: "E2E", bucketHexChars: 2 }, null, 2)}\n`);
  write("provider/README.md", readFileSync(path.join(APP_DIR, "provider", "README.md"), "utf8"));
  write("provider/scores/website/example.json", `${JSON.stringify({ subject: "website", ids: [`sha256:${"a".repeat(64)}`], name: "Example", evaluated: "2026-10-03", trustlessity: { level: 3, privacy: false } }, null, 2)}\n`);
  write("watch/contracts.json", `${JSON.stringify(entries, null, 2)}\n`);
  git(["add", "-A"], seed);
  git(["commit", "-q", "-m", "A minimal provider and the contracts to watch"], seed);
  git(["push", "-q", remote, "HEAD:main"], seed);

  const repoDir = path.join(dir, "data");
  const stateDir = path.join(dir, "state");
  const fakes: Fakes = { said: [], pulls: [], published: [], judged: [] };
  const logs: string[] = [];
  const verdicts: Record<string, unknown> = { ...VERDICTS };
  const queue: Record<string, unknown[]> = {};
  const parts: RunParts = {
    facts: (id, outDir) => {
      const chain = Number(id.split(":")[2]);
      const deps = networkFactsDeps(chain, { rpc: services.chain.nodes, sourcify: services.standin.sourcify, etherscan: services.standin.etherscan, etherscanKey: E2E_ETHERSCAN_KEY, cacheDir: path.join(dir, "solc"), log: (line) => void logs.push(line) });
      return contractFacts(id, { ...deps, compiler: compilers }, outDir);
    },
    call: rpcCaller({ 1: services.chain.nodes }, fetchPost()),
    async judge(job, prompt): Promise<JudgeRun> {
      const facts = JSON.parse(readFileSync(path.join(job.input, "facts.json"), "utf8")) as { id: string; source: { contractName: string } };
      const answer = queue[facts.source.contractName]?.shift() ?? verdicts[facts.source.contractName];
      if (answer === undefined) throw new Error(`the fake judge holds no answer for ${facts.source.contractName}`);
      const rules = readFileSync(path.join(job.input, "rules.md"), "utf8");
      fakes.judged.push({ id: facts.id, contract: facts.source.contractName, listing: listing(job.input), rules: rules.split("\n")[0] ?? "" });
      if (!prompt.includes(facts.id)) throw new Error("the prompt does not name the contract");
      return { ok: true, answer, stdout: JSON.stringify({ structured_output: answer }), stderr: "", turns: 3, costUsd: 0.12 };
    },
    async openPullRequest(_config, branch, title, body) {
      fakes.pulls.push({ branch, title, body });
      return `https://github.com/example/example/pull/${fakes.pulls.length}`;
    },
    async publish(_config, judged) {
      fakes.published.push(judged);
      return { cid: `bafy-e2e-${fakes.published.length}`, changed: true };
    },
    telegram: {
      async send(message) {
        fakes.said.push(message);
        return true;
      },
    },
  };
  return {
    dir,
    remote,
    repoDir,
    stateDir,
    env: { REPO_DIR: repoDir, STATE_DIR: stateDir, JOBS_DIR: path.join(dir, "jobs"), GIT_REMOTE: remote, GITHUB_REPO: "example/example", KEEP_JOBS: "50", MAX_ATTEMPTS: "3" },
    parts,
    fakes,
    verdicts,
    queue,
    logs,
  };
}

const LOG_LINE = /^\d{4}-\d{2}-\d{2}T[\d:.]+Z /;

/** One run of the watch, `main` itself: its exit code and the log lines it wrote (which are kept here and not printed). */
export async function runWatch(world: World): Promise<{ code: number; logs: string[] }> {
  const logs: string[] = [];
  const write = process.stdout.write.bind(process.stdout) as (chunk: unknown, ...rest: unknown[]) => boolean;
  process.stdout.write = ((chunk: unknown, ...rest: unknown[]): boolean => {
    if (typeof chunk === "string" && LOG_LINE.test(chunk)) {
      logs.push(chunk.trimEnd().replace(LOG_LINE, ""));
      return true;
    }
    return write(chunk, ...rest);
  }) as typeof process.stdout.write;
  try {
    const code = await main(world.env, world.parts);
    world.logs.push(...logs);
    return { code, logs };
  } finally {
    process.stdout.write = write as typeof process.stdout.write;
  }
}

/** The watch's state file as it is on disk now. */
export const stateOf = (world: World): { contracts: Record<string, { status: string; basis: string; identifier: string; codeHash: string; branch?: string; attempts: number; slug?: string; level?: number; relies?: string[]; via?: string; proofs?: { power: string; held: boolean }[] }> } =>
  JSON.parse(readFileSync(path.join(world.stateDir, "state.json"), "utf8"));

/** The listed contract's evaluation as a branch or main of the bare repository holds it. */
export const evaluationOf = (world: World, ref: string, slug: string): Record<string, unknown> & { functions?: { selector: string; signature: string }[]; ids: string[]; trustlessity: { level: number }; summary: string; codeHash: string } =>
  JSON.parse(bare.show(world.remote, ref, `provider/scores/operation/${slug}.json`));
