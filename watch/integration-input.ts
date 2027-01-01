// What a fetched site offers as integrations, and the source of Orivon that the built-in ones are read from. A site is hostile
// data: nothing here follows a symlink, and an identifier is given only when the files on disk are what it names.

import { createHash } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { bundlePinned, integrationIdOf } from "../src/integration-ids.ts";
import type { Config } from "./config.ts";
import { JobFailure } from "./failure.ts";
import { manifest as listFiles } from "./facts.ts";
import { readRegularFile } from "./fsutil.ts";
import { readSiteManifest } from "./manifest.ts";
import { failed, run as runProgram } from "./proc.ts";

export interface OfferedIntegration {
  id: string;
  declarationId: string;
  type: string;
  name: string;
  declaration: Record<string, unknown>;
}

type Fields = Record<string, unknown>;
const isFields = (v: unknown): v is Fields => typeof v === "object" && v !== null && !Array.isArray(v);

/** How many declarations Orivon reads from a manifest; with more it ignores them all. */
const MAX_DECLARATIONS = 16;
const MAX_NAME = 80;
/** The limits Orivon's reader of a published hash tree holds it to, and the most one file of a bundle may be. */
const MAX_DDOC_BYTES = 656_384;
const MAX_LEAVES = 4096;
const MAX_ASSET_BYTES = 64 * 1024 * 1024;
const HASH = /^sha256:[0-9a-f]{64}$/;
const MANIFEST_PATH = "/.well-known/orivon.json";

/** A file of the site named by a path relative to it, read only when every part of the way is a real folder or file. */
export function readSiteFile(siteDir: string, relative: string, maxBytes: number): Buffer | null {
  const parts = relative.split("/");
  if (parts.some((p) => p === "" || p === "." || p === ".." || p.includes("\\") || p.includes("\0"))) return null;
  let at = siteDir;
  try {
    for (const part of parts.slice(0, -1)) {
      at = path.join(at, part);
      if (!lstatSync(at).isDirectory()) return null;
    }
  } catch {
    return null;
  }
  return readRegularFile(path.join(at, parts.at(-1)!), maxBytes);
}

