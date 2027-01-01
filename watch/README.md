# The Attila watch

A job that keeps Orivon Attila (`provider/`) in step with what it judges. Every three hours it asks each followed name what
it serves now. When that is a version no evaluation judges, the watch opens it in a sandboxed browser, has a model read its
files by the rules in [provider/README.md](../provider/README.md), and either commits the judgement or holds it for the
owner. Then it publishes Attila again and sends the owner a Telegram message. It judges three types: websites, the
integrations a site offers or Orivon ships, and smart contracts.

The owner steers it from a web panel (see The panel below): what is being verified, what waits, every score, and a box that
takes a link. The judging runs on the owner's Claude subscriptions, as many as are signed in (see Claude accounts).

It runs on a Linux server under a systemd timer, and at once when the panel leaves a request. `deploy/` holds the
installer, the units and the sign-in command (see Install).

| File | What it does |
|---|---|
| `run.ts`, `engine.ts` | One run: the lock, the requests, what every name serves, the queue, publishing |
| `site-run.ts`, `integration-judge.ts`, `contract-run.ts` | One judgement of each type |
| `target.ts`, `list.ts` | What a pasted link stands for; what the owner added and paused; the requests of the panel |
| `accounts.ts`, `pool.ts`, `login.ts` | The Claude accounts, which one judges next, and signing one in |
| `review.ts` | The judgements that wait for the owner: read, approved, discarded |
| `view.ts`, `view-build.ts`, `events.ts` | What the panel shows |
| `panel/` | The panel's server and page |

## What one run does

1. Syncs a dedicated clone of this repository to `origin/main`.
2. Takes the requests the panel left, and takes them again between two jobs.
3. When the last full check is old enough (`SWEEP_EVERY_MIN`), asks every followed name what it serves. A run the panel
   started before that works on its requests alone. What has no score yet is the work, and what the owner asked for comes
   first, without counting against `MAX_SITES_PER_RUN`. Names of one evaluation that moved to the same build are one job. A
   name that serves a build another evaluation judges is listed there, with no model asked.
4. For each job, up to `MAX_SITES_PER_RUN`, skipping builds the state file says to skip:
   1. Asks the IPFS node for the build's size and type, and refuses a build over `SITE_MAX_BYTES`.
   2. Fetches the new build, and the build the evaluation judged before, as the judge user. A name
      whose root is one file, not a folder, is saved as `index.html`, the page a gateway shows.
   3. Computes facts in plain Node: the files added, removed and changed, the origins the files
      name, and the `<script>`, `<link>` and `<iframe>` tags that leave the origin (`facts.ts`).
   4. Opens the build in headless Chromium for 20 seconds with no network at all. Every request is
      answered from the build's own files or refused and recorded (`probe.ts`).
   5. Runs Claude Code on the inputs with a fixed prompt and a JSON schema (`judge/`).
   6. Validates the answer and merges it into the old evaluation (`verdict.ts`, `merge.ts`).
   7. Reads the build's `.well-known/orivon.json` when it has one and takes the names it declares: its `domain` and the
      `otherDomains`, at most 15 (`manifest.ts`, `declared-names.ts`). Each declared name the evaluation does not list is
      resolved with the same resolver as step 2, and goes into `names` only when it serves this build; one that serves another
      build, does not resolve, or is past the limit of 16 names is skipped. An ENS name is listed as it is and a DNS host as
      `ipns://<host>`. The message says which names were added and which skipped, and why.
   8. Runs `check` and decides (`merge.ts`). A name added that reads as a word Orivon draws itself (the rule a mark's label is
      held to, `src/reserved-words.ts`) holds the judgement for the owner, like the signs below.
   9. Commits to `main`, or commits to a branch for the owner to review.
5. Judges integrations and contracts (see those sections below).
6. Checks the copies of Orivon's mark and label readers and of its canonical JSON against `ORIVON_REPO`, builds Attila, adds it to IPFS and moves its IPNS name, once for the whole run.
7. Sends one Telegram message per judged site or contract, and one per failure (the first time a build
   or contract fails, and again when the watch gives up on it).

