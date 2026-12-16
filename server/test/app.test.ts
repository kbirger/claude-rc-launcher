import type { MiddlewareHandler } from "hono";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mintSessionCookie } from "../src/auth/oidc";
import type { OidcClient, User } from "../src/auth/oidc";
import type { UserAuthStrategy } from "../src/auth/user";
import type { Config } from "../src/config/parse";
import { oidcLogin } from "../src/dependency-injection/auth";
import { SETTINGS_HELP } from "../src/instances/settings";
import type { Instance, Instances } from "../src/instances/types";
import { HttpError } from "../src/shared/HttpError";
import { PathError } from "../src/shared/paths";
import type { Presence } from "../src/shared/presence";
import { closeStreams } from "../src/shared/sse";
import { VERSION } from "../src/shared/version";
import { LatestError } from "../src/updates/latest";
import type { createLatestRelease } from "../src/updates/latest";
import { UpdateLog } from "../src/updates/UpdateLog";
import { UpdateRefused } from "../src/updates/updater";
import type { UpdateReport } from "../src/updates/updater";
import type { UpdateEntry, UpdateRecord } from "../src/updates/UpdateRecord";
import { staticHandler } from "../src/web/static";
import { testHubBus } from "./hubbus";
import type { TestHubBus } from "./hubbus";
import { defined } from "./support";
import { testHubApp } from "./wiring";

/** SSH requests work on the node of these tests. */
const sshUsable = () => Promise.resolve(true);

type App = ReturnType<typeof testHubApp>;

const user: User = { sub: "u1", name: "Ann", email: "a@x.io", role: "admin" };
const ID = "0123456789ab";
let root: string;
let cfg: Config;
let cookie: string;
const oidc: OidcClient = {
  authorizationUrl: () => Promise.resolve("https://idp/authorize"),
  exchange: () => Promise.resolve(user),
};
const inst: Instance = { id: ID, path: "/p", name: "n", state: "active", startedAt: null };

/** The JSON body of an answer, as a loose record. The tests check single fields. */
const bodyOf = async (response: Response) => (await response.json()) as Record<string, unknown>;

/** A service method that always rejects with `error`. */
const fails = (error: Error) => () => Promise.reject(error);

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "app-")));
  await mkdir(join(root, "sub"));
  cfg = {
    publicUrl: "https://rc.example.com",
    roots: [root],
    hosts: [],
    claudeRcArgs: [],
    userAuth: {
      mode: "oidc",
      sessionSecret: "s3cret-s3cret-s3cret",
      oidc: { issuer: "https://idp", clientId: "c", clientSecret: "s" },
    },
  } as unknown as Config;
  cookie = await mintSessionCookie(cfg, user, Date.now() + 3600_000);
});
afterAll(() => rm(root, { recursive: true, force: true }));

function fake(over: Record<string, unknown> = {}) {
  const calls: unknown[][] = [];
  const svc = {
    list: () => Promise.resolve([inst]),
    start: (input: object) => {
      calls.push(["start", input]);
      return Promise.resolve(inst);
    },
    stop: (id: string) => {
      calls.push(["stop", id]);
      return Promise.resolve();
    },
    pause: (id: string) => {
      calls.push(["pause", id]);
      return Promise.resolve();
    },
    resume: (id: string) => {
      calls.push(["resume", id]);
      return Promise.resolve();
    },
    logs: (id: string, lines: number) => {
      calls.push(["logs", id, lines]);
      return Promise.resolve("log text");
    },
    users: () => Promise.resolve({ selectable: true, default: "svc", users: [{ name: "svc" }, { name: "alice" }] }),
    trustFilter: (name?: string) => {
      calls.push(["trustFilter", name]);
      if (name === "nobody") return Promise.reject(new HttpError(400, "unknown user"));
      return Promise.resolve((path: string) => name === "alice" && path.endsWith("sub"));
    },
    ...over,
  } as unknown as Instances;
  return { svc, calls };
}

const mk = (over: Record<string, unknown> = {}, handler?: MiddlewareHandler) => {
  const faked = fake(over);
  return {
    app: testHubApp({
      sshUsable,
      cfg,
      instances: faked.svc,
      userAuth: oidcLogin(cfg, oidc),
      ...(handler ? { staticHandler: handler } : {}),
    }),
    calls: faked.calls,
  };
};

const authHeaders = (extra: Record<string, string> = {}) => ({ cookie, "content-type": "application/json", ...extra });
const post = async (app: App, body: unknown, headers = authHeaders()) =>
  await app.request("/api/hosts/local/instances", {
    method: "POST",
    headers,
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

describe("node-only heartbeat route", () => {
  test("the hub does not serve /api/hosts/local/sessions/watch", async () => {
    const { app } = mk();
    const res = await app.request("/api/hosts/local/sessions/watch", {
      method: "POST",
      headers: authHeaders(),
      body: "{}",
    });
    expect(res.status).toBe(404);
  });
});

describe("PWA files", () => {
  const files = new Map([
    ["/index.html", { path: "/dev/null", type: "text/html" }],
    ["/manifest.webmanifest", { path: "/dev/null", type: "application/manifest+json" }],
    ["/service-worker.js", { path: "/dev/null", type: "text/javascript" }],
  ]);
  let app: App;
  beforeAll(() => {
    app = mk({}, staticHandler(files)).app;
  });
  test("the manifest and the service worker load without a login", async () => {
    expect((await app.request("/manifest.webmanifest")).status).toBe(200);
    expect((await app.request("/service-worker.js")).status).toBe(200);
  });
  test("other pages still redirect to login", async () => {
    const response = await app.request("/");
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/auth/login");
  });
});

describe("error handling", () => {
  test("non-HttpError with numeric status becomes 500 internal error", async () => {
    const orig = console.error;

    console.error = () => {};

    try {
      const error = Object.assign(new Error("secret upstream detail"), { status: 502 });
      const response = await mk({ list: fails(error) }).app.request("/api/hosts/local/instances", {
        headers: authHeaders(),
      });
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ error: "internal error" });
    } finally {
      console.error = orig;
    }
  });
  test("HttpError and PathError pass through", async () => {
    const first = await mk({ list: fails(new HttpError(409, "dup", { instance: 1 })) }).app.request(
      "/api/hosts/local/instances",
      { headers: authHeaders() },
    );
    expect(first.status).toBe(409);
    expect(await first.json()).toEqual({ instance: 1, error: "dup" });
    const second = await mk({ list: fails(new PathError(403, "outside")) }).app.request("/api/hosts/local/instances", {
      headers: authHeaders(),
    });
    expect(second.status).toBe(403);
  });
});

