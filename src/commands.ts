import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { compileProvider, renderSite, ValidationFailure, writeSite } from "./build.ts";
import { contractFacts, contractIdOf, networkFactsDeps } from "./contract-facts.ts";
import { DEFAULT_GATEWAY, declaredNamesReport, gatewayManifest } from "./declared-backfill.ts";
import { integrationIds } from "./integration-ids.ts";
import { runNameCalls } from "./name-call-run.ts";
import { addEvaluation, initProvider, listEvaluations, newEvaluation, newMarks, readBundleHash, removeEvaluation } from "./manage.ts";
import { DEFAULT_DNSLINK_RESOLVER, DEFAULT_RESOLVER, checkNames, gatewayResolver, report } from "./moved.ts";
import { startServer } from "./serve.ts";
import { loadProvider } from "./source.ts";
import { UserError, formatIssue } from "./types.ts";

export interface Output {
  out(text: string): void;
  err(text: string): void;
}

type Options = NonNullable<Parameters<typeof parseArgs>[0]>["options"];

interface Command {
  usage: string;
  summary: string;
  options: Options;
  run(values: Record<string, string | boolean | (string | boolean)[] | undefined>, positionals: string[], io: Output): Promise<number>;
}

const DIR = { type: "string", default: "provider" } as const;
const HELP = { type: "boolean", short: "h" } as const;

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

