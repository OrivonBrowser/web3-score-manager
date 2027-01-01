import { selectorOf } from "./signature.ts";
import { readTokens, roleTokens } from "./name-call-abi.ts";
import type { DeclaredArg, DeclaredFunction, DeclaredRead, Shape } from "./name-call-declaration.ts";
import type { Analyzer, Summary, Val } from "./solidity-effects.ts";

// Whether the words of a shape are true of what a function does, read from its source (solidity-effects.ts). A shape says what a call
// changes and nothing else, so the function may do that and no more: it may write the state the shape names, read what it needs, and
// call out only to look something up. A claim of a record write for a function that moves tokens fails here, by the call it makes.

export type EffectReason =
  | "function-not-in-source" | "forbidden-operation" | "unresolved" | "calls-out" | "moves-tokens" | "writes-other-state"
  | "now-unclear" | "now-not-written" | "value-role" | "arg-unused" | "effect-missing";

export interface EffectProblem {
  reason: EffectReason;
  detail: string;
}

/** A contract of the same declaration a function may call to hand a name over: its address and the functions the declaration gives it. */
export interface Peer {
  chainId: number;
  address: string;
  functions: { selector: string; shape: Shape; args: DeclaredArg[] }[];
}

/** What a write must store at the path the `now` read returns, by shape: a part, the signer, or nothing. */
const STORED: Readonly<Partial<Record<Shape, "#signer" | "#account" | "#value" | "#name" | "zero">>> = {
  "claim-name": "#signer",
  "give-name": "#account",
  "set-record": "#value",
  "clear-record": "zero",
  "set-manager": "#account",
  "clear-manager": "zero",
  "set-primary": "#name",
  "clear-primary": "zero",
};

const PRIMARY_SHAPES: ReadonlySet<Shape> = new Set(["set-primary", "clear-primary"]);
const WRAP_SHAPES: ReadonlySet<Shape> = new Set(["prepare-wrap", "wrap", "unwrap"]);
const BOOK_TYPES = new Set(["address", "bytes32"]);

/** The path a read function returns, with the declared arguments bound to the parts the browser passes. */
function readPath(analyzer: Analyzer, read: DeclaredRead): Val | undefined {
  const node = analyzer.findBySelector(selectorOf(read.signature));
  if (node === undefined) return undefined;
  const tokens = readTokens(read);
  if (node.nodeType === "VariableDeclaration") return analyzer.getterPath(node, tokens);
  const returns = analyzer.run(node, tokens).returns;
  const [only] = returns;
  return returns.length === 1 && only?.access !== undefined ? only : undefined;
}

/** Whether the root variable of a path is a mapping of addresses and names only, which cannot hold a balance or an allowance. */
function isBook(analyzer: Analyzer, rootId: number): boolean {
  const type = String(analyzer.node(rootId)?.typeDescriptions?.typeString ?? "");
  const kinds = [...type.matchAll(/mapping\(([^ =]+) => /g)].map((m) => m[1] as string);
  const value = /([^ >]+)\)+$/.exec(type)?.[1];
  return kinds.length > 0 && [...kinds, value ?? ""].every((kind) => BOOK_TYPES.has(kind));
}

const holds = (text: string, tokens: readonly string[]): boolean => tokens.some((token) => text.includes(token));

function callsProblems(fn: DeclaredFunction, summary: Summary, peers: readonly Peer[], chainId: number, released: Val | undefined): EffectProblem[] {
  const problems: EffectProblem[] = [];
  for (const call of summary.calls) {
    if (call.mutability === "view" || call.mutability === "pure") continue;
    const peer = call.target === undefined ? undefined : peers.find((other) => other.chainId === chainId && other.address === call.target);
    const declared = peer?.functions.find((candidate) => `0x${call.selector}` === candidate.selector && candidate.shape === "give-name");
    const account = declared?.args.findIndex((arg) => arg.role === "account") ?? -1;
    const name = declared?.args.findIndex((arg) => arg.role === "name") ?? -1;
    const handsOver = fn.shape === "unwrap" && declared !== undefined && call.args[account]?.text === "#signer" && released !== undefined && call.args[name]?.text === released.text;
    if (!handsOver) problems.push({ reason: "calls-out", detail: `calls ${call.mutability} function 0x${call.selector} of ${call.target ?? "a contract the code does not fix"}, which a ${fn.shape} may not` });
  }
  return problems;
}

