import { createHash, randomUUID } from "node:crypto";
import { resolveTxt as dnsResolveTxt } from "node:dns/promises";
import { readFileSync, realpathSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage, OutgoingHttpHeaders, Server, ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readRegularFile } from "../fsutil.ts";
import { dropRequest, parseRequest, readRequests } from "../list.ts";
import { keyOf, recognise } from "../target.ts";
import type { Option } from "../target.ts";
import type { PanelView, View } from "../view.ts";
import { Throttle, clientAddress, cookieName, createAuth, readCookies, sessionCookie, SESSION_MS } from "./auth.ts";

// The panel the owner steers the watch with. It reads the view the watch wrote and leaves request files for it; it holds no
// token and changes nothing itself.

export interface Settings {
  password: string;
  viewDir: string;
  requestsDir: string;
  /** The one origin the page may send requests from. */
  origin: string;
  secureCookie: boolean;
  /** Shown for an account that must sign in again; `{account}` stands for its label. */
  loginCommand?: string;
  resolveTxt?: (name: string) => Promise<string[][]>;
  dnsTimeoutMs?: number;
  now?: () => number;
  throttle?: Throttle;
}

export interface Served extends PanelView {
  loginCommand?: string;
}

const MAX_BODY = 8 * 1024;
const MAX_VIEW = 32 * 1024 * 1024;
const MAX_WAITING = 200;

const HEADERS: OutgoingHttpHeaders = {
  "content-security-policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-robots-tag": "noindex, nofollow",
  "cache-control": "no-store",
};

const HTML = "text/html; charset=utf-8";
const JS = "text/javascript; charset=utf-8";
const CSS = "text/css; charset=utf-8";

/** Every file the panel serves. `open` ones are what the sign-in page needs. */
const FILES: Readonly<Record<string, { file: string; type: string; open?: boolean }>> = {
  "/": { file: "index.html", type: HTML },
  "/login": { file: "login.html", type: HTML, open: true },
  "/login.js": { file: "login.js", type: JS, open: true },
  "/style.css": { file: "style.css", type: CSS, open: true },
  "/app.js": { file: "app.js", type: JS },
  "/dom.js": { file: "dom.js", type: JS },
  "/words.js": { file: "words.js", type: JS },
  "/model.js": { file: "model.js", type: JS },
  "/overview.js": { file: "overview.js", type: JS },
  "/list.js": { file: "list.js", type: JS },
  "/details.js": { file: "details.js", type: JS },
  "/types.js": { file: "types.js", type: JS },
  "/history.js": { file: "history.js", type: JS },
};

const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), "public");

function send(res: ServerResponse, status: number, type: string, body: string | Buffer, extra: OutgoingHttpHeaders = {}): void {
  res.writeHead(status, { ...HEADERS, "content-type": type, "content-length": Buffer.byteLength(body), ...extra });
  res.end(body);
}

const json = (res: ServerResponse, status: number, value: unknown, extra: OutgoingHttpHeaders = {}): void =>
  send(res, status, "application/json; charset=utf-8", JSON.stringify(value), extra);

/** The body as JSON, or the status that refuses it. */
async function readJson(req: IncomingMessage): Promise<{ value: unknown } | { status: number; problem: string }> {
  if (!/^application\/json\s*(?:;|$)/i.test(req.headers["content-type"] ?? "")) return { status: 415, problem: "send JSON" };
  const parts: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    // The rest is read and dropped, so the answer still reaches the sender.
    if (size <= MAX_BODY) parts.push(chunk);
  }
  if (size > MAX_BODY) return { status: 413, problem: "too large" };
  try {
    return { value: JSON.parse(Buffer.concat(parts).toString("utf8")) };
  } catch {
    return { status: 400, problem: "not JSON" };
  }
}

function readView(viewDir: string): View | { problem: string } {
  const bytes = readRegularFile(path.join(viewDir, "view.json"), MAX_VIEW);
  if (bytes === null) return { problem: "no report yet" };
  try {
    const view = JSON.parse(bytes.toString("utf8")) as View;
    if (view.version !== 1 || !Array.isArray(view.entries)) return { problem: "the report cannot be read" };
    return view;
  } catch {
    return { problem: "the report cannot be read" };
  }
}

