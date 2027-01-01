import { readdirSync } from "node:fs";
import path from "node:path";
import { readRegularFile } from "./fsutil.ts";

// Level 3 starts with public source, and the judge has no network. For a site it has never seen, the watch looks up the code
// repositories the site's own files name, so the judge can tell a public repository of this project from a name in a comment.

const MAX_FILES = 2000;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_REPOSITORIES = 12;
const TEXT_FILE = /\.(?:html?|js|mjs|cjs|json|css|md|txt|xml|svg|webmanifest|map)$/i;
const REPOSITORY = /github\.com\/([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]{1,100})/g;
/** First path parts of github.com that are no account. */
const NOT_ACCOUNTS = new Set(["orgs", "sponsors", "features", "about", "topics", "search", "settings", "login", "apps", "marketplace", "user-attachments"]);

export interface RepositoryFacts {
  repository: string;
  /** How many of the site's files name it. */
  files: number;
  public: boolean | null;
  description?: string;
  homepage?: string;
  licence?: string;
  archived?: boolean;
  fork?: boolean;
  lastPush?: string;
}

/** The repositories named in the site's text files, with the number of files that name each, the most named first. */
export function countRepositories(siteDir: string): { repository: string; files: number }[] {
  const counts = new Map<string, { repository: string; files: number }>();
  let seen = 0;
  const walk = (dir: string): void => {
    for (const item of readdirSync(dir, { withFileTypes: true })) {
      if (seen >= MAX_FILES) return;
      const file = path.join(dir, item.name);
      if (item.isDirectory()) walk(file);
      else if (item.isFile() && TEXT_FILE.test(item.name)) {
        seen++;
        const here = new Map<string, string>();
        for (const [, owner, name] of (readRegularFile(file, MAX_FILE_BYTES)?.toString("utf8") ?? "").matchAll(REPOSITORY)) {
          const repository = `${owner}/${name!.replace(/\.git$/, "").replace(/\.+$/, "")}`;
          if (!NOT_ACCOUNTS.has(owner!.toLowerCase()) && !repository.endsWith("/")) here.set(repository.toLowerCase(), repository);
        }
        for (const [key, repository] of here) counts.set(key, { repository: counts.get(key)?.repository ?? repository, files: (counts.get(key)?.files ?? 0) + 1 });
      }
    }
  };
  walk(siteDir);
  return [...counts.values()].sort((a, b) => b.files - a.files).slice(0, MAX_REPOSITORIES);
}

const text = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value.replace(/\s+/g, " ").slice(0, 300) : undefined);

/** What GitHub says of each; `public` is null when GitHub could not be asked. */
export async function repositoriesNamed(siteDir: string, fetchFn: typeof fetch = fetch): Promise<RepositoryFacts[]> {
  return Promise.all(
    countRepositories(siteDir).map(async ({ repository, files }): Promise<RepositoryFacts> => {
      try {
        const response = await fetchFn(`https://api.github.com/repos/${repository}`, {
          headers: { Accept: "application/vnd.github+json", "User-Agent": "attila-watch" },
          signal: AbortSignal.timeout(15_000),
        });
        if (response.status === 404) return { repository, files, public: false };
        if (!response.ok) return { repository, files, public: null };
        const body = (await response.json()) as Record<string, unknown>;
        const description = text(body.description);
        const homepage = text(body.homepage);
        const licence = text((body.license as { spdx_id?: unknown } | null)?.spdx_id);
        const lastPush = text(body.pushed_at);
        return {
          repository,
          files,
          public: true,
          ...(description === undefined ? {} : { description }),
          ...(homepage === undefined ? {} : { homepage }),
          ...(licence === undefined ? {} : { licence }),
          archived: body.archived === true,
          fork: body.fork === true,
          ...(lastPush === undefined ? {} : { lastPush }),
        };
      } catch {
        return { repository, files, public: null };
      }
    }),
  );
}
