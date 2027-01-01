export type Subject = "website" | "operation" | "connection" | "integration";

export const SUBJECTS: readonly Subject[] = ["website", "operation", "connection", "integration"];

/** The subjects whose evaluations may carry warnings, a Security level and a mark: the ones that judge content. */
export function judgesContent(subject: Subject): boolean {
  return subject === "website" || subject === "integration";
}

export const STANDARD = "orivon-web3-score/1";

export interface Trustlessity {
  level: number;
  privacy: boolean;
}

export const WARNING_KINDS = ["phishing", "drainer", "malware", "web2", "other"] as const;
export type WarningKind = (typeof WARNING_KINDS)[number];

/** The provider's word that the content is bad. */
export interface Warning {
  kind: WarningKind;
  note?: string;
}

/** The Security level a provider gives content, 1 to 4. */
export interface Security {
  level: number;
  note?: string;
}

export interface Part {
  name: string;
  trustlessity: Trustlessity;
  note?: string;
  id?: string;
}

/** What one call of a contract does, explained from its verified ABI. Operation evaluations only. */
export interface FunctionExplanation {
  /** `0x` and 8 lowercase hex: the first 4 bytes of the keccak-256 of `signature`. */
  selector: string;
  /** Canonical, as hashed: `register(string,address,address,bytes32)`. */
  signature: string;
  /** One name for each top-level type of `signature`. */
  params: string[];
  /** A sentence; `{name}` stands for the value of a param. */
  does: string;
  note?: string;
  /** The name of the one `bytes[]` param whose items are calls to the same contract, as in `multicall(bytes[])`. */
  calls?: string;
  /** Display hints by param name: the `bytes` param holds a DNS wire-format name (ENS's encoding). `dns-name` is the one form. */
  show?: Record<string, "dns-name">;
  /** The call can move the sender's coins, tokens or names, directly or through an allowance it spends. */
  movesValue: boolean;
  /** The call gives an address power over the sender's assets or names, or changes who controls them. */
  grantsPower: boolean;
}

/** The evaluation object of the standard, as published in a bucket file. */
export interface Evaluation {
  id: string;
  name: string;
  version?: string;
  evaluated: string;
  trustlessity: Trustlessity;
  summary?: string;
  operations?: Part[];
  connections?: Part[];
  evidence?: string[];
  /** Operation only: the calls of the contract the evaluation judges, explained from its verified ABI. */
  functions?: FunctionExplanation[];
  /** Operation only: the declarations of a name system's contract this provider read against the contract's verified source and found true: `sha256:` and 64 lower-case hex digits each, at most 16. */
  nameCalls?: string[];
  /** The names that serve the judged build (website only); a score counts at these names. */
  names?: string[];
  /** Website and integration only. */
  warnings?: Warning[];
  /** Website and integration only. */
  security?: Security;
  /** Website and integration only: the id of one of the provider's marks in marks.json. */
  mark?: string;
}

/**
 * One evaluation file under scores/: `ids` replaces `id`, `subject` repeats the directory. `names`
 * is published with every entry, and watched by `moved`. `codeHash` stays in the source file.
 */
export interface SourceEvaluation extends Omit<Evaluation, "id"> {
  subject: Subject;
  ids: string[];
  /** Operation only, never published: the keccak-256 of the runtime code the watch judged, `0x` and 64 lowercase hex. `build` drops it. */
  codeHash?: string;
}

export interface ProviderDescriptor {
  standard: typeof STANDARD;
  name: string;
  bucketHexChars: number;
  about?: string;
}

export interface Issue {
  file: string;
  path: string;
  message: string;
}

export function formatIssue(issue: Issue): string {
  return `${issue.file}: ${issue.path}: ${issue.message}`;
}

export class UserError extends Error {}