describe("auth gate", () => {
  test("healthz is open", async () => {
    const response = await mk().app.request("/healthz");
    expect(response.status).toBe(200);
  });
  test("the Android asset links are open and name the app's signing key", async () => {
    const response = await mk().app.request("/.well-known/assetlinks.json");
    expect(response.status).toBe(200);
    const [statement] = (await response.json()) as [{ relation: string[]; target: Record<string, unknown> }];
    expect(statement.relation).toContain("delegate_permission/common.get_login_creds");
    expect(statement.target).toMatchObject({
      namespace: "android_app",
      package_name: "io.github.kbirger.clauderc",
      sha256_cert_fingerprints: [expect.stringMatching(/^C9:89:17:89:.*:78:40$/)],
    });
  });
  test.each([
    ["GET", "/api/hosts/local/instances"],
    ["POST", "/api/hosts/local/instances"],
    ["DELETE", `/api/hosts/local/instances/${ID}`],
    ["GET", `/api/hosts/local/instances/${ID}/logs`],
    ["GET", "/api/hosts/local/fs"],
    ["POST", "/api/hosts/local/fs/mkdir"],
    ["GET", "/api/me"],
  ])("%s %s without cookie -> 401", async (method, path) => {
    const response = await mk().app.request(path, { method, headers: { "content-type": "application/json" } });
    expect(response.status).toBe(401);
    expect(await response.json()).toHaveProperty("error");
  });
  test("expired session -> 401", async () => {
    const expired = await mintSessionCookie(cfg, user, Date.now() - 1000);
    expect((await mk().app.request("/api/me", { headers: { cookie: expired } })).status).toBe(401);
  });
  test("tampered session -> 401", async () => {
    const tampered = cookie.slice(0, -4) + (cookie.endsWith("AAAA") ? "BBBB" : "AAAA");
    expect((await mk().app.request("/api/me", { headers: { cookie: tampered } })).status).toBe(401);
  });
  test("session signed with another secret -> 401", async () => {
    const other = await mintSessionCookie(
      { ...cfg, userAuth: { ...cfg.userAuth, sessionSecret: "other-other-other-x" } as Config["userAuth"] },
      user,
      Date.now() + 1e6,
    );
    expect((await mk().app.request("/api/me", { headers: { cookie: other } })).status).toBe(401);
  });
  test("unknown /api route -> 404 json", async () => {
    const response = await mk().app.request("/api/nope", { headers: authHeaders() });
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "not found" });
  });
});

describe("csrf", () => {
  test("text/plain -> 415 for POST and DELETE", async () => {
    const { app } = mk();
    expect((await post(app, "{}", authHeaders({ "content-type": "text/plain" }))).status).toBe(415);
    const deleted = await app.request(`/api/hosts/local/instances/${ID}`, {
      method: "DELETE",
      headers: authHeaders({ "content-type": "text/plain" }),
    });
    expect(deleted.status).toBe(415);
  });
  test("missing content-type -> 415", async () => {
    const response = await mk().app.request(`/api/hosts/local/instances/${ID}`, {
      method: "DELETE",
      headers: { cookie },
    });
    expect(response.status).toBe(415);
  });
  test("evil Origin -> 403; matching and absent succeed", async () => {
    const { app } = mk();
    expect((await post(app, { path: "/p" }, authHeaders({ origin: "https://evil.example" }))).status).toBe(403);
    expect((await post(app, { path: "/p" }, authHeaders({ origin: "https://rc.example.com" }))).status).toBe(201);
    expect((await post(app, { path: "/p" })).status).toBe(201);
  });
  test("charset suffix allowed", async () => {
    const response = await post(
      mk().app,
      { path: "/p" },
      authHeaders({ "content-type": "application/json; charset=utf-8" }),
    );
    expect(response.status).toBe(201);
  });
});