function writeProblems(fn: DeclaredFunction, summary: Summary, analyzer: Analyzer, nowRoot: number | undefined): EffectProblem[] {
  const problems: EffectProblem[] = [];
  for (const write of summary.writes) {
    if (write.inToken || !write.access.steps.some((step) => step.startsWith("["))) continue;
    const ownState = write.access.rootId === nowRoot;
    const book = PRIMARY_SHAPES.has(fn.shape) && isBook(analyzer, write.access.rootId);
    const named = WRAP_SHAPES.has(fn.shape) && (holds(write.access.text, ["#name", "#token"]) || holds(write.value, ["#name", "#token"]));
    if (!ownState && !book && !named) problems.push({ reason: "writes-other-state", detail: `writes ${write.access.text}, which is not what ${fn.shape} changes` });
  }
  return problems;
}

/** What a function does with the parts the declaration gives its arguments, against what its shape says. Empty when the shape's words are true. */
export function effectProblems(fn: DeclaredFunction, analyzer: Analyzer, peers: readonly Peer[], chainId: number): EffectProblem[] {
  const node = analyzer.findBySelector(selectorOf(fn.signature));
  if (node === undefined) return [{ reason: "function-not-in-source", detail: `${fn.signature} has no implementation in the compiled source` }];
  const summary = analyzer.run(node, roleTokens(fn));
  const problems: EffectProblem[] = [];
  for (const violation of summary.violations) problems.push({ reason: "forbidden-operation", detail: `${violation.kind} in ${violation.where}` });
  for (const note of summary.unresolved) problems.push({ reason: "unresolved", detail: `the code reaches ${note}, which could not be read` });
  if (problems.length > 0) return problems;

  const released = fn.nameOf === undefined ? undefined : readPath(analyzer, fn.nameOf);
  problems.push(...callsProblems(fn, summary, peers, chainId, released));

  const tokenFns = summary.tokenCalls.map((call) => call.fn);
  if (fn.shape !== "wrap" && fn.shape !== "unwrap" && tokenFns.length > 0) problems.push({ reason: "moves-tokens", detail: `calls ${tokenFns.join(", ")}, which mints or burns a token` });
  if (fn.shape === "wrap") {
    if (tokenFns.includes("_burn")) problems.push({ reason: "moves-tokens", detail: "a wrap burns a token" });
    if (!summary.tokenCalls.some((call) => call.fn !== "_burn" && call.args[0]?.text === "#signer")) problems.push({ reason: "effect-missing", detail: "a wrap makes a token the signer holds, and no mint to the signer is reached" });
  }
  if (fn.shape === "unwrap") {
    if (tokenFns.some((name) => name !== "_burn")) problems.push({ reason: "moves-tokens", detail: "an unwrap mints a token" });
    if (!summary.tokenCalls.some((call) => call.fn === "_burn" && call.args[0]?.text === "#token")) problems.push({ reason: "effect-missing", detail: "an unwrap turns a token back, and no burn of that token is reached" });
    if (released === undefined) problems.push({ reason: "now-unclear", detail: "nameOf does not return a path the code reads" });
    else if (problems.every((problem) => problem.reason !== "calls-out") && !summary.calls.some((call) => call.mutability !== "view" && call.mutability !== "pure")) problems.push({ reason: "effect-missing", detail: "an unwrap hands the name back, and no call that does is reached" });
  }

  const now = fn.now === undefined ? undefined : readPath(analyzer, fn.now);
  if (fn.now !== undefined && now === undefined) problems.push({ reason: "now-unclear", detail: `${fn.now.signature} does not return one path the code reads, so what it answers cannot be compared with what the call changes` });
  problems.push(...writeProblems(fn, summary, analyzer, now?.access?.rootId));

  const stored = STORED[fn.shape];
  if (now?.access !== undefined && stored !== undefined) {
    const changes = summary.writes.filter((write) => write.access.text === now.access?.text);
    if (changes.length === 0) problems.push({ reason: "now-not-written", detail: `${fn.now?.signature ?? "now"} returns ${now.text}, and the call never writes it` });
    for (const write of changes) {
      if (write.value !== stored) problems.push({ reason: "value-role", detail: `a ${fn.shape} stores ${stored} at ${write.access.text}, and the code stores ${write.value}` });
    }
  }
  if (WRAP_SHAPES.has(fn.shape) && fn.shape !== "unwrap" && !summary.writes.some((write) => holds(write.access.text, ["#name"]) || holds(write.value, ["#name"]))) {
    problems.push({ reason: "effect-missing", detail: `a ${fn.shape} records the name, and no write that involves it is reached` });
  }
  for (const token of roleTokens(fn)) {
    if (![...summary.seen].some((text) => text.includes(token))) problems.push({ reason: "arg-unused", detail: `the code never uses the argument declared as ${token.slice(1)}` });
  }
  return problems;
}
