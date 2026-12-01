import { lstatSync } from "node:fs";
import path from "node:path";
import { readRegularFile } from "./fsutil.ts";

/** A manifest is a small file of names and capabilities; a build whose is larger is read as having none a person could use. */
export const MANIFEST_MAX_BYTES = 1024 * 1024;

export type SiteManifest =
  /** The build has no `.well-known/orivon.json`. */
  | { kind: "none" }
  /** There is one, and it is not a manifest the watch reads: the reason is for the owner and holds nothing from the site. */
  | { kind: "refused"; reason: string }
  | { kind: "manifest"; value: unknown };

/**
 * The `.well-known/orivon.json` of a fetched build. The build is hostile data: `.well-known` must be a real folder and the file a
 * regular file (a symlink in either place is refused, so a build cannot make the watch read a file elsewhere on the server), at most
 * `MANIFEST_MAX_BYTES`, and valid JSON. The value is returned as parsed, for a reader that takes only the fields it needs.
 */
export function readSiteManifest(siteDir: string): SiteManifest {
  const folder = path.join(siteDir, ".well-known");
  const file = path.join(folder, "orivon.json");
  try {
    const st = lstatSync(folder);
    if (!st.isDirectory()) return { kind: "refused", reason: ".well-known is not a plain folder" };
    lstatSync(file);
  } catch {
    return { kind: "none" };
  }
  const bytes = readRegularFile(file, MANIFEST_MAX_BYTES);
  if (bytes === null) return { kind: "refused", reason: `orivon.json is not a regular file of at most ${MANIFEST_MAX_BYTES} bytes` };
  try {
    return { kind: "manifest", value: JSON.parse(bytes.toString("utf8")) };
  } catch {
    return { kind: "refused", reason: "orivon.json is not JSON" };
  }
}