function pendingOf(requestsDir: string, view: View): PanelView["pending"] {
  const titles = new Map(view.entries.map((e) => [e.key, e.title]));
  return readRequests(requestsDir).waiting.map(({ request }) => {
    const { id, at, action, type, target, deleteScore } = request;
    const key = type === undefined || target === undefined ? undefined : keyOf({ type, target });
    return {
      id,
      at,
      action,
      ...(key === undefined ? {} : { key, title: titles.get(key) ?? target! }),
      ...(deleteScore === true ? { deleteScore } : {}),
    };
  });
}

type Lookup = "found" | "none" | "unknown";

async function dnslink(host: string, resolveTxt: (name: string) => Promise<string[][]>, timeoutMs: number): Promise<Lookup> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const records = await Promise.race([
      resolveTxt(`_dnslink.${host}`),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("timeout")), timeoutMs);
      }),
    ]);
    return records.some((parts) => /^dnslink=\/(?:ipfs|ipns)\/[^/\s]/.test(parts.join(""))) ? "found" : "none";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // A lookup that failed says nothing about the site; only an answer that there is no record does.
    return code === "ENOTFOUND" || code === "ENODATA" ? "none" : "unknown";
  } finally {
    clearTimeout(timer);
  }
}

export function createPanel(settings: Settings): Server {
  const auth = createAuth(settings.password);
  const now = settings.now ?? Date.now;
  const throttle = settings.throttle ?? new Throttle();
  const resolveTxt = settings.resolveTxt ?? dnsResolveTxt;
  const files = new Map(Object.entries(FILES).map(([url, f]) => [url, { ...f, body: readFileSync(path.join(PUBLIC, f.file)) }]));
  const secure = settings.secureCookie;

  const signedIn = (req: IncomingMessage): boolean => readCookies(req.headers.cookie, cookieName(secure)).some((value) => auth.valid(value, now()));
  const sameOrigin = (req: IncomingMessage): boolean => req.headers.origin === settings.origin;

  async function login(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readJson(req);
    if ("status" in body) return json(res, body.status, { problem: body.problem });
    // Checked and counted with no wait in between, so parallel guesses cannot pass the limit together.
    const client = clientAddress(req.socket.remoteAddress, req.headers["x-forwarded-for"]);
    const wait = throttle.retryAfter(client, now());
    if (wait > 0) return json(res, 429, { problem: "too many tries", retryAfter: wait }, { "retry-after": String(wait) });
    const password = (body.value as { password?: unknown } | null)?.password;
    if (typeof password !== "string" || !auth.check(password)) {
      throttle.fail(client, now());
      return json(res, 401, { problem: "wrong password" });
    }
    throttle.pass(client);
    json(res, 200, { ok: true }, { "set-cookie": sessionCookie(auth.issue(now()), SESSION_MS / 1000, secure) });
  }

  function view(req: IncomingMessage, res: ServerResponse): void {
    const read = readView(settings.viewDir);
    if ("problem" in read) return json(res, 503, read);
    const served: Served = {
      ...read,
      pending: pendingOf(settings.requestsDir, read),
      ...(settings.loginCommand === undefined ? {} : { loginCommand: settings.loginCommand }),
    };
    const body = JSON.stringify(served);
    const etag = `"${createHash("sha256").update(body).digest("base64url")}"`;
    if (req.headers["if-none-match"] === etag) {
      res.writeHead(304, { ...HEADERS, etag });
      res.end();
      return;
    }
    send(res, 200, "application/json; charset=utf-8", body, { etag });
  }

  async function recogniseLink(res: ServerResponse, link: string): Promise<void> {
    const result = recognise(link);
    if (!result.ok) return json(res, 200, result);
    const host = result.options.find((o) => o.needsDnslink !== undefined)?.needsDnslink;
    if (host !== undefined) {
      const found = await dnslink(host, resolveTxt, settings.dnsTimeoutMs ?? 5000);
      if (found === "unknown") return json(res, 200, { ok: false, problem: `Could not look up ${host} just now. Try again in a moment.` });
      if (found === "none") {
        return json(res, 200, {
          ok: false,
          problem: `${host} is an ordinary web site. Orivon gives those Level 1 by itself; a score can only be attached to a site published on IPFS or under a .eth name.`,
        });
      }
    }
    const read = readView(settings.viewDir);
    const keys = new Set("problem" in read ? [] : read.entries.map((e) => e.key));
    const options: (Option & { key: string; exists?: boolean })[] = result.options.map((o) => ({
      ...o,
      key: keyOf(o),
      ...(keys.has(keyOf(o)) ? { exists: true } : {}),
    }));
    json(res, 200, { ok: true, options });
  }

  async function request(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!sameOrigin(req)) return json(res, 403, { problem: "wrong origin" });
    const body = await readJson(req);
    if ("status" in body) return json(res, body.status, { problem: body.problem });
    const asked = typeof body.value === "object" && body.value !== null && !Array.isArray(body.value) ? body.value : {};
    const parsed = parseRequest({ ...asked, id: randomUUID(), at: new Date(now()).toISOString() });
    if ("problem" in parsed) return json(res, 400, parsed);
    if (readRequests(settings.requestsDir).waiting.length >= MAX_WAITING) return json(res, 429, { problem: "too many requests are waiting" });
    const { id: _id, at: _at, ...rest } = parsed.request;
    json(res, 200, dropRequest(settings.requestsDir, rest));
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const target = req.url ?? "/";
    const cut = target.indexOf("?");
    const pathname = cut === -1 ? target : target.slice(0, cut);
    const reading = req.method === "GET" || req.method === "HEAD";
    const posting = req.method === "POST";

    if (reading && pathname === "/healthz") return send(res, 200, "text/plain; charset=utf-8", "ok");
    if (posting && pathname === "/login") return login(req, res);
    const open = files.get(pathname);
    if (reading && open?.open) return send(res, 200, open.type, open.body);

    if (!signedIn(req)) {
      if (pathname.startsWith("/api/") || !reading) return json(res, 401, { problem: "sign in" });
      res.writeHead(302, { ...HEADERS, location: "/login" });
      res.end();
      return;
    }

    if (posting && pathname === "/logout") {
      if (!sameOrigin(req)) return json(res, 403, { problem: "wrong origin" });
      return json(res, 200, { ok: true }, { "set-cookie": sessionCookie("", 0, secure) });
    }
    if (posting && pathname === "/api/request") return request(req, res);
    if (reading && pathname === "/api/view") return view(req, res);
    if (reading && pathname === "/api/recognise") {
      return recogniseLink(res, new URLSearchParams(cut === -1 ? "" : target.slice(cut + 1)).get("link") ?? "");
    }
    if (reading && open) return send(res, 200, open.type, open.body);
    json(res, 404, { problem: "not found" });
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      // The message may quote what was sent, so only the kind of failure is logged.
      console.error(`request failed: ${(error as NodeJS.ErrnoException).code ?? (error as Error).name}`);
      if (res.headersSent) res.destroy();
      else json(res, 500, { problem: "the panel failed" });
    });
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 15_000;
  return server;
}