A judgement that passes goes to `main` with one commit per site. A judgement that rises in level,
gains the privacy mark, comes with a suspected injection, adds a declared name that reads as a reserved word, or sits at Level 3 or 4 while the build
loads third-party scripts or frames by itself is held: it goes to a branch named
`attila-watch/<name>-<build>`, the watch opens a pull request for it when it holds a GitHub token,
and the message links it. A build that does not
render is not judged; it is retried on later runs.

A site judged for the first time has no level to rise from, so only the other signs hold it. It has no earlier evidence
either, so the watch asks GitHub about the code repositories the site's files name (`repositories.ts`) and gives the judge
the answers.

When no Claude account can be used, the run stops, the build keeps all its tries, and one message a day says why for each
account. What still waits is judged on the first run after one works again. Only a failure that belongs to the build (it would not fetch, render or validate)
uses one of its `MAX_ATTEMPTS`.

## Contracts

`watch/contracts.json` lists the contracts the watch keeps judged, as the clone of `main` holds it:

```json
[{ "id": "caip10:eip155:1:0x6b175474e89094c44da98b954eedeac495271d0f", "slug": "dai", "own": true }]
```

`id` is `caip10:eip155:<chain id>:0x<40 lowercase hex>`, `slug` names the evaluation file
(`provider/scores/operation/<slug>.json`), and `own` marks a contract of Orivon's publisher, whose
summary then ends "Judged here by its publisher". It ships as `[]`, and only the owner adds an entry:
nothing the watch reads from the chain or from a source service can put a contract on the list. A list
with any problem is refused whole: no contract is judged, the owner gets one message a day, and the sites
are judged as usual.

For each listed contract, how the watch reads and judges it is `provider/README.md`, section How Attila
judges a contract. The run:

1. Reads the contract's facts (`web3-score contract-facts` does the same): what runs at the address at one
   block, the identifier it is filed under, and whether its source, recompiled here, is the code on chain.
2. Leaves a contract it could not read (`chain-unsupported`, `rpc-unread`, `rpc-disagree`, `source-unread`)
   for the next run, with no verdict, one log line and no message. An address with no code is a log line.
3. Skips a contract whose identifier, code hash and verification are what its last verdict was made for. A
   proxy's upgrade, other changed code, or a source that was missing and now verifies is judged again.
4. Files a contract whose source is not verified, or whose code runs an address it reads at run time, at
   Level 1 with no function and no judge run. Otherwise a job folder holds `rules.md` (the README), `facts.json`,
   `source/` and, for a proxy whose own source verified, `proxy-source/`; the judge reads that alone, with the
   same sandbox and limits as for a site, and answers in `judge/contract-schema.json`.
   An answer that fails validation gets one repair round: the same job again, with `issues.md` (the validator's
   problems) and `previous-answer.json` beside it, and the answer to `judge/contract-repair.md`; a second failure
   fails the contract's try as before. The cost and turns of both runs are counted, and the message says
   "repaired once".
5. For a verdict that names `proofs` (a power that nobody holds, for any kind of contract), makes the reads each one
   lists on the contract itself, on two nodes at the block of the facts, at every run. A proof holds when every read
   gives what the judge said (an exact result, or a result whose masked bits are the ones it gave). Each proof is
   its own: the verdict's `levelIfHeld` is the level when one fails (or the nodes disagree), and the summary says which
   powers are held by nobody and at which block. An `upgrade` proof that holds judges an ERC-1967 proxy as its code and
   files it under its address; when it does not, the proxy is capped at 2 and filed under its code. A different
   answer than the last run's judges the contract again; a node that cannot be asked leaves the filing as it is.
   Before the judge runs, the watch reads each of the contract's views that takes no argument, or one `uint256`
   (called with `0`), at the block of the facts, at most 32, and puts the results in `facts.json` as `stateAtBlock`:
   chain data the watch read, not source. `views` lists every view of the contract's ABI, whatever its kind.
