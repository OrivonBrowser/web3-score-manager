import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { IMPLEMENTATION_SLOT, keccakHex } from "../../src/name-call-chain.ts";
import { NOTES, provenNote } from "../contract-merge.ts";
import type { ContractEntry } from "../contract-run.ts";
import { bare, bundledVersion, checkBranch, compile, compilers, deployStore, evaluationOf, newWorld, ownerMerges, readFixture, runWatch, skipReason, startChain, startStandin, stateOf } from "./contract-e2e-support.ts";
import type { Chain, SourceRecord, Standin, World } from "./contract-e2e-support.ts";

// The contract judging, run for real but for the network: the watch's own `main` against a local chain (anvil) holding the store's real
// build, a local stand-in for Sourcify and Etherscan, a local bare git repository, and fakes for the judge, the pull request, Telegram and
// the publication. The unit tests run each part against fakes; this one runs the parts together, the `land` and `hold` of run.ts on real
// git among them. It is opt-in: ATTILA_E2E=1 (see watch/README.md, section Development).

const STORE_COMPILER = "0.8.25+commit.b61c2a91";
const idOf = (address: string): string => `caip10:eip155:1:${address.toLowerCase()}`;
const hash12 = (code: string): string => keccakHex(code).slice(2, 14);

/** The branch a held verdict is pushed to. */
const branchOf = (slug: string, code: string): string => `attila-watch/${slug}-${hash12(code)}`;

interface Setup {
  chain: Chain;
  standin: Standin;
  store: { address: string; runtime: string };
  toys: Record<string, { creation: string; runtime: string }>;
  /** What a source service holds for a toy: the one file all of them are compiled from. */
  toySource: (name: string) => SourceRecord;
}

const services = (s: Setup) => ({ chain: s.chain, standin: s.standin });

/** A world, and the head of its main before anything ran. */
function worldFor(s: Setup, entries: ContractEntry[]): { world: World; head: string } {
  const world = newWorld(services(s), entries);
  return { world, head: bare.rev(world.remote, "main") };
}

/** The evidence a failed assertion needs: the log of what the run did. */
const why = (world: World): string => `\n--- the run's log ---\n${world.logs.join("\n")}`;

async function setup(): Promise<Setup> {
  const chain = await startChain();
  const standin = await startStandin().catch(async (e) => {
    await chain.stop();
    throw e;
  });
  try {
    const store = await deployStore(chain);
    standin.hold(store.address, readFixture<SourceRecord>("e2e", "store-source.json"));
    const toyInput = { language: "Solidity", sources: { "Toys.sol": { content: readFileSync(path.join(import.meta.dirname, "fixtures", "e2e", "toys.sol"), "utf8") } }, settings: { optimizer: { enabled: true, runs: 200 } } };
    const toys = (await compile(bundledVersion(), toyInput))["Toys.sol"] as Setup["toys"];
    return {
      chain,
      standin,
      store,
      toys,
      toySource: (name) => ({ compilerVersion: bundledVersion(), fullyQualifiedName: `Toys.sol:${name}`, name, stdJsonInput: toyInput }),
    };
  } catch (e) {
    await standin.stop();
    await chain.stop();
    throw e;
  }
}

