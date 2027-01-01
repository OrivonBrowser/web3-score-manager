# web3-score-manager

A command-line tool for running a Web3 Score provider. You keep one JSON file per evaluation,
check them against the standard (`orivon-web3-score/1`), and compile them into a static site you
can upload to any static host or to IPFS. Orivon reads the result as a Web3 Score provider.

## Install and run

Requires Node 22.18 or newer. The tool is TypeScript that Node runs directly, so there is no build
step, and it runs from a checkout (Node does not strip types inside `node_modules`).

```
npm install
node src/cli.ts --help
```

`npm link` puts a `web3-score` command on your path that points at the checkout.

## Quickstart

```
web3-score init --name "My provider"            # provider/provider.json and provider/scores/
web3-score new website my-app --id sha256:<hash> # a template to fill in
web3-score check                                 # validate everything
web3-score build                                 # write dist/
web3-score serve                                 # build and serve on http://127.0.0.1:7860
```

Then open Orivon, go to Settings > Web3, and paste `http://127.0.0.1:7860/score` as the Web3 Score
provider.

Every command takes `--dir <path>` (default `./provider`) and `--help`.

| Command | What it does |
|---|---|
| `init --name "<name>" [--bucket-hex-chars 2] [--about <url>]` | Creates `provider.json` and `scores/`. Refuses to overwrite |
| `new <subject> <slug> [--id <identifier>]...` | Writes a template evaluation, for a `website`, `operation`, `connection` or `integration`. Without `--id` it holds a placeholder that fails `check` until you edit it |
| `new marks` | Writes a template `marks.json` that restyles no grade and adds one mark. Refuses to overwrite |
| `add <file.json> [--slug s] [--force]` | Validates a file and copies it to `scores/<subject>/<slug>.json` |
| `remove <slug-or-identifier>` | Deletes the evaluation with that slug, or the one listing that identifier |
| `list` | One line per evaluation: subject, slug, level, name, identifiers |
| `check` | Validates the provider and every evaluation. Exit code 1 and the error list on failure |
| `ids <static-dir> [--integrations]` | Prints the Orivon bundle hash of a built app, or with `--integrations` the identifier of each integration the app declares (see below) |
| `moved [--resolver https://{name}.limo/] [--dnslink-resolver <url>]` | Asks what each watched name serves now and lists every name whose build no evaluation judges. Exit code 1 when one moved, or when no name could be resolved |
| `declared-names [--gateway https://ipfs.io/ipfs/{cid}/] [--resolver https://{name}.limo/] [--dnslink-resolver <url>]` | For each website evaluation that lists names, reads `.well-known/orivon.json` of its newest judged IPFS build (an older one when the gateway cannot serve that, saying which; Swarm roots are not asked for) and lists the names it declares that the evaluation does not list: each one the watch would add (it resolves to that build), skip (it serves another build, or does not resolve) or hold for the owner (it reads as a word Orivon draws itself). Writes nothing |
| `name-calls <orivon.json> [--integration id] [--write] [--rpc url]...` | Reads a name-resolution integration's declared contracts against their verified source and the chain, prints a verdict and hash for each, and with `--write` lists each confirmed hash in `nameCalls` (see Confirming a name system's contracts). Exit code 1 unless every entry is confirmed |
| `contract-facts <caip10:eip155:chain:0xaddress> [--out dir] [--rpc url]...` | Reads what runs at a contract at one block from nodes that must agree, proves its verified source against the chain's code, and writes `facts.json` and the source files into `--out` (see Reading a contract). Exit code 1 unless the source is verified |
| `build [--out dist]` | Validates, then writes the static site |
| `serve [--port 7860] [--host 127.0.0.1]` | Builds into a temporary directory and serves it, GET and HEAD only |

`build` replaces `--out` only when it is empty or holds a previous build (`score/provider.json`).
It refuses any other directory.

## Source layout

```
provider/
  provider.json
  scores/
    website/<slug>.json
    operation/<slug>.json
    connection/<slug>.json
    integration/<slug>.json
  marks.json                (optional)
```

`provider.json` is the standard's descriptor: `standard`, `name`, `bucketHexChars` (1 or 2) and an
optional `about` address.

An evaluation file is the standard's evaluation object with two differences: `id` is replaced by
`ids`, a list of 1 to 8 identifiers (one evaluation can cover both a bundle hash and a CID of the
same build), and `subject` is added and must equal the directory the file is in. The slug is the
file name, matching `^[a-z0-9][a-z0-9-]{0,63}$`.

An operation file may also hold `codeHash`, `0x` and 64 lowercase hex characters: the keccak-256 of the runtime code that was
judged. It lives in the source file only, so that a later run can tell the code changed. `build` leaves it out, so it is never
published, and any other subject refuses it.