describe("instances", () => {
  test("GET list", async () => {
    const response = await mk().app.request("/api/hosts/local/instances", { headers: authHeaders() });
    expect(await response.json()).toEqual([inst]);
  });
  test("POST 201 with body passed to service", async () => {
    const { app, calls } = mk();
    const response = await post(app, { path: "/p", name: "nm" });
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual(inst);
    expect(calls[0]).toEqual(["start", { path: "/p", name: "nm" }]);
  });
  test.each([["null"], ["[]"], ['"x"'], ["{}"], ['{"path":5}'], ['{"path":"/p","name":3}'], ["{bad"]])(
    "POST invalid body %s -> 400",
    async (body) => {
      const { app, calls } = mk();
      const response = await post(app, body);
      expect(response.status).toBe(400);
      expect(calls.length).toBe(0);
    },
  );
  test("409 passes through with extra", async () => {
    const { app } = mk({ start: fails(new HttpError(409, "exists", { instance: inst })) });
    const response = await post(app, { path: "/p" });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "exists", instance: inst });
  });
  test("DELETE bad id -> 400 without calling service; valid -> 204", async () => {
    const { app, calls } = mk();
    expect(
      (await app.request("/api/hosts/local/instances/..%2Fx", { method: "DELETE", headers: authHeaders() })).status,
    ).toBe(400);
    expect(
      (await app.request("/api/hosts/local/instances/ABCDEF123456", { method: "DELETE", headers: authHeaders() }))
        .status,
    ).toBe(400);
    expect(calls.length).toBe(0);
    const response = await app.request(`/api/hosts/local/instances/${ID}`, {
      method: "DELETE",
      headers: authHeaders(),
    });
    expect(response.status).toBe(204);
    expect(calls).toEqual([["stop", ID]]);
  });
  test("POST pause and resume: bad id -> 400; valid -> 204; a backend without them -> 501", async () => {
    const { app, calls } = mk();
    expect(
      (await app.request("/api/hosts/local/instances/..%2Fx/pause", { method: "POST", headers: authHeaders() })).status,
    ).toBe(400);
    expect(
      (await app.request(`/api/hosts/local/instances/${ID}/pause`, { method: "POST", headers: authHeaders() })).status,
    ).toBe(204);
    expect(
      (await app.request(`/api/hosts/local/instances/${ID}/resume`, { method: "POST", headers: authHeaders() })).status,
    ).toBe(204);
    expect(calls).toEqual([
      ["pause", ID],
      ["resume", ID],
    ]);
    const none = mk({ pause: undefined });
    expect(
      (await none.app.request(`/api/hosts/local/instances/${ID}/pause`, { method: "POST", headers: authHeaders() }))
        .status,
    ).toBe(501);
  });
  test("PATCH settings: 200 with previous, bad body 400, bad id 400, no backend support 501, 409 keeps its extra fields", async () => {
    const prev = { createSession: true, spawnMode: "same-dir" };
    const calls: unknown[][] = [];
    const { app } = mk({
      update: (id: string, patch: object) => {
        calls.push(["update", id, patch]);
        return Promise.resolve({ instance: inst, previous: prev, applied: false });
      },
    });
    const url = `/api/hosts/local/instances/${ID}`;
    const patch = (route: string, body: unknown) =>
      app.request(route, { method: "PATCH", headers: authHeaders(), body: JSON.stringify(body) });
    const response = await patch(url, { createSession: false });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ instance: inst, previous: prev, applied: false });
    expect(calls).toEqual([["update", ID, { createSession: false }]]);
    expect((await patch(url, {})).status).toBe(400);
    expect((await patch("/api/hosts/local/instances/..%2Fx", { createSession: false })).status).toBe(400);
    const none = mk({ update: undefined });
    expect(
      (
        await none.app.request(url, {
          method: "PATCH",
          headers: authHeaders(),
          body: JSON.stringify({ createSession: false }),
        })
      ).status,
    ).toBe(501);
    const refused = mk({
      update: fails(new HttpError(409, "claude refused the setting", { code: "settings_refused", settings: prev })),
    });
    const second = await refused.app.request(url, {
      method: "PATCH",
      headers: authHeaders(),
      body: JSON.stringify({ spawnMode: "worktree" }),
    });
    expect(second.status).toBe(409);
    expect(await second.json()).toEqual({
      code: "settings_refused",
      settings: prev,
      error: "claude refused the setting",
    });
  });
  test("POST restart: 204, bad id 400, no backend support 501", async () => {
    const calls: unknown[][] = [];
    const { app } = mk({
      restart: (id: string) => {
        calls.push(["restart", id]);
        return Promise.resolve();
      },
    });
    expect(
      (await app.request(`/api/hosts/local/instances/${ID}/restart`, { method: "POST", headers: authHeaders() }))
        .status,
    ).toBe(204);
    expect(
      (await app.request("/api/hosts/local/instances/..%2Fx/restart", { method: "POST", headers: authHeaders() }))
        .status,
    ).toBe(400);
    expect(calls).toEqual([["restart", ID]]);
    const none = mk({ restart: undefined });
    expect(
      (await none.app.request(`/api/hosts/local/instances/${ID}/restart`, { method: "POST", headers: authHeaders() }))
        .status,
    ).toBe(501);
  });
  test("GET instance-settings returns the help object", async () => {
    const { app } = mk();
    const response = await app.request("/api/hosts/local/instance-settings", { headers: authHeaders() });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ...SETTINGS_HELP,
      defaults: { createSession: true, spawnMode: "same-dir", sshRequests: false, sudoRequests: false },
    });
  });
  test("GET instance-settings of local follows the SSH wiring of the hub", async () => {
    const app = testHubApp({
      cfg,
      instances: fake().svc,
      userAuth: oidcLogin(cfg, oidc),
      sshUsable: () => Promise.resolve(false),
    });
    const response = await app.request("/api/hosts/local/instance-settings", { headers: authHeaders() });
    expect(response.status).toBe(200);
    expect(
      ((await response.json()) as { settings: { key: string }[] }).settings.map((setting) => setting.key),
    ).not.toContain("sshRequests");
  });
  test("GET instance-settings returns the node defaults from the operator list", async () => {
    const get = async (claudeRcArgs: string[]) => {
      const local = { ...cfg, claudeRcArgs };
      const app = testHubApp({ sshUsable, cfg: local, instances: fake().svc, userAuth: oidcLogin(local, oidc) });
      return (await bodyOf(await app.request("/api/hosts/local/instance-settings", { headers: authHeaders() })))
        .defaults;
    };

    expect(await get(["--no-create-session-in-dir", "--spawn", "worktree"])).toEqual({
      createSession: false,
      spawnMode: "worktree",
      sshRequests: false,
      sudoRequests: false,
    });
    expect(await get(["--spawn", "same-dir"])).toEqual({
      createSession: true,
      spawnMode: "same-dir",
      sshRequests: false,
      sudoRequests: false,
    });
  });
  test("POST start passes the sent settings to the backend and none when absent", async () => {
    const { app, calls } = mk();
    const start = (body: unknown) =>
      app.request("/api/hosts/local/instances", { method: "POST", headers: authHeaders(), body: JSON.stringify(body) });
    expect((await start({ path: root, spawnMode: "worktree" })).status).toBe(201);
    expect((await start({ path: root })).status).toBe(201);
    expect((calls[0][1] as { settings: unknown }).settings).toEqual({ spawnMode: "worktree" });
    expect("settings" in (calls[1][1] as object)).toBe(false);
  });
  test("DELETE unknown -> 404 from service", async () => {
    const { app } = mk({ stop: fails(new HttpError(404, "instance not found")) });
    const response = await app.request(`/api/hosts/local/instances/${ID}`, {
      method: "DELETE",
      headers: authHeaders(),
    });
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "instance not found" });
  });
});

describe("logs", () => {
  test("default 100, explicit lines, {log}", async () => {
    const { app, calls } = mk();
    const response = await app.request(`/api/hosts/local/instances/${ID}/logs`, { headers: authHeaders() });
    expect(await response.json()).toEqual({ log: "log text" });
    await app.request(`/api/hosts/local/instances/${ID}/logs?lines=7`, { headers: authHeaders() });
    expect(calls).toEqual([
      ["logs", ID, 100],
      ["logs", ID, 7],
    ]);
  });
  test("non-numeric lines -> 400; bad id -> 400", async () => {
    const { app, calls } = mk();
    expect(
      (await app.request(`/api/hosts/local/instances/${ID}/logs?lines=abc`, { headers: authHeaders() })).status,
    ).toBe(400);
    expect((await app.request(`/api/hosts/local/instances/zzz/logs`, { headers: authHeaders() })).status).toBe(400);
    expect(calls.length).toBe(0);
  });
});