/** A declaration's path as a path below the site, or undefined when it is an address elsewhere. */
export const sitePath = (value: string): string | undefined => (/^[a-z][a-z0-9+.-]*:|^\/\//i.test(value) ? undefined : value.replace(/^(\.\/|\/)+/, ""));

const sha256 = (...chunks: Uint8Array[]): Buffer => {
  const hash = createHash("sha256");
  for (const chunk of chunks) hash.update(chunk);
  return hash.digest();
};

const u32 = (n: number): Buffer => {
  const out = Buffer.alloc(4);
  out.writeUInt32BE(n);
  return out;
};

/** Orivon's bundle hash (its docs/architecture/bundle-hash.md) over files already read, by canonical path. */
export function bundleRoot(files: readonly { path: string; content: Uint8Array }[]): string {
  const sorted = [...files].sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
  const leaves = sorted.map((file) => {
    const name = Buffer.from(file.path);
    const length = Buffer.alloc(8);
    length.writeBigUInt64BE(BigInt(file.content.length));
    return sha256(Buffer.from([0]), u32(name.length), name, length, file.content);
  });
  const version = Buffer.from("orivon-bundle-v1");
  return `sha256:${sha256(Buffer.from([1]), u32(version.length), version, u32(leaves.length), ...leaves).toString("hex")}`;
}

/** The file below the site that a canonical path of the hash tree names, or undefined for a path Orivon would not accept. */
function leafFile(canonical: string): string | undefined {
  if (!canonical.startsWith("/")) return undefined;
  try {
    if (new URL(`https://site.invalid${canonical}`).pathname !== canonical) return undefined;
    const parts = canonical.slice(1).split("/").map(decodeURIComponent);
    return parts.some((p) => p.includes("/")) ? undefined : parts.join("/");
  } catch {
    return undefined;
  }
}

/**
 * The bundle hash of the site's published tree, once every file it lists is on disk and gives that hash. The number a site
 * writes is a claim: filed unchecked, a verdict on this site's code would land on whatever build the claim names.
 */
function checkedBundle(siteDir: string): { hash: string; paths: string[] } | { problem: string } {
  const bytes = readSiteFile(siteDir, ".well-known/orivon-ddoc.json", MAX_DDOC_BYTES);
  if (bytes === null) return { problem: "the build publishes no hash tree (.well-known/orivon-ddoc.json), so its bundle has no identifier" };
  let tree: unknown;
  try {
    tree = JSON.parse(bytes.toString("utf8"));
  } catch {
    return { problem: "the build's hash tree is not JSON" };
  }
  const hash = isFields(tree) ? tree.bundleHash : undefined;
  const leaves = isFields(tree) && isFields(tree.leaves) ? Object.keys(tree.leaves) : [];
  if (typeof hash !== "string" || !HASH.test(hash) || leaves.length === 0 || leaves.length > MAX_LEAVES || !leaves.includes(MANIFEST_PATH)) {
    return { problem: "the build's hash tree is not one Orivon reads" };
  }
  const files: { path: string; content: Buffer }[] = [];
  for (const canonical of leaves) {
    const relative = leafFile(canonical);
    const content = relative === undefined ? null : readSiteFile(siteDir, relative, MAX_ASSET_BYTES);
    if (content === null) return { problem: "the build's hash tree lists a file the build does not hold" };
    files.push({ path: canonical, content });
  }
  if (bundleRoot(files) !== hash) return { problem: "the build's files do not give the bundle hash its hash tree names" };
  return { hash, paths: leaves };
}

/** The file of the site with this SHA-256 (64 hex), if it holds one. */
export function fileWithHash(siteDir: string, hex: string): string | undefined {
  return listFiles(siteDir).files.find((f) => f.sha256 === hex)?.path;
}

/** A file identifier is what the site declares, so the file it names must be here, and be the one the declaration starts. */
function fileIsHere(siteDir: string, declaration: Fields, hex: string): boolean {
  const named = [declaration.module, declaration.crx].filter((v): v is string => typeof v === "string").map(sitePath).filter((v) => v !== undefined);
  if (named.length === 0) return fileWithHash(siteDir, hex) !== undefined;
  return named.every((relative) => {
    const content = readSiteFile(siteDir, relative, MAX_ASSET_BYTES);
    return content !== null && sha256(content).toString("hex") === hex;
  });
}

const plainName = (value: unknown, fallback: string): string => (typeof value === "string" && value.length > 0 && value.length <= MAX_NAME && !/[\p{C}\p{Zl}\p{Zp}]/u.test(value) ? value : fallback);

/** What a fetched site offers, each under the identifier Orivon looks it up by; `problem` when it offers none or its manifest is refused. */
export function offeredBy(siteDir: string): { offered: OfferedIntegration[] } | { problem: string } {
  const read = readSiteManifest(siteDir);
  if (read.kind === "none") return { problem: "the build has no manifest, so it offers no integration" };
  if (read.kind === "refused") return { problem: `the build's manifest is refused: ${read.reason}` };
  const declared = isFields(read.value) ? read.value.integrations : undefined;
  if (!Array.isArray(declared) || declared.length === 0) return { problem: "the build's manifest declares no integrations" };
  if (declared.length > MAX_DECLARATIONS) return { problem: `the manifest declares more than ${MAX_DECLARATIONS} integrations, so Orivon ignores them all` };
  if (!declared.every(isFields)) return { problem: "the manifest's integrations are not all objects" };
  const ids = declared.map((d) => d.id);
  if (new Set(ids).size !== ids.length) return { problem: "the manifest declares one id twice, so Orivon refuses it" };

  // Orivon skips a declaration it cannot read and keeps the others, and counts only those toward what pins the bundle.
  const readable = declared.filter((declaration) => {
    try {
      integrationIdOf(declaration, `sha256:${"0".repeat(64)}`, false);
      return true;
    } catch {
      return false;
    }
  });
  if (readable.length === 0) return { problem: "Orivon's manifest reader skips every integration the manifest declares" };

  const pinned = bundlePinned(readable);
  let bundle: ReturnType<typeof checkedBundle> | undefined;
  const offered: OfferedIntegration[] = [];
  for (const declaration of readable) {
    let id = integrationIdOf(declaration, `sha256:${"0".repeat(64)}`, pinned);
    if (id.startsWith("integration:") && !id.startsWith("integration:decl:")) {
      bundle ??= checkedBundle(siteDir);
      if ("problem" in bundle) return bundle;
      id = integrationIdOf(declaration, bundle.hash, pinned);
    } else if (id.startsWith("sha256:") && !fileIsHere(siteDir, declaration, id.slice("sha256:".length))) {
      return { problem: "a declaration pins a file by a hash that the build's file does not give" };
    }
    const declarationId = declaration.id as string;
    offered.push({ id, declarationId, type: declaration.type as string, name: plainName(declaration.name, declarationId), declaration });
  }
  return { offered };
}

const KEEP_DIRS = ["src/", "resources/wit/", "docs/architecture/"];
const KEEP_FILES = ["README.md", "LICENSE"];
const KEEP_EXTENSIONS = new Set([".ts", ".js", ".json", ".md", ".wit", ".html", ".css", ".rs", ".toml", ".txt"]);
const MAX_SOURCE_BYTES = 512 * 1024;
const MAX_TARBALL_BYTES = 512 * 1024 * 1024;
const KEPT_RELEASES = 2;
const TAG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const REPO = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;

/** Copies the regular text files of the parts a judge reads; a link is neither followed nor copied. */
function copySource(from: string, to: string, relative = ""): void {
  for (const item of readdirSync(path.join(from, relative), { withFileTypes: true })) {
    const child = relative === "" ? item.name : `${relative}/${item.name}`;
    if (item.isDirectory()) {
      if (KEEP_DIRS.some((dir) => dir.startsWith(`${child}/`) || `${child}/`.startsWith(dir))) copySource(from, to, child);
      continue;
    }
    const wanted = KEEP_FILES.includes(child) || (KEEP_DIRS.some((dir) => child.startsWith(dir)) && KEEP_EXTENSIONS.has(path.extname(child).toLowerCase()));
    if (!item.isFile() || !wanted) continue;
    const data = readRegularFile(path.join(from, child), MAX_SOURCE_BYTES);
    if (data === null || data.includes(0)) continue;
    mkdirSync(path.dirname(path.join(to, child)), { recursive: true });
    copyFileSync(path.join(from, child), path.join(to, child));
  }
}

async function download(fetcher: typeof fetch, url: string, maxBytes: number): Promise<Buffer> {
  const response = await fetcher(url, { headers: { "user-agent": "attila-watch" }, signal: AbortSignal.timeout(300_000) });
  if (!response.ok || response.body === null) throw new JobFailure(`Orivon's source could not be downloaded (status ${response.status})`);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > maxBytes) throw new JobFailure("Orivon's source download is larger than the watch takes");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function prune(root: string, current: string): void {
  const others = readdirSync(root, { withFileTypes: true })
    .filter((item) => item.isDirectory() && TAG.test(item.name) && item.name !== current)
    .map((item) => ({ name: item.name, at: lstatSync(path.join(root, item.name)).mtimeMs }))
    .sort((a, b) => b.at - a.at);
  for (const old of others.slice(KEPT_RELEASES - 1)) rmSync(path.join(root, old.name), { recursive: true, force: true });
}

/** The newest release's source of Orivon, downloaded once for each tag into config.orivonSourceDir/<tag>; the two newest are kept. */
export async function orivonSource(config: Config, deps: { fetch?: typeof fetch; run?: typeof runProgram } = {}): Promise<{ tag: string; dir: string }> {
  const fetcher = deps.fetch ?? fetch;
  const repo = config.orivonSourceRepo;
  if (!REPO.test(repo)) throw new JobFailure("ORIVON_SOURCE_REPO is not owner/name");
  let tag: unknown;
  try {
    tag = (JSON.parse((await download(fetcher, `https://api.github.com/repos/${repo}/releases/latest`, 4 * 1024 * 1024)).toString("utf8")) as { tag_name?: unknown }).tag_name;
  } catch (e) {
    throw e instanceof JobFailure ? e : new JobFailure("Orivon's newest release could not be read");
  }
  if (typeof tag !== "string" || !TAG.test(tag)) throw new JobFailure("Orivon's newest release has no tag the watch can use");
  const root = config.orivonSourceDir;
  const dir = path.join(root, tag);
  mkdirSync(root, { recursive: true });
  if (!existsSync(dir)) {
    const tmp = mkdtempSync(path.join(root, ".tmp-"));
    try {
      const archive = path.join(tmp, "source.tar.gz");
      const raw = path.join(tmp, "raw");
      const kept = path.join(tmp, "kept");
      mkdirSync(raw);
      mkdirSync(kept);
      writeFileSync(archive, await download(fetcher, `https://codeload.github.com/${repo}/tar.gz/refs/tags/${tag}`, MAX_TARBALL_BYTES));
      const extracted = await (deps.run ?? runProgram)("tar", ["-xzf", archive, "-C", raw, "--no-same-owner", "--no-same-permissions"], { timeoutMs: 300_000 });
      if (failed(extracted)) throw new JobFailure("Orivon's source archive could not be unpacked");
      // The archive holds one folder, named after the repository and the tag.
      const top = readdirSync(raw, { withFileTypes: true }).filter((item) => item.isDirectory());
      if (top.length !== 1) throw new JobFailure("Orivon's source archive is not one folder");
      copySource(path.join(raw, top[0]!.name), kept);
      if (!existsSync(path.join(kept, "src"))) throw new JobFailure("Orivon's source archive holds no src folder");
      renameSync(kept, dir);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }
  const now = new Date();
  utimesSync(dir, now, now);
  prune(root, tag);
  return { tag, dir };
}