```json
{
  "subject": "website",
  "ids": ["sha256:26054c511f3394b66c6a022a48d82e559d637ac4b111657482ec6b7a7447fbcf"],
  "name": "ASGARDEX",
  "version": "1.45.3",
  "evaluated": "2026-10-03",
  "trustlessity": { "level": 3, "privacy": false },
  "summary": "Open source, and runs only its own bundled code.",
  "operations": [{ "name": "Send", "trustlessity": { "level": 3 }, "note": "Signed locally." }],
  "connections": [{ "name": "Data APIs", "trustlessity": { "level": 1 }, "note": "Answers are not checked." }],
  "evidence": ["https://github.com/asgardex/asgardex-desktop"]
}
```

A website or integration evaluation may add `warnings` (1 to 8 entries, each a `kind` and an optional `note`),
a `security` level (1 to 4, with an optional `note`) and a `mark`, the id of one of the marks in `marks.json`.
Another subject refuses all three. An integration evaluation is on the website scale and lists no names, operations or
connections: it is judged as a whole.

An operation evaluation may add `functions`, 1 to 64 entries that explain the calls of the contract it judges from its
verified ABI, so that the wallet can show what a call does before it is signed. Another subject refuses the field.
`evidence` and `summary` say where the ABI comes from. Each entry is an object with these keys, and no other:

| Key | Required | Rule |
|---|---|---|
| `selector` | yes | `0x` and 8 lowercase hex characters, equal to the first 4 bytes of the keccak-256 of `signature`; no two entries of one evaluation share one |
| `signature` | yes | Canonical, as hashed: a name of 1 to 64 characters (`A-Za-z0-9_$`, not starting with a digit), then `(`, the types and `)`, with no space and no parameter name: `register(string,address,address,bytes32)`. Types are `address`, `bool`, `string`, `bytes`, `uintN` and `intN` (N from 8 to 256 in steps of 8), `bytesN` (N from 1 to 32), arrays `T[]` and `T[k]` (k from 1 to 64), and tuples `(T,...)` of at least one type. At most 16 top-level types, at most 4 levels of nesting (each array dimension and each tuple is one level) and at most 256 characters. The aliases `uint`, `int` and `byte` are refused |
| `params` | yes | One name for each top-level type, 1 to 32 characters of `A-Za-z0-9_` not starting with a digit, all different. Take them from the verified ABI, and write `arg0`, `arg1`... where it names none |
| `does` | yes | What the call does, 1 to 100 characters of plain text on one line. `{name}` stands for the value of a param whose type is `address`, `bool`, `string`, `uintN`, `intN` or `bytesN`, or a `bytes` param that `show` marks `dns-name`; at most 4 placeholders, and no other `{` or `}` |
| `note` | no | 1 to 300 characters of plain text: what a person may want to know before signing |
| `calls` | no | The name of one param, whose type is exactly `bytes[]`: each item of it is a call to this same contract, as in `multicall(bytes[])`. Orivon decodes the items against this contract's other `functions` |
| `show` | no | An object, not empty, that maps param names to `dns-name`: each named param is of type `bytes` and holds a DNS wire-format name, which Orivon shows as a dotted name. `dns-name` is the only form, and any other is refused |
| `movesValue` | yes | `true` when the call can move the sender's coins, tokens or names, directly or through an allowance it spends |
| `grantsPower` | yes | `true` when the call gives an address power over the sender's assets or names, or changes who controls them |

`check` refuses an entry that breaks a rule and names the function and the rule, because Orivon skips an entry it cannot read.
It also refuses a `calls` that names no param or a param that is not `bytes[]`, and a `show` that names no param, a param that
is not `bytes`, or a form other than `dns-name`; a hint Orivon cannot read would make it skip the function, because a
placeholder may depend on it. A `bytes` param is named in `does` only through a `show` hint: no other `bytes` param fills a
placeholder.

```json
{
  "subject": "operation",
  "ids": ["caip10:eip155:1:0x27264c6ae4ec65fd14c0fb55c2dc71eaa8956cb4"],
  "name": "Orivon ID v1 registrar",
  "evaluated": "2026-11-10",
  "trustlessity": { "level": 3 },
  "functions": [
    {
      "selector": "0x787c7cf2",
      "signature": "register(string,address,address,bytes32)",
      "params": ["label", "owner", "resolver", "secret"],
      "does": "Buy {label}.v1.orivonid.eth for good for {owner}, paying its fixed DAI price",
      "note": "Takes 800 DAI for 3 letters, 200 for 4, 10 for more, from the allowance you gave.",
      "movesValue": true,
      "grantsPower": false
    }
  ]
}
```

