// A demo hub API with rich mock data, for the README demo. In memory, on port 8080, where the Vite dev server
// proxies /api. A start of an instance pushes stream events as the real hub does, and its first session follows.
// Run it with `bun scripts/demo/api.ts`. scripts/demo/README.md has the whole recording.
import {
  addRule,
  BLOG_SESSION,
  blocked,
  FOLDERS,
  HOMES,
  hostName,
  HOSTS,
  instances,
  minutesAgo,
  PLAN_MD,
  rules,
  separatorOf,
  sessions,
  TOGGLE_SVELTE,
  touched,
} from "./data";
import type { DemoSession } from "./data";
import type { Instance } from "#contracts/instances";

type Body = Record<string, unknown>;
/** A call to a path below `/api/hosts/<host>/`. `parts` are the path segments after the host. */
interface HostCall {
  host: string;
  parts: string[];
  method: string;
  url: URL;
  body: Body;
}

const MB = 1024 * 1024;
const json = (body: unknown, status = 200) => Response.json(body, { status });
const notFound = () => json({ error: "not found" }, 404);

const sessionRow = (item: DemoSession) => {
  const owner = instances[item.host]?.find((entry) => entry.id === item.instance);
  const { host, instance, ...rest } = item;
  return {
    ...rest,
    instance: { id: instance, name: owner?.name ?? instance, path: owner?.path ?? item.root, state: "active" },
    host: { id: host, name: hostName(host) },
  };
};

const hostStatus = (id: string) => ({ id, name: hostName(id), status: "ok", scannedAt: new Date().toISOString() });
const allSessions = () => ({ sessions: sessions.map(sessionRow), hosts: HOSTS.map((host) => hostStatus(host.id)) });
const sessionPart = (id: string) => ({
  host: hostStatus(id),
  rows: sessions.filter((item) => item.host === id).map(sessionRow),
});
const instancePart = (id: string) => ({ host: hostStatus(id), instances: instances[id] ?? [] });

// The open event streams, by kind.
const encoder = new TextEncoder();
const streams = new Map<ReadableStreamDefaultController<Uint8Array>, string>();
const message = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;

function stream(kind: string, first: string) {
  let controller: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(opened) {
      controller = opened;
      streams.set(opened, kind);
      opened.enqueue(encoder.encode(`retry: 2000\n${first}`));
    },
    cancel() {
      streams.delete(controller);
    },
  });
  return new Response(body, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" } });
}

function broadcast(kind: string, text: string) {
  for (const [controller, streamKind] of streams) {
    if (streamKind === kind) controller.enqueue(encoder.encode(text));
  }
}

const pushHost = (host: string) => {
  broadcast("instances", message("host", instancePart(host)));
  broadcast("sessions", message("host", sessionPart(host)));
};

// Keeps the streams open through proxies.
setInterval(() => {
  for (const controller of streams.keys()) controller.enqueue(encoder.encode(": keepalive\n\n"));
}, 10_000);

let sequence = 10;

/** A string field of a request body, or "" when it is missing or not a string. */
const textOf = (value: unknown) => (typeof value === "string" ? value : "");

function startInstance({ host, body }: HostCall) {
  const path = textOf(body.path);
  const created: Instance = {
    id: `n${++sequence}`,
    path,
    name: textOf(body.name) || (path.split(separatorOf(host)).pop() ?? path),
    state: "active",
    startedAt: new Date().toISOString(),
    user: "alex",
    settings: { createSession: true, spawnMode: body.spawnMode === "worktree" ? "worktree" : "same-dir" },
    memory: 180 * MB,
  };
  instances[host]?.unshift(created);
  setTimeout(() => {
    pushHost(host);
  }, 100);
  // The server makes its first session a moment later.
  setTimeout(() => {
    const now = new Date().toISOString();
    const live = { status: "idle", remoteControl: true };
    sessions.unshift({
      id: crypto.randomUUID(),
      host,
      instance: created.id,
      root: path,
      name: created.name,
      branch: "main",
      startedAt: now,
      lastActiveAt: now,
      live,
      origin: "server",
      remoteControl: true,
      memory: 180 * MB,
    });
    pushHost(host);
  }, 1500);
  return json(created);
}