/** The body of a directory listing answer. */
interface DirListing {
  path: string;
  dirs: { name: string; path: string; trusted: boolean }[];
}

describe("users and trust", () => {
  test("GET /users returns the info", async () => {
    const response = await mk().app.request("/api/hosts/local/users", { headers: authHeaders() });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      selectable: true,
      default: "svc",
      users: [{ name: "svc" }, { name: "alice" }],
    });
  });
  test("GET /fs?user=alice marks locks", async () => {
    const response = await mk().app.request(`/api/hosts/local/fs?path=${encodeURIComponent(root)}&user=alice`, {
      headers: authHeaders(),
    });
    const listing = (await response.json()) as DirListing;
    expect(listing.dirs).toEqual([{ name: "sub", path: join(root, "sub"), trusted: true }]);
  });
  test("GET /fs without user marks trust for the default user", async () => {
    const { app, calls } = mk();
    const response = await app.request(`/api/hosts/local/fs?path=${encodeURIComponent(root)}`, {
      headers: authHeaders(),
    });
    const listing = (await response.json()) as DirListing;
    expect(listing.dirs[0].trusted).toBe(false);
    expect(calls).toContainEqual(["trustFilter", undefined]);
  });
  test("GET /fs without path marks the roots", async () => {
    const response = await mk().app.request("/api/hosts/local/fs", { headers: authHeaders() });
    const listing = (await response.json()) as DirListing;
    expect(listing.dirs).toEqual([{ name: root, path: root, trusted: false }]);
  });
  test("empty user is 400 on GET /fs and POST /instances", async () => {
    const { app, calls } = mk();
    const first = await app.request(`/api/hosts/local/fs?user=`, { headers: authHeaders() });
    expect(first.status).toBe(400);
    expect(await first.json()).toEqual({ error: "user must not be empty" });
    const second = await post(app, { path: "/p", user: "" });
    expect(second.status).toBe(400);
    expect(await second.json()).toEqual({ error: "user must not be empty" });
    expect(calls.length).toBe(0);
  });
  test("GET /fs?user=nobody is 400", async () => {
    const response = await mk().app.request(`/api/hosts/local/fs?path=${encodeURIComponent(root)}&user=nobody`, {
      headers: authHeaders(),
    });
    expect(response.status).toBe(400);
  });
  test("POST /instances forwards user and addTrust", async () => {
    const { app, calls } = mk();
    const response = await post(app, { path: "/p", name: "n", user: "alice", addTrust: true, extra: 1 });
    expect(response.status).toBe(201);
    expect(calls).toEqual([["start", { path: "/p", name: "n", user: "alice", addTrust: true }]]);
  });
  test.each([
    ['{"path":"/p","user":5}'],
    ['{"path":"/p","user":null}'],
    ['{"path":"/p","addTrust":"yes"}'],
    ['{"path":"/p","addTrust":null}'],
  ])("POST /instances rejects bad user/addTrust %s with 400", async (body) => {
    const { app, calls } = mk();
    const response = await post(app, body);
    expect(response.status).toBe(400);
    expect(calls.length).toBe(0);
  });
  test("a 428 body is passed to the client unchanged", async () => {
    const extra = { code: "untrusted", user: "alice", path: "/p" };
    const { app } = mk({ start: fails(new HttpError(428, "folder not trusted", extra)) });
    const response = await post(app, { path: "/p", user: "alice" });
    expect(response.status).toBe(428);
    expect(await response.json()).toEqual({ ...extra, error: "folder not trusted" });
  });
});

describe("fs", () => {
  test("no path returns roots", async () => {
    const response = await mk().app.request("/api/hosts/local/fs", { headers: authHeaders() });
    expect(response.status).toBe(200);
    const listing = (await response.json()) as DirListing;
    expect(listing.path).toBe("");
    expect(listing.dirs.map((dir) => dir.path)).toEqual([root]);
  });
  test("lists a directory", async () => {
    const response = await mk().app.request(`/api/hosts/local/fs?path=${encodeURIComponent(root)}`, {
      headers: authHeaders(),
    });
    const listing = (await response.json()) as DirListing;
    expect(listing.dirs.map((dir) => dir.name)).toEqual(["sub"]);
  });
  test("outside roots -> PathError status", async () => {
    const response = await mk().app.request(`/api/hosts/local/fs?path=${encodeURIComponent(tmpdir())}`, {
      headers: authHeaders(),
    });
    expect([400, 403, 404]).toContain(response.status);
  });
  test("mkdir creates", async () => {
    const response = await mk().app.request("/api/hosts/local/fs/mkdir", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ parent: root, name: "newdir" }),
    });
    expect(response.status).toBe(201);
    expect((await bodyOf(response)).path).toBe(join(root, "newdir"));
  });
  test("mkdir bad body -> 400", async () => {
    const response = await mk().app.request("/api/hosts/local/fs/mkdir", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ parent: 1 }),
    });
    expect(response.status).toBe(400);
  });
});

describe("me, errors, static", () => {
  test("me returns user", async () => {
    const response = await mk().app.request("/api/me", { headers: authHeaders() });
    expect(await response.json()).toEqual(user);
  });
  test("PathError and HttpError map to status", async () => {
    const first = mk({ list: fails(new PathError(403, "nope")) }).app;
    const response = await first.request("/api/hosts/local/instances", { headers: authHeaders() });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "nope" });
    const second = mk({ list: fails(new HttpError(502, "bad gw")) }).app;
    expect((await second.request("/api/hosts/local/instances", { headers: authHeaders() })).status).toBe(502);
  });
  test("unexpected error -> 500 without leaking", async () => {
    const orig = console.error;

    console.error = () => {};

    try {
      const app = mk({ list: fails(new Error("secret /etc/path")) }).app;
      const response = await app.request("/api/hosts/local/instances", { headers: authHeaders() });
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ error: "internal error" });
    } finally {
      console.error = orig;
    }
  });
  test("static handler is behind auth and not used for /api", async () => {
    const handler: MiddlewareHandler = (context) => Promise.resolve(context.text("static"));
    const { app } = mk({}, handler);
    const anon = await app.request("/index.html");
    expect(anon.status).toBe(302);
    const response = await app.request("/index.html", { headers: { cookie } });
    expect(await response.text()).toBe("static");
    expect((await app.request("/api/zzz", { headers: authHeaders() })).status).toBe(404);
  });
  test("no static handler -> 404 for authed non-api", async () => {
    expect((await mk().app.request("/x", { headers: { cookie } })).status).toBe(404);
  });
});

