import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { main } from "../src/commands.ts";
import { declaredNamesReport, gatewayManifest } from "../src/declared-backfill.ts";
import { loadProvider } from "../src/source.ts";
import { makeProvider, website } from "./support.ts";

// `declared-names`: what the newest judged build of each evaluation declares that the evaluation does not list.

const V1 = "bafybeigrz2dlt3mjuhwvhmfvvuqwzghjgbvvyicpvmoqe2wlu3azgp2pjy";
const V2 = "bafybeidyp3vmtzz3dcvxbnvrmmoyoo5hvj5mbtbwokfmktzjvaloefsypu";
const V3 = "bafybeiawcp4cn4glknhikp4d3ki5q7cfkm5e5vxybup6os5anon4uefszu";

const SHA = `sha256:${"a".repeat(64)}`;

test("each app's newest file is read at its newest build, and only what is new is listed", async () => {
  const dir = makeProvider([
    ["website", "app", website({ ids: [SHA, `cid:${V2}`], names: ["app.orivonstack.eth"] })],
    ["website", "app-2", website({ ids: [`cid:${V1}`, `cid:${V3}`], names: ["app.orivonstack.eth"] })],
    ["website", "quiet", website({ ids: [`cid:${V1}`], names: ["quiet.eth"] })],
    ["website", "plain", website({ ids: [`cid:${V1}`] })],
    ["website", "bundle", website({ ids: [SHA], names: ["bundle.eth"] })],
    ["website", "broken", website({ ids: [`cid:${V2}`], names: ["broken.eth"] })],
    ["website", "broken-too", website({ ids: [`cid:${V2}`], names: ["broken-too.eth"] })],
  ]);
  const asked: string[] = [];
  const manifests: Record<string, unknown> = {
    [V3]: { domain: "app.orivonstack.eth", otherDomains: ["app.orivon.eth", "web3.app.eth", "elsewhere.orivon.eth", "ipfs.example.org"] },
    [V1]: { domain: "quiet.eth" },
  };
  const names: Record<string, string> = { "app.orivon.eth": V3, "web3.app.eth": V3, "elsewhere.orivon.eth": V2 };
  const report = await declaredNamesReport(
    loadProvider(dir).evaluations,
    async (name) => {
      const root = names[name];
      if (root === undefined) throw new Error(`${name} answered 404`);
      return `cid:${root}`;
    },
    async (cid) => {
      asked.push(cid);
      if (cid === V2) throw new Error("https://gateway/ answered 504");
      return manifests[cid];
    },
  );
  assert.deepEqual(asked.sort(), [V1, V2, V2, V3].sort(), "app-2 is read at its last cid and app not at all; plain lists no names and bundle has no cid to read");
  const lines = report.trimEnd().split("\n");
  assert.match(lines[0] ?? "", /app-2\.json {2}\(cid:bafybeiawcp4…\)$/);
  assert.deepEqual(lines.slice(1, 5), [
    "  added app.orivon.eth",
    "  added web3.app.eth, held for you: it reads as the reserved word web3",
    "  skipped elsewhere.orivon.eth: serves another build (bafybeidyp3v…)",
    "  skipped ipns://ipfs.example.org: could not be resolved: ipns://ipfs.example.org answered 404",
  ]);
  assert.equal(lines.filter((line) => line.startsWith("unread")).length, 2);
  assert.match(lines.at(-1) ?? "", /^5 evaluations that list names: 2 manifests read, 1 would gain names, 2 unread$/);
});

test("a gateway is asked for the manifest of the build, and what it sends is capped and parsed as JSON", async () => {
  const seen: string[] = [];
  const server = createServer((req, res) => {
    seen.push(req.url ?? "");
    const url = req.url ?? "";
    if (url.includes("none")) return void res.writeHead(404).end();
    if (url.includes("fail")) return void res.writeHead(503).end();
    if (url.includes("html")) return void res.writeHead(200, { "content-type": "text/html" }).end("<!doctype html><p>spa</p>");
    if (url.includes("huge")) return void res.writeHead(200).end(`{"domain":"a.eth","pad":"${"x".repeat(1024 * 1024)}"}`);
    res.writeHead(200, { "content-type": "application/json" }).end('{"domain":"a.eth","otherDomains":["b.eth"]}');
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const read = gatewayManifest(`http://127.0.0.1:${(server.address() as AddressInfo).port}/ipfs/{cid}`);
    assert.deepEqual(await read("good"), { domain: "a.eth", otherDomains: ["b.eth"] });
    assert.deepEqual(seen, ["/ipfs/good/.well-known/orivon.json"]);
    assert.equal(await read("none"), undefined);
    assert.equal(await read("html"), undefined, "a gateway that answers every path with the page has no manifest to read");
    await assert.rejects(read("fail"), /answered 503/);
    await assert.rejects(read("huge"), /sent more than 1048576 bytes/);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("the command prints the report, writes nothing, and takes a gateway with {cid}", async () => {
  const roots: Record<string, string> = { "/new.eth": V1 };
  const server = createServer((req, res) => {
    const url = req.url ?? "";
    if (url === `/ipfs/${V1}/.well-known/orivon.json`) return void res.writeHead(200).end(JSON.stringify({ domain: "app.eth", otherDomains: ["new.eth", "absent.eth"] }));
    const root = roots[url];
    res.writeHead(root ? 200 : 404, root ? { "x-ipfs-roots": root } : {}).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const dir = makeProvider([["website", "app", website({ ids: [`cid:${V1}`], names: ["app.eth"] })]]);
  const run = async (...args: string[]) => {
    let out = "";
    const code = await main(["declared-names", "--dir", dir, ...args], { out: (t) => void (out += t), err: (t) => void (out += t) });
    return { code, out };
  };
  try {
    const result = await run("--gateway", `${base}/ipfs/{cid}/`, "--resolver", `${base}/{name}`);
    assert.equal(result.code, 0);
    assert.match(result.out, /app\.json {2}\(cid:bafybeigrz2d…\)\n {2}added new\.eth\n {2}skipped absent\.eth: could not be resolved: .*answered 404\n1 evaluations that list names: 1 manifests read, 1 would gain names, 0 unread\n$/);
    assert.equal((await run("--gateway", "https://example.org/")).code, 1);
    assert.equal((await run("--resolver", "https://example.org/")).code, 1);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