export function settingsFromEnv(env: NodeJS.ProcessEnv): Settings & { host: string; port: number } {
  const get = (name: string): string | undefined => (env[name] === "" ? undefined : env[name]);
  const credentials = get("CREDENTIALS_DIRECTORY");
  const file = get("PANEL_PASSWORD_FILE") ?? (credentials === undefined ? undefined : path.join(credentials, "password"));
  if (file === undefined) throw new Error("set PANEL_PASSWORD_FILE to the file that holds the password");
  const loginCommand = get("PANEL_LOGIN_COMMAND");
  return {
    host: get("PANEL_HOST") ?? "127.0.0.1",
    port: Number(get("PANEL_PORT") ?? 8095),
    password: readFileSync(file, "utf8").replace(/\r?\n$/, ""),
    viewDir: get("VIEW_DIR") ?? "/var/lib/attila-panel/view",
    requestsDir: get("REQUESTS_DIR") ?? "/var/lib/attila-panel/requests",
    origin: get("PANEL_ORIGIN") ?? "https://attila.orivonstack.com",
    secureCookie: get("PANEL_INSECURE_COOKIE") !== "1",
    ...(loginCommand === undefined ? {} : { loginCommand }),
  };
}

const entry = process.argv[1];
if (entry !== undefined && realpathSync(entry) === fileURLToPath(import.meta.url)) {
  try {
    const settings = settingsFromEnv(process.env);
    createPanel(settings).listen(settings.port, settings.host, () => console.log(`panel on http://${settings.host}:${settings.port}`));
  } catch (error) {
    console.error(`the panel did not start: ${(error as Error).message}`);
    process.exitCode = 1;
  }
}
