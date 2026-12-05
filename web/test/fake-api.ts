// A fake hub API for browser checks and tests. In memory, one host ("local"), one user ("dev").
// `bun web/test/fake-api.ts` serves it on port 8080, where the Vite dev server proxies /api, /auth and /healthz.
// Failures can be set in code (`fail`) or over HTTP: POST /__fake/fail (a rule as JSON) and POST /__fake/reset.

export type FailRule = { match: string; status: number; body?: unknown; times?: number };
type Instance = { id: string; path: string; name: string; state: string; startedAt: string | null; user?: string };

const USER = "dev";
const HOME = "/home/dev";
// Folders the browse call lists. `untrusted` ones answer 428 on start until the request carries addTrust.
const DIRS: { name: string; trusted: boolean; kind?: "git" | "github" }[] = [
  { name: "proj-a", trusted: true, kind: "git" },
  { name: "proj-b", trusted: true },
  { name: "untrusted", trusted: false },
];
const REPOS = [
  {
    owner: "acme",
    repos: [
      { name: "app", private: false, pushedAt: "2026-11-01T10:00:00Z" },
      { name: "secret", private: true, pushedAt: "2026-10-20T10:00:00Z" },
    ],
  },
  { owner: "dev", repos: [{ name: "dotfiles", private: false, pushedAt: "2026-09-02T10:00:00Z" }] },
];
const HOST = { id: "local", name: "local", status: "ok", version: "0.0.0-fake", platform: "linux" };
const READS_BEFORE_DONE = 2;

const json = (body: unknown, status = 200) => Response.json(body, { status });
const notFound = () => json({ error: "not found" }, 404);

/** A call to a path below `/api/hosts/local/`. `element` and `part` are the path segments after the area. */
type HostCall = {
  method: string;
  url: URL;
  body: Record<string, unknown>;
  element?: string;
  part?: string;
};

/** The answer of a route, or `undefined` when the route has nothing for this call. */
type HostRoute = (call: HostCall) => Response | undefined;

