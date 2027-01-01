import { findSecrets } from "./verdict.ts";

/** A job that could not be judged this time; the text is for the owner, so it never holds site or source text or secrets. */
export class JobFailure extends Error {
  /** What the judge's runs for this job cost before it failed, when it ran: a failed job is still paid for. */
  costUsd?: number;

  constructor(message: string, costUsd?: number) {
    super(message);
    if (costUsd !== undefined) this.costUsd = costUsd;
  }
}

/** The judge could not be used (limit, API error, sign-in): every job would fail alike, so the run stops and no build or contract loses a try. */
export class JudgeUnavailable extends JobFailure {}

/** The text, or a note that it was withheld when it held something shaped like a secret. */
export function withoutSecrets(text: string, secrets: string[]): string {
  return findSecrets(text, secrets) ? "(withheld: it held something shaped like a secret)" : text;
}
