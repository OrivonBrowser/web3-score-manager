import { readFileSync } from "node:fs";
import path from "node:path";

// The judge's prompt and schema for a contract (watch/judge/contract-*). The loop that runs it is judge.ts's: the same
// command line and sandbox, with this schema and this template in place of the website's.

export interface ContractPromptParams {
  /** `caip10:eip155:<chain id>:0x<40 lowercase hex>`: the address that was asked about, as the facts name it. */
  id: string;
  today: string;
}

const CONTRACT_ID = /^caip10:eip155:[1-9][0-9]{0,15}:0x[0-9a-f]{40}$/;

/** The id and the date are values the watch has validated, never source text; they are the only things put into the prompt. */
export function renderContractPrompt(template: string, p: ContractPromptParams): string {
  if (!CONTRACT_ID.test(p.id)) throw new Error("the contract id is not a lowercase eip155 caip10 address");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(p.today)) throw new Error("today is not a date");
  return template.replaceAll("{{id}}", p.id).replaceAll("{{today}}", p.today);
}

/**
 * The prompt of the one more round an answer that failed validation gets: the job's own prompt as it was, then the repair text, which
 * points at the two files the watch put beside the job (`issues.md`, `previous-answer.json`). Nothing of the answer is put in the prompt.
 */
export function renderRepairPrompt(template: string, repair: string, p: ContractPromptParams): string {
  return `${renderContractPrompt(template, p).trimEnd()}\n\n${repair.trim()}\n`;
}

/** The schema as one line of JSON, as `--json-schema` takes it. */
export function readContractSchema(appDir: string): string {
  return JSON.stringify(JSON.parse(readFileSync(path.join(appDir, "watch", "judge", "contract-schema.json"), "utf8")));
}

export function readContractTemplate(appDir: string): string {
  return readFileSync(path.join(appDir, "watch", "judge", "contract-prompt.md"), "utf8");
}

export function readRepairTemplate(appDir: string): string {
  return readFileSync(path.join(appDir, "watch", "judge", "contract-repair.md"), "utf8");
}