6. Walks what the verdict says the contract relies on (`reliesOn`, addresses from the facts): each goes through
   these same steps, two steps down at most and at most eight contracts under one listed contract, a cycle
   skipped, each contract filed once whoever relies on it, under a file name made from its name and the first
   digits of its address. The listed contract takes the lowest level of its own and theirs, and its summary names
   the one that set it. One that could not be read leaves the listed contract unfiled this run (the judge is not
   asked for it again until all of what it relies on can be read); one with no code caps nothing.
7. Validates the answer against the facts, merges it into the evaluation (the caps of the README are the
   watch's, whatever the judge said: a suspected injection leaves Level 1 with no `functions`) and puts it
   to the gate.

The gate (`contract-gate.ts`): the first verdict on a contract is never landed by the watch. It goes to a
branch `attila-watch/<slug>-<code hash>` and a pull request, and the message says the owner must look. A
later verdict lands on `main` like a site's only when no call reads at a lower risk than it did (a call
newly explained, a flag that goes, a level that rises past 2 or 3); otherwise it is a pull request that
names each call with its risk before and after. A contract that was filed and is judged again keeps its
file, with the old content as the verdict to compare with.

## Claude accounts

`ACCOUNTS_DIR` holds one file for each signed-in Claude subscription. Before a judgement the watch takes the account with the
most room left in its fullest usage window. When an account reaches a limit, is refused or does not answer, the same job goes
to the next, so the watch stops only when none can be used. What an account has left comes from Claude Code itself: a one-word
request with the judge's model, made when an account has not been asked for about two and a half hours and after every
failure. An account at a limit is not asked again before the limit ends; a refused one is tried every six hours, and the
owner gets one message.

To connect one, in a terminal on the server:

```
attila-login [account]
```

It runs `claude setup-token`, reads the token off the terminal, checks it with one request and stores it. The token lasts a year
and can only ask the model. The browser decides whose token it is, so the account is told from Claude's answer: signing the
same one in twice replaces it, and the command says when the browser was signed in to another account than the one asked for.
`/etc/attila-watch/known-accounts.json`, when it exists, maps the SHA-256 of an organization's id to the account's name.
`attila-login --list` shows what each account can do now, and `attila-login --remove <account>` forgets one.

## The panel

`panel/server.ts` is a service of its own, as a user of its own. It reads what the watch writes to `VIEW_DIR` and leaves one file in
`REQUESTS_DIR` for each button pressed. A path unit starts the watch when a request is there. The watch checks every
request again before it acts on it (`list.ts`), so the panel's user can ask for no more than the buttons do. It has one password, in
`/etc/attila-panel/password`, and holds no other secret.

What the owner can ask: to score what a link stands for (`target.ts`), to verify something now, to stop or start scoring it by
itself, to remove it with or without its published score, to approve or discard a judgement that waits, and to check every
name now. `STATE_DIR/list.json` holds what was added and paused. A name whose score stays published but that is paused is still
listed by the repository's Watched names workflow when it serves something new.

Put a web server with TLS in front of it. For Caddy:

```
attila.example.com {
	tls {
		on_demand
	}
	encode gzip
	request_body {
		max_size 32KB
	}
	header -Server
	reverse_proxy 127.0.0.1:8095
}
```

Settings that differ from the defaults go in `/etc/attila-panel/panel.env`: `PANEL_ORIGIN` (the address people open), `PANEL_PORT`, and
`PANEL_LOGIN_COMMAND`, the command the panel shows beside an account that must be signed in again, with `{account}` in it.
## Integrations

An integration is judged on its own, by `provider/README.md`, section How Attila judges an integration, and filed under the
identifier Orivon looks it up by.

- **One a site offers** (`integration-input.ts`): its `.well-known/orivon.json`, read as the names are, gives each
  declaration and its identifier. A declaration Orivon's reader would skip is left out. An identifier that names a bundle
  is given only when every file of the build's published hash tree is there and gives that hash, and one that names a file
  only when the build holds that file: the numbers a site writes are claims, and a verdict must not land on code the judge
  did not read.
