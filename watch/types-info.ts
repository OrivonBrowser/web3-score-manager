import { ID_TYPES } from "../src/identifiers.ts";
import { SCALE_MAX, levelLabel, privacyLabel } from "../src/labels.ts";
import type { LoadedEvaluation } from "../src/source.ts";
import { SUBJECTS } from "../src/types.ts";
import type { Subject } from "../src/types.ts";
import type { ViewType } from "./view.ts";

// The types of the standard, as the panel explains them. The list and the scales are the code's own (SUBJECTS, labels.ts), and the
// record below must name every subject, so a type added to the standard cannot be left out of the panel.

const WORDS: Record<Subject, Pick<ViewType, "label" | "plural" | "description" | "adding" | "examples">> = {
  website: {
    label: "Website",
    plural: "Websites",
    description: "A site published on IPFS, opened by a .eth name, a domain that points to IPFS, or its IPFS address. The bot opens it with no network, reads its code and scores that exact version. When the name serves a new version, it scores it again.",
    adding: "link",
    examples: ["vitalik.eth", "https://docs.ipfs.tech", "ipfs://bafybei..."],
  },
  integration: {
    label: "Integration",
    plural: "Integrations",
    description: "Something a person adds to Orivon that then acts for them: a wallet account, a node, a tunnel, a name resolver, a search engine, a library. Each has its own score, apart from the site that offers it.",
    adding: "link",
    examples: ["the .eth name of the site that offers it", "builtin:ethfs"],
  },
  operation: {
    label: "Smart contract",
    plural: "Smart contracts",
    description: "The contract an action calls. Orivon shows its score, and what the call does in plain words, before a person signs. The bot reads its verified source on Ethereum mainnet and scores it again when the code it runs changes. What a website does is also scored, inside the website.",
    adding: "link",
    examples: ["0x6b175474e89094c44da98b954eedeac495271d0f", "https://etherscan.io/address/0x..."],
  },
  connection: {
    label: "Connection",
    plural: "Connections",
    description: "A server or network something talks to. Orivon reads these only as part of a website's score, so the bot scores every connection while it verifies the website that makes it, and there is nothing to add by hand.",
    adding: "inside",
    examples: ["a price API", "an Ethereum node", "a tracker"],
  },
};

const partsInside = (evaluations: readonly LoadedEvaluation[], type: Subject): number =>
  type === "operation" || type === "connection" ? evaluations.reduce((n, { evaluation }) => n + ((type === "operation" ? evaluation.operations : evaluation.connections)?.length ?? 0), 0) : 0;

export function typesInfo(evaluations: readonly LoadedEvaluation[]): ViewType[] {
  const types = SUBJECTS.map((type) => ({
    type,
    ...WORDS[type],
    levels: Array.from({ length: SCALE_MAX[type] }, (_, i) => ({ level: i + 1, meaning: levelLabel(type, i + 1) })),
    privacy: privacyLabel(type),
    identifiers: [...ID_TYPES[type]],
    published: evaluations.filter((e) => e.subject === type).length,
    inside: partsInside(evaluations, type),
  }));
  return types.sort((a, b) => b.published - a.published || Number(b.adding === "link") - Number(a.adding === "link"));
}