```json
{
  "subject": "operation",
  "ids": ["evmcode:eip155:1:0xff57f28f656c69868fdeb4be6c6384dcab4ca2063756ff519b823536d862b82b:0xfaa23592aca10a6d8875b18ea86954e8eb6d8d72"],
  "name": "ENS PermissionedResolver (a clone per account)",
  "evaluated": "2026-11-10",
  "trustlessity": { "level": 3 },
  "functions": [
    {
      "selector": "0xac9650d8",
      "signature": "multicall(bytes[])",
      "params": ["calls"],
      "does": "Make several record changes on this resolver at once, each checked against your roles",
      "calls": "calls",
      "movesValue": false,
      "grantsPower": false
    },
    {
      "selector": "0xc7279f88",
      "signature": "setText(bytes,string,string)",
      "params": ["name", "key", "value"],
      "does": "Set the text record {key} to {value} on {name}",
      "show": { "name": "dns-name" },
      "movesValue": false,
      "grantsPower": false
    }
  ]
}
```

An operation evaluation may add `nameCalls`, 1 to 16 hashes of the declarations of a name system's contract that this provider
read against the contract's verified source and found true (an integration's `contracts` list, one entry for each contract; see
the section Confirming a name system's contracts). Each is `sha256:` and 64 lower-case hexadecimal digits, listed once, in the
form Orivon's reader takes; another subject refuses the field. A provider that has not checked a declaration does not list its
hash, and Orivon reads a declaration only when every provider the person uses lists it.