const COMMANDS: Record<string, Command> = {
  init: {
    usage: 'init [--dir d] --name "<name>" [--bucket-hex-chars 2] [--about <url>]',
    summary: "create provider.json and the scores directory",
    options: { dir: DIR, name: { type: "string" }, "bucket-hex-chars": { type: "string", default: "2" }, about: { type: "string" } },
    async run(v, _p, io) {
      const name = str(v.name);
      if (!name) throw new UserError("--name is required");
      const file = initProvider(str(v.dir)!, { name, bucketHexChars: Number(v["bucket-hex-chars"]), about: str(v.about) });
      io.out(`created ${file}\n`);
      return 0;
    },
  },
  new: {
    usage: "new <website|operation|connection|integration> <slug> [--dir d] [--id <identifier>]...  |  new marks [--dir d]",
    summary: "write a template evaluation to fill in, or a marks.json with one mark of the provider's own",
    options: { dir: DIR, id: { type: "string", multiple: true } },
    async run(v, p, io) {
      if (p.length === 1 && p[0] === "marks") {
        io.out(`created ${newMarks(str(v.dir)!)}\nEdit it, then run: web3-score check\n`);
        return 0;
      }
      if (p.length !== 2) throw new UserError("new takes a subject and a slug, or the word marks");
      const file = newEvaluation(str(v.dir)!, p[0]!, p[1]!, (v.id as string[] | undefined) ?? []);
      io.out(`created ${file}\nEdit it, then run: web3-score check\n`);
      return 0;
    },
  },
  add: {
    usage: "add <file.json> [--dir d] [--slug s] [--force]",
    summary: "validate an evaluation file and copy it into scores/",
    options: { dir: DIR, slug: { type: "string" }, force: { type: "boolean" } },
    async run(v, p, io) {
      if (p.length !== 1) throw new UserError("add takes one file");
      io.out(`added ${addEvaluation(str(v.dir)!, p[0]!, { slug: str(v.slug), force: v.force === true })}\n`);
      return 0;
    },
  },
  remove: {
    usage: "remove <slug-or-identifier> [--dir d]",
    summary: "delete one evaluation",
    options: { dir: DIR },
    async run(v, p, io) {
      if (p.length !== 1) throw new UserError("remove takes a slug or an identifier");
      io.out(`removed ${removeEvaluation(str(v.dir)!, p[0]!)}\n`);
      return 0;
    },
  },
  list: {
    usage: "list [--dir d]",
    summary: "one line per evaluation",
    options: { dir: DIR },
    async run(v, _p, io) {
      const { lines, issues } = listEvaluations(str(v.dir)!);
      if (lines.length > 0) io.out(`${lines.join("\n")}\n`);
      if (issues.length > 0) {
        io.err(`${issues.join("\n")}\n`);
        return 1;
      }
      return 0;
    },
  },
  check: {
    usage: "check [--dir d]",
    summary: "validate the provider and every evaluation",
    options: { dir: DIR },
    async run(v, _p, io) {
      const loaded = loadProvider(str(v.dir)!);
      if (loaded.issues.length > 0 || !loaded.provider) {
        io.err(`${loaded.issues.map(formatIssue).join("\n")}\n`);
        return 1;
      }
      // What build would write, so that a bucket Orivon would not read fails here and not after the evaluation is committed.
      renderSite(loaded.provider, loaded.evaluations, loaded.marks, (text) => io.err(`${text}\n`));
      io.out(`${loaded.evaluations.length} evaluations, valid\n`);
      return 0;
    },
  },
  moved: {
    usage: "moved [--dir d] [--resolver https://{name}.limo/] [--dnslink-resolver https://cloudflare-dns.com/dns-query]",
    summary: "list the watched names that now serve a build no evaluation judges",
    options: {
      dir: DIR,
      resolver: { type: "string", default: DEFAULT_RESOLVER },
      "dnslink-resolver": { type: "string", default: process.env.DNSLINK_RESOLVER ?? DEFAULT_DNSLINK_RESOLVER },
    },
    async run(v, _p, io) {
      const resolver = str(v.resolver)!;
      if (!resolver.includes("{name}")) throw new UserError("--resolver must contain {name}");
      const dnslink = str(v["dnslink-resolver"])!;
      if (!URL.canParse(dnslink)) throw new UserError("--dnslink-resolver must be a URL");
      const loaded = loadProvider(str(v.dir)!);
      if (loaded.issues.length > 0) throw new ValidationFailure(loaded.issues);
      const { text, failed } = report(await checkNames(loaded.evaluations, gatewayResolver(resolver, fetch, undefined, dnslink)));
      io.out(text);
      return failed ? 1 : 0;
    },
  },
  "declared-names": {
    usage: "declared-names [--dir d] [--gateway https://ipfs.io/ipfs/{cid}/] [--resolver https://{name}.limo/] [--dnslink-resolver https://cloudflare-dns.com/dns-query]",
    summary: "list, for each website evaluation that lists names, the names its newest judged IPFS build that can be read declares in .well-known/orivon.json that it does not list yet, and whether the watch would add each",
    options: {
      dir: DIR,
      gateway: { type: "string", default: DEFAULT_GATEWAY },
      resolver: { type: "string", default: DEFAULT_RESOLVER },
      "dnslink-resolver": { type: "string", default: process.env.DNSLINK_RESOLVER ?? DEFAULT_DNSLINK_RESOLVER },
    },
    async run(v, _p, io) {
      const gateway = str(v.gateway)!;
      if (!gateway.includes("{cid}")) throw new UserError("--gateway must contain {cid}");
      const resolver = str(v.resolver)!;
      if (!resolver.includes("{name}")) throw new UserError("--resolver must contain {name}");
      const dnslink = str(v["dnslink-resolver"])!;
      if (!URL.canParse(dnslink)) throw new UserError("--dnslink-resolver must be a URL");
      const loaded = loadProvider(str(v.dir)!);
      if (loaded.issues.length > 0) throw new ValidationFailure(loaded.issues);
      io.out(await declaredNamesReport(loaded.evaluations, gatewayResolver(resolver, fetch, undefined, dnslink), gatewayManifest(gateway)));
      return 0;
    },
  },
  ids: {
    usage: "ids <static-dir> [--integrations]",
    summary: "print the Orivon bundle hash of a built static app, or with --integrations the identifier of each integration it declares",
    options: { integrations: { type: "boolean" } },
    async run(v, p, io) {
      if (p.length !== 1) throw new UserError("ids takes one directory");
      io.out(v.integrations === true ? `${integrationIds(p[0]!).join("\n")}\n` : `${readBundleHash(p[0]!)}\n`);
      return 0;
    },
  },
  "name-calls": {
    usage: "name-calls <orivon.json> [--integration id] [--dir d] [--write] [--date YYYY-MM-DD] [--rpc url]... [--sourcify url] [--cache dir]",
    summary: "read a name-resolution integration's declared contracts against their verified source, and with --write list each confirmed hash in nameCalls",
    options: {
      dir: DIR,
      integration: { type: "string" },
      write: { type: "boolean" },
      date: { type: "string", default: new Date().toISOString().slice(0, 10) },
      rpc: { type: "string", multiple: true },
      sourcify: { type: "string" },
      cache: { type: "string" },
    },
    async run(v, p, io) {
      if (p.length !== 1) throw new UserError("name-calls takes one manifest file");
      const report = await runNameCalls({
        manifest: p[0]!,
        integration: str(v.integration),
        dir: str(v.dir)!,
        write: v.write === true,
        date: str(v.date)!,
        rpc: v.rpc as string[] | undefined,
        sourcify: str(v.sourcify),
        cacheDir: str(v.cache),
        log: (line) => io.err(`${line}\n`),
      });
      io.out(`${JSON.stringify(report, null, 2)}\n`);
      return report.integrations.every((item) => item.entries.every((entry) => entry.verdict === "confirmed")) ? 0 : 1;
    },
  },
  "contract-facts": {
    usage: "contract-facts <caip10:eip155:chain:0xaddress> [--out dir] [--rpc url]... [--sourcify url] [--etherscan url] [--cache dir]",
    summary: "read what runs at a contract at one block, prove its verified source against the chain's code, and write facts.json and the sources into --out",
    options: {
      out: { type: "string" },
      rpc: { type: "string", multiple: true },
      sourcify: { type: "string" },
      etherscan: { type: "string" },
      cache: { type: "string" },
    },
    async run(v, p, io) {
      if (p.length !== 1) throw new UserError("contract-facts takes one contract identifier");
      const { chain } = contractIdOf(p[0]!);
      const out = str(v.out) ?? mkdtempSync(path.join(tmpdir(), "attila-facts-"));
      const deps = networkFactsDeps(chain, {
        rpc: v.rpc as string[] | undefined,
        sourcify: str(v.sourcify),
        etherscan: str(v.etherscan),
        etherscanKey: process.env.ETHERSCAN_API_KEY,
        cacheDir: str(v.cache),
        log: (line) => io.err(`${line}\n`),
      });
      const facts = await contractFacts(p[0]!, deps, out);
      io.out(`${JSON.stringify(facts, null, 2)}\n`);
      io.err(`contract-facts: wrote ${path.join(out, "facts.json")}\n`);
      return facts.verified ? 0 : 1;
    },
  },
  build: {
    usage: "build [--dir d] [--out dist]",
    summary: "validate, then write the static site",
    options: { dir: DIR, out: { type: "string", default: "dist" } },
    async run(v, _p, io) {
      const dir = str(v.dir)!;
      const files = compileProvider(dir, (text) => io.err(`${text}\n`));
      writeSite(str(v.out)!, files, dir);
      io.out(`built ${files.size} files into ${str(v.out)}\nProvider address after upload: <your address>/score\n`);
      return 0;
    },
  },
  serve: {
    usage: "serve [--dir d] [--port 7860] [--host 127.0.0.1]",
    summary: "build into a temporary directory and serve it",
    options: { dir: DIR, port: { type: "string", default: "7860" }, host: { type: "string", default: "127.0.0.1" } },
    async run(v, _p, io) {
      const port = Number(v.port);
      if (!Number.isInteger(port) || port < 0 || port > 65535) throw new UserError("--port must be 0 to 65535");
      const files = compileProvider(str(v.dir)!, (text) => io.err(`${text}\n`));
      const root = mkdtempSync(path.join(tmpdir(), "web3-score-"));
      writeSite(root, files);
      const server = await startServer(root, port, str(v.host)!);
      const addr = server.address();
      const shown = typeof addr === "object" && addr ? addr.port : port;
      io.out(`Provider address: http://${str(v.host)}:${shown}/score\nCtrl+C to stop\n`);
      await new Promise<void>((resolve) => {
        const stop = () => {
          server.close(() => resolve());
          server.closeAllConnections();
        };
        process.once("SIGINT", stop);
        process.once("SIGTERM", stop);
      });
      rmSync(root, { recursive: true, force: true });
      return 0;
    },
  },
};

