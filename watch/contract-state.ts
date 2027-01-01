import type { CallReader } from "../src/name-call-chain.ts";
import { parseSignature } from "../src/signature.ts";
import type { StateAtBlock, StateRead, VerifiedFacts } from "./contract-input.ts";
import { encodeRead } from "./contract-proof.ts";
import { MAX_EXPECT } from "./contract-verdict.ts";

// The state the judge is shown (provider/README.md, section How Attila judges a contract): what each view of the judged ABI gives at the
// block of the facts, read from two nodes by the watch itself, so the judge can see which roles have holders without being able to run
// anything. It is chain data the watch read, never source and never the deployer's word, and it says nothing about the future.

/** How many views are read for one contract. */
export const MAX_STATE_READS = 32;
/** How many of them are asked at once of the public nodes. */
const AT_ONCE = 4;

/** What the judge is told the reads are, beside the reads. */
export const STATE_NOTE = "What each view gave at this block, read from two nodes by the watch: chain data, not source. It says nothing about the future.";

/** The arguments the watch gives a view: none for a view that takes none, `0` for a view that takes one uint256, and no read for any other. */
function argsFor(signature: string): string[] | undefined {
  const parsed = parseSignature(signature);
  if (!parsed.ok) return undefined;
  if (parsed.types.length === 0) return [];
  return parsed.types.length === 1 && parsed.types[0]?.text === "uint256" ? ["0"] : undefined;
}

/**
 * The state of the contract at the block of its facts, from the views the facts list, or undefined when none was read. A read that
 * reverts, that the nodes answer differently, that gives nothing or whose result is too long to show is left out.
 */
export async function readState(call: CallReader, facts: VerifiedFacts): Promise<StateAtBlock | undefined> {
  const wanted: { signature: string; args: string[] }[] = [];
  for (const view of facts.views ?? []) {
    const args = argsFor(view.signature);
    if (args !== undefined) wanted.push({ signature: view.signature, args });
    if (wanted.length >= MAX_STATE_READS) break;
  }
  const address = facts.id.slice(facts.id.lastIndexOf(":") + 1);
  const reads: (StateRead | undefined)[] = new Array(wanted.length).fill(undefined);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (let at = next++; at < wanted.length; at = next++) {
      const { signature, args } = wanted[at] as { signature: string; args: string[] };
      try {
        const result = await call(facts.chain, address, encodeRead(signature, args), facts.block);
        if (result !== "0x" && result.length <= MAX_EXPECT) reads[at] = { signature, args, result };
      } catch {
        // A view that reverts or that the nodes cannot agree on shows nothing; the judge is not told why.
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(AT_ONCE, wanted.length) }, worker));
  const got = reads.filter((r): r is StateRead => r !== undefined);
  return got.length === 0 ? undefined : { block: facts.block, note: STATE_NOTE, reads: got };
}