- **A built-in one**: the source of Orivon's newest release, downloaded once for each tag into `ORIVON_SOURCE_DIR` and
  trimmed to its text. The judge finds the row's code in it, and the summary ends "Judged here by its publisher."

The job folder holds `rules.md`, `facts.md` (plain code: the files and codes the declaration names and the web addresses
the files name), `declaration.json` and `site/` or `orivon/`, and `previous-evaluation.json` when there is one
(`integration-judge.ts`, `judge/integration-*`). The prompt holds the identifier, the type or row, and the date.

A verdict is held for the owner when the level rises, the privacy mark is gained, an injection is suspected, any warning
is given or the current one's warning goes, or the name reads as a reserved word. Otherwise it may be applied, a first
judgement included. An answer holding a secret, one that does not pass `check`, or a row the release does not hold fails
the job.

## Security model

The site is written by a stranger, so everything from it is treated as hostile data. The layers
are independent; each one holds if the others fail.

- **A separate unprivileged user.** The browser and the model run as the judge user, which has no
  access to the orchestrator's secrets (the GitHub and Telegram tokens in `/etc/attila-watch/secrets.env`, the Claude
  tokens in `/etc/attila-watch/accounts`), state or clone.
- **The srt sandbox.** Both run under `srt` (sandbox-runtime). The probe has no network at all.
  The judge reaches `api.anthropic.com` only, through a proxy that holds the OAuth token: the
  process sees a masked placeholder and never the real token. Both can write only to their job
  folder (`output`, `home`, `tmp`), and `/home`, `/root`, `/var/lib`, `/etc/ssh` and the other
  secret locations cannot be read. User namespaces are off, so Chromium runs with `--no-sandbox`
  inside the outer sandbox. srt runs without its seccomp socket filter (`allowAllUnixSockets`),
  because Ubuntu's AppArmor policy for bubblewrap forbids the nested namespace that filter needs;
  the sandbox has a network namespace of its own, so abstract sockets are out of reach, and `/run`
  and `/var/run`, where the host's socket files live, cannot be read.
- **Claude Code on a short leash.** `--restricted` with only `Read`, `Grep` and `Glob`, no MCP, no
  hooks, no slash commands, reads limited to the working directory, a turn cap and a timeout. The
  answer is structured output checked against `judge/schema.json`.
- **Only validated values in the prompt.** The prompt holds the watched name, the CID and the date,
  each checked first. Site text reaches the judge as files it reads, never as prompt text.
- **A deterministic merge.** The watch, not the model, writes the evaluation: it keeps `ids` (at
  most eight, the new build last; a build at an evaluation that holds eight goes in a new file,
  `<slug>-2.json`, that lists the same names), `names` (at most 16, with the declared names the build is
  confirmed at) and `subject`, takes the judged fields, and
  refuses a scale violation (privacy only at website Level 4, operation 4 and 5, connection 3,
  evidence that is not an absolute http, https, ipfs or ipns address). `web3-score check` must pass
  on the result.
- **A panel that can only ask.** It runs as a user that can read no secret of the watch and write nothing but request
  files, behind a password, and refuses a request that another site's page sent.
- **A secret scan.** The raw output is searched for the Claude tokens, the Telegram token and the
  shapes of API keys, bot tokens, private keys and the sandbox's masked-token placeholder. A hit
  discards the answer and is reported without the match.
- **A human gate.** A level rise, the privacy mark gained, a suspected injection, a declared name that
  reads as a reserved word or third-party code under a Level 3 or 4 judgement is held for the owner. Only a judgement that keeps or lowers the
  level, with none of those signs, reaches `main` by itself.
- **Read with care.** `probe.json` is written by code that ran next to the site, so the watch reads
  it as a regular file only (a symlink is refused), caps its size and checks the few fields it
  acts on. The build's `.well-known/orivon.json` is read the same way (a symlink as the file or as
  `.well-known` is refused, at most 1 MiB, parsed as JSON), only `domain` and `otherDomains` are looked at, a list of
  more than 15 is left unread, and each entry must pass the rule of `names` before it is resolved. A name is listed
  because it resolves to the judged build, never because the manifest says so.