export function usage(): string {
  const rows = Object.values(COMMANDS).map((c) => `  web3-score ${c.usage}\n      ${c.summary}`);
  return `Usage:\n${rows.join("\n")}\n\nEvery command takes --help. --dir defaults to ./provider.\n`;
}

export async function main(argv: string[], io: Output): Promise<number> {
  const [name, ...rest] = argv;
  if (name === undefined || name === "--help" || name === "-h" || name === "help") {
    (name === undefined ? io.err : io.out)(usage());
    return name === undefined ? 2 : 0;
  }
  const command = COMMANDS[name];
  if (!command) {
    io.err(`unknown command "${name}"\n${usage()}`);
    return 2;
  }
  let parsed;
  try {
    parsed = parseArgs({ args: rest, options: { ...command.options, help: HELP }, allowPositionals: true, strict: true });
  } catch (e) {
    io.err(`${(e as Error).message}\nweb3-score ${command.usage}\n`);
    return 2;
  }
  if (parsed.values.help) {
    io.out(`web3-score ${command.usage}\n  ${command.summary}\n`);
    return 0;
  }
  try {
    return await command.run(parsed.values, parsed.positionals, io);
  } catch (e) {
    if (e instanceof ValidationFailure) {
      io.err(`${e.issues.map(formatIssue).join("\n")}\n`);
      return 1;
    }
    if (e instanceof UserError) {
      io.err(`error: ${e.message}\n`);
      return 1;
    }
    throw e;
  }
}