A website evaluation may add `names`, 1 to 16 names that serve the judged build (the 16 a build's manifest can declare: its `domain` and 15 `otherDomains`). It is published
with the entry. Orivon counts the judged level of a page whose content is one of `ids` when it is
shown at one of these names or at its own `ipfs://` address; at any other name it shows the level
it observed instead. A name is one of three forms: a lowercase ASCII host name (an ENS name or a
DNS host, as IDNA A-labels, at least two labels of `a-z`, `0-9` and `-`, none starting or ending
with `-`, a last label that is not all digits and is neither `localhost` nor `orivon`, at most 253 characters: `vitalik.eth`,
`docs.ipfs.tech`), `ipns://<base36 k51... key>`, or `ipns://<DNSLink host>`. A name is listed once
within an evaluation and may be listed by several. An evaluation holds at most 8 ids, so a later
build is judged in a new file that lists the same names, and the watch writes it that way
(`watch/merge.ts`: `<slug>-2.json`, then `-3`). A name that moves to new content loses its
evaluation until the new build is judged. `moved` lists those names: it takes the union of the ids of every evaluation that lists
a name, and asks for the name's root by form. An ENS name goes to the resolver template
(`https://{name}.limo/` by default) and its root is the first entry of the `X-Ipfs-Roots` header.
A DNS host or `ipns://<host>` name is read from its `_dnslink` TXT record through DNS over HTTPS
(`--dnslink-resolver`, or the `DNSLINK_RESOLVER` environment variable; Cloudflare's JSON endpoint
by default), and the record must be `dnslink=/ipfs/<cid>`. An `ipns://` key and a `/ipns/` record
are listed as unresolved. A `--resolver` other than the default is asked for every form. A name
that points at Swarm sends no root, so it is listed as unresolved and never opens the issue. The
repository's Watched names workflow runs it every day and keeps one issue open while any name has
moved. GitHub stops a scheduled workflow in a repository with no activity for 60 days.

A judged build can say which other names serve it: its `.well-known/orivon.json` names its home in `domain` and, in
`otherDomains`, at most 15 more ENS names or DNS hosts in URL host spelling. That is the site's own claim, so a name is listed
only after it is resolved as above and serves the judged build: the watch does this when it judges a build (watch/README.md),
and `declared-names` shows what it would add to each evaluation now. An ENS name is listed as it is and a DNS host as
`ipns://<host>`. A name that reads as a word Orivon draws itself (`src/reserved-words.ts`, the rule a mark's label is held to) is
never added by the watch alone: its judgement waits for the owner.

Unknown fields are errors in source files, which catches typos. The built site contains only the
standard's fields, and `names` is one of them. Identifiers are canonicalised: `sha256:` is
lowercased, a `cid:` becomes a base32 CIDv1 (a CIDv0 is converted), and an identifier listed by
two evaluations is an error. An EVM `caip10:` is filed in the one spelling Orivon asks for, `caip10:eip155:<n>:0x<40 lowercase hex>`:
a source file may write the address in any letter case, and `check` and `build` lowercase it, so two spellings of one
address are one identifier. The bucket is the hash of the whole identifier, so only that spelling reaches the bucket Orivon
reads (`caip10:eip155:1:0x27264c6ae4ec65fd14c0fb55c2dc71eaa8956cb4` hashes to `a52f4ff0...`, bucket `a5`). The chain is a decimal
number without leading zeros and the address is `0x` and exactly 40 hex digits; any other EVM form is an error, because Orivon
would never ask for it. An `evmcode:` identifier is written the same way (see below). `arw:`, `btmh:` and `btih:` are checked and never rewritten: they
must already be spelled as the table says; another case, length, padding or a second colon is an
error.

| Subject | Identifier types |
|---|---|
| `website` | `sha256:<64 hex>` (Orivon bundle hash), `cid:<CID>`, `arw:<43 base64url characters>` (Arweave transaction id), `btmh:1220<64 lowercase hex>` (torrent SHA-256 multihash), `btih:<40 lowercase hex>` (torrent SHA-1 info-hash) |
| `operation` | `caip10:eip155:<chain id>:0x<40 hex>` for an EVM contract, written with the address in lowercase (see below); `caip10:<namespace>:<chain>:<account>` for another chain, kept as written; `evmcode:eip155:<chain id>:0x<64 hex>` with an optional `:0x<40 hex>` for a contract Orivon recognises by its code (see below) |
| `connection` | `caip2:<chain>`, `origin:https://host[:port]` |

An `evmcode:` identifier files an evaluation under a contract's code instead of its address, for an app that deploys one copy
for each person, where no provider can list every address. Orivon reads the called contract's code through its light client
and asks for the copy's `evmcode:` identifier only of a provider that has no entry under the contract's `caip10:` address.
The hash is the keccak-256 of the contract's code shape: for code that starts with an EIP-1167 minimal proxy (45 bytes, with
or without bytes appended), those 45 bytes alone, which name the delegate; for any other code, the whole code. The suffix is
the address in the contract's ERC-1967 implementation slot, left out when the slot is zero. `check` and `build` read the
form and not the code: the chain is a decimal number without leading zeros, the hash is `0x` and exactly 64 hex digits, the
implementation is `0x` and exactly 40 hex digits, and only `eip155` is a namespace. Both hex parts are written in lowercase,
and a source file may use any letter case. The vector is the resolver copy of Orivon ID:

```
evmcode:eip155:1:0xff57f28f656c69868fdeb4be6c6384dcab4ca2063756ff519b823536d862b82b:0xfaa23592aca10a6d8875b18ea86954e8eb6d8d72
```

It hashes to `c7727d07...`, bucket `c7`. A copy without the implementation is a different identifier, so an evaluation lists the one
form it means.

## The standard

A provider is an address `P` (for example `https://scores.example/score`). A client fetches two
kinds of JSON file under it:

- `P/provider.json`: name, `bucketHexChars`, optional `about`.
- `P/<subject>/<bucket>.json`: every evaluation whose identifier falls in the bucket. The bucket is
  the first `bucketHexChars` hex characters of the SHA-256 of the whole identifier string, prefix
  included. A missing bucket is a 404, which means "no score".

`build` writes only the bucket files that hold an entry. The authoritative wire format is
[web3-score-provider.md](https://github.com/OrivonBrowser/orivon-mvp/blob/main/docs/architecture/web3-score-provider.md).

## Marks

`marks.json` is optional. It is the standard's `marks` file: up to 16 marks, each with an `id`, a plain-text `label`, a
`tone`, light and dark `ink`, an optional one-path `icon` and `note`, and optionally the one grade (`web2`, `web25` or
`web3`) it restyles. `check` applies the rules Orivon reads the file with, and refuses what Orivon would leave unused: a
label with a control, bidirectional or zero-width character or a mix of Latin, Cyrillic and Greek letters, a word Orivon
draws itself (`web2`, `web25`, `web3`, `web?`, `unprotected`, `warning` and `!`, however it is spelt: with look-alike
letters, with two characters that draw as one such as `VVeb3`, `uueb3` and `\/\/eb3`, or with the `rn` of `Warning` run
together; a mark that restyles a grade may carry that grade's own word, and nothing but that word, so `Web2`, `WEB 2` and
`Wéb2` restyle `web2` and `Web2 plus` does not), a second mark that restyles the same grade, and ink that reads below 4.5:1
on its plate in either theme (the tone at a 13% tint over `#e4e4eb` for `light` and over `#35294b` for `dark`, the darkest
light and the lightest dark surface a mark is drawn on, and again at a 22% tint, which is the plate under the pointer on the
address bar's button). An icon path is bounded by what is written back: at most 1024 characters with one space between values
and one command to each group, so a compact path of 1004 characters can be refused. `check` also refuses a field Orivon would
ignore, so a misspelt `restyles` is caught. An evaluation's `mark` must name a mark the file holds, and a file that names a mark
no evaluation uses is not an error. `build` writes the validated file as `score/marks.json`.

## Confirming a name system's contracts

A `name-resolution` integration may declare `contracts`: for each contract, the functions Orivon may offer a person to claim a
name, set a record, wrap it and so on, each with the part its arguments play (a name, a key, a value, an account, a token) and a
read of what the call changes. Orivon uses a declaration only when every provider the person has chosen lists the hash of that
entry in `nameCalls`, so listing one says: "this provider read the contract and the words of the declaration are true of it".

```
web3-score name-calls <orivon.json> [--integration id] [--dir provider] [--write] [--date YYYY-MM-DD] [--rpc url]... [--sourcify url] [--cache dir]
```

The command reads the `contracts` of the manifest's name-resolution integrations and prints one verdict for each entry as JSON
(stdout), each reason on stderr. It exits 1 unless every entry is confirmed. With `--write`, a confirmed entry's hash goes into
`nameCalls` of the operation evaluation filed under the contract's `caip10` identifier, or into a new evaluation at Level 2 when the
contract has none; a refused entry writes nothing. Neither the hash nor the evaluation is ever written by hand: the hash is
`sha256:` and the SHA-256 of the entry's canonical JSON, read as Orivon's loader reads it (`src/canonical-json.ts` is Orivon's own
file, and `test/name-calls.test.ts` holds the result to Orivon's own hashes).

For each entry the command:

1. reads the entry as Orivon's loader does and refuses one the loader would skip or refuse (`declaration-form`);
2. pins one finalized block that at least two independent nodes name alike and reads the code at the address and the two ERC-1967
   slots from every node, refusing nodes that disagree (`chain-disagrees`, `chain-unread`; a chain with no node configured is
   `chain-unsupported`; `--rpc` replaces the nodes of Ethereum, chain 1);
3. checks the code hash, and for a proxy the implementation slot and the implementation's code hash, and that the proxy has no function
   of its own (`code-hash`, `implementation-slot`, `implementation-code-hash`, `undeclared-proxy`, `beacon-slot`,
   `proxy-has-functions`);
4. fetches the contract's verified source from Sourcify and recompiles it with the compiler it names (solc-bin, each file checked
   against its published SHA-256), and accepts it only for the code it reproduces, byte for byte but for immutables, linked libraries
   and the metadata trailer (`source-unavailable`, `source-unread`, `compile-failed`, `source-not-matching`);
5. checks every declared function against the ABI: the signature exists, is not payable and is not a view, each argument has the type
   its part is read from, the shape takes those parts, and its `now` or `nameOf` read exists, is a view and answers in the declared
   kind (`function-missing`, `function-payable`, `function-view`, `arg-count`, `arg-type`, `role-twice`, `shape-misfit`, `read-missing`,
   `read-unneeded`, `read-signature`, `read-not-view`, `read-args`, `read-type`, `read-returns`, `read-kind`);
6. checks every declared function against what its code does, read from the compiler's syntax tree and following internal calls,
   modifiers and inheritance (`src/solidity-effects.ts`): it may write only the state its shape names, and store in it what the
   shape says (the signer, an account, the value, the name, or nothing); it may not send coin, call a contract it does not look up, forward
   call data, delegate, create a contract, run assembly that calls or stores, move tokens, or spend an allowance; the `now` read must
   return the path the call writes; every declared argument must be used; a wrap must mint to the signer and an unwrap must burn the
   token and hand the name back to the signer through a function the declaration itself gives (`forbidden-operation`, `unresolved`,
   `calls-out`, `moves-tokens`, `writes-other-state`, `now-unclear`, `now-not-written`, `value-role`, `arg-unused`, `effect-missing`).

Whatever the analysis cannot read it refuses (`unresolved`), never passes. A confirmed entry supports Level 2, the code is available
and does what is declared of those calls: who can change the contract and what it relies on is a separate judgement, and a higher
level is written into the evaluation by hand after it. A declaration never changes the risk Orivon shows, and Level 2 cannot lower
it (only a provider level of 3 or more can), so this level only lets the hash be listed.

The check needs `node_modules` to hold `solc`, and the network (Sourcify, solc-bin, the nodes) unless `--cache` already holds the
compiler. The reader tree the server publishes from (`ORIVON_REPO`) needs `src/standards/canonical-json.ts` beside the files it
already holds, for the comparison `npm test` and publishing make.

## Reading a contract

The deterministic half of judging a contract (provider/README.md, section How Attila judges a contract): what runs at an address, and
whether its source is the code. Nothing in the result is judged, and nothing in it is a service's own word: the kind, the identifier, the
functions and the match are computed from the chain and from a recompile.

```
web3-score contract-facts <caip10:eip155:chain:0xaddress> [--out dir] [--rpc url]... [--sourcify url] [--etherscan url] [--cache dir]
```

The command pins one finalized block that at least two nodes name alike (`--rpc` gives the nodes of the contract's chain, two at least;
Ethereum has defaults), reads the code and the two ERC-1967 slots from every node, and prints `facts.json`, which it also writes into
`--out` (a new temporary folder when left out) beside the source files:

```
{ "id": "caip10:eip155:1:0x...", "chain": 1, "block": 123, "codeHash": "0x...", "kind": "plain|eip1167|erc1967|delegating",
  "identifier": "caip10:...|evmcode:...", "implementation": "0x...", "delegate": "0x...",
  "verified": true,
  "source": { "service": "sourcify|etherscan", "match": "exact|partial", "dir": "<out>/source", "compiler": "0.8.x+commit...", "contractName": "..." },
  "proxySource": { "verified": true, "service": "...", "match": "...", "dir": "<out>/proxy-source", "compiler": "...", "contractName": "..." },
  "functions": [ { "selector": "0x...", "signature": "...", "params": ["..."], "payable": false } ],
  "delegatecall": false }
```

or, when it could not be proven, `{ "id", "chain", "block", "codeHash", "kind", "identifier", "verified": false, "reason": "..." }` with `null` for what was
never read. `implementation` is only there for a proxy; `delegate` only for an ERC-1967 proxy that is a minimal proxy; `proxySource` only for an
ERC-1967 proxy, where it is the proxy's own verification, or the delegate's for a minimal proxy (`{ "verified": false, "reason": "..." }` when it has none);
a function that Orivon's reader would skip whatever words explained it has an `unreadable` entry with the reason.

- **kind.** `plain`, the code of a contract that cannot change, filed under its `caip10` address. `eip1167`, code that starts with the 45 bytes of
  a minimal proxy and a zero implementation slot: it is filed under its `evmcode:` identifier and its source is its delegate's. `erc1967`, an address
  in the implementation slot: `evmcode:`, and the source is the implementation's, checked beside the proxy's own. A minimal proxy whose slot holds
  an address is `erc1967` too: the delegate forwards every call to the slot, whoever may upgrade the code there replaces what runs, so its source is
  the slot's and the delegate's own source is checked beside it (`delegate`, `proxySource`), and the cap of an upgradeable proxy applies. `delegating`,
  a beacon in its slot or a slot that is not an address: filed under its address, with nothing read of its source. The identifiers are computed as the
  browser does, whatever the kind, and tested against its vector (`test/contract-code.test.ts`).
- **source.** Sourcify first. When it holds none, Etherscan's API v2 `getsourcecode`, with a key from `ETHERSCAN_API_KEY` (the environment, never a
  flag); without a key the facts say `etherscan-no-key`. Either way the sources are compiled here with the settings the service gives and compared
  with the chain's code (`src/name-call-source.ts`): equal but for the immutables' values and the metadata at the end of the code. `match` is `exact`
  when the metadata matched too and `partial` when only the code before it did.
- **functions.** Every function of the compiled ABI that is not a `view` or `pure`, as the ABI gives it: the selector, the canonical signature with tuples
  written out, the parameter names (`arg0`... where the ABI names none) and `payable`. `delegatecall` is true when the compiled code holds the
  DELEGATECALL opcode outside push data: a hint for the judge, not a verdict.
- **reasons.** `chain-unsupported`, `rpc-unread` and `rpc-disagree` (the nodes could not be read, or disagree), `source-unread` (a service could not answer):
  no verdict follows, and the contract is read again later. `no-code` says the address is not a contract. `delegating`, `no-source`, `etherscan-no-key`,
  `compile-failed` and `code-mismatch` say what was found, and a contract that carries one is judged at Level 1 with no `functions`.

Each source folder is replaced on every run, with the service's file names kept under it and any root, scheme or `..` taken out.

## Levels

The full meaning of each level is on the
[Web3 scores page](https://docs.orivonstack.com/docs/implementations/web3-score).

| Subject | Levels | Privacy allowed at | Summary |
|---|---|---|---|
| `website` | 1 to 4 | 4 | 1 standard site without DDOC; 2 supports DDOC; 3 open source and runs no external code without the user's willing, aware consent; 4 Level 4 operations and Level 2 connections, relying on no server, except optional parts the user knowingly starts |
| `operation` | 1 to 5 | 4 and 5 | 1 code unavailable or unverifiable; 2 code available and does what it promises; 3 relies only on trustless networks; 4 no untrusted party can act against the user; 5 immutable and completely trustless |
| `connection` | 1 to 3 | 3 | 1 relies on centralized parties; 2 received data can be verified; 3 completely decentralized |
| `integration` | 1 to 4 | 4 | The website scale for one integration (a node, a library, an extension, a wallet or search provider, a built-in): 1 part of what it runs or shows comes from outside what was pinned; 2 everything it runs is pinned, its source is not public; 3 open source, runs only what was pinned, relies on a server or on data nothing checks; 4 open source, trustless operations and checked connections |

Privacy may be left out, meaning false. Operations and connections are listed inside a website
evaluation, and can also be published as their own subjects. An integration's level groups as a website's does:
1 is Web2, 2 and 3 are Web2.5 and 4 is Web3.

## Publishing

`build` writes a folder:

```
dist/
  index.html            human page: every evaluation, relative links only
  score/
    index.html
    provider.json
    website/<bucket>.json
```

Copy `dist/` to any static host. The provider address is the host's address followed by `/score`.

On IPFS:

```
ipfs add -r --cid-version=1 -Q dist
```

Use `ipfs://<cid>/score` as the provider address. An ENS name whose content hash is that CID gives
`name.eth/score`.

## Identifying a build

A website evaluation is attached to a content identity. For an app built for Orivon, `ids` takes
the bundle hash:

```
web3-score ids ../my-app/dist      # prints sha256:<hash> from .well-known/orivon-ddoc.json
```

The IPFS CID of the same files comes from `ipfs add -r -H --cid-version=1 -Q <dir>`. List both in
`ids` to cover a site reached by either route.

An integration is identified by what it is, not by the site that offers it. An installed site pins one bundle for
all its integrations, so the bundle hash alone gives every integration of the site one verdict, and a new verdict at
every update of the site. An integration is filed under the identifier of what it is, and under its own declaration:

| The integration | Its identifier |
|---|---|
| Installed with its site's bundle pinned | `integration:<64 hex>#<declaration id>`: the bundle hash without its `sha256:`, a `#`, and the id its declaration gives it (lower-case letters, digits, `.`, `_` and `-`, at most 64 characters, the first a letter or a digit) |
| A library or an extension: one file pinned by its own hash | `sha256:<64 hex>`: the SHA-256 of that file |
| A component or a standard with a file of its own, installed without its site's bundle pinned | `sha256:<64 hex>`: the SHA-256 of that file |
| Only data (a score provider, a catalogue, a search, a link scheme: no code bundle and no file) | `integration:decl:<64 hex>`: the SHA-256 of its declaration as Orivon's manifest reader returns it (see below), even when its site's bundle was pinned |
| Shipped with Orivon | `integration:builtin:<name>`: `builtin:` and the name of its row, in the characters of a declaration id |

Which one an integration has is the first of these that fits, in this order: a library or an extension is its file; one
with no code (data only, no file of its own) is its declaration, even when its site's bundle was pinned, so that its
identifier does not depend on what else the install held or change at an update of the site; any other integration whose
site's bundle was pinned is that bundle's, so a component that also names its own file is filed by the bundle, as the
other integrations of its site are; one with only a file of its own is that file; one with neither is its declaration.
The hashed declaration is the one Orivon's manifest reader returns for the type: only the keys the type defines, the
values as read, and no `icon`. Its canonical JSON has the keys of every object in UTF-16 code-unit order and no white
space. For `{"type":"web3-score","id":"scores","name":"Scores","address":"https://scores.example/score"}` the text is
`{"address":"https://scores.example/score","id":"scores","name":"Scores","type":"web3-score"}` and the identifier is
`integration:decl:178575d7ba578c7387236d75704f77c23155252ec0ef19afe20b80db576d3665`. A reformatted declaration keeps its
identifier, and an edited one has another. The row of a built-in standard is `builtin:std-` and its code in lower case:
`integration:builtin:std-eth_0_1` for `ETH_0_1`.

```
web3-score ids ../my-app/dist --integrations   # one identifier per line, one for each integration in .well-known/orivon.json
```

The tool reads the bundle hash in `.well-known/orivon-ddoc.json` and the declarations in `.well-known/orivon.json`, and
prints the identifier of the first row that fits, taking the whole site to be installed: the bundle is pinned when
some declaration brings a file (a page's entry, a component's or a standard's module, a network node's runner, a
panel) and not every declaration is a library; an extension is installed apart and pins nothing. It refuses the shape
Orivon's manifest reader skips, because such a declaration has no identifier: a type it does not know, a member the type
does not define, a `hosting` that is not the string `page`, `component` or `data`, a name past 60 characters, an id that is not lower-case letters, digits and hyphens (at most
40, the first a letter) or is repeated, a link scheme whose id starts with `links-`, and more than 16 declarations. It does not check the values (a hash, an address, a url, code): Orivon rejects the manifest
for those, and the tool prints an identifier regardless.

## What a provider learns

A lookup never names the site: it reveals the bucket, one of 16 (`bucketHexChars` 1) or 256 (2),
which every site hashing there shares. The server also sees what any server sees of a request:
the address and the time.

Wider buckets are not allowed, and Orivon refuses a provider that declares one. The sites a client
asks about can be listed in advance (every `.eth` name's content hash is public), so with 4,096
buckets or more most buckets hold at most one known site, and the request would name it. Even at
256, a provider that scores only a few sites can guess which one a bucket means. At about 1 KB per
evaluation, 256 bucket files of 1 MiB hold about 250,000 evaluations.

Orivon reads at most 1 MiB of a bucket file and takes a longer one as no answer for every identifier in it. `check`,
`build` and `serve` therefore refuse to write a bucket over 1 MiB (1048576 bytes) and name the file, and print a warning for
one over 512 KiB. An operation evaluation with `functions` adds about 400 bytes a function, and a listed identifier puts the whole
entry in its bucket, so list few identifiers on an evaluation that explains many functions.

## Orivon Attila

`provider/` in this repository is Orivon Attila, the provider Orivon runs: one evaluation for each
app from `orivon-ports` that is published on IPFS, one verdict for each integration Orivon ships, and one for each library
fixture Orivon's tests serve. Its address is
`ipns://k51qzi5uqu5dli7gc98gxy6jlbarijipfrw1x8z2wfyre3rvhssxvzeummkaff/score`. After a change,
Orivon's IPFS node pins the new build and moves that name to it, so the address stays the same.
How Attila judges a website or an integration, and the worked examples to follow, are in
[provider/README.md](provider/README.md): read it before adding or changing an evaluation.
The commands above read `provider/` by default. To run a provider of your own, pass `--dir` with
another directory.

A job on a server keeps Attila current as the watched sites change; see [watch/README.md](watch/README.md).

## Example provider

`examples/orivon-test-provider` holds two evaluations (ASGARDEX and The Lounge). `npm start`
serves it on port 7860, and `web3-score check --dir examples/orivon-test-provider` validates it.

After rebuilding a port, refresh its identifiers: run `web3-score ids <static-dir>` for the new
bundle hash and the `ipfs add` command above for the new CID, then replace the old values in the
evaluation's `ids`.

An Orivon site whose `.eth` name points at a Swarm feed is the same build under a third identifier:
the Swarm reference of that version, as a CIDv1 of codec swarm-manifest (`cid:bah5…`), which Orivon
asks about when it loads the site from Swarm. Orivon's feed job uploads each new version and prints
the identifier ready to paste (`swarm-feeds.mjs list` in orivon-mvp, column Score id); add it after the build's IPFS CID, and only to
an evaluation that already judges that IPFS CID.

## Development

```
npm run typecheck
npm test
```

Attila reads an evaluation's text and a marks file by Orivon's own rules, and hashes a declaration as Orivon does. These files are copies of Orivon's
`src/trust/`, `src/protocols/resolution/` and `src/standards/` files, equal to the originals but for their import lines:

| Here | In Orivon |
|---|---|
| `src/mark-values.ts` | `src/trust/mark-values.ts` |
| `src/reserved-words.ts` | `src/trust/reserved-words.ts` |
| `src/confusables.ts` | `src/protocols/resolution/confusables.ts` |
| `src/confusables.json` | `src/protocols/resolution/confusables.json` |
| `src/confusables.LICENSE.txt` | `src/protocols/resolution/confusables.LICENSE.txt` |
| `src/canonical-json.ts` | `src/standards/canonical-json.ts` |

A rule is changed in Orivon and copied here, never changed here. To copy again, copy each file over, then set its import
lines for Node: `../protocols/resolution/confusables.js` becomes `./confusables.ts` in `reserved-words.ts`, and `confusables.ts` imports
`./confusables.json` `with { type: 'json' }`. Copy Orivon's `src/trust/tests/mark-reader-cases.json` over
`test/fixtures/orivon-reader.json` as well: it holds the cases with the answers Orivon's functions give, and under `copies` the
SHA-256 of each copied file read without its import lines (the fixture holds the mark and label readers; `canonical-json.ts` has no import lines and `test/name-calls.test.ts` pins its digest). `npm test` holds the copies to those hashes on every run, and
Orivon's tests hold its own files to them, so a change on either side fails a test until the other side changes with it.

With `ORIVON_REPO` set to the root of an Orivon checkout, `npm test` also compares each copy with the original and checks that
every built-in row Orivon declares has a verdict here:

```
ORIVON_REPO=../orivon-mvp npm test
```

Run it before republishing by hand: `ORIVON_REPO=<Orivon checkout> npm test`. Line ends are read as LF, so a Windows checkout compares equal.

Two comments inside the copies name things of Orivon's repository, not this one: `reserved-words.ts` points to `src/trust/README.md` (its Design notes) and `confusables.ts` to `scripts/gen-confusables.mjs`.

Publishing Attila (`watch/publish.ts`) makes the same comparison first and refuses to run without `ORIVON_REPO`.

## License

AGPL-3.0-only. See `LICENSE`.