## Configuration

All settings are environment variables, read in `config.ts`.

| Variable | Default | Meaning |
|---|---|---|
| `REPO_DIR` | `/var/lib/attila-watch/repo` | The dedicated clone |
| `STATE_DIR` | `/var/lib/attila-watch` | `state.json`, `builds/`, the build output, the run lock |
| `JOBS_DIR` | `/var/attila-jobs` | One folder per judged site; the five newest are kept |
| `APP_DIR` | the directory that holds `watch/` | Where `watch/probe.ts` and `watch/judge/` are read from |
| `JUDGE_USER`, `JUDGE_GROUP` | `attila-judge`, the user's name | The unprivileged account, and the group of the job folders |
| `SRT_BIN`, `CLAUDE_BIN` | `watch/node_modules/.bin/srt`, `.../claude` | The sandbox and Claude Code |
| `NODE_BIN` | the running Node | Runs the probe and `check` |
| `IPFS_BIN` | `/usr/local/bin/ipfs` | The IPFS command line |
| `PLAYWRIGHT_BROWSERS_PATH` | `/opt/attila-watch/browsers` | Where the Chromium build is installed |
| `IPFS_API`, `IPFS_API_MULTIADDR` | `http://127.0.0.1:5001`, derived | The IPFS node's API |
| `GITHUB_REPO` | `OrivonBrowser/web3-score-manager` | Used for commit and pull request links |
| `GITHUB_TOKEN` | unset | Pushes over HTTPS and opens pull requests for held judgements; git reads it through a credential helper, never from an argument |
| `GIT_REMOTE` | `https://github.com/<GITHUB_REPO>.git` with a token, `git@github.com:<GITHUB_REPO>.git` without | Where the clone pushes |
| `DEPLOY_KEY` | unset | An SSH key for git instead of a token, used with `IdentitiesOnly` |
| `GIT_AUTHOR_NAME`, `GIT_AUTHOR_EMAIL` | `Attila watch`, `attila-watch@orivonstack.com` | Commit identity |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` | unset | Without them messages are only logged as unsent |
| `ACCOUNTS_DIR` | `/etc/attila-watch/accounts` | One JSON file for each Claude account; its token is passed to the judge's sandbox, where it is masked |
| `CLAUDE_CODE_OAUTH_TOKEN` | unset | The single token used when `ACCOUNTS_DIR` holds no account |
| `ACCOUNT_CHECK_TIMEOUT_S` | `90` | Limit on the one-word request that says what an account has left |
| `REQUESTS_DIR`, `VIEW_DIR` | `/var/lib/attila-panel/requests`, `.../view` | Where the panel leaves requests, and where it reads what it shows |
| `SWEEP_EVERY_MIN` | `150` | A run asks every name only when the last full check is at least this old |
| `SWEEP_HOURS`, `SWEEP_MINUTE` | `3`, `25` | The timer's schedule, for the panel to say when the next full check is |
| `RUN_BUDGET_MIN` | `130` | A run starts no new job after this long |
| `CRASH_PAUSE_S` | `60` | How long a crashed run waits before it ends when a request would start it again at once |
| `ORIVON_SOURCE_DIR`, `ORIVON_SOURCE_REPO` | `<STATE_DIR>/orivon-source`, `OrivonBrowser/orivon-mvp` | Where the source of Orivon's newest release is kept, for judging the integrations it ships |
| `PROVIDER_ADDRESS` | `attila.orivonstack.eth/score` | The address the panel shows |
| `ETHERSCAN_API_KEY` | unset | Etherscan's API key (v2), for the source of a contract Sourcify holds none of; without it a contract's source comes from Sourcify alone, and one it lacks is unverified (`etherscan-no-key`). Masked in every log line and message |
| `RESOLVER` | `https://{name}.limo/` | How an ENS name's build is read; any other value is asked for every form of name |
| `DNSLINK_RESOLVER` | `https://cloudflare-dns.com/dns-query` | The DNS-over-HTTPS endpoint that reads the DNSLink record of a DNS host or `ipns://<host>` name |
| `MODEL` | `claude-sonnet-5-5` | The judge's model |
| `MAX_TURNS`, `JUDGE_TIMEOUT_S` | `80`, `1500` | Limits on one judgement |
| `FETCH_TIMEOUT_S`, `PREVIOUS_FETCH_TIMEOUT_S`, `STAT_TIMEOUT_S`, `PROBE_TIMEOUT_S` | `900`, `180`, `120`, `120` | Limits on the other steps |
| `SITE_MAX_BYTES` | `1073741824` | Largest build accepted (1 GiB) |
| `MAX_SITES_PER_RUN` | `4` | Sites judged per run, and, counted apart, contracts a model reads per run (a contract with nothing to read is not counted) |
| `MAX_ATTEMPTS` | `3` | Tries before a failing build is left alone |
| `KEEP_JOBS` | `5` | Job folders kept |
| `ORIVON_SOURCE_DIR`, `ORIVON_SOURCE_REPO` | `<STATE_DIR>/orivon-source`, `OrivonBrowser/orivon-mvp` | Where the newest release's source is kept (the two newest), and the repository it comes from |
| `ORIVON_REPO` | unset | The root of an Orivon checkout, kept current. Publishing compares the files Attila copies from Orivon's `src/trust/`, `src/protocols/resolution/` and `src/standards/` with it and refuses to run without it or when one differs (see the README's Development section) |
| `PUBLISH_DIR` | `/home/ubuntu/orivon-apps/web3-score-attila` | Where the built Attila is mirrored before `ipfs add` |
| `CID_FILE` | `<PUBLISH_DIR>.cid` | The CID of the last publication; the previous one is kept as `.bak-<date>` |
| `IPNS_KEY` | `web3-score` | The key that is moved to the new CID |
| `SUMMARY_FILE` | `/home/ubuntu/orivon-apps/SUMMARY.md` | The notes file: the CID is replaced in the Attila section and a log line is added |
| `ATTILA_WATCH_DRY_RUN` | unset | `1`: judge and send messages, but push nothing and publish nothing |
| `ATTILA_WATCH_ONLY` | unset | Comma-separated names, contract slugs or contract ids; watch only these |