export function startFakeApi(opts: { port?: number } = {}) {
  let rules: (FailRule & { left: number })[] = [];
  let instances: Instance[] = [];
  let trusted = new Set<string>();
  let clones = new Map<string, { path: string; reads: number }>();
  let logins = new Map<string, { reads: number }>();
  let loggedIn = false;
  let seq = 0;
  const streams = new Set<ReadableStreamDefaultController<Uint8Array>>();

  const reset = () => {
    rules = [];
    instances = [];
    trusted = new Set(DIRS.filter((DIRSItem) => DIRSItem.trusted).map((filterItem) => `${HOME}/${filterItem.name}`));
    clones = new Map();
    logins = new Map();
    loggedIn = false;
    seq = 0;
  };

  reset();

  const enc = new TextEncoder();

  const events = () => {
    let ctl: ReadableStreamDefaultController<Uint8Array>;
    let timer: ReturnType<typeof setInterval>;
    const snapshot = {
      updates: [],
      logs: {},
      presence: [{ host: "local", status: "online", version: HOST.version, at: new Date().toISOString() }],
    };
    const body = new ReadableStream<Uint8Array>({
      start(item) {
        ctl = item;
        streams.add(item);
        item.enqueue(enc.encode(`retry: 5000\nevent: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`));
        timer = setInterval(() => {
          try {
            item.enqueue(enc.encode(": keepalive\n\n"));
          } catch {
            clearInterval(timer);
          }
        }, 15000);
      },
      cancel() {
        streams.delete(ctl);
        clearInterval(timer);
      },
    });
    return new Response(body, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" } });
  };

  // The paths that do not belong to a host. They answer for every method.
  const globalRoutes = new Map<string, () => Response>([
    ["/healthz", () => json({ ok: true })],
    ["/api/me", () => json({ sub: "fake", name: "Fake Dev", username: USER })],
    ["/api/events", events],
    ["/api/hosts", () => json([HOST])],
    ["/api/latest", () => json({ version: HOST.version, checkedAt: new Date().toISOString() })],
    ["/api/updates", () => json([])],
    ["/api/updates/history", () => json({})],
  ]);

  /** A start request needs a trusted folder. A folder that is not trusted answers 428, unless the request adds trust. */
  const requireTrust = (path: string, body: Record<string, unknown>) => {
    if (trusted.has(path)) return undefined;
    if (body.addTrust !== true) return json({ code: "untrusted", path, user: String(body.user ?? USER) }, 428);
    trusted.add(path);
    return undefined;
  };

  const startInstance = (body: Record<string, unknown>) => {
    const path = String(body.path ?? "");
    if (!path) return json({ error: "path required" }, 400);

    const untrusted = requireTrust(path, body);
    if (untrusted) return untrusted;

    const inst: Instance = {
      id: `i${++seq}`,
      path,
      name: String(body.name || path.split("/").pop() || path),
      state: "running",
      startedAt: new Date().toISOString(),
      user: String(body.user ?? USER),
    };
    instances.push(inst);
    return json(inst);
  };

  const stopInstance = (id: string) => {
    const count = instances.length;
    instances = instances.filter((instance) => instance.id !== id);
    return count === instances.length ? json({ error: "no such instance" }, 404) : new Response(null, { status: 204 });
  };

  const instancesRoute: HostRoute = ({ method, body, element, part }) => {
    if (!element && method === "GET") return json(instances);
    if (!element && method === "POST") return startInstance(body);
    if (element && !part && method === "DELETE") return stopInstance(element);
    if (element && part === "logs") return json({ log: `fake log for ${element}\nstarted\nready\n` });
    return undefined;
  };

  const makeFolder = (body: Record<string, unknown>) => {
    const parent = String(body.parent ?? HOME);
    const path = `${parent.replace(/\/$/, "")}/${body.name}`;
    trusted.add(path);
    return json({ path });
  };

  const browseFolder = (url: URL) => {
    const path = url.searchParams.get("path") || HOME;
    if (path === HOME)
      return json({
        path,
        parent: "/home",
        dirs: DIRS.map((DIRSItem) => ({
          name: DIRSItem.name,
          path: `${HOME}/${DIRSItem.name}`,
          trusted: trusted.has(`${HOME}/${DIRSItem.name}`),
          ...(DIRSItem.kind ? { kind: DIRSItem.kind } : {}),
        })),
      });
    const parent = path.slice(0, path.lastIndexOf("/")) || "/";
    return json({ path, parent, dirs: [] });
  };

  const fsRoute: HostRoute = ({ method, url, body, element }) => {
    if (element === "mkdir" && method === "POST") return makeFolder(body);
    if (!element && method === "GET") return browseFolder(url);
    return undefined;
  };

  const startClone = (body: Record<string, unknown>) => {
    const id = `c${++seq}`;
    const path = `${String(body.parent ?? HOME).replace(/\/$/, "")}/${String(body.repo ?? "repo")
      .split("/")
      .pop()}`;
    clones.set(id, { path, reads: 0 });
    return json({ id, path });
  };

  const readClone = (id: string) => {
    const job = clones.get(id);
    if (!job) return json({ error: "unknown job" }, 404);
    if (job.reads++ < READS_BEFORE_DONE) return json({ state: "running" });
    trusted.add(job.path);
    return json({ state: "done", path: job.path });
  };

  const cloneRoute: HostRoute = ({ method, body, element }) => {
    if (!element && method === "POST") return startClone(body);
    if (element && method === "GET") return readClone(element);
    return undefined;
  };

  const startLogin = () => {
    const id = `l${++seq}`;
    logins.set(id, { reads: 0 });
    return json({ id, code: "ABCD-1234", url: "https://github.com/login/device" });
  };

  const readLogin = (id: string) => {
    const job = logins.get(id);
    if (!job) return json({ error: "unknown job" }, 404);
    if (job.reads++ < READS_BEFORE_DONE) return json({ state: "pending" });
    loggedIn = true;
    return json({ state: "done" });
  };

  const listRepos = () =>
    loggedIn ? json({ groups: REPOS }) : json({ code: "github-login-required", error: "GitHub login required" }, 409);

  const githubRoute: HostRoute = ({ method, element, part }) => {
    if (element === "repos" && method === "GET") return listRepos();
    if (element === "login" && !part && method === "POST") return startLogin();
    if (element === "login" && part && method === "GET") return readLogin(part);
    return undefined;
  };

  // The areas below `/api/hosts/local/`, by their first path segment.
  const hostRoutes = new Map<string, HostRoute>([
    ["node", () => json({ clone: true })],
    ["users", () => json({ selectable: false, default: USER, users: [{ name: USER }] })],
    ["update", ({ method }) => (method === "POST" ? json({ status: "up-to-date", from: HOST.version }) : undefined)],
    ["instances", instancesRoute],
    ["fs", fsRoute],
    ["clone", cloneRoute],
    ["github", githubRoute],
  ]);

  async function readBody(req: Request) {
    return req.method === "GET" || req.method === "DELETE"
      ? {}
      : ((await req.json().catch(() => ({}))) as Record<string, unknown>);
  }

  function routeHost(req: Request, url: URL, body: Record<string, unknown>) {
    const entry = /^\/api\/hosts\/([^/]+)\/(.*)$/.exec(url.pathname);
    if (!entry) return notFound();
    if (decodeURIComponent(entry[1]!) !== "local") return json({ error: "unknown host" }, 404);
    const [value, element, part] = entry[2]!.split("/").map(decodeURIComponent);
    const hostRoute = hostRoutes.get(String(value));
    return hostRoute?.({ method: req.method, url, body, element, part }) ?? notFound();
  }

  async function route(req: Request, url: URL): Promise<Response> {
    const body = await readBody(req);
    const global = globalRoutes.get(url.pathname);
    return global ? global() : routeHost(req, url, body);
  }

  const server = Bun.serve({
    port: opts.port ?? 8080,
    idleTimeout: 0,
    async fetch(req) {
      const url = new URL(req.url);

      if (url.pathname === "/__fake/reset" && req.method === "POST") {
        reset();
        return json({ ok: true });
      }

      if (url.pathname === "/__fake/fail" && req.method === "POST") {
        fail((await req.json()) as FailRule);
        return json({ ok: true });
      }

      const key = `${req.method} ${url.pathname}`;
      const hit = rules.find((rule) => {
        const sp = rule.match.indexOf(" ");
        return req.method === rule.match.slice(0, sp) && url.pathname.includes(rule.match.slice(sp + 1));
      });

      if (hit) {
        if (--hit.left <= 0) rules = rules.filter((rule) => rule !== hit);
        return json(hit.body ?? { error: `fake failure for ${key}` }, hit.status);
      }

      return route(req, url);
    },
  });

  function fail(rule: FailRule) {
    rules.push({ ...rule, left: rule.times ?? Infinity });
  }

  return {
    port: server.port as number,
    url: `http://localhost:${server.port}`,
    fail,
    reset,
    stop() {
      for (const stream of streams) {
        try {
          stream.close();
        } catch {
          /* the stream is already closed */
        }
      }

      streams.clear();
      void server.stop(true);
    },
  };
}

if (import.meta.main) {
  const api = startFakeApi();
  console.log(`fake hub API on ${api.url}`);
}