function browse({ host, url }: HostCall) {
  const path = url.searchParams.get("path") ?? HOMES[host] ?? "/";
  const separator = separatorOf(host);
  const dirs = (FOLDERS[host]?.[path] ?? []).map((dir) => ({
    ...dir,
    path: `${path}${separator}${dir.name}`,
    trusted: true,
  }));
  const cut = path.lastIndexOf(separator);
  return json({ path, parent: cut > 0 ? path.slice(0, cut) : null, dirs });
}

const layer = (scope: keyof typeof rules) => ({
  scope,
  path:
    scope === "user"
      ? "/home/alex/.claude/settings.json"
      : `/srv/projects/blog/.claude/settings${scope === "local" ? ".local" : ""}.json`,
  writable: true,
  state: rules[scope].length > 0 ? "ok" : "missing",
  hash: rules[scope].length > 0 ? `${scope}-${rules[scope].length}` : undefined,
  rules: rules[scope],
  warnings: [],
});
const layers = () => ({ layers: [layer("user"), layer("project"), layer("local")] });

function saveRule(session: string, body: Body) {
  const raw = String(body.rule);
  const scope = body.scope === "project" || body.scope === "local" ? body.scope : "user";
  addRule(raw, String(body.list), scope);
  const tool = raw.split("(")[0];
  blocked[session] = (blocked[session] ?? []).filter((call) => call.tool !== tool);
  return json({ ...layer(scope), nudge: { sent: true } });
}

function preview(url: URL) {
  const path = url.searchParams.get("abs") ?? url.searchParams.get("path") ?? "";
  const text = path.endsWith(".md") ? PLAN_MD : path.endsWith(".svelte") ? TOGGLE_SVELTE : `/* ${path} */\n`;
  return json({ name: path.split("/").pop(), size: text.length, kind: "text", text });
}

const FILES = [
  { name: "docs", kind: "dir", mtime: minutesAgo(14) },
  { name: "src", kind: "dir", mtime: minutesAgo(1) },
  { name: "package.json", kind: "file", size: 1432, mtime: minutesAgo(4320) },
  { name: "README.md", kind: "file", size: 2210, mtime: minutesAgo(17280) },
];

/** The routes below `/instances/<id>/sessions/<session>/`, by their first segment. */
const sessionRoutes: Partial<Record<string, (session: string, call: HostCall) => Response>> = {
  blocked: (session) => json(blocked[session] ?? []),
  touched: (session) => json(session === BLOG_SESSION ? touched : []),
  changed: (session) =>
    json(session === BLOG_SESSION ? touched.slice(0, 3).map((file) => ({ ...file, state: "uncommitted" })) : []),
  permissions: (session, call) => (call.method === "POST" ? saveRule(session, call.body) : json(layers())),
  file: (_session, call) => preview(call.url),
  files: (_session, call) => json({ path: call.url.searchParams.get("path") ?? "", parent: null, entries: FILES }),
  stop: () => json({ stopped: true }),
};

const LOG = [
  "Dec 09 10:14:02 homelab systemd[1]: Started claude-rc-a1.service - Claude RC: blog.",
  "Dec 09 10:14:03 homelab claude[48122]: Remote Control server listening (spawn mode: same-dir)",
].join("\n");

/** The routes below `/instances/<id>/`, by their first segment. Pause, resume, stop and the rest answer ok. */
const instanceAreas: Partial<Record<string, (call: HostCall) => Response>> = {
  sessions: (call) => {
    const [, , , session = "", area = ""] = call.parts;
    return sessionRoutes[area]?.(session, call) ?? notFound();
  },
  permissions: () => json(layers()),
  logs: () => json({ log: LOG }),
};