describe("mkdir owner", () => {
  test("dirOwner is forwarded to makeDir (owner change attempted)", async () => {
    const faked = fake();
    const seen: unknown[][] = [];

    const adoptDir = (path: string, owner: { uid: number; gid: number }) => {
      seen.push([path, owner.uid, owner.gid]);
      return Promise.resolve({ dev: 0, ino: 0 });
    };

    const app = testHubApp({
      sshUsable,
      cfg,
      instances: faked.svc,
      userAuth: oidcLogin(cfg, oidc),
      dirOwner: { uid: 0x7ffffff0, gid: 0x7ffffff0 },
      adoptDir,
    });
    const response = await app.request("/api/hosts/local/fs/mkdir", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ parent: root, name: "ownedtest" }),
    });
    expect(response.status).toBe(201);
    expect(seen).toEqual([[join(root, "ownedtest"), 0x7ffffff0, 0x7ffffff0]]);
  });
  test("a failed owner change gives 500", async () => {
    const faked = fake();
    const app = testHubApp({
      sshUsable,
      cfg,
      instances: faked.svc,
      userAuth: oidcLogin(cfg, oidc),
      dirOwner: { uid: 1, gid: 1 },
      adoptDir: fails(new Error("EPERM")),
    });
    const response = await app.request("/api/hosts/local/fs/mkdir", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ parent: root, name: "ownedfail" }),
    });
    expect(response.status).toBe(500);
  });
});

describe("mkdir user", () => {
  const ownerSvc = (seen: (string | undefined)[]) => ({
    dirOwnerFor: (name?: string) => {
      seen.push(name);
      if (name === "nobody") return Promise.reject(new HttpError(400, "unknown user"));
      return Promise.resolve(undefined);
    },
  });
  const mkdirReq = async (app: App, body: unknown) =>
    await app.request("/api/hosts/local/fs/mkdir", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify(body),
    });

  test("user is passed to dirOwnerFor", async () => {
    const seen: (string | undefined)[] = [];
    const response = await mkdirReq(mk(ownerSvc(seen)).app, { parent: root, name: "useddir", user: "alice" });
    expect(response.status).toBe(201);
    expect(seen).toEqual(["alice"]);
  });

  test("without user, dirOwnerFor is not called", async () => {
    const seen: (string | undefined)[] = [];
    const response = await mkdirReq(mk(ownerSvc(seen)).app, { parent: root, name: "nouserdir" });
    expect(response.status).toBe(201);
    expect(seen).toEqual([]);
  });

  test("the owner from dirOwnerFor replaces dirOwner", async () => {
    if (process.platform === "win32") return;
    // dirOwner is an owner nobody can chown to here. The process's own ids always work.
    const own = { uid: defined(process.getuid)(), gid: defined(process.getgid)() };
    const faked = fake({ dirOwnerFor: () => Promise.resolve(own) });
    const app = testHubApp({
      sshUsable,
      cfg,
      instances: faked.svc,
      userAuth: oidcLogin(cfg, oidc),
      dirOwner: { uid: 0x7ffffff0, gid: 0x7ffffff0 },
    });
    const response = await mkdirReq(app, { parent: root, name: "aliceowned", user: "alice" });
    expect(response.status).toBe(201);
    expect((await stat(join(root, "aliceowned"))).uid).toBe(own.uid);
  });

  test("bad user is 400 and no folder is made", async () => {
    const seen: (string | undefined)[] = [];
    const app = mk(ownerSvc(seen)).app;

    for (const [name, message] of [
      [5, "user must be a string"],
      ["", "user must not be empty"],
      ["nobody", "unknown user"],
    ] as const) {
      const response = await mkdirReq(app, { parent: root, name: "baduserdir", user: name });
      expect(response.status).toBe(400);
      expect((await bodyOf(response)).error).toBe(message);
    }

    expect(seen).toEqual(["nobody"]);
    expect(existsSync(join(root, "baduserdir"))).toBe(false);
  });
});

describe("/api/me logoutUrl", () => {
  const strategy = (logoutUrl?: string): UserAuthStrategy => ({
    middleware: async (context, next) => {
      context.set("user" as never, user as never);
      await next();
    },
    ...(logoutUrl ? { logoutUrl } : {}),
  });
  test("included only when the strategy sets it", async () => {
    const faked = fake();
    const withUrl = testHubApp({ sshUsable, cfg, instances: faked.svc, userAuth: strategy("https://x/logout") });
    expect(await (await withUrl.request("/api/me")).json()).toEqual({ ...user, logoutUrl: "https://x/logout" });
    const without = testHubApp({ sshUsable, cfg, instances: faked.svc, userAuth: strategy() });
    expect(await (await without.request("/api/me")).json()).toEqual(user);
  });
});

describe("host-scoped API", () => {
  test("old /api/instances and /api/fs routes are gone", async () => {
    expect((await mk().app.request("/api/instances", { headers: authHeaders() })).status).toBe(404);
    expect((await mk().app.request("/api/fs", { headers: authHeaders() })).status).toBe(404);
  });
  test("/api/hosts lists the local host", async () => {
    const local = { ...cfg, name: "box" };
    const faked = fake();
    const app = testHubApp({ sshUsable, cfg: local, instances: faked.svc, userAuth: oidcLogin(local, oidc) });
    const response = await app.request("/api/hosts", { headers: authHeaders() });
    expect(response.status).toBe(200);
    // No claude home on this fake: the local index reports no session files.
    expect(await response.json()).toEqual([
      {
        id: "local",
        name: "box",
        status: "ok",
        version: VERSION,
        noClient: true,
        platform: process.platform,
        stale: false,
        sessions: false,
      },
    ]);
  });
  test("an unknown host is 404", async () => {
    const response = await mk().app.request("/api/hosts/other/instances", { headers: authHeaders() });
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "unknown host" });
  });
  test("/api/hosts requires authentication", async () => {
    expect((await mk().app.request("/api/hosts")).status).toBe(401);
  });
});

