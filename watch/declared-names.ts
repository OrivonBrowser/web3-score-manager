import { parseDeclared, planDeclaredNames } from "../src/declared-names.ts";
import type { DeclaredPlan } from "../src/declared-names.ts";
import type { Resolve } from "../src/moved.ts";
import { clip, log } from "./log.ts";
import { readSiteManifest } from "./manifest.ts";

/**
 * The names a judged build declares, read and confirmed against what each name serves. Undefined when the build has no manifest. A
 * manifest the watch will not read, or a failure while resolving, gives a plan that adds nothing and says why: the judgement itself
 * never fails for the names.
 */
export async function declaredNamesOf(siteDir: string, listed: readonly string[], build: string, resolve: Resolve): Promise<DeclaredPlan | undefined> {
  const none = (note: string): DeclaredPlan => ({ names: [...listed], added: [], held: [], skipped: [], invalid: 0, notes: [note] });
  const manifest = readSiteManifest(siteDir);
  if (manifest.kind === "none") return undefined;
  if (manifest.kind === "refused") return none(`the build's ${manifest.reason}, so its declared names were not read`);
  try {
    return await planDeclaredNames(listed, parseDeclared(manifest.value), build, resolve);
  } catch (e) {
    log(`the build's declared names could not be read: ${clip((e as Error).message, 150)}`);
    return none("the build's declared names could not be read");
  }
}