test("the contract judging, run end to end on a local chain and a local git repository", { skip: skipReason(), timeout: 900_000 }, async (t: TestContext) => {
  try {
    await compilers(STORE_COMPILER);
  } catch (e) {
    return t.skip(`solc ${STORE_COMPILER}, which the store pins, could not be loaded or fetched from solc-bin: ${(e as Error).message}`);
  }
  const s = await setup();
  try {
    await s.chain.settle();

    await t.test("the store deploys to its build's address with its build's code, and its source compiles to that code", async () => {
      assert.equal(s.store.address, "0x1c06846bfca7bef5988b2c11dfa0562250935c7f");
      assert.equal(keccakHex(s.store.runtime), "0xcd501a01b5fe1b0658f00fe224c574567e2c981249f2709aa1ee2f4ad1cb2c98");
      const record = readFixture<SourceRecord>("e2e", "store-source.json");
      const built = (await compile(STORE_COMPILER, record.stdJsonInput))["src/OrivonStore.sol"]?.OrivonStore;
      assert.equal(built?.runtime, s.store.runtime, "the recorded source is the store's: byte for byte, metadata trailer included");
    });

    await t.test("an address with no code is read again later: a log line, no file, no branch, no message", async () => {
      const address = "0x1111111111111111111111111111111111111111";
      const { world, head } = worldFor(s, [{ id: idOf(address), slug: "empty" }]);
      const ran = await runWatch(world);
      assert.equal(ran.code, 0, why(world));
      assert.ok(ran.logs.includes("contract empty: has no code at this address"), why(world));
      assert.deepEqual(bare.branches(world.remote), ["main"]);
      assert.equal(bare.rev(world.remote, "main"), head);
      assert.deepEqual([world.fakes.judged.length, world.fakes.pulls.length, world.fakes.said.length, world.fakes.published.length], [0, 0, 0, 0]);
      assert.equal(existsSync(path.join(world.stateDir, "state.json")), false, "nothing was decided, so nothing was recorded");
    });

    await t.test("a contract no service holds source for is Level 1 with no functions and no judge run", async () => {
      const address = await s.chain.deploy(s.toys.Counter!.creation);
      await s.chain.settle();
      const { world, head } = worldFor(s, [{ id: idOf(address), slug: "counter" }]);
      const ran = await runWatch(world);
      assert.equal(ran.code, 0, why(world));
      assert.equal(world.fakes.judged.length, 0, "no verified source, so no judge");
      assert.ok(s.standin.asked.includes(`sourcify ${address}`) && s.standin.asked.includes(`etherscan ${address}`), "both services were asked");
      const branch = branchOf("counter", await s.chain.code(address));
      assert.deepEqual(bare.branches(world.remote), [branch, "main"].sort());
      assert.equal(bare.rev(world.remote, "main"), head, "the first verdict waits for the owner");
      const evaluation = evaluationOf(world, branch, "counter");
      assert.equal(evaluation.trustlessity.level, 1);
      assert.equal("functions" in evaluation, false);
      assert.deepEqual(evaluation.ids, [idOf(address)]);
      assert.match(evaluation.summary, /The source is not verified: no verified source was found\. Level 1, and no function is explained\./);
      assert.equal(stateOf(world).contracts[idOf(address)]?.basis, "no-source");
      assert.equal(world.fakes.pulls.length, 1);
      assert.match(world.fakes.said[0] ?? "", /No judge model ran/);
    });

    await t.test("an ERC-1967 proxy in front of the store is filed under its evmcode identifier, at Level 2 at most, and is judged as the store's source", async () => {
      const proxy = await s.chain.deploy(s.toys.Erc1967Proxy!.creation, s.store.address);
      await s.chain.settle();
      s.standin.hold(proxy, s.toySource("Erc1967Proxy"));
      const { world, head } = worldFor(s, [{ id: idOf(proxy), slug: "store-proxy" }]);
      const ran = await runWatch(world);
      assert.equal(ran.code, 0, why(world));
      assert.equal(bare.rev(world.remote, "main"), head);
      const code = await s.chain.code(proxy);
      const evaluation = evaluationOf(world, branchOf("store-proxy", code), "store-proxy");
      assert.deepEqual(evaluation.ids, [`evmcode:eip155:1:${keccakHex(code)}:${s.store.address}`], "never the address: an upgrade gives the proxy a new identifier");
      assert.equal(evaluation.trustlessity.level, 2, "the judge said 3; whoever holds the upgrade can change every function");
      assert.ok(evaluation.summary.includes(NOTES.upgradeable));
      assert.equal(evaluation.functions?.length, 13);
      assert.equal(world.fakes.judged.length, 1);
      assert.deepEqual(world.fakes.judged[0]?.listing, ["facts.json", "proxy-source/Toys.sol", "rules.md", "source/src/OrivonStore.sol"], "the judge reads the implementation's source and the proxy's own, and nothing else");
      assert.equal(checkBranch(world.remote, branchOf("store-proxy", code)).ok, true);
    });

    await t.test("a minimal proxy of a proxy logic whose slot holds the store is filed under its evmcode identifier, judged as the store's source and capped at Level 2", async () => {
      const logic = await s.chain.deploy(s.toys.UupsProxyLogic!.creation);
      // What a proxy factory leaves: the 45 bytes of a minimal proxy of the logic, and the store's address in the copy's own ERC-1967 slot.
      const copy = `0x${"c10e".repeat(10)}`;
      const code = `0x363d3d373d3d3d363d73${logic.slice(2)}5af43d82803e903d91602b57fd5bf3`;
      await s.chain.rpc("anvil_setCode", [copy, code]);
      await s.chain.rpc("anvil_setStorageAt", [copy, IMPLEMENTATION_SLOT, `0x${s.store.address.slice(2).padStart(64, "0")}`]);
      await s.chain.settle();
      s.standin.hold(logic, s.toySource("UupsProxyLogic"));
      const { world, head } = worldFor(s, [{ id: idOf(copy), slug: "store-copy" }]);
      const ran = await runWatch(world);
      assert.equal(ran.code, 0, why(world));
      assert.equal(bare.rev(world.remote, "main"), head);
      const evaluation = evaluationOf(world, branchOf("store-copy", code), "store-copy");
      assert.deepEqual(evaluation.ids, [`evmcode:eip155:1:${keccakHex(code)}:${s.store.address}`], "the browser's identifier of a copy: the 45 bytes and the slot, never the address");
      assert.equal(evaluation.trustlessity.level, 2, "the judge said 3; the delegate forwards to the store's slot, and whoever holds its upgrade can change every function");
      assert.ok(evaluation.summary.includes(NOTES.upgradeable));
      assert.equal(evaluation.functions?.length, 13, "the store's calls, not the logic's");
      assert.deepEqual(world.fakes.judged[0]?.listing, ["facts.json", "proxy-source/Toys.sol", "rules.md", "source/src/OrivonStore.sol"], "the store's source and the logic's own, and nothing else");
      assert.ok(s.standin.asked.includes(`sourcify ${logic}`) && s.standin.asked.includes(`sourcify ${s.store.address}`), "the logic's source and the store's were asked for");
      assert.equal(s.standin.asked.some((line) => line.endsWith(copy)), false, "the copy has no source of its own");
      assert.equal(checkBranch(world.remote, branchOf("store-copy", code)).ok, true);
    });

    await t.test("a beacon proxy runs an address nothing pins: delegating, Level 1 under its address, no judge, and its source is never asked for", async () => {
      const beacon = await s.chain.deploy(s.toys.Beacon!.creation, s.store.address);
      const proxy = await s.chain.deploy(s.toys.BeaconProxy!.creation, beacon);
      await s.chain.settle();
      s.standin.hold(proxy, s.toySource("BeaconProxy"));
      const { world, head } = worldFor(s, [{ id: idOf(proxy), slug: "beacon-proxy" }]);
      const ran = await runWatch(world);
      assert.equal(ran.code, 0, why(world));
      assert.equal(bare.rev(world.remote, "main"), head);
      const evaluation = evaluationOf(world, branchOf("beacon-proxy", await s.chain.code(proxy)), "beacon-proxy");
      assert.deepEqual([evaluation.ids, evaluation.trustlessity.level, "functions" in evaluation, evaluation.summary], [[idOf(proxy)], 1, false, NOTES.delegating]);
      assert.equal(world.fakes.judged.length, 0);
      assert.equal(s.standin.asked.some((line) => line.endsWith(proxy)), false, "a delegating contract's source is not looked up");
      assert.equal(stateOf(world).contracts[idOf(proxy)]?.basis, "delegating");
    });

    await t.test("a contract with execute(address,bytes): the judge refuses it with forwards-authority and the file leaves it out", async () => {
      const forwarder = await s.chain.deploy(s.toys.Forwarder!.creation);
      await s.chain.settle();
      s.standin.hold(forwarder, s.toySource("Forwarder"));
      const { world, head } = worldFor(s, [{ id: idOf(forwarder), slug: "forwarder" }]);
      const ran = await runWatch(world);
      assert.equal(ran.code, 0, why(world));
      assert.equal(bare.rev(world.remote, "main"), head);
      assert.equal(world.fakes.judged.length, 1);
      const evaluation = evaluationOf(world, branchOf("forwarder", await s.chain.code(forwarder)), "forwarder");
      assert.deepEqual(evaluation.functions?.map((f) => f.signature), ["setNote(string)"], "execute(address,bytes) is not explained");
      assert.equal(evaluation.trustlessity.level, 2);
      assert.match(world.fakes.said[0] ?? "", /1 explained, 1 left out/);
    });

    await t.test("an answer that fails validation gets one more round with the problems listed, and the repaired answer is filed; the log and the message say so", async () => {
      const forwarder = await s.chain.deploy(s.toys.Forwarder!.creation);
      await s.chain.settle();
      s.standin.hold(forwarder, s.toySource("Forwarder"));
      const { world, head } = worldFor(s, [{ id: idOf(forwarder), slug: "forwarder-repaired" }]);
      world.queue.Forwarder = [{ ...(world.verdicts.Forwarder as object), level: 9 }];
      const ran = await runWatch(world);
      assert.equal(ran.code, 0, why(world));
      assert.equal(bare.rev(world.remote, "main"), head);
      assert.equal(world.fakes.judged.length, 2, "the judge was asked once more");
      assert.deepEqual(world.fakes.judged[1]?.listing, ["facts.json", "issues.md", "previous-answer.json", "rules.md", "source/Toys.sol"]);
      assert.ok(ran.logs.some((line) => /forwarder-repaired: the answer did not pass validation \(1 problem: level: must be an integer from 1 to 5\); asking the judge once more/.test(line)), why(world));
      assert.ok(ran.logs.some((line) => /forwarder-repaired: the repaired answer passes validation/.test(line)), why(world));
      const evaluation = evaluationOf(world, branchOf("forwarder-repaired", await s.chain.code(forwarder)), "forwarder-repaired");
      assert.equal(evaluation.trustlessity.level, 2);
      assert.equal(world.fakes.said.length, 1);
      assert.match(world.fakes.said[0] ?? "", /repaired once/);
      assert.match(world.fakes.said[0] ?? "", /6 turns/, "the turns of both runs");
    });

    await t.test("a plain contract with a power nobody holds: a mask proof on the nodes keeps the level, and another answer on the next run judges it again", async (pt) => {
      const registry = await s.chain.deploy(s.toys.Registry!.creation);
      await s.chain.settle();
      s.standin.hold(registry, s.toySource("Registry"));
      const entry: ContractEntry = { id: idOf(registry), slug: "plain-registry" };
      const { world } = worldFor(s, [entry]);
      const proof = { power: "grant", reads: [{ signature: "roleCount(uint256)", args: ["5"], expect: { mask: `0x${"f".repeat(64)}`, equals: `0x${"0".repeat(64)}` } }], why: "Nobody holds role 5, which the registry's grant needs." };
      world.verdicts.Registry = { ...(world.verdicts.Registry as object), proofs: [proof], levelIfHeld: 2 };
      const code = await s.chain.code(registry);
      const branch = branchOf("plain-registry", code);
      await pt.test("role 5 has no holder: the proof holds, the level is the one given for that, and the summary says which power and where", async () => {
        const ran = await runWatch(world);
        assert.equal(ran.code, 0, why(world));
        const evaluation = evaluationOf(world, branch, "plain-registry");
        assert.deepEqual([evaluation.ids, evaluation.trustlessity.level], [[idOf(registry)], 4]);
        assert.ok(evaluation.summary.includes(provenNote(["grant"], Number(/at block (\d+)/.exec(evaluation.summary)?.[1]))), why(world));
        assert.deepEqual(stateOf(world).contracts[entry.id]?.proofs?.map((p) => [p.power, p.held]), [["grant", true]]);
        const state = JSON.parse(readFileSync(path.join(world.dir, "jobs", readdirSync(path.join(world.dir, "jobs"))[0] as string, "input", "facts.json"), "utf8")) as { stateAtBlock?: { reads: { signature: string }[] } };
        assert.ok(state.stateAtBlock?.reads.some((r) => r.signature === "roleCount(uint256)"), "the judge was shown what roleCount(0) gave");
      });
      await pt.test("an account now holds role 5: the next run reads the proof again, finds another answer and judges the contract again", async () => {
        ownerMerges(world.remote, branch);
        const slot = keccakHex(`0x${(5).toString(16).padStart(64, "0")}${"0".repeat(64)}`);
        await s.chain.rpc("anvil_setStorageAt", [registry, slot, `0x${"0".repeat(63)}1`]);
        await s.chain.settle();
        const ran = await runWatch(world);
        assert.equal(ran.code, 0, why(world));
        assert.ok(ran.logs.some((line) => /plain-registry: its proof of grant now gives another answer \(roleCount\(5\) gave 0x0+1, not a result that the mask/.test(line)), why(world));
        assert.equal(world.fakes.judged.length, 2);
        const evaluation = evaluationOf(world, "main", "plain-registry");
        assert.equal(evaluation.trustlessity.level, 2, "the level the judge gave for a power that is held");
        assert.equal(evaluation.summary.includes("Held by nobody"), false);
        assert.equal(stateOf(world).contracts[entry.id]?.proofs?.[0]?.held, false);
      });
    });

    await t.test("the store relies on a registry at the address its code holds: the registry is judged and filed too, and a proxy whose upgrade is proven unheld is judged as its code", async (rt) => {
      const R1 = "0xdd1dece58eb7a5cebf8c1e0834b7ed4096e7ed20";
      const registry = await s.chain.deploy(s.toys.Registry!.creation);
      // What the store reads at R1: a proxy in front of the registry, whose own storage holds the counts of its roles.
      const proxyCode = s.toys.Erc1967Proxy!.runtime;
      await s.chain.rpc("anvil_setCode", [R1, proxyCode]);
      await s.chain.rpc("anvil_setStorageAt", [R1, IMPLEMENTATION_SLOT, `0x${registry.slice(2).padStart(64, "0")}`]);
      await s.chain.settle();
      s.standin.hold(registry, s.toySource("Registry"));
      s.standin.hold(R1, s.toySource("Erc1967Proxy"));
      const storeEntry: ContractEntry = { id: idOf(s.store.address), slug: "store", own: true };
      const slug = `registry-${R1.slice(2, 10)}`;
      const onChain = await s.chain.code(R1);
      const evmcode = `evmcode:eip155:1:${keccakHex(onChain)}:${registry}`;
      const relying = (world: World): void => {
        world.verdicts.OrivonStore = { ...(world.verdicts.OrivonStore as object), reliesOn: [{ address: R1, why: "It asks it who owns a name." }] };
      };

      await rt.test("nobody holds the upgrade role: the proof holds on both nodes, the registry is filed under its address at its own level, and the store keeps its own", async () => {
        const { world, head } = worldFor(s, [storeEntry]);
        relying(world);
        const ran = await runWatch(world);
        assert.equal(ran.code, 0, why(world));
        assert.equal(bare.rev(world.remote, "main"), head, "the first verdict of each file waits for the owner");
        assert.deepEqual(world.fakes.judged.map((j) => j.contract), ["OrivonStore", "Registry"]);
        const branch = branchOf(slug, onChain);
        assert.deepEqual(bare.branches(world.remote), [branch, branchOf("store", s.store.runtime), "main"].sort(), why(world));
        const registryEvaluation = evaluationOf(world, branch, slug);
        assert.deepEqual([registryEvaluation.ids, registryEvaluation.trustlessity.level, registryEvaluation.functions?.length], [[idOf(R1)], 4, 1], "its address, not its code: the proof is about this copy, and no cap at 2");
        assert.ok(registryEvaluation.summary.includes(provenNote(["upgrade"], Number(/at block (\d+)/.exec(registryEvaluation.summary)?.[1]))), "the summary says which power nobody holds, and at which block");
        assert.equal(registryEvaluation.summary.includes(NOTES.upgradeable), false);
        const storeEvaluation = evaluationOf(world, branchOf("store", s.store.runtime), "store");
        assert.equal(storeEvaluation.trustlessity.level, 3, "the registry is at 4: it caps nothing");
        const state = stateOf(world).contracts;
        assert.deepEqual([state[idOf(R1)]?.proofs?.map((p) => [p.power, p.held]), state[idOf(R1)]?.level, state[idOf(R1)]?.slug], [[["upgrade", true]], 4, slug]);
        assert.deepEqual([state[storeEntry.id]?.relies, state[storeEntry.id]?.via], [[idOf(R1)], `${idOf(R1)}@4`]);
        assert.equal(world.fakes.pulls.length, 2);
        assert.equal(world.fakes.said.length, 2);
        assert.ok(s.standin.asked.includes(`sourcify ${registry}`) && s.standin.asked.includes(`sourcify ${R1}`), "the registry's source and its proxy's were asked for");
        for (const name of [branch, branchOf("store", s.store.runtime)]) {
          const checked = checkBranch(world.remote, name);
          assert.equal(checked.ok, true, checked.output);
        }
      });

      await rt.test("one account holds the upgrade role: the proof fails on both nodes, so the registry is capped at 2 and filed under its code, and the store is capped by it", async () => {
        // The count of role 31 in the proxy's own storage: the mapping sits at slot 0.
        const slot = keccakHex(`0x${(31).toString(16).padStart(64, "0")}${"0".repeat(64)}`);
        await s.chain.rpc("anvil_setStorageAt", [R1, slot, `0x${"0".repeat(63)}1`]);
        await s.chain.settle();
        const { world, head } = worldFor(s, [storeEntry]);
        relying(world);
        const ran = await runWatch(world);
        assert.equal(ran.code, 0, why(world));
        assert.equal(bare.rev(world.remote, "main"), head);
        const registryEvaluation = evaluationOf(world, branchOf(slug, onChain), slug);
        assert.deepEqual([registryEvaluation.ids, registryEvaluation.trustlessity.level], [[evmcode], 2], "the judge said 4; whoever holds the upgrade can change every function");
        assert.equal(registryEvaluation.summary.includes(NOTES.upgradeable), false, "the judge gave 2 for a held upgrade, so nothing is capped and nothing is said of a cap");
        assert.equal(registryEvaluation.summary.includes("Held by nobody"), false);
        const storeEvaluation = evaluationOf(world, branchOf("store", s.store.runtime), "store");
        assert.equal(storeEvaluation.trustlessity.level, 2);
        assert.match(storeEvaluation.summary, /Level capped at 2 by Registry \(0xdd1d\.\.\.ed20\)\./);
        const state = stateOf(world).contracts;
        assert.deepEqual([state[idOf(R1)]?.proofs?.[0]?.held, state[idOf(R1)]?.level, state[storeEntry.id]?.level], [false, 2, 2]);
        assert.ok(ran.logs.some((line) => /proof of upgrade does not hold: roleCount\(31\) gave 0x0+1, not 0/.test(line)), why(world));
        const checked = checkBranch(world.remote, branchOf("store", s.store.runtime));
        assert.equal(checked.ok, true, checked.output);
      });
    });

    await t.test("the store: first verdict waits, a merged verdict is not judged again, a release with the same calls lands by itself, a code mismatch lands as a fall, and a rise waits", async (st) => {
      const entry: ContractEntry = { id: idOf(s.store.address), slug: "store", own: true };
      const { world, head } = worldFor(s, [entry]);
      const storeState = () => stateOf(world).contracts[entry.id];
      const record = readFixture<SourceRecord & { stdJsonInput: { sources: Record<string, { content: string }> } }>("e2e", "store-source.json");

      await st.test("run 1: the first verdict goes to its own branch with a pull request and a message, and main is untouched", async () => {
        const ran = await runWatch(world);
        assert.equal(ran.code, 0, why(world));
        const branch = branchOf("store", s.store.runtime);
        assert.deepEqual(bare.branches(world.remote), [branch, "main"].sort(), why(world));
        assert.equal(bare.rev(world.remote, "main"), head);
        const evaluation = evaluationOf(world, branch, "store");
        assert.deepEqual([evaluation.ids, evaluation.trustlessity.level, evaluation.functions?.length, evaluation.codeHash], [[entry.id], 3, 13, keccakHex(s.store.runtime)]);
        assert.match(evaluation.summary, /Source from Sourcify, compiled here to the code on chain, metadata trailer included\. Judged here by its publisher\.$/);
        const checked = checkBranch(world.remote, branch);
        assert.equal(checked.ok, true, checked.output);
        assert.equal(world.fakes.pulls.length, 1);
        assert.equal(world.fakes.pulls[0]?.branch, branch);
        assert.match(world.fakes.pulls[0]?.body ?? "", /The Attila watch holds this verdict for review:\n\n- the first verdict on this contract waits for the owner/);
        assert.equal(world.fakes.said.length, 1);
        assert.match(world.fakes.said[0] ?? "", /Waiting for your review/);
        assert.match(world.fakes.said[0] ?? "", /pull\/1/);
        assert.equal(world.fakes.judged.length, 1);
        assert.deepEqual(world.fakes.judged[0]?.listing, ["facts.json", "rules.md", "source/src/OrivonStore.sol"]);
        assert.match(world.fakes.judged[0]?.rules ?? "", /^# /);
        assert.equal(world.fakes.published.length, 0, "nothing landed, so nothing is published");
        assert.deepEqual([storeState()?.status, storeState()?.basis, storeState()?.branch], ["held", "verified", branch]);
      });

      const afterOne = { head, branch: branchOf("store", s.store.runtime) };

      await st.test("a run before the owner has looked finds the verdict held: no second branch, pull request or message", async () => {
        const branchBefore = bare.rev(world.remote, afterOne.branch);
        const ran = await runWatch(world);
        assert.equal(ran.code, 0, why(world));
        assert.equal(bare.rev(world.remote, afterOne.branch), branchBefore);
        assert.deepEqual([world.fakes.judged.length, world.fakes.pulls.length, world.fakes.said.length], [1, 1, 1]);
        assert.equal(storeState()?.status, "held");
      });

      await st.test("the owner merges; run 2 finds nothing new and changes nothing", async () => {
        ownerMerges(world.remote, afterOne.branch);
        const merged = bare.rev(world.remote, "main");
        const stateBefore = readFileSync(path.join(world.stateDir, "state.json"), "utf8");
        const ran = await runWatch(world);
        assert.equal(ran.code, 0, why(world));
        assert.equal(bare.rev(world.remote, "main"), merged);
        assert.equal(readFileSync(path.join(world.stateDir, "state.json"), "utf8"), stateBefore, "the state is byte for byte as it was");
        assert.deepEqual([world.fakes.judged.length, world.fakes.pulls.length, world.fakes.said.length, world.fakes.published.length], [1, 1, 1, 0]);
        assert.equal(ran.logs.some((line) => line.startsWith("contract store:")), false, "an unchanged contract is skipped quietly");
        assert.equal(bare.show(world.remote, "main", "provider/scores/operation/store.json"), bare.show(world.remote, afterOne.branch, "provider/scores/operation/store.json"));
      });

      // A release of the store that changes a constant and nothing a caller can call: the code is new, the calls are the same.
      const release = JSON.parse(JSON.stringify(record)) as typeof record;
      const file = release.stdJsonInput.sources["src/OrivonStore.sol"] as { content: string };
      file.content = file.content.replace("uint256 public constant MAX_REVIEW = 1024;", "uint256 public constant MAX_REVIEW = 2048;");
      assert.notEqual(file.content, record.stdJsonInput.sources["src/OrivonStore.sol"]?.content);
      const releaseCode = (await compile(STORE_COMPILER, release.stdJsonInput))["src/OrivonStore.sol"]?.OrivonStore?.runtime as string;
      assert.notEqual(releaseCode, s.store.runtime);

      await st.test("run 3: a release with the same calls and level has no call that reads lower, so it lands on main by itself and is published", async () => {
        await s.chain.setCode(s.store.address, releaseCode);
        s.standin.hold(s.store.address, release);
        const before = bare.rev(world.remote, "main");
        const ran = await runWatch(world);
        assert.equal(ran.code, 0, why(world));
        const main = bare.rev(world.remote, "main");
        assert.deepEqual(bare.parents(world.remote, main), [before], why(world));
        assert.equal(bare.subject(world.remote, main), "Judge contract OrivonStore (caip10:eip155:1:0x1c06…5c7f)");
        const evaluation = evaluationOf(world, "main", "store");
        assert.deepEqual([evaluation.trustlessity.level, evaluation.functions?.length, evaluation.codeHash], [3, 13, keccakHex(releaseCode)]);
        assert.deepEqual(bare.branches(world.remote), [afterOne.branch, "main"].sort(), "no new branch");
        assert.equal(world.fakes.pulls.length, 1, "no new pull request");
        assert.deepEqual(world.fakes.published, [["contract OrivonStore (Level 3, unchanged)"]]);
        assert.equal(world.fakes.said.length, 2);
        assert.match(world.fakes.said[1] ?? "", new RegExp(`Live in Orivon[\\s\\S]*github.com/example/example/commit/${main}`));
        assert.deepEqual([storeState()?.status, storeState()?.codeHash], ["applied", keccakHex(releaseCode)]);
        assert.equal(checkBranch(world.remote, "main").ok, true);
      });

      await st.test("run 4: code that is not the verified source's (a byte changed) reads as code-mismatch: Level 1 with no functions, which is a fall, so it lands by itself", async () => {
        const edited = `${releaseCode.slice(0, 402)}${releaseCode.slice(402, 404) === "ff" ? "fe" : "ff"}${releaseCode.slice(404)}`;
        await s.chain.setCode(s.store.address, edited);
        const before = bare.rev(world.remote, "main");
        const judgedBefore = world.fakes.judged.length;
        const ran = await runWatch(world);
        assert.equal(ran.code, 0, why(world));
        const main = bare.rev(world.remote, "main");
        assert.deepEqual(bare.parents(world.remote, main), [before], `a level that falls is never held (provider/README.md, step Gate)${why(world)}`);
        const evaluation = evaluationOf(world, "main", "store");
        assert.deepEqual([evaluation.trustlessity.level, "functions" in evaluation, evaluation.codeHash], [1, false, keccakHex(edited)]);
        assert.match(evaluation.summary, /The source is not verified: the source does not compile to the code on chain\. Level 1, and no function is explained\./);
        assert.equal(world.fakes.judged.length, judgedBefore, "no verified source, so no judge");
        assert.equal(world.fakes.published.length, 2);
        assert.equal(evaluation.name, "OrivonStore", "a contract that stops verifying keeps the name it was judged under");
        assert.deepEqual(world.fakes.published[1], ["contract OrivonStore (Level 1, was 3)"]);
        assert.equal(world.fakes.said.length, 3);
        assert.match(world.fakes.said[2] ?? "", /lowered[\s\S]*Live in Orivon/);
        assert.deepEqual([storeState()?.status, storeState()?.basis], ["applied", "code-mismatch"]);
        assert.equal(world.fakes.pulls.length, 1);
      });

      await st.test("run 5: the verified code is back and the level rises from 1 to 3 with every call newly explained, so it waits for the owner and names each call", async () => {
        await s.chain.setCode(s.store.address, releaseCode);
        const before = bare.rev(world.remote, "main");
        const ran = await runWatch(world);
        assert.equal(ran.code, 0, why(world));
        assert.equal(bare.rev(world.remote, "main"), before, "a rise waits for the owner");
        const branch = branchOf("store", releaseCode);
        assert.ok(bare.has(world.remote, `refs/heads/${branch}`), why(world));
        assert.equal(world.fakes.pulls.length, 2);
        const body = world.fakes.pulls[1]?.body ?? "";
        assert.match(body, /- the level rose from 1 to 3/);
        assert.equal(body.split("\n").filter((line) => /^- 0x[0-9a-f]{8} \(.*\): High before, (Low|Medium) now$/.test(line)).length, 13, "each of the 13 calls is named with its risk before and now");
        assert.equal(world.fakes.said.length, 4);
        assert.match(world.fakes.said[3] ?? "", /Waiting for your review[\s\S]*the level rose from 1 to 3[\s\S]*pull\/2/);
        assert.equal(world.fakes.published.length, 2);
        assert.deepEqual([storeState()?.status, storeState()?.basis, storeState()?.branch], ["held", "verified", branch]);
        assert.equal(checkBranch(world.remote, branch).ok, true);
      });
    });
  } finally {
    await s.standin.stop();
    await s.chain.stop();
  }
});