The job folder of a site (`JOBS_DIR`) must be writable by the orchestrator and by the judge user's
group, and its files are created group-writable. The orchestrator's account needs `sudo -n` rights
to run `ipfs get`, the probe and the judge as the judge user, and to delete what that user wrote.

## Install

On the server, from a checkout of this repository, as root:

```
sudo SERVICE_USER=<account> watch/deploy/install.sh
```

It needs Node 22.18 or newer at `/usr/local/bin/node`. It installs srt's dependencies (bubblewrap, socat, ripgrep) and the
libraries Chromium's headless shell links, creates the judge and panel users, the folders, `/etc/attila-watch/secrets.env` and
the panel's password, copies `src/` and `watch/` to `/opt/attila-watch/app` with their dependencies, installs Chromium's headless
shell, the services, the timer and the path unit (`ENABLE_TIMER=0` starts neither), and `attila-login`. Running it again updates
the code.

Then fill in `secrets.env` (`TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, `GITHUB_TOKEN`, and `ORIVON_REPO`: the path of a clone of
Orivon's repository that is kept current, without which publishing Attila refuses to run), connect the Claude accounts with
`attila-login`, and point a web server at the panel.

## Running it by hand

```
sudo systemctl start attila-watch.service
```

For a dry run, or to watch one name only, run the program directly as the service's account with the
service's environment:

```
ATTILA_WATCH_DRY_RUN=1 ATTILA_WATCH_ONLY=reality.eth node watch/run.ts
```

To see what the watch would make of one contract and what it relies on, with the real facts and the real judge command
and nothing filed, run (on a machine signed in to Claude, with no judge user needed; the judge then runs without the sandbox):

```
node watch/contract-dry-run.ts caip10:eip155:1:0x6b175474e89094c44da98b954eedeac495271d0f --out /tmp/dry
```

It writes the facts and the job folders with the judge's answers as they came (`judge-raw.json`) below `--out`, which
may not be inside `provider/`; for each contract it judged, `<slug>/evaluation.json`, `pr.md` or `commit.md` and the
owner's message (`telegram.html`); and `summary.json`, with each contract's level, `levelIfHeld`, the reason, its proofs (held or not, with the reads) and the root's
final level. `--rpc <url> --rpc <url>`, `--sourcify <url>` and `--etherscan <url>` point the facts at other nodes and
source services than the watch's own, such as a local chain and the stand-in the end-to-end test uses; `--sourcify` given
twice is tried in order, the second for a contract the first holds no source of (a stand-in for the contract under
test, then the real service for what it relies on). `--judges <n>` is how many contracts the judge may read (default 9).

A dry run does everything except push, publish and save state, takes no request of the panel, and puts "dry run" in its
messages.
The exit code is 0 when the run completed, even if some sites failed, and 1 when it crashed.

## Where things live

- `STATE_DIR/state.json`: per name, integration and contract, what was judged, `applied`, `held`, `declined` (the owner
  discarded it), `failed` or `rejected`, the attempts and the last error. A held build waits for the owner; a failed or rejected one is
  retried until it has used its attempts; a name whose build changes again starts over. A crash of
  the whole run is announced at most once a day.
- `state.json` also holds, per listed contract, what its last verdict was made for (identifier, code hash,
  whether the source verified, or the reason it did not), `applied`, `held` or `failed`, and the attempts; and for a
  verdict that was filed, its file name, name and level, the contracts it relies on with the levels they had, and the
  proofs, each with whether it held.
- `STATE_DIR/contracts/<slug>/`: the last facts of a listed contract and the source files they name.
- `STATE_DIR/list.json`, `names.json`, `accounts.json`, `events.jsonl`: what the owner added and paused, what each name served
  when it was last asked, what each Claude account had left, and what happened.
- `STATE_DIR/builds/<cid>.json`: the file list and origins of every judged build, so the next build
  can be compared with it when the old one can no longer be fetched.
- `JOBS_DIR/<date>-<name>/`: `input/` (what the judge read: `site/`, `previous/`, `facts.md`,
  `probe.json`, `screenshot.png`, `rules.md`, `previous-evaluation.json`; for a contract `facts.json`,
  `source/`, `proxy-source/`, `rules.md`), `output/`, the two
  `srt-*.json` settings and `judge-raw.json`, the judge's answer as it came, written before it is validated (`judge-raw-repair.json` for
  the repair round, with `issues.md` and `previous-answer.json` in `input/`).
- The log is on stdout, one timestamped line per event; systemd keeps it (`journalctl -u
  attila-watch`). Secrets and site text longer than 200 characters are not logged.

## Development

```
node --test          # the pure modules; nothing here loads Playwright or the network
npx tsc --noEmit -p watch
```

One test runs the contract judging whole, and is opt-in: it starts a local chain with the store's real build, a local stand-in
for Sourcify and Etherscan and a local bare git repository, and runs the watch's own `main` against them, with fakes for the judge,
the pull request, Telegram and the publication. It needs `anvil` (Foundry) and, once, solc 0.8.25 from solc-bin (kept in
`~/.cache/attila-e2e-solc`, or `ATTILA_E2E_SOLC_CACHE`), because the store pins that release and the tool bundles another. Without
`ATTILA_E2E=1`, or without `anvil`, it skips with one line saying why.

```
ATTILA_E2E=1 node --test watch/test/contract-e2e.test.ts
```

`watch/package.json` lists the runtime dependencies (Playwright, sandbox-runtime, Claude Code).
They are installed on the server only; the repository's own `npm install` does not need them.
`probe.ts` is the only module that imports Playwright, and the tests never load it.
