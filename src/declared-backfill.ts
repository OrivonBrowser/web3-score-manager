import { describePlan, inPool, parseDeclared, planDeclaredNames } from "./declared-names.ts";
import type { Resolve } from "./moved.ts";
import type { LoadedEvaluation } from "./source.ts";

// `declared-names`: for each website evaluation that lists names, what its newest judged build an IPFS gateway can read declares in
// `.well-known/orivon.json` that the evaluation does not list, as the watch would add it if it judged that build. Reads, writes nothing.

/** Asked for each build with `{cid}` replaced; the path of its manifest follows. */
export const DEFAULT_GATEWAY = "https://ipfs.io/ipfs/{cid}/";

const MANIFEST_PATH = ".well-known/orivon.json";
const MANIFEST_MAX_BYTES = 1024 * 1024;
const PARALLEL = 4;
/** How a Swarm root is spelled as a canonical identifier, a manifest (`bah5a`) or a feed (`bah5q`). */
const SWARM_ID = "cid:bah5";

/** The manifest a build holds, or undefined when it has none a person could read (no such file, or not JSON). */
export type ReadManifest = (cid: string) => Promise<unknown>;

async function boundedText(response: Response, max: number): Promise<string | undefined> {
  const reader = response.body?.getReader();
  if (reader === undefined) return undefined;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return undefined;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Reads a build's manifest from a gateway. A gateway is not trusted: the answer is capped, parsed as JSON and read by `parseDeclared` alone. */
export function gatewayManifest(template: string, fetchFn: typeof fetch = fetch, timeoutMs = 60_000): ReadManifest {
  return async (cid) => {
    const url = `${template.replaceAll("{cid}", cid).replace(/\/?$/, "/")}${MANIFEST_PATH}`;
    const response = await fetchFn(url, { redirect: "follow", signal: AbortSignal.timeout(timeoutMs) }).catch((e: unknown) => {
      throw new Error(`${url} could not be reached: ${(e as Error & { cause?: Error }).cause?.message ?? (e as Error).message}`);
    });
    if (response.status === 404) return undefined;
    if (!response.ok) throw new Error(`${url} answered ${response.status}`);
    const text = await boundedText(response, MANIFEST_MAX_BYTES);
    if (text === undefined) throw new Error(`${url} sent more than ${MANIFEST_MAX_BYTES} bytes`);
    try {
      return JSON.parse(text);
    } catch {
      return undefined;
    }
  };
}

/** The slug without a trailing `-<n>`, and the number: `explore-3` is the third file of `explore`. */
const appOf = (slug: string): { app: string; n: number } => ({ app: slug.replace(/-\d+$/, ""), n: Number(/-(\d+)$/.exec(slug)?.[1] ?? 1) });

/** Each app's newest evaluation file that lists names: the one the watch joins a new build to. */
function newestOfEachApp(list: LoadedEvaluation[]): LoadedEvaluation[] {
  const newest = new Map<string, LoadedEvaluation>();
  for (const item of list) {
    if (item.subject !== "website" || (item.evaluation.names ?? []).length === 0) continue;
    const { app, n } = appOf(item.slug);
    const held = newest.get(app);
    if (held === undefined || n > appOf(held.slug).n) newest.set(app, item);
  }
  return [...newest.values()];
}

/** An evaluation's builds that an IPFS gateway can serve, newest first (`ids` holds them oldest first). */
const ipfsBuilds = (ids: readonly string[]): string[] =>
  ids.filter((id) => id.startsWith("cid:") && !id.startsWith(SWARM_ID)).map((id) => id.slice(4)).reverse();

/**
 * The first of `builds` the gateway answers for, and how many before it could not be read. A build with no manifest is an answer,
 * so no older build is asked then. Throws when none of them could be read.
 */
async function readFirst(builds: string[], read: ReadManifest): Promise<{ cid: string; manifest: unknown; newer: number }> {
  let newest: Error | undefined;
  for (const [newer, cid] of builds.entries()) {
    try {
      return { cid, manifest: await read(cid), newer };
    } catch (e) {
      newest ??= e as Error;
    }
  }
  if (builds.length === 1) throw newest!;
  throw new Error(`none of its ${builds.length} IPFS builds could be read; the newest: ${newest!.message}`);
}

export async function declaredNamesReport(list: LoadedEvaluation[], resolve: Resolve, read: ReadManifest): Promise<string> {
  const items = newestOfEachApp(list);
  let readCount = 0;
  let gaining = 0;
  let unread = 0;
  const outcomes = await inPool(items, PARALLEL, async (item): Promise<string[]> => {
    const builds = ipfsBuilds(item.evaluation.ids);
    if (builds.length === 0 && !item.evaluation.ids.some((id) => id.startsWith(SWARM_ID))) return [];
    try {
      if (builds.length === 0) throw new Error("its only CIDs are Swarm roots, which an IPFS gateway cannot serve");
      const { cid, manifest, newer } = await readFirst(builds, read);
      let said: string[] = [];
      if (manifest !== undefined) {
        readCount++;
        const plan = await planDeclaredNames(item.evaluation.names ?? [], parseDeclared(manifest), `cid:${cid}`, resolve);
        if (plan.added.length > 0) gaining++;
        said = describePlan(plan);
      }
      // An older build stands in for newer ones that could not be read: it is named even when it adds nothing.
      if (said.length === 0 && newer === 0) return [];
      const header = `${item.file}  (cid:${cid.slice(0, 12)}…${newer > 0 ? `, ${newer} newer could not be read` : ""})`;
      return [header, ...(said.length > 0 ? said : ["nothing to add"]).map((line) => `  ${line}`)];
    } catch (e) {
      unread++;
      return [`unread  ${item.file}  ${(e as Error).message.replace(/\s+/g, " ").slice(0, 250)}`];
    }
  });
  return `${[...outcomes.flat(), `${items.length} evaluations that list names: ${readCount} manifests read, ${gaining} would gain names, ${unread} unread`].join("\n")}\n`;
}