describe("POST /update on the local host", () => {
  const withUpdate = (update?: { run(release?: string): Promise<UpdateReport> }) =>
    testHubApp({
      sshUsable,
      cfg,
      instances: fake().svc,
      userAuth: oidcLogin(cfg, oidc),
      ...(update ? { update } : {}),
    });
  const update = async (app: App, body: unknown = {}) =>
    await app.request("/api/hosts/local/update", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify(body),
    });

  test("without an updater it is 501", async () => {
    const response = await update(withUpdate());
    expect(response.status).toBe(501);
    expect(await response.json()).toEqual({ error: "update is not available on this host" });
  });

  test("a restarting report is 202; the other reports are 200", async () => {
    const reports: UpdateReport[] = [
      { status: "restarting", from: "1", to: "2", clients: [] },
      { status: "up-to-date", from: "2", clients: [] },
      { status: "clients-only", from: "2", clients: [{ path: "/usr/local/bin/claude-rc", status: "updated" }] },
      { status: "failed", from: "2", clients: [], error: "the checksum does not match" },
    ];

    for (const [report, status] of reports.map((item, index) => [item, index === 0 ? 202 : 200] as const)) {
      const response = await update(withUpdate({ run: () => Promise.resolve(report) }));
      expect([report.status, response.status]).toEqual([report.status, status]);
      expect(await response.json()).toEqual(report);
    }
  });

  test("a refusal keeps its status and message; another error is 500 with its message", async () => {
    const busy = await update(
      withUpdate({ run: fails(new UpdateRefused(409, "another update is running on this machine")) }),
    );
    expect(busy.status).toBe(409);
    expect(await busy.json()).toEqual({ error: "another update is running on this machine" });
    const bad = await update(
      withUpdate({ run: fails(new UpdateRefused(400, "release must be a version tag such as v1.2.3")) }),
    );
    expect(bad.status).toBe(400);
    const err = console.error;

    console.error = () => {};

    let boom: Response;

    try {
      boom = await update(withUpdate({ run: fails(new Error("disk full")) }));
    } finally {
      console.error = err;
    }

    expect(boom.status).toBe(500);
    expect(await boom.json()).toEqual({ error: "disk full" });
  });

  test("GET /node returns ok, name and version", async () => {
    const response = await withUpdate().request("/api/hosts/local/node", { headers: authHeaders() });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      name: cfg.name,
      version: VERSION,
      platform: process.platform,
      clone: false,
      clients: [],
    });
  });
});

describe("clone routes", () => {
  const calls: unknown[][] = [];
  const cloner = {
    cloneStart: (input: object) => {
      calls.push(["clone", input]);
      return Promise.resolve({ id: "c".repeat(32), path: "/r/x" });
    },
    cloneStatus: (id: string) => {
      if (id === "b".repeat(32)) return Promise.reject(new HttpError(404, "unknown clone"));
      return Promise.resolve({ state: "done", path: "/r/x" });
    },
    repos: (name?: string) => {
      calls.push(["repos", name]);
      return Promise.resolve({ groups: [{ owner: "o", repos: [] }] });
    },
    loginStart: (name?: string) => {
      calls.push(["start", name]);
      return Promise.resolve({ id: "a".repeat(32), code: "ABCD-1234", url: "https://github.com/login/device" });
    },
    loginStatus: (id: string) => {
      if (id === "b".repeat(32)) return Promise.reject(new HttpError(404, "unknown login"));
      return Promise.resolve({ state: "failed", error: "denied" });
    },
    activeClones: () => [],
  };
  const withCloner = () =>
    testHubApp({
      sshUsable,
      cfg,
      instances: fake().svc,
      userAuth: oidcLogin(cfg, oidc),
      cloner: cloner as never,
    });
  const base = "/api/hosts/local";
  const reqWith = async (
    app: App,
    method: string,
    route: string,
    init: { body?: unknown; headers?: ReturnType<typeof authHeaders> },
  ) =>
    await app.request(base + route, {
      method,
      headers: init.headers ?? authHeaders(),
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    });
  const req = (app: App, method: string, route: string, body?: unknown) => reqWith(app, method, route, { body });

  test("each route returns the cloner's result", async () => {
    calls.length = 0;
    const app = withCloner();
    const cloned = await req(app, "POST", "/clone", { repo: "o/x", parent: "/r", user: "alice", junk: 1 });
    expect([cloned.status, await cloned.json()]).toEqual([202, { id: "c".repeat(32), path: "/r/x" }]);
    expect(calls[0]).toEqual(["clone", { repo: "o/x", parent: "/r", user: "alice" }]);
    const status = await req(app, "GET", `/clone/${"c".repeat(32)}`);
    expect([status.status, await status.json()]).toEqual([200, { state: "done", path: "/r/x" }]);
    const repos = await req(app, "GET", "/github/repos?user=alice");
    expect([repos.status, await repos.json()]).toEqual([200, { groups: [{ owner: "o", repos: [] }] }]);
    expect(calls[1]).toEqual(["repos", "alice"]);
    const login = await req(app, "POST", "/github/login", { user: "alice" });
    expect([login.status, await login.json()]).toEqual([
      202,
      { id: "a".repeat(32), code: "ABCD-1234", url: "https://github.com/login/device" },
    ]);
    expect(calls[2]).toEqual(["start", "alice"]);
    const loginStatus = await req(app, "GET", `/github/login/${"a".repeat(32)}`);
    expect([loginStatus.status, await loginStatus.json()]).toEqual([200, { state: "failed", error: "denied" }]);
  });
  test("login without a body object field means no user; repos without user passes undefined", async () => {
    calls.length = 0;
    const app = withCloner();
    expect((await req(app, "POST", "/github/login", {})).status).toBe(202);
    expect((await req(app, "GET", "/github/repos")).status).toBe(200);
    expect(calls).toEqual([
      ["start", undefined],
      ["repos", undefined],
    ]);
  });
  test("validation and error cases", async () => {
    const app = withCloner();
    expect((await req(app, "POST", "/clone", { repo: "o/x" })).status).toBe(400);
    const empty = await req(app, "GET", "/github/repos?user=");
    expect([empty.status, await empty.json()]).toEqual([400, { error: "user must not be empty" }]);
    const bad = await req(app, "GET", "/github/login/xyz");
    expect([bad.status, await bad.json()]).toEqual([400, { error: "invalid login id" }]);
    expect((await req(app, "GET", `/github/login/${"b".repeat(32)}`)).status).toBe(404);
    const badClone = await req(app, "GET", "/clone/xyz");
    expect([badClone.status, await badClone.json()]).toEqual([400, { error: "invalid clone id" }]);
    const unknown = await req(app, "GET", `/clone/${"b".repeat(32)}`);
    expect([unknown.status, await unknown.json()]).toEqual([404, { error: "unknown clone" }]);
    expect((await req(app, "POST", "/github/login", [])).status).toBe(400);
  });
  test("POST routes need a JSON content type", async () => {
    const app = withCloner();
    const plain = { cookie, "content-type": "text/plain" };
    expect((await reqWith(app, "POST", "/clone", { body: { repo: "o/x", parent: "/r" }, headers: plain })).status).toBe(
      415,
    );
    expect((await reqWith(app, "POST", "/github/login", { body: {}, headers: plain })).status).toBe(415);
  });
  test("/node reports clone: true", async () => {
    expect((await bodyOf(await req(withCloner(), "GET", "/node"))).clone).toBe(true);
  });
  test("a start in or under a folder with a running clone gives 409 before start is called", async () => {
    const cloning = join(root, "cloning");
    await mkdir(join(cloning, "deep"), { recursive: true });
    await mkdir(join(root, "cloning-sibling"), { recursive: true });
    const faked = fake();
    const app = testHubApp({
      sshUsable,
      cfg,
      instances: faked.svc,
      userAuth: oidcLogin(cfg, oidc),
      cloner: { ...cloner, activeClones: () => [cloning] } as never,
    });

    for (const path of [cloning, join(cloning, "deep"), join(cloning, "deep", "..")]) {
      const response = await post(app, { path, addTrust: true });
      expect([response.status, await response.json()]).toEqual([
        409,
        { error: "a clone is still running in that folder" },
      ]);
    }

    expect(faked.calls.filter((call) => call[0] === "start")).toEqual([]);
    // A sibling whose name starts the same way is not inside the clone.
    expect((await post(app, { path: join(root, "cloning-sibling") })).status).toBe(201);
    // A path that does not resolve goes to start, which gives its own error.
    expect((await post(app, { path: "/nonexistent/x" })).status).toBe(201);
    expect(faked.calls.filter((call) => call[0] === "start").length).toBe(2);
  });

  test("with no running clone, start is called as before", async () => {
    const faked = fake();
    const app = testHubApp({
      sshUsable,
      cfg,
      instances: faked.svc,
      userAuth: oidcLogin(cfg, oidc),
      cloner: cloner as never,
    });
    expect((await post(app, { path: join(root, "cloning") })).status).toBe(201);
  });

  test("without a cloner the routes are 404", async () => {
    const app = mk().app;

    for (const [method, route] of [
      ["POST", "/clone"],
      ["GET", `/clone/${"a".repeat(32)}`],
      ["GET", "/github/repos"],
      ["POST", "/github/login"],
      ["GET", `/github/login/${"a".repeat(32)}`],
    ]) {
      expect((await req(app, method, route, method === "POST" ? {} : undefined)).status).toBe(404);
    }
  });
});