function instanceRoute(call: HostCall) {
  const [, id, area = ""] = call.parts;
  if (!id) return call.method === "POST" ? startInstance(call) : json(instances[call.host] ?? []);
  return instanceAreas[area]?.(call) ?? json({ ok: true });
}

const SETTINGS_HELP = {
  settings: [
    {
      key: "createSession",
      label: "Session at start",
      values: [
        { value: true, label: "Create a session", explanation: "The server makes a session when it starts." },
        { value: false, label: "No session", explanation: "Sessions start from the Claude app." },
      ],
    },
    {
      key: "spawnMode",
      label: "Sessions share the folder",
      values: [
        { value: "same-dir", label: "Same folder", explanation: "Every session works in the folder." },
        { value: "worktree", label: "Own worktree", explanation: "Each session gets its own git worktree." },
      ],
    },
  ],
  defaults: { createSession: true, spawnMode: "same-dir" },
};

/** The areas below `/api/hosts/<host>/`, by their first segment. */
const hostRoutes: Partial<Record<string, (call: HostCall) => Response>> = {
  node: () => json({ clone: true }),
  users: () => json({ selectable: false, default: "alex", users: [{ name: "alex" }] }),
  fs: browse,
  instances: instanceRoute,
  "instance-settings": () => json(SETTINGS_HELP),
};

const PROCESSES = [
  { pid: 48122, ppid: 1, name: "claude", bytes: 210 * MB, total: 412 * MB },
  { pid: 48190, ppid: 48122, name: "node", target: "vite build", bytes: 160 * MB, total: 190 * MB },
];

const presence = () =>
  HOSTS.map((host) => ({ host: host.id, status: "online", version: host.version, at: new Date().toISOString() }));

const globalRoutes: Partial<Record<string, () => Response>> = {
  "/healthz": () => json({ ok: true }),
  "/api/me": () => json({ sub: "alex", name: "Alex", username: "alex", role: "admin" }),
  "/api/hosts": () => json(HOSTS),
  "/api/latest": () => json({ version: "0.43.0", checkedAt: new Date().toISOString() }),
  "/api/updates": () => json([]),
  "/api/updates/history": () => json({}),
  "/api/sessions": () => json(allSessions()),
  "/api/sudo/requests": () => json([]),
  "/api/events": () => stream("events", message("snapshot", { updates: [], logs: {}, presence: presence() })),
  "/api/instances/events": () =>
    stream("instances", message("snapshot", { hosts: HOSTS.map((host) => instancePart(host.id)) })),
  "/api/sessions/events": () => stream("sessions", message("snapshot", allSessions())),
  "/api/process-trees/events": () =>
    stream("tree", message("tree", { status: "ok", scannedAt: new Date().toISOString(), processes: PROCESSES })),
};

/** The host call of a path below `/api/hosts/<host>/`, or undefined for any other path. */
async function hostCallOf(req: Request, url: URL): Promise<HostCall | undefined> {
  const match = /^\/api\/hosts\/([^/]+)\/(.*)$/.exec(url.pathname);
  if (!match) return undefined;
  const [, host = "", rest = ""] = match;
  const body = req.method === "POST" ? ((await req.json().catch(() => ({}))) as Body) : {};
  return {
    host: decodeURIComponent(host),
    parts: rest.split("/").map(decodeURIComponent),
    method: req.method,
    url,
    body,
  };
}

async function route(req: Request) {
  const url = new URL(req.url);
  const global = globalRoutes[url.pathname];
  if (global) return global();
  const call = await hostCallOf(req, url);
  return (call && hostRoutes[call.parts[0] ?? ""]?.(call)) ?? notFound();
}

const server = Bun.serve({ port: Number(process.env.DEMO_PORT ?? 8080), idleTimeout: 0, fetch: route });
console.log(`demo hub API on http://localhost:${server.port}`);