describe("GET /api/latest", () => {
  const withLatest = (latest?: ReturnType<typeof createLatestRelease>) =>
    testHubApp({
      sshUsable,
      cfg,
      instances: fake().svc,
      userAuth: oidcLogin(cfg, oidc),
      ...(latest ? { latest } : {}),
    });
  const get = async (app: App) => await app.request("/api/latest", { headers: authHeaders() });

  test("returns the latest release", async () => {
    const body = { version: "0.8.3", checkedAt: "2026-11-09T00:00:00.000Z" };
    const response = await get(withLatest({ get: () => Promise.resolve(body), peek: () => body }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(body);
  });

  test("503 when GitHub cannot be reached and nothing is cached", async () => {
    const response = await get(
      withLatest({
        get: fails(new LatestError("offline")),
        peek: () => undefined,
      }),
    );
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "offline" });
  });

  test("without a session it is rejected", async () => {
    const latest = { get: () => Promise.resolve({ version: "1", checkedAt: "x" }), peek: () => undefined };
    const response = await withLatest(latest).request("/api/latest");
    expect(response.status).toBe(401);
  });

  test("501 without a latest cache", async () => {
    expect((await get(withLatest())).status).toBe(501);
  });
});

describe("GET /api/updates and /api/events", () => {
  const entry = (host: string): UpdateEntry => ({
    host,
    startedAt: "2026-11-09T00:00:00.000Z",
    startedBy: "a",
    from: "0.8.2",
    status: "running",
  });

  /** A record with its own hub bus: `emit` publishes `update.entry`, `count` gives its open subscriptions. */
  const fakeRecord = (initial: UpdateEntry[] = []) => {
    const bus = testHubBus();
    const rec = {
      bus,
      list: () => initial.map((item) => ({ ...item })),
      emit: (item: UpdateEntry) => {
        bus.publish("update.entry", item);
      },
      count: () => bus.open("update.entry"),
    };
    return rec;
  };

  const pres = (host: string, status: Presence["status"] = "online"): Presence => ({
    host,
    status,
    version: "1.0.0",
    at: "2026-11-09T00:00:00.000Z",
  });

  /** The presence on a hub bus: `emit` publishes `host.presence`, `count` gives its open subscriptions. */
  const fakePresence = (initial: Presence[], bus: TestHubBus) => {
    return {
      list: () => initial.map((item) => ({ ...item })),
      emit: (item: Presence) => {
        bus.publish("host.presence", item);
      },
      count: () => bus.open("host.presence"),
    };
  };

  const mkApp = (rec?: ReturnType<typeof fakeRecord>, keepaliveMs?: number, extra: Record<string, unknown> = {}) =>
    testHubApp({
      sshUsable,
      cfg,
      instances: fake().svc,
      userAuth: oidcLogin(cfg, oidc),
      ...(rec ? { updates: rec as unknown as UpdateRecord, bus: rec.bus } : {}),
      ...(keepaliveMs ? { keepaliveMs } : {}),
      ...extra,
    });

  const readUntil = async (reader: ReadableStreamDefaultReader<Uint8Array>, pattern: RegExp) => {
    const decoder = new TextDecoder();
    let text = "";

    while (!pattern.test(text)) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value);
    }

    return text;
  };

  const gone = async (...counts: (() => number)[]) => {
    for (let attempt = 0; attempt < 50 && counts.some((count) => count() > 0); attempt++) await Bun.sleep(10);
  };

  const CLI_TOKEN = "cli-token";
  const cliAuth: MiddlewareHandler = (context, next) =>
    context.req.header("authorization") === `Bearer ${CLI_TOKEN}`
      ? (context.set("user" as never, user as never), next())
      : Promise.resolve(context.json({ error: "unauthorized" }, 401));
  const withCli = {
    cli: {
      issuer: "https://i",
      clientId: "c",
      auth: cliAuth,
      makeClient: (() => undefined) as never,
      enrollment: { hubKeys: [] },
    },
  };
  const routes: [string, () => Record<string, string>][] = [
    ["/api/events", () => authHeaders()],
    ["/cli/api/events", () => ({ authorization: `Bearer ${CLI_TOKEN}` })],
  ];

  test("GET /api/updates returns the list", async () => {
    const response = await mkApp(fakeRecord([entry("nas")])).request("/api/updates", { headers: authHeaders() });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([entry("nas")]);
  });

  for (const [url, hdr] of routes) {
    test(`${url}: snapshot first with updates, logs and presence, then update, log and presence events; cancel removes every listener`, async () => {
      const rec = fakeRecord([entry("nas")]);
      const log = new UpdateLog({ bus: rec.bus });
      log.add("nas", "hello", "2026-11-09T00:00:01.000Z");
      const presence = fakePresence([pres("nas")], rec.bus);
      const app = mkApp(rec, undefined, { updateLog: log, presence, ...withCli });
      // The session store of the app listens to presence for as long as the app lives: only the streams count here.
      const held = presence.count();
      const streams = () => presence.count() - held;
      const first = await app.request(url, { headers: hdr() });
      expect(first.status).toBe(200);
      expect(first.headers.get("content-type")).toContain("text/event-stream");
      expect(first.headers.get("cache-control")).toBe("no-cache");
      // HTTP/2 forbids connection-specific headers. A proxy that forwards them makes a browser fail with ERR_HTTP2_PROTOCOL_ERROR.
      expect(first.headers.get("transfer-encoding")).toBeNull();
      expect(first.headers.get("connection")).toBeNull();
      const second = await app.request(url, { headers: hdr() });
      const reader = defined(first.body).getReader();
      const reader2 = defined(second.body).getReader();
      const snap = `event: snapshot\ndata: ${JSON.stringify({ updates: [entry("nas")], logs: { nas: [{ line: "hello", at: "2026-11-09T00:00:01.000Z" }] }, presence: [pres("nas")] })}\n\n`;
      expect(await readUntil(reader, /\n\n/)).toBe(snap);
      expect(await readUntil(reader2, /\n\n/)).toBe(snap);
      expect([rec.count(), streams()]).toEqual([2, 2]);
      rec.emit(entry("box"));
      log.add("box", "line 1", "2026-11-09T00:00:02.000Z");
      presence.emit(pres("box", "offline"));

      for (const each of [reader, reader2]) {
        const text = await readUntil(each, /event: presence\ndata: .*\n\n/);
        expect(text).toBe(
          `event: update\ndata: ${JSON.stringify(entry("box"))}\n\n` +
            `event: log\ndata: ${JSON.stringify({ host: "box", line: "line 1", at: "2026-11-09T00:00:02.000Z" })}\n\n` +
            `event: presence\ndata: ${JSON.stringify(pres("box", "offline"))}\n\n`,
        );
      }

      await reader.cancel();
      await reader2.cancel();
      const lines = () => rec.bus.open("update.log");
      await gone(rec.count, streams, lines);
      expect([rec.count(), streams(), lines()]).toEqual([0, 0, 0]);
    });

    test(`${url}: without updateLog and presence the snapshot has empty logs and presence`, async () => {
      const response = await mkApp(fakeRecord(), undefined, withCli).request(url, { headers: hdr() });
      const reader = defined(response.body).getReader();
      expect(await readUntil(reader, /\n\n/)).toBe(
        `event: snapshot\ndata: ${JSON.stringify({ updates: [], logs: {}, presence: [] })}\n\n`,
      );
      await reader.cancel();
    });

    test(`${url}: a keepalive comment arrives on the interval`, async () => {
      const response = await mkApp(fakeRecord([entry("nas")]), 20, withCli).request(url, { headers: hdr() });
      const reader = defined(response.body).getReader();
      const text = await readUntil(reader, /: keepalive\n\n/);
      expect(text).toStartWith(
        `event: snapshot\ndata: ${JSON.stringify({ updates: [entry("nas")], logs: {}, presence: [] })}\n\n`,
      );
      await reader.cancel();
    });

    test(`${url}: closeStreams ends the stream with a proper end of body`, async () => {
      const app = mkApp(fakeRecord(), undefined, withCli);
      const response = await app.request(url, { headers: hdr() });
      const reader = defined(response.body).getReader();
      await readUntil(reader, /\n\n/);
      closeStreams(app);
      let done = false;
      for (let attempt = 0; attempt < 20 && !done; attempt++) done = (await reader.read()).done;
      expect(done).toBe(true);
    });

    test(`${url}: without a login it is 401`, async () => {
      expect((await mkApp(fakeRecord(), undefined, withCli).request(url)).status).toBe(401);
    });

    test(`${url}: 501 without an update record`, async () => {
      expect((await mkApp(undefined, undefined, withCli).request(url, { headers: hdr() })).status).toBe(501);
    });
  }

  test("GET /api/updates without a session is rejected", async () => {
    expect((await mkApp(fakeRecord()).request("/api/updates")).status).toBe(401);
  });

  test("GET /api/updates/history returns the history, needs a session and answers 501 without one", async () => {
    const history = {
      list: () => ({ nas: [{ entry: { ...entry("nas"), status: "updated" }, lines: [{ line: "hi", at: "t" }] }] }),
    };
    const response = await mkApp(fakeRecord(), undefined, { history }).request("/api/updates/history", {
      headers: authHeaders(),
    });
    expect(response.status).toBe(200);
    expect(((await response.json()) as { nas: { lines: { line: string }[] }[] }).nas[0].lines[0].line).toBe("hi");
    expect((await mkApp(fakeRecord(), undefined, { history }).request("/api/updates/history")).status).toBe(401);
    expect((await mkApp(fakeRecord()).request("/api/updates/history", { headers: authHeaders() })).status).toBe(501);
  });

  test("501 without an update record for /api/updates", async () => {
    expect((await mkApp().request("/api/updates", { headers: authHeaders() })).status).toBe(501);
  });
});
