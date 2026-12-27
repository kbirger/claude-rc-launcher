import type { MiddlewareHandler } from "hono";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type { UserAuthStrategy } from "../../../src/auth/user";
import type { Config, HostConfig } from "../../../src/config/parse";
import { sshService } from "../../../src/dependency-injection/ssh";
import type { HostClient } from "../../../src/hosts/client";
import { HostRegistry } from "../../../src/hosts/HostRegistry";
import { requiredRole } from "../../../src/roles";
import { MANAGED_KEY_FILE } from "../../../src/ssh/constants";
import { GrantStore } from "../../../src/ssh/hub/GrantStore";
import { SshKeys } from "../../../src/ssh/hub/SshKeys";
import { SshKeyStore } from "../../../src/ssh/hub/SshKeyStore";
import type { SshService } from "../../../src/ssh/hub/SshService";
import { SshVaultStore } from "../../../src/ssh/hub/SshVaultStore";
import { newRecovery } from "../../../src/ssh/hub/wrap";
import { installNotes, TargetStore } from "../../../src/ssh/TargetStore";
import { noMaintenanceSsh } from "../../fakemachine";
import { fakeTimers } from "../../faketimers";
import { defined } from "../../support";
import { testHubApp } from "../../wiring";
import { fakeRunner } from "../hub/fakerunner";
import { memoryKeys, setUpVault } from "../vaultkeys";

const cfg = {
  mode: "hub",
  name: "h",
  port: 1,
  host: "x",
  publicUrl: "https://h.example",
  roots: ["/tmp"],
  hosts: [],
  stateDir: "/tmp/sshapi-test-unused",
} as unknown as Config;
const stub = new Proxy({}, { get: () => () => Promise.resolve({}) }) as never;
const instances = {
  list: () => Promise.resolve([]),
  users: () => Promise.resolve({ selectable: false, default: "u", users: [] }),
  trustFilter: () => Promise.resolve(() => true),
} as never;

const SECRET = Buffer.from("correct horse").toString("base64url");
const WRONG = Buffer.from("wrong").toString("base64url");
const unlock = { method: "passphrase", secret: SECRET };
const wrongUnlock = { method: "passphrase", secret: WRONG };
const PASSKEY = { method: "prf", secret: Buffer.alloc(32, 4).toString("base64url"), credentialId: "c1" };
const HOST_KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHostKeyHostKeyHostKeyHostKeyHostKeyHostKeyHost";

/** A strategy that takes the role from the header `x-role`. */
const byHeader: UserAuthStrategy = {
  middleware: (async (context, next) => {
    const role = context.req.header("x-role");
    context.set("user" as never, { sub: "u1", name: "Ann", username: "ann", ...(role ? { role } : {}) } as never);
    await next();
  }) satisfies MiddlewareHandler,
};

/** The maintenance record in an answer. */
interface MaintenanceAnswer {
  id: string;
}

/** The result of a retire step in an answer. */
interface RetiredAnswer {
  line?: unknown;
  detail?: unknown;
  comments?: unknown;
}

/** A parsed answer body: the fields that the tests read. Each one is optional, because an answer holds only some. */
interface Body {
  error?: unknown;
  detail?: unknown;
  script?: unknown;
  installLine?: unknown;
  publicLine?: string;
  fingerprint?: string;
  salt?: unknown;
  recoveryCode?: unknown;
  hasKeys?: unknown;
  setUp?: unknown;
  state?: unknown;
  shell?: unknown;
  notes?: unknown;
  targets?: unknown;
  nodes?: unknown[];
  lineUpdated?: unknown;
  pushed?: unknown;
  pendingRewrap?: unknown;
  pendingProvisionerRewrap?: unknown;
  staleProvisioners?: unknown;
  maintenance?: MaintenanceAnswer;
  retired?: RetiredAnswer;
  /** Answers also hold other fields, which the tests compare as a whole. */
  [key: string]: unknown;
}

interface Call {
  method: string;
  path: string;
  json?: unknown;
}

/** A node that records each call and answers 204, or what `replies` says for `METHOD path` (exact, or `:id` in a path). */
function fakeNode(replies: Record<string, { status: number; body?: unknown } | Error> = {}) {
  const calls: Call[] = [];
  const client: HostClient = {
    call: (method, path, options) => {
      calls.push({ method, path, ...(options?.json !== undefined ? { json: options.json } : {}) });
      const key = `${method} ${path}`;
      const found = Object.entries(replies).find(
        ([pattern]) => pattern === key || new RegExp(`^${pattern.replace(/:[a-z]+/g, "[^/]+")}$`).test(key),
      )?.[1];
      if (found instanceof Error) return Promise.reject(found);
      return Promise.resolve({ status: found?.status ?? 204, body: found?.body ?? null });
    },
    stream: () => Promise.reject(new Error("no stream")),
  };
  return { calls, client, paths: () => calls.map((call) => `${call.method} ${call.path}`) };
}

const hostConfig = (id: string, address: string): HostConfig => ({
  id,
  name: id,
  url: `https://${address}:8443`,
  ca: "",
  auth: { type: "token", token: "x" } as never,
});

/** A string field of a body. */
const str = (value: unknown): string => (typeof value === "string" ? value : "");

/** A call to the API, as `setup` makes it. */
type ApiCall = (method: string, path: string, role?: string, body?: unknown) => Promise<{ status: number; body: Body }>;

/** Begins a slot and gives the body that finishes it, with `extra` added. */
async function newSlot(call: ApiCall, type = "passphrase", secret = SECRET, extra: Record<string, unknown> = {}) {
  const begun = await call("POST", "/unlock/slots/begin", "admin", { type, name: type });
  return { id: str(begun.body.id), secret, ...extra };
}

const flush = async () => {
  for (let round = 0; round < 6; round++) await new Promise((resolve) => setImmediate(resolve));
};

const logs: string[] = [];
spyOn(console, "log").mockImplementation((...args: unknown[]) => {
  logs.push(args.map(String).join(" "));
});
afterEach(() => {
  logs.length = 0;
});

interface SetupOptions {
  setUp?: boolean;
  /** The first slot: the passphrase `SECRET` by default, or the passkey `PASSKEY`. */
  firstSlot?: "passphrase" | "passkey";
  /** Keys made by the test, used as they are. */
  keys?: SshKeys;
  replies?: Record<string, { status: number; body?: unknown } | Error>;
  replies2?: Record<string, { status: number; body?: unknown } | Error>;
  /** The hub host `local` with SSH wiring, a fake ssh runner and the replies of `local`. For the provisioner. */
  local?: {
    replies?: Record<string, { status: number; body?: unknown } | Error>;
    runner?: ReturnType<typeof fakeRunner>;
    commitTimeoutMs?: number;
  };
}

/** The SSH service wiring of the hub host `local`: a fake ssh runner and the timers. None without `local`. */
const localSshDeps = (
  local: SetupOptions["local"],
  runner: ReturnType<typeof fakeRunner>,
  timers: ReturnType<typeof fakeTimers>,
) =>
  local
    ? {
        runSsh: runner.runner,
        hasSsh: () => true,
        localReady: () => true,
        timers,
        ...(local.commitTimeoutMs !== undefined ? { commitTimeoutMs: local.commitTimeoutMs } : {}),
      }
    : {};

/** The keys of `setup`: the keys of the test, or keys in memory with the first slot of `options`. */
async function setupKeys(options: SetupOptions): Promise<{ keys: SshKeys; recovery: { code: string } }> {
  if (options.keys) return { keys: options.keys, recovery: { code: "" } };
  const keys = memoryKeys();
  if (options.setUp === false) return { keys, recovery: { code: "" } };
  const first =
    options.firstSlot === "passkey"
      ? { method: "prf" as const, secret: Buffer.from(PASSKEY.secret, "base64url"), credentialId: PASSKEY.credentialId }
      : { method: "passphrase" as const, secret: Buffer.from(SECRET, "base64url") };
  return { keys, recovery: { code: await setUpVault(keys, first) } };
}

async function setup(options: SetupOptions = {}) {
  const timers = fakeTimers(1_000_000);
  const node1 = fakeNode(options.replies);
  const node2 = fakeNode(options.replies2);
  const local = fakeNode({
    "POST /api/ssh/grants": { status: 200, body: { socket: "/run/rc-ssh/maintenance/g.sock", config: MAINT_CONFIG } },
    ...options.local?.replies,
  });
  const runner = options.local?.runner ?? fakeRunner();
  const nodes: Record<string, ReturnType<typeof fakeNode>> = {
    node1,
    node2,
    ...(options.local ? { local } : {}),
  };
  const { keys, recovery } = await setupKeys(options);
  const targets = new TargetStore();
  const hook: { service?: SshService } = {};
  const grants = new GrantStore({
    now: () => timers.now(),
    timers,
    audit: () => {},
    onEnd: (grant) => hook.service?.onGrantEnd(grant),
  });
  const service = sshService({
    keys,
    targets,
    grants,
    client: (hostId) => (nodes as Partial<typeof nodes>)[hostId]?.client,
    audit: options.local ? (line) => logs.push(line) : () => {},
    runSsh: noMaintenanceSsh,
    maintenanceNode: "local",
    ...localSshDeps(options.local, runner, timers),
  });
  hook.service = service;
  const configs = [hostConfig("node1", "192.168.1.10"), hostConfig("node2", "192.168.1.20")];
  const hosts = HostRegistry.memory(
    configs,
    new Map([
      ["node1", node1.client],
      ["node2", node2.client],
    ]),
  );
  const app = testHubApp({
    sshUsable: () => Promise.resolve(true),
    cfg,
    instances,
    userAuth: byHeader,
    cloner: stub,
    update: stub,
    latest: stub,
    releaseList: stub,
    updates: stub,
    history: stub,
    updateLog: stub,
    hosts,
    presence: { list: () => [] },
    ssh: { service, keys, targets, grants, ...(options.local ? { local: true } : {}) },
    cli: {
      issuer: "https://i",
      clientId: "c",
      auth: byHeader.middleware,
      makeClient: () => stub,
      enrollment: { hubKeys: [] },
    },
  });

  /** A call to the routes under `prefix`. */
  const callUnder =
    (prefix: string) =>
    async (method: string, path: string, role = "admin", body?: unknown) => {
      const response = await app.request(`${prefix}${path}`, {
        method,
        headers: { "content-type": "application/json", "x-role": role },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await response.text();
      // The one place that gives the parsed answer its type.
      return { status: response.status, body: (text ? JSON.parse(text) : {}) as Body, text };
    };

  const call = callUnder("/api/ssh");
  const cliCall = callUnder("/cli/api/ssh");

  /** A target that is ready for a grant: node access, a key, a pinned host key. */
  const readyTarget = async (id = "nas") => {
    await call("PUT", "/nodes/node1", "admin", { enabled: true, sourceAddress: "192.168.1.10" });
    await call("POST", "/targets", "admin", {
      id,
      address: "10.0.0.5",
      port: 2222,
      account: "root",
      systemType: "linux",
      nodes: ["node1"],
    });
    expect((await call("POST", `/targets/${id}/key`)).status).toBe(200);
    expect((await call("POST", `/targets/${id}/pin`, "admin", { hostKey: HOST_KEY })).status).toBe(200);
    await targets.setState(id, "ready");
  };

  const request = async (targetId = "nas", requestId = "req1") => {
    service.onNodeEvent("node1", "ssh.request", { requestId, instanceId: "inst1", targetId });
    await flush();
    const found = grants.list().find((item) => item.requestId === requestId);
    if (!found) throw new Error("the grant was not made");
    return found;
  };

  /**
   * An external target with a main key, a pinned host key, a provisioner key and an installed script, `ready`. The
   * nodes node1, node2 and local have access with a source address. The fake target holds the main line.
   */
  const provisionerTarget = async (
    id = "nas",
    nodeList: string[] = ["node1", "node2"],
    systemType: "linux" | "dropbear" = "linux",
  ) => {
    await call("PUT", "/nodes/node1", "admin", { enabled: true, sourceAddress: "192.168.1.10" });
    await call("PUT", "/nodes/node2", "admin", { enabled: true, sourceAddress: "192.168.1.20" });
    await call("PUT", "/nodes/local", "admin", { enabled: true, sourceAddress: LOCAL_SOURCE });
    await call("POST", "/targets", "admin", {
      id,
      address: "10.0.0.5",
      account: "u",
      systemType,
      nodes: nodeList,
    });
    expect((await call("POST", `/targets/${id}/key`)).status).toBe(200);
    expect((await call("POST", `/targets/${id}/pin`, "admin", { hostKey: HOST_KEY })).status).toBe(200);
    expect((await call("POST", `/targets/${id}/provisioner-key`)).status).toBe(200);
    const installed = await call("POST", `/targets/${id}/provisioner-installed`, "admin", {
      script:
        systemType === "dropbear"
          ? `/jffs/scripts/claude-rc-provisioner-${id}.sh`
          : `/home/u/.claude-rc/provisioner-${id}.sh`,
    });
    expect(installed.status).toBe(200);
    await targets.setState(id, "ready");
    runner.setPresent(true, targets.sourcesOf({ nodes: nodeList }).join(","));
  };

  return {
    app,
    call,
    cliCall,
    keys,
    targets,
    grants,
    service,
    node1,
    node2,
    local,
    runner,
    timers,
    readyTarget,
    provisionerTarget,
    request,
    recovery,
  };
}

const LOCAL_SOURCE = "192.168.1.103";
const MAINT_CONFIG = "/run/rc-ssh/maintenance/g.config";

const ROLES: [string, string, "write" | "admin"][] = [
  ["GET", "/ssh/status", "write"],
  ["GET", "/ssh/targets", "write"],
  ["GET", "/ssh/grants", "write"],
  ["POST", "/ssh/setup", "admin"],
  ["POST", "/ssh/recovery/begin", "admin"],
  ["POST", "/ssh/targets/:id/rewrap", "admin"],
  ["GET", "/ssh/unlock", "admin"],
  ["POST", "/ssh/unlock/slots/begin", "admin"],
  ["POST", "/ssh/unlock/slots", "admin"],
  ["POST", "/ssh/unlock/slots/pending", "admin"],
  ["POST", "/ssh/unlock/slots/:id/confirm", "admin"],
  ["DELETE", "/ssh/unlock/slots/:id", "admin"],
  ["POST", "/ssh/unlock/rotate", "admin"],
  ["POST", "/ssh/unlock/migrate", "admin"],
  ["PUT", "/ssh/nodes/:host", "admin"],
  ["POST", "/ssh/targets", "admin"],
  ["GET", "/ssh/targets/:id", "admin"],
  ["PATCH", "/ssh/targets/:id", "admin"],
  ["DELETE", "/ssh/targets/:id", "admin"],
  ["GET", "/ssh/targets/:id/salt", "admin"],
  ["POST", "/ssh/targets/:id/key", "admin"],
  ["POST", "/ssh/targets/:id/provisioner-key", "admin"],
  ["DELETE", "/ssh/targets/:id/provisioner-key", "admin"],
  ["POST", "/ssh/targets/:id/scan", "admin"],
  ["POST", "/ssh/targets/:id/pin", "admin"],
  ["POST", "/ssh/targets/:id/pin-managed", "admin"],
  ["GET", "/ssh/targets/:id/provision", "admin"],
  ["POST", "/ssh/targets/:id/authorize", "admin"],
  ["POST", "/ssh/targets/:id/test", "admin"],
  ["GET", "/ssh/targets/:id/provisioner-install", "admin"],
  ["POST", "/ssh/targets/:id/provisioner-installed", "admin"],
  ["POST", "/ssh/targets/:id/reinstall", "admin"],
  ["POST", "/ssh/grants/:id/approve", "admin"],
  ["POST", "/ssh/grants/:id/deny", "admin"],
  ["POST", "/ssh/grants/:id/revoke", "admin"],
];

describe("roles", () => {
  test("every ssh route has a row in RULES with the role above", async () => {
    for (const [method, path, role] of ROLES)
      expect([method, path, requiredRole(method, path.replace(/:[a-z]+/g, "x"))]).toEqual([method, path, role]);

    const { app } = await setup();
    const mounted = app.routes
      .filter((item) => item.method !== "ALL" && /^\/api\/ssh\/.+/.test(item.path))
      .map((item) => `${item.method} ${item.path.slice("/api".length)}`);
    const known = new Set(ROLES.map(([method, path]) => `${method} ${path}`));
    expect(mounted.filter((entry) => !known.has(entry))).toEqual([]);

    for (const entry of known) expect(mounted).toContain(entry);
  });

  test("a write user gets 403 on approve", async () => {
    const { call, grants, readyTarget, request } = await setup();
    await readyTarget();
    const grant = await request();
    expect((await call("POST", `/grants/${grant.id}/approve`, "write", { unlock })).status).toBe(403);
    expect((await call("POST", "/targets", "write", {})).status).toBe(403);
    expect(grants.get(grant.id)?.state).toBe("pending");
    expect((await call("GET", "/grants", "write")).status).toBe(200);
    expect((await call("GET", "/targets", "write")).status).toBe(200);
    expect((await call("GET", "/status", "write")).status).toBe(200);
    expect((await call("GET", "/targets/nas", "write")).status).toBe(403);
    expect((await call("POST", "/targets/nas/provisioner-key", "write")).status).toBe(403);
    expect((await call("POST", "/targets/nas/provisioner-key", "read")).status).toBe(403);
  });

  test("the same routes answer under /cli/api/ssh", async () => {
    const { cliCall } = await setup({ setUp: false });
    const status = await cliCall("GET", "/status", "write");
    expect(status.status).toBe(200);
    expect(status.body.setUp).toBe(false);
    expect((await cliCall("POST", "/unlock/slots/begin", "write", { type: "passphrase", name: "x" })).status).toBe(403);
    const made = await cliCall("POST", "/setup", "admin", await newSlot(cliCall));
    expect(made.status).toBe(200);
    expect(typeof made.body.recoveryCode).toBe("string");
    expect((await cliCall("GET", "/targets", "admin")).status).toBe(200);
  });
});

describe("setup", () => {
  test("GET /status before setup says not set up", async () => {
    const { call } = await setup({ setUp: false });
    const status = await call("GET", "/status");
    expect(status).toMatchObject({ status: 200, body: { setUp: false, otherSlots: [] } });
    expect(status.body.nodes).toEqual([
      { host: "node1", enabled: false, sourceAddress: "" },
      { host: "node2", enabled: false, sourceAddress: "" },
    ]);

    for (const [method, path] of [
      ["GET", "/targets"],
      ["POST", "/targets"],
      ["GET", "/grants"],
      ["PUT", "/nodes/node1"],
      ["POST", "/grants/x/approve"],
      ["GET", "/targets/nas/salt"],
      ["POST", "/recovery/begin"],
      ["GET", "/unlock"],
      ["POST", "/unlock/rotate"],
      ["POST", "/unlock/migrate"],
    ] as const) {
      const answer = await call(method, path, "admin", {});
      expect([method, path, answer.status, answer.body.error]).toEqual([method, path, 409, "SSH access is not set up"]);
    }
  });

  test("POST /setup returns a recovery code once and a second call gives 409", async () => {
    const { call, keys } = await setup({ setUp: false });
    const passkey = await newSlot(call, "prf", Buffer.alloc(32, 1).toString("base64url"));
    // A passkey slot needs its credential id, and an unknown slot id is refused.
    expect((await call("POST", "/setup", "admin", passkey)).status).toBe(400);
    expect((await call("POST", "/setup", "admin", { ...passkey, id: "nope", credentialId: "Y3JlZA" })).status).toBe(
      400,
    );
    expect((await call("POST", "/unlock/slots/begin", "admin", { type: "nope", name: "x" })).status).toBe(400);
    expect(keys.isSetUp()).toBe(false);
    const first = await call("POST", "/setup", "admin", { ...passkey, credentialId: "Y3JlZA" });
    expect(first.status).toBe(200);
    expect(first.body.recoveryCode).toMatch(/^[A-Z2-7]{4}(-[A-Z2-7]{1,4})+$/);
    const second = await call("POST", "/setup", "admin", await newSlot(call));
    expect(second.status).toBe(409);
    expect(second.text).not.toContain(first.body.recoveryCode);
    const status = await call("GET", "/status");
    expect(status.body).toMatchObject({ setUp: true, method: "prf", credentialId: "Y3JlZA", vaultVersion: 2 });
    expect(status.body.slots).toMatchObject([{ id: passkey.id, type: "prf", name: "prf", credentialId: "Y3JlZA" }]);
    expect(status.text).not.toContain(first.body.recoveryCode);
  });

  test("PUT /nodes/:host stores the access, refuses an unknown host, and pushes the targets to the node", async () => {
    const { call, targets, node1 } = await setup();
    expect((await call("PUT", "/nodes/ghost", "admin", { enabled: true, sourceAddress: "10.0.0.1" })).status).toBe(404);
    expect((await call("PUT", "/nodes/node1", "admin", { enabled: "yes", sourceAddress: "x" })).status).toBe(400);
    const done = await call("PUT", "/nodes/node1", "admin", { enabled: true, sourceAddress: "192.168.1.10" });
    expect(done.status).toBe(200);
    expect(targets.nodeAccess("node1")).toEqual({ enabled: true, sourceAddress: "192.168.1.10" });
    expect(node1.paths()).toEqual(["PUT /api/ssh/targets"]);
    expect(defined((await call("GET", "/status")).body.nodes)[0]).toEqual({
      host: "node1",
      enabled: true,
      sourceAddress: "192.168.1.10",
    });
  });
});

describe("targets", () => {
  test("POST /targets for the host local never takes the address from the public URL", async () => {
    const { call, targets } = await setup();
    const body = { id: "self", account: "root", systemType: "linux", nodes: ["node1"], managedHost: "local" };
    const refused = await call("POST", "/targets", "admin", body);
    expect(refused.status).toBe(400);
    expect(refused.text).toContain("give the address of this host: the hub cannot tell it");
    expect(targets.list()).toEqual([]);

    await targets.setNodeAccess("local", { enabled: true, sourceAddress: "192.168.1.5" });
    const made = await call("POST", "/targets", "admin", body);
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({ address: "192.168.1.5", managedHost: "local" });

    const explicit = await call("POST", "/targets", "admin", { ...body, id: "other", address: "10.1.1.1" });
    expect(explicit.body).toMatchObject({ address: "10.1.1.1" });
  });

  test("an id can be added again after a retire", async () => {
    const { call } = await setup();
    const body = { id: "nas", address: "10.0.0.5", account: "root", systemType: "linux", nodes: ["node1"] };
    expect((await call("POST", "/targets", "admin", body)).status).toBe(201);
    expect((await call("POST", "/targets", "admin", body)).status).toBe(409);
    expect((await call("DELETE", "/targets/nas")).status).toBe(200);
    expect((await call("GET", "/targets/nas")).status).toBe(404);
    const again = await call("POST", "/targets", "admin", { ...body, address: "10.0.0.6" });
    expect(again.status).toBe(201);
    expect(again.body).toMatchObject({ address: "10.0.0.6", state: "draft" });
  });

  test("POST /targets takes a key file for a managed linux target and stores it", async () => {
    const { call, targets } = await setup();
    const body = { id: "kf", account: "root", systemType: "linux", nodes: ["node1"], managedHost: "node2" };
    const made = await call("POST", "/targets", "admin", { ...body, keyFile: "authorized_keys2" });
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({ keyFile: "authorized_keys2" });
    expect(targets.get("kf")?.keyFile).toBe("authorized_keys2");
    const plain = await call("POST", "/targets", "admin", { ...body, id: "plain" });
    expect(plain.status).toBe(201);
    expect(plain.body).toMatchObject({ keyFile: MANAGED_KEY_FILE });
    const optOut = await call("POST", "/targets", "admin", { ...body, id: "old", keyFile: "authorized_keys" });
    expect(optOut.status).toBe(201);
    expect(optOut.body).not.toHaveProperty("keyFile");
  });

  test("POST /targets refuses a bad key file, an external target with one, and dropbear and windows with 400", async () => {
    const { call, targets } = await setup();
    const managed = { id: "kf", account: "root", systemType: "linux", nodes: ["node1"], managedHost: "node2" };
    const bad = [
      { ...managed, keyFile: "../x" },
      { ...managed, keyFile: "authorized_keys/../x" },
      { ...managed, keyFile: "known_hosts" },
      { ...managed, keyFile: 5 },
      { ...managed, keyFile: "authorized_keys2", systemType: "dropbear" },
      { ...managed, keyFile: "authorized_keys2", systemType: "windows" },
      {
        id: "ext",
        account: "root",
        systemType: "linux",
        nodes: ["node1"],
        address: "10.0.0.7",
        keyFile: "authorized_keys2",
      },
    ];
    for (const body of bad) expect((await call("POST", "/targets", "admin", body)).status).toBe(400);
    expect(targets.list()).toEqual([]);
  });

  test("POST /targets refuses a node that the hub does not know", async () => {
    const { call, targets } = await setup();
    const body = { id: "nas", address: "10.0.0.5", account: "root", systemType: "linux", nodes: ["node1", "gone"] };
    const refused = await call("POST", "/targets", "admin", body);
    expect([refused.status, refused.body.error]).toEqual([400, "no such host: gone"]);
    expect(targets.list()).toEqual([]);
  });

  test("POST /targets with managedHost and no address takes the address from the host", async () => {
    const { call, targets } = await setup();
    const made = await call("POST", "/targets", "admin", {
      id: "self",
      account: "root",
      systemType: "linux",
      nodes: ["node1"],
      managedHost: "node2",
    });
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({
      id: "self",
      address: "192.168.1.20",
      port: 22,
      managedHost: "node2",
      state: "draft",
    });
    expect(targets.get("self")?.address).toBe("192.168.1.20");
    const missing = await call("POST", "/targets", "admin", {
      id: "x",
      account: "root",
      systemType: "linux",
      nodes: [],
    });
    expect(missing.status).toBe(400);
    expect((await call("POST", "/targets", "admin", { ...made.body, id: "self" })).status).toBe(409);
  });

  test("POST /targets/:id/key returns the authorized_keys line with from and restrict", async () => {
    const { call, targets, keys } = await setup();
    await call("POST", "/targets", "admin", {
      id: "nas",
      address: "10.0.0.5",
      account: "root",
      systemType: "linux",
      nodes: ["node1"],
    });
    // No node has access yet: 409, and no key is made.
    expect((await call("POST", "/targets/nas/key")).status).toBe(409);
    expect(() => keys.publicLine("nas")).toThrow();
    await call("PUT", "/nodes/node1", "admin", { enabled: true, sourceAddress: "192.168.1.10" });
    const salt = await call("GET", "/targets/nas/salt");
    expect(salt.body).toMatchObject({ method: "passphrase" });
    expect(typeof salt.body.salt).toBe("string");
    const made = await call("POST", "/targets/nas/key");
    expect(made.status).toBe(200);
    expect(str(made.body.installLine)).toBe(`from="192.168.1.10",restrict ${str(made.body.publicLine)}`);
    // The same for a dropbear target: no from=, the four flags (a ruling of the owner).
    await call("POST", "/targets", "admin", {
      id: "rt",
      address: "10.0.0.6",
      account: "admin",
      systemType: "dropbear",
      nodes: ["node1"],
    });
    const router = await call("POST", "/targets/rt/key");
    expect(str(router.body.installLine)).toBe(
      `no-port-forwarding,no-agent-forwarding,no-X11-forwarding,no-pty ${str(router.body.publicLine)}`,
    );
    expect(router.body.notes).toContain(
      "This type covers Asuswrt-Merlin. Dropbear does not support from=, so the router does not limit this key by address.",
    );
    expect(made.body.publicLine).toMatch(/^ssh-ed25519 \S+ claude-rc:nas$/);
    expect(made.body.fingerprint).toMatch(/^SHA256:/);
    expect(targets.get("nas")?.keyFingerprint).toBe(made.body.fingerprint);
    // A second key for the same target is refused.
    expect((await call("POST", "/targets/nas/key")).status).toBe(409);
  });

  test("POST /targets/:id/key answers with the notes of the system type", async () => {
    const { call } = await setup();
    await call("POST", "/targets", "admin", {
      id: "nas",
      address: "10.0.0.5",
      account: "root",
      systemType: "synology",
      nodes: ["node1"],
    });
    await call("PUT", "/nodes/node1", "admin", { enabled: true, sourceAddress: "192.168.1.10" });
    const made = await call("POST", "/targets/nas/key");
    expect(made.status).toBe(200);
    expect(made.body.notes).toEqual(installNotes("synology"));
  });

  test("GET /targets/:id answers with the notes of the system type", async () => {
    const { call } = await setup();
    await call("POST", "/targets", "admin", {
      id: "pc",
      address: "10.0.0.6",
      account: "me",
      systemType: "windows",
      nodes: ["node1"],
    });
    const got = await call("GET", "/targets/pc");
    expect(got.status).toBe(200);
    expect(got.body).toMatchObject({ id: "pc", systemType: "windows" });
    expect(got.body.notes).toEqual(installNotes("windows"));
  });

  test("POST /targets/:id/key needs no unlock, and the keys of all targets open with the one slot", async () => {
    const { call, keys, readyTarget, request } = await setup();
    await readyTarget("nas");
    await readyTarget("web");
    expect(keys.publicLine("web")).toContain("claude-rc:web");
    const grant = await request("web");
    expect((await call("POST", `/grants/${grant.id}/approve`, "admin", { unlock, minutes: 5 })).status).toBe(200);
  });

  test("two setups at once, one for each mount, give one 200 and one 409", async () => {
    const { call, cliCall, keys } = await setup({ setUp: false });
    const answers = await Promise.all([
      call("POST", "/setup", "admin", await newSlot(call)),
      cliCall("POST", "/setup", "admin", await newSlot(call)),
    ]);
    expect(answers.map((item) => item.status).sort()).toEqual([200, 409]);
    expect(keys.isSetUp()).toBe(true);
  });

  test("PATCH /targets/:id to disabled ends its active grants", async () => {
    const { call, grants, node1, readyTarget, request, targets } = await setup();
    await readyTarget();
    const grant = await request();
    expect((await call("POST", `/grants/${grant.id}/approve`, "admin", { unlock })).status).toBe(200);
    expect(grants.get(grant.id)?.state).toBe("active");
    node1.calls.length = 0;
    const patched = await call("PATCH", "/targets/nas", "admin", { state: "disabled" });
    expect(patched.status).toBe(200);
    expect(str(patched.body.state)).toBe("disabled");
    expect(grants.get(grant.id)).toMatchObject({ state: "ended", endReason: "target-disabled" });
    expect(targets.get("nas")?.state).toBe("disabled");
    await flush();
    expect(node1.paths()).toContain(`DELETE /api/ssh/grants/${grant.id}`);
    // The pushed list holds no disabled target.
    expect(node1.calls.filter((item) => item.method === "PUT").at(-1)?.json).toEqual({
      connectRequests: true,
      targets: [],
    });
    expect((await call("PATCH", "/targets/nas", "admin", { state: "ready" })).status).toBe(400);
    expect((await call("PATCH", "/targets/nope", "admin", { state: "draft" })).status).toBe(404);
  });

  for (const [name, change] of [
    ["PATCH to disabled", ["PATCH", "/targets/nas", { state: "disabled" }]],
    ["DELETE", ["DELETE", "/targets/nas", undefined]],
  ] as const) {
    test(`${name} also ends the pending grants of the target and the node is told`, async () => {
      const { call, grants, node1, readyTarget, request } = await setup();
      await readyTarget();
      const grant = await request();
      node1.calls.length = 0;
      expect((await call(change[0], change[1], "admin", change[2])).status).toBe(200);
      expect(grants.get(grant.id)).toMatchObject({ state: "ended", endReason: "target-disabled" });
      await flush();
      expect(node1.paths()).toContain("POST /api/ssh/requests/req1/reject");
    });
  }

  test("DELETE /targets/:id of an external target deletes the target and the key and answers manual", async () => {
    const { call, grants, keys, node1, node2, readyTarget, request } = await setup();
    await readyTarget();
    const grant = await request();
    await call("POST", `/grants/${grant.id}/approve`, "admin", { unlock });
    node1.calls.length = 0;
    const gone = await call("DELETE", "/targets/nas");
    expect(gone.status).toBe(200);
    expect(gone.body).toEqual({
      id: "nas",
      account: "root",
      address: "10.0.0.5",
      port: 2222,
      systemType: "linux",
      managed: false,
      line: "manual",
    });
    expect(grants.get(grant.id)?.endReason).toBe("target-disabled");
    expect(() => keys.publicLine("nas")).toThrow();
    expect((await call("GET", "/targets/nas")).status).toBe(404);
    expect((await call("GET", "/targets")).text).toBe("[]");
    expect((await call("GET", "/targets/nas/salt")).status).toBe(404);
    expect(node1.calls.filter((item) => item.method === "PUT").at(-1)?.json).toEqual({
      connectRequests: true,
      targets: [],
    });
    expect([...node1.paths(), ...node2.paths()].filter((path) => path.includes("deauthorize"))).toEqual([]);
  });

  test("the key and the salt of a retired target are gone, and the id starts again with a new key", async () => {
    const { call, keys } = await setup();
    await call("PUT", "/nodes/node1", "admin", { enabled: true, sourceAddress: "192.168.1.10" });
    const body = { id: "nas", address: "10.0.0.5", account: "root", systemType: "linux", nodes: ["node1"] };
    await call("POST", "/targets", "admin", body);
    await call("POST", "/targets/nas/key");
    const first = keys.publicLine("nas");
    expect((await call("DELETE", "/targets/nas")).status).toBe(200);
    expect(() => keys.publicLine("nas")).toThrow();
    await call("POST", "/targets", "admin", body);
    expect((await call("POST", "/targets/nas/key")).status).toBe(200);
    expect(keys.publicLine("nas")).not.toBe(first);
  });

  describe("DELETE /targets/:id of a managed target", () => {
    const managed = async (
      replies2: Record<string, { status: number; body?: unknown } | Error>,
      systemType = "linux",
    ) => {
      const ctx = await setup({ replies2 });
      await ctx.call("PUT", "/nodes/node1", "admin", { enabled: true, sourceAddress: "192.168.1.10" });
      await ctx.call("POST", "/targets", "admin", {
        id: "self",
        account: "root",
        systemType,
        nodes: ["node1"],
        managedHost: "node2",
      });
      await ctx.call("POST", "/targets/self/key");
      await ctx.targets.setState("self", "ready");
      return ctx;
    };

    test("it ends the grants, asks the node with the blob before the key is deleted, and reports removed", async () => {
      const ctx = await managed({ "POST /api/ssh/deauthorize": { status: 200, body: { result: "removed" } } });
      const { call, keys, node2, grants } = ctx;
      const line = keys.publicLine("self");
      const blob = line.split(" ")[1];
      const pending = grants.request({ nodeId: "node1", instanceId: "i1", targetId: "self" });
      const active = grants.request({ nodeId: "node1", instanceId: "i2", targetId: "self" });
      await call("POST", `/grants/${active.id}/approve`, "admin", { unlock });
      let keyHeld: boolean | undefined;
      const original = node2.client.call.bind(node2.client);

      node2.client.call = (method, path, options) => {
        if (path.endsWith("/deauthorize")) keyHeld = keys.publicLine("self") === line;
        return original(method, path, options);
      };

      const gone = await call("DELETE", "/targets/self");
      expect(gone.status).toBe(200);
      expect(gone.body).toMatchObject({
        id: "self",
        account: "root",
        managed: true,
        line: "removed",
        systemType: "linux",
      });
      expect(gone.body.detail).toBeUndefined();
      expect(keyHeld).toBe(true);
      const sent = node2.calls.find((item) => item.path === "/api/ssh/deauthorize");
      expect(sent).toEqual({
        method: "POST",
        path: "/api/ssh/deauthorize",
        json: { account: "root", systemType: "linux", key: blob, id: "self", keyFile: MANAGED_KEY_FILE },
      });
      expect(grants.get(pending.id)).toMatchObject({ state: "ended", endReason: "target-disabled" });
      expect(grants.get(active.id)).toMatchObject({ state: "ended", endReason: "target-disabled" });
      expect(() => keys.publicLine("self")).toThrow();
      expect((await call("GET", "/targets/self")).status).toBe(404);
    });

    test("it reports not-found when the node found no such line", async () => {
      const { call } = await managed({ "POST /api/ssh/deauthorize": { status: 200, body: { result: "not-found" } } });
      expect((await call("DELETE", "/targets/self")).body).toMatchObject({ managed: true, line: "not-found" });
    });

    test("it still retires and reports failed when the node answers with an error or is down", async () => {
      for (const reply of [{ status: 500, body: { error: "cannot write" } }, new Error("connect refused")]) {
        const { call, keys } = await managed({ "POST /api/ssh/deauthorize": reply });
        const gone = await call("DELETE", "/targets/self");
        expect(gone.status).toBe(200);
        expect(gone.body).toMatchObject({ managed: true, line: "failed" });
        expect(str(gone.body.detail).length).toBeGreaterThan(0);
        expect(str(gone.body.detail).length).toBeLessThanOrEqual(200);
        expect(() => keys.publicLine("self")).toThrow();
        expect((await call("GET", "/targets/self")).status).toBe(404);
      }
    });

    test("it reports failed when the node gives an answer that is not a result", async () => {
      const { call } = await managed({ "POST /api/ssh/deauthorize": { status: 200, body: { result: "weird" } } });
      expect((await call("DELETE", "/targets/self")).body).toMatchObject({ line: "failed" });
    });

    test("it sends the system type of a Windows target", async () => {
      const { call, node2 } = await managed(
        { "POST /api/ssh/deauthorize": { status: 200, body: { result: "removed" } } },
        "windows",
      );
      await call("DELETE", "/targets/self");
      expect(node2.calls.find((item) => item.path.endsWith("/deauthorize"))?.json).toMatchObject({
        systemType: "windows",
      });
    });

    test("a request that arrives during the slow removal is refused, and a second retire gives 409", async () => {
      const ctx = await managed({ "POST /api/ssh/deauthorize": { status: 200, body: { result: "removed" } } });
      const { call, keys, node1, node2, grants, service, targets } = ctx;
      const gate: { release: () => void } = { release: () => {} };
      const wait = new Promise<void>((resolve) => (gate.release = resolve));
      const original = node2.client.call.bind(node2.client);

      node2.client.call = async (method, path, options) => {
        if (path.endsWith("/deauthorize")) await wait;
        return original(method, path, options);
      };

      const first = call("DELETE", "/targets/self");
      await flush();
      expect(targets.get("self")?.state).toBe("disabled");
      service.onNodeEvent("node1", "ssh.request", { requestId: "late", instanceId: "i9", targetId: "self" });
      await flush();
      expect(grants.list().filter((grant) => grant.requestId === "late")).toEqual([]);
      expect(node1.paths()).toContain("POST /api/ssh/requests/late/reject");
      const second = await call("DELETE", "/targets/self");
      expect(second.status).toBe(409);
      expect(second.body.error).toBe("this target is being retired");
      gate.release();
      expect((await first).status).toBe(200);
      expect(grants.list().filter((grant) => grant.state === "pending" || grant.state === "active")).toEqual([]);
      expect(() => keys.publicLine("self")).toThrow();
      expect(targets.get("self")).toBeUndefined();
    });

    test("a failed first step leaves the target as it was, and a later retire works", async () => {
      const ctx = await managed({ "POST /api/ssh/deauthorize": { status: 200, body: { result: "removed" } } });
      const { call, keys, node2, targets } = ctx;
      const original = targets.setState.bind(targets);
      targets.setState = () => Promise.reject(new Error("disk full"));
      expect((await call("DELETE", "/targets/self")).status).toBe(500);
      expect(targets.get("self")?.state).toBe("ready");
      expect(() => keys.publicLine("self")).not.toThrow();
      expect(node2.paths()).not.toContain("POST /api/ssh/deauthorize");
      targets.setState = original;
      expect((await call("DELETE", "/targets/self")).status).toBe(200);
    });

    test("it answers 404 for an unknown target", async () => {
      const { call } = await setup();
      expect((await call("DELETE", "/targets/nope")).status).toBe(404);
    });
  });

  test("a change to a target or to node access pushes the targets to the affected nodes", async () => {
    const { call, node1, node2 } = await setup();
    await call("PUT", "/nodes/node2", "admin", { enabled: true, sourceAddress: "192.168.1.20" });
    expect(node2.paths()).toEqual(["PUT /api/ssh/targets"]);
    expect(node1.calls).toEqual([]);
    await call("POST", "/targets", "admin", {
      id: "nas",
      address: "10.0.0.5",
      account: "root",
      systemType: "linux",
      nodes: ["node1"],
    });
    // A new target is a draft: the node is told, but a draft is not requestable, so the list is empty.
    expect(node1.calls.at(-1)).toEqual({
      method: "PUT",
      path: "/api/ssh/targets",
      json: { connectRequests: true, targets: [] },
    });
    expect(node2.calls).toHaveLength(1);
    await call("PATCH", "/targets/nas", "admin", { state: "disabled" });
    expect(node1.calls.at(-1)?.json).toEqual({ connectRequests: true, targets: [] });
    expect(node1.calls).toHaveLength(2);
  });

  test("a node that cannot be reached does not fail the change", async () => {
    const { call } = await setup({ replies: { "PUT /api/ssh/targets": new Error("down") } });
    const done = await call("PUT", "/nodes/node1", "admin", { enabled: true, sourceAddress: "192.168.1.10" });
    expect(done).toMatchObject({ status: 200, body: { pushed: false } });
    expect(logs.some((line) => line.includes("push failed"))).toBe(true);
  });
});

describe("host key and install", () => {
  test("scan answers with the keys, and a node failure is 502", async () => {
    const keysReply = { keys: [{ line: HOST_KEY, fingerprint: "SHA256:abc" }] };
    const { call, readyTarget, node1 } = await setup({
      replies: { "POST /api/ssh/scan": { status: 200, body: keysReply } },
    });
    await readyTarget();
    const scan = await call("POST", "/targets/nas/scan", "admin", { node: "node1" });
    expect(scan).toMatchObject({ status: 200, body: keysReply });
    expect((await call("POST", "/targets/nas/scan", "admin", { node: "node2" })).status).toBe(409);
    expect((await call("POST", "/targets/nas/scan", "admin", {})).status).toBe(400);
    expect(node1.paths()).toContain("POST /api/ssh/scan");

    const bad = await setup({
      replies: { "POST /api/ssh/scan": { status: 500, body: { error: "no route to host" } } },
    });
    await bad.readyTarget();
    expect(await bad.call("POST", "/targets/nas/scan", "admin", { node: "node1" })).toMatchObject({
      status: 502,
      body: { error: "no route to host" },
    });
  });

  test("pin checks the shape of the host key", async () => {
    const { call, targets, readyTarget } = await setup();
    await readyTarget();

    for (const hostKey of [
      "ssh-ed25519",
      "ssh-ed25519 AAAA BBBB",
      "ssh-ed25519 AAAA\nssh-rsa BBBB",
      "ssh-ed25519  AAAA",
      "",
      // The node takes a key type of at most 64 characters: the hub must not pin a longer one.
      `${"a".repeat(65)} AAAA`,
    ])
      expect([hostKey, (await call("POST", "/targets/nas/pin", "admin", { hostKey })).status]).toEqual([hostKey, 400]);

    expect((await call("POST", "/targets/nas/pin", "admin", { hostKey: "ssh-ed25519 AAAAC3Nza+/=" })).status).toBe(200);
    expect(targets.get("nas")?.hostKey).toBe("ssh-ed25519 AAAAC3Nza+/=");
  });

  test("a pin of another host key ends the waiting request and pushes the new key", async () => {
    const { call, grants, node1, readyTarget, request } = await setup();
    await readyTarget();
    const grant = await request();
    const hostKey = "ssh-ed25519 AAAAC3Nza+/=";
    const pinned = await call("POST", "/targets/nas/pin", "admin", { hostKey });
    expect(pinned).toMatchObject({ status: 200, body: { id: "nas", hostKey } });
    expect(grants.get(grant.id)?.state).toBe("ended");
    expect(node1.calls.filter((item) => item.method === "PUT").at(-1)?.json).toMatchObject({
      targets: [{ id: "nas", hostKey }],
    });
  });

  test("pin-managed pins the first key of the node, and a node failure is 502", async () => {
    const keysReply = { keys: [{ line: HOST_KEY, fingerprint: "SHA256:abc" }] };
    const ok = await setup({ replies: { "GET /api/ssh/hostkey": { status: 200, body: keysReply } } });
    await ok.call("POST", "/targets", "admin", {
      id: "self",
      account: "root",
      systemType: "linux",
      nodes: ["node1"],
      managedHost: "node1",
    });
    expect(await ok.call("POST", "/targets/self/pin-managed")).toMatchObject({ status: 200, body: keysReply });
    expect(ok.targets.get("self")?.hostKey).toBe(HOST_KEY);

    const down = await setup({ replies: { "GET /api/ssh/hostkey": new Error("unreachable") } });
    await down.call("POST", "/targets", "admin", {
      id: "self",
      account: "root",
      systemType: "linux",
      nodes: ["node1"],
      managedHost: "node1",
    });
    expect((await down.call("POST", "/targets/self/pin-managed")).status).toBe(502);
  });

  test("GET /targets/:id/provision returns a shell and a script that holds the install line", async () => {
    const { call, readyTarget } = await setup();
    await readyTarget();
    const provision = await call("GET", "/targets/nas/provision");
    expect(provision.status).toBe(200);
    expect(str(provision.body.shell)).toBe("sh");
    expect(str(provision.body.script)).toContain(`from="192.168.1.10",restrict ssh-ed25519 `);
    expect(str(provision.body.script)).toContain("claude-rc:nas");
    expect(provision.text).not.toContain(SECRET);
  });

  test("POST /targets/:id/authorize on an external target gives 409", async () => {
    const { call, readyTarget, node1 } = await setup();
    await readyTarget();
    node1.calls.length = 0;
    const refused = await call("POST", "/targets/nas/authorize");
    expect(refused.status).toBe(409);
    expect(node1.calls).toEqual([]);
  });

  test("POST /targets/:id/authorize on a managed target asks its node", async () => {
    const { call, node2 } = await setup({
      replies2: { "POST /api/ssh/authorize": { status: 200, body: { keyFile: MANAGED_KEY_FILE } } },
    });
    await call("PUT", "/nodes/node1", "admin", { enabled: true, sourceAddress: "192.168.1.10" });
    await call("POST", "/targets", "admin", {
      id: "self",
      account: "root",
      systemType: "linux",
      nodes: ["node1"],
      managedHost: "node2",
    });
    await call("POST", "/targets/self/key");
    expect((await call("POST", "/targets/self/authorize")).status).toBe(200);
    expect(node2.paths()).toContain("POST /api/ssh/authorize");
  });

  test("POST /targets/:id/authorize on an old node answers 502, keeps the draft and removes the line from authorized_keys", async () => {
    const { call, node2, targets } = await setup({
      replies2: {
        "POST /api/ssh/authorize": { status: 204 },
        "POST /api/ssh/deauthorize": { status: 200, body: { result: "removed" } },
      },
    });
    await call("PUT", "/nodes/node1", "admin", { enabled: true, sourceAddress: "192.168.1.10" });
    await call("POST", "/targets", "admin", {
      id: "self",
      account: "root",
      systemType: "linux",
      nodes: ["node1"],
      managedHost: "node2",
    });
    await call("POST", "/targets/self/key");
    const refused = await call("POST", "/targets/self/authorize");
    expect(refused.status).toBe(502);
    expect(refused.text).toContain("update the node first");
    expect(targets.get("self")?.state).toBe("draft");
    const cleanup = node2.calls.find((item) => item.path === "/api/ssh/deauthorize");
    expect(cleanup?.json).not.toHaveProperty("keyFile");
    expect(cleanup?.json).toMatchObject({ account: "root", systemType: "linux", id: "self" });
  });

  test("POST /targets/:id/authorize answers sshdCheck", async () => {
    for (const sshdCheck of ["passed", "skipped"] as const) {
      const { call } = await setup({
        replies2: { "POST /api/ssh/authorize": { status: 200, body: { keyFile: MANAGED_KEY_FILE, sshdCheck } } },
      });
      await call("PUT", "/nodes/node1", "admin", { enabled: true, sourceAddress: "192.168.1.10" });
      await call("POST", "/targets", "admin", {
        id: "self",
        account: "root",
        systemType: "linux",
        nodes: ["node1"],
        managedHost: "node2",
      });
      await call("POST", "/targets/self/key");
      const answer = await call("POST", "/targets/self/authorize");
      expect(answer.status).toBe(200);
      expect(answer.body).toEqual({ ok: true, sshdCheck });
    }

    // A target with no key file has no check: the answer has no sshdCheck.
    const { call } = await setup();
    await call("PUT", "/nodes/node1", "admin", { enabled: true, sourceAddress: "192.168.1.10" });
    await call("POST", "/targets", "admin", {
      id: "plain",
      account: "root",
      systemType: "linux",
      nodes: ["node1"],
      managedHost: "node2",
      keyFile: "authorized_keys",
    });
    await call("POST", "/targets/plain/key");
    const plain = await call("POST", "/targets/plain/authorize");
    expect(plain.status).toBe(200);
    expect(plain.body).toEqual({ ok: true });
  });
});

describe("grants", () => {
  test("GET /grants shows a safe projection", async () => {
    const { call, readyTarget, request } = await setup();
    await readyTarget();
    const grant = await request();
    const listed = await call("GET", "/grants");
    const items = JSON.parse(listed.text) as Record<string, unknown>[];
    expect(items).toHaveLength(1);
    expect(Object.keys(items[0]).sort()).toEqual(
      ["id", "instanceId", "minutes", "nodeId", "requestedAt", "state", "targetId", "test"].sort(),
    );
    expect(items[0]).toMatchObject({ id: grant.id, nodeId: "node1", instanceId: "inst1", state: "pending" });
  });

  test("GET /grants shows the trigger of a request from a connection", async () => {
    const { call, grants, readyTarget } = await setup();
    await readyTarget();
    grants.request({ nodeId: "node1", instanceId: "inst1", targetId: "nas", trigger: "connect" });
    expect((await call("GET", "/grants")).body).toMatchObject([{ trigger: "connect" }]);
  });

  test("GET /grants shows the maintenance field with plain lists only", async () => {
    const { call, grants, readyTarget } = await setup();
    await readyTarget();
    const made = grants.request({
      nodeId: "local",
      instanceId: "maintenance",
      targetId: "nas",
      maintenance: {
        action: "sources",
        fromNodes: ["node1"],
        toNodes: ["node2"],
        fromSources: ["1.1.1.1"],
        toSources: ["2.2.2.2"],
      },
    });
    const listed = await call("GET", "/grants");
    const item = (JSON.parse(listed.text) as { id: string; maintenance: unknown }[]).find(
      (entry) => entry.id === made.id,
    );
    expect(item?.maintenance).toEqual({
      action: "sources",
      fromNodes: ["node1"],
      toNodes: ["node2"],
      fromSources: ["1.1.1.1"],
      toSources: ["2.2.2.2"],
    });
  });

  test("POST /grants/:id/approve with a wrong unlock gives 403 and the grant stays pending", async () => {
    const { call, grants, readyTarget, request, node1 } = await setup();
    await readyTarget();
    const grant = await request();
    node1.calls.length = 0;
    const refused = await call("POST", `/grants/${grant.id}/approve`, "admin", { unlock: wrongUnlock });
    expect(refused.status).toBe(403);
    expect(grants.get(grant.id)?.state).toBe("pending");
    expect(node1.calls).toEqual([]);
    expect(refused.text).not.toContain(WRONG);
    expect((await call("POST", `/grants/${grant.id}/approve`, "admin", {})).status).toBe(400);
    expect((await call("POST", `/grants/nope/approve`, "admin", { unlock })).status).toBe(404);
  });

  test("POST /grants/:id/approve twice gives 409 the second time", async () => {
    const { call, readyTarget, request, node1 } = await setup();
    await readyTarget();
    const grant = await request();
    const first = await call("POST", `/grants/${grant.id}/approve`, "admin", { unlock, minutes: 30 });
    expect(first).toMatchObject({
      status: 200,
      body: { id: grant.id, state: "active", minutes: 30, approvedBy: "ann" },
    });
    expect(node1.paths()).toContain("POST /api/ssh/grants");
    expect((await call("POST", `/grants/${grant.id}/approve`, "admin", { unlock })).status).toBe(409);
  });

  test("deny and revoke end a grant, and a second call gives 409", async () => {
    const { call, grants, readyTarget, request } = await setup();
    await readyTarget();
    const first = await request("nas", "req1");
    const second = await request("nas", "req2");
    expect(await call("POST", `/grants/${first.id}/deny`)).toMatchObject({
      status: 200,
      body: { state: "ended", endReason: "denied" },
    });
    expect((await call("POST", `/grants/${first.id}/deny`)).status).toBe(409);
    expect((await call("POST", `/grants/${second.id}/revoke`)).status).toBe(409);
    await call("POST", `/grants/${second.id}/approve`, "admin", { unlock });
    expect(await call("POST", `/grants/${second.id}/revoke`)).toMatchObject({
      status: 200,
      body: { endReason: "revoked" },
    });
    expect(grants.get(second.id)?.state).toBe("ended");
    expect((await call("POST", "/grants/nope/revoke")).status).toBe(404);
  });

  test("POST /targets/:id/test answers with ok and error from the service", async () => {
    const good = await setup({ replies: { "POST /api/ssh/grants/:id/probe": { status: 200, body: { code: 0 } } } });
    await good.readyTarget();
    await good.targets.setState("nas", "draft");
    expect(await good.call("POST", "/targets/nas/test", "admin", { node: "node1", unlock })).toMatchObject({
      status: 200,
      body: { ok: true },
    });
    expect(good.targets.get("nas")?.state).toBe("ready");

    const bad = await setup({
      replies: {
        "POST /api/ssh/grants/:id/probe": { status: 200, body: { code: 255, stderr: "Permission denied\n" } },
      },
    });
    await bad.readyTarget();
    expect(await bad.call("POST", "/targets/nas/test", "admin", { node: "node1", unlock })).toMatchObject({
      status: 200,
      body: { ok: false, error: "Permission denied" },
    });

    const wrong = await bad.call("POST", "/targets/nas/test", "admin", { node: "node1", unlock: wrongUnlock });
    expect(wrong.status).toBe(403);
    expect(bad.grants.list().filter((item) => item.state === "pending")).toEqual([]);
  });
});

describe("audit", () => {
  test("every write route writes an audit line with the user", async () => {
    const { call } = await setup({ setUp: false });
    const slot = await newSlot(call);
    logs.length = 0;
    const writes: [string, string, unknown][] = [
      ["POST", "/setup", slot],
      ["PUT", "/nodes/node1", { enabled: true, sourceAddress: "192.168.1.10" }],
      ["POST", "/targets", { id: "nas", address: "10.0.0.5", account: "root", systemType: "linux", nodes: ["node1"] }],
      ["POST", "/targets/nas/key", undefined],
      ["POST", "/targets/nas/pin", { hostKey: HOST_KEY }],
      ["POST", "/targets/nas/scan", { node: "node1" }],
      ["POST", "/targets/nas/key", undefined],
      ["PATCH", "/targets/nas", { state: "draft" }],
      ["POST", "/grants/nope/approve", { unlock }],
      ["POST", "/grants/nope/deny", {}],
      ["POST", "/grants/nope/revoke", {}],
      ["DELETE", "/targets/nas", undefined],
      ["POST", "/unlock/slots/begin", { type: "prf", name: "phone" }],
    ];

    for (const [method, path, body] of writes) await call(method, path, "admin", body);
    const lines = logs.filter((line) => line.startsWith("audit user="));
    expect(lines).toHaveLength(writes.length);

    for (const [index, [method, path]] of writes.entries())
      expect(lines[index]).toMatch(new RegExp(`^audit user=ann role=admin ssh ${method} /api/ssh${path} \\d{3}$`));

    expect(lines[0]).toEndWith(" 200");
    expect(lines[6]).toEndWith(" 409");
    // A read writes none, and no line holds a secret.
    await call("GET", "/targets");
    expect(logs.filter((line) => line.startsWith("audit user="))).toHaveLength(writes.length);
    expect(logs.join("\n")).not.toContain(SECRET);
  });
});

describe("recovery", () => {
  const next = { method: "prf" as const, secret: Buffer.from("new passkey output").toString("base64url") };
  /** The body of a recovery with `code` and a new passkey slot. */
  const begin = async (call: ApiCall, code: string) => ({
    code,
    ...(await newSlot(call, "prf", next.secret, { credentialId: "cred2" })),
  });

  test("POST /recovery/begin gives 403 for a wrong code, and the right one makes the new slot the only one", async () => {
    const { call, readyTarget, recovery, keys, targets } = await setup();
    await readyTarget();
    await targets.add({
      id: "web",
      address: "10.0.0.6",
      port: 22,
      account: "root",
      systemType: "linux",
      nodes: ["node1"],
    });
    expect((await call("POST", "/targets/web/key")).status).toBe(200);

    const wrong = await call("POST", "/recovery/begin", "admin", await begin(call, newRecovery().code));
    expect(wrong.status).toBe(403);
    expect(wrong.body.error).toBe("wrong recovery code");
    expect(keys.method()).toBe("passphrase");

    const body = await begin(call, recovery.code);
    expect((await call("POST", "/recovery/begin", "admin", { ...body, credentialId: undefined })).status).toBe(400);
    expect((await call("POST", "/recovery/begin", "admin", { ...body, code: undefined })).status).toBe(400);
    expect((await call("POST", "/recovery/begin", "admin", { ...body, id: "nope" })).status).toBe(400);

    const right = await call("POST", "/recovery/begin", "admin", body);
    expect(right.status).toBe(200);
    expect(right.body.slot).toMatchObject({ id: body.id, type: "prf", credentialId: "cred2" });
    expect(keys.slots().map((slot) => slot.id)).toEqual([body.id]);
    expect(keys.method()).toBe("prf");
    expect(keys.hasKey("nas") && keys.hasKey("web")).toBe(true);
  });

  test("recovery begin ends the active grants and a wrong code ends nothing", async () => {
    const { call, readyTarget, request, recovery, grants } = await setup();
    await readyTarget();
    const active = await request("nas", "req-active");
    expect((await call("POST", `/grants/${active.id}/approve`, "admin", { unlock })).status).toBe(200);
    const pending = await request("nas", "req-pending");

    expect((await call("POST", "/recovery/begin", "admin", await begin(call, newRecovery().code))).status).toBe(403);
    expect(grants.get(active.id)?.state).toBe("active");

    expect((await call("POST", "/recovery/begin", "admin", await begin(call, recovery.code))).status).toBe(200);
    expect(grants.get(active.id)?.state).toBe("ended");
    expect(grants.get(active.id)?.endReason).toBe("revoked");
    expect(grants.get(pending.id)?.state).toBe("pending");
  });

  test("after a recovery the new unlock approves and the old one is refused", async () => {
    const { call, readyTarget, request, recovery, grants } = await setup();
    await readyTarget();
    await call("POST", "/recovery/begin", "admin", await begin(call, recovery.code));
    const grant = await request();

    expect((await call("POST", `/grants/${grant.id}/approve`, "admin", { unlock })).status).toBe(403);
    expect(grants.get(grant.id)?.state).toBe("pending");
    const approved = await call("POST", `/grants/${grant.id}/approve`, "admin", {
      unlock: { ...next, credentialId: "cred2" },
    });
    expect(approved.status).toBe(200);
    expect(grants.get(grant.id)?.state).toBe("active");
  });

  test("POST /targets/:id/rewrap answers 410, as a recovery re-locks nothing", async () => {
    const { call, readyTarget, recovery } = await setup();
    await readyTarget();
    const gone = await call("POST", "/targets/nas/rewrap", "admin", { code: recovery.code, unlock: next });
    expect(gone.status).toBe(410);
    expect(gone.body.error).toBe("a recovery needs no re-lock any more: update the client");
  });

  test("GET /status lists no pending targets after a recovery", async () => {
    const { call, readyTarget, recovery } = await setup();
    await readyTarget();
    await call("POST", "/recovery/begin", "admin", await begin(call, recovery.code));
    const status = await call("GET", "/status", "write");
    expect(status.body).toMatchObject({ pendingRewrap: [], pendingProvisionerRewrap: [], hasKeys: true });
  });

  test("the recovery routes need the admin role", async () => {
    const { call, readyTarget, recovery, keys } = await setup();
    await readyTarget();
    const body = await begin(call, recovery.code);

    for (const role of ["write", "read"]) expect((await call("POST", "/recovery/begin", role, body)).status).toBe(403);

    expect(keys.method()).toBe("passphrase");
  });

  test("the audit lines for the recovery routes never hold the code", async () => {
    const { call, readyTarget, recovery } = await setup();
    await readyTarget();
    const body = await begin(call, recovery.code);
    const wrong = await begin(call, newRecovery().code);
    logs.length = 0;
    await call("POST", "/recovery/begin", "admin", wrong);
    await call("POST", "/recovery/begin", "admin", body);
    const text = logs.join("\n");
    expect(text).not.toContain(recovery.code);
    expect(text).not.toContain(recovery.code.replaceAll("-", ""));
    expect(text).not.toContain(next.secret);
    expect(logs).toContain(`audit ssh recovery user=ann slot=${body.id} type=prf name=prf`);
    expect(logs.filter((line) => line.startsWith("audit user=ann role=admin ssh POST /api/ssh/"))).toHaveLength(2);
  });
});

describe("unlock bytes", () => {
  test("the routes zero the bytes of the unlock after use", async () => {
    const { call, service, readyTarget, request } = await setup();
    const seen: Uint8Array[] = [];
    const realApprove = service.approve.bind(service);

    service.approve = (grantId, by, secret, minutes) => {
      seen.push(secret.secret);
      return realApprove(grantId, by, secret, minutes);
    };

    await readyTarget();
    const grant = await request();
    expect((await call("POST", `/grants/${grant.id}/approve`, "admin", { unlock })).status).toBe(200);
    expect(seen).toHaveLength(1);

    for (const bytes of seen) {
      expect(bytes.length).toBeGreaterThan(0);
      expect(bytes.every((byte) => byte === 0)).toBe(true);
    }
  });

  test("the slot routes zero the bytes of the new secret and of the unlock", async () => {
    const { call, keys } = await setup();
    const seen: Uint8Array[] = [];
    const realAdd = keys.addSlot.bind(keys);

    keys.addSlot = (input) => {
      seen.push(input.slot.secret, input.unlock.secret);
      return realAdd(input);
    };

    const slot = await newSlot(call, "prf", Buffer.alloc(32, 3).toString("base64url"), { credentialId: "cred2" });
    expect((await call("POST", "/unlock/slots", "admin", { ...slot, unlock })).status).toBe(200);
    expect(seen).toHaveLength(2);
    for (const bytes of seen) expect(bytes.length > 0 && bytes.every((byte) => byte === 0)).toBe(true);
  });
});

describe("unlock slots", () => {
  const phone = { method: "prf", secret: Buffer.alloc(32, 7).toString("base64url"), credentialId: "phone" };

  const addPhone = async (call: ApiCall) => {
    const slot = await newSlot(call, "prf", phone.secret, { credentialId: phone.credentialId });
    return { slot, answer: await call("POST", "/unlock/slots", "admin", { ...slot, unlock }) };
  };

  test("GET /unlock gives the salt of each slot, and a new slot approves a grant", async () => {
    const { call, readyTarget, request, grants } = await setup();
    await readyTarget();
    const before = await call("GET", "/unlock");
    expect(before.body.slots).toMatchObject([{ type: "passphrase" }]);
    expect(typeof (before.body.slots as { salt: unknown }[])[0]?.salt).toBe("string");

    const wrongSlot = await newSlot(call, "prf", phone.secret, { credentialId: "x" });
    expect((await call("POST", "/unlock/slots", "admin", { ...wrongSlot, unlock: wrongUnlock })).status).toBe(403);
    const { slot, answer } = await addPhone(call);
    expect(answer.status).toBe(200);
    expect(answer.body.slot).toMatchObject({ id: slot.id, type: "prf", credentialId: "phone" });
    expect(answer.body.slots).toHaveLength(2);
    expect(answer.body.slots).toEqual((await call("GET", "/status")).body.slots);
    expect(JSON.stringify(answer.body)).not.toContain("salt");

    const grant = await request();
    expect((await call("POST", `/grants/${grant.id}/approve`, "admin", { unlock: phone })).status).toBe(200);
    expect(grants.get(grant.id)?.state).toBe("active");
    expect(logs).toContain(`audit ssh slot added user=ann slot=${slot.id} type=prf name=prf`);
  });

  test("a device slot takes a 32 byte secret and approves a grant with its slot id", async () => {
    const { call, readyTarget, request, grants } = await setup();
    await readyTarget();
    const bytes = (length: number) => Buffer.alloc(length, 5).toString("base64url");

    for (const length of [31, 33]) {
      const short = await newSlot(call, "device", bytes(length));
      expect((await call("POST", "/unlock/slots", "admin", { ...short, unlock })).status).toBe(400);
    }

    const slot = await newSlot(call, "device", bytes(32));
    const answer = await call("POST", "/unlock/slots", "admin", { ...slot, unlock });
    expect(answer.status).toBe(200);
    expect(answer.body.slot).toMatchObject({ id: slot.id, type: "device", name: "device" });
    expect((await call("GET", "/status")).body.method).toBe("passphrase");

    const device = { method: "device", secret: bytes(32), slotId: slot.id };
    const grant = await request();
    const refused = [
      { ...device, slotId: undefined },
      { ...device, secret: bytes(31) },
      { ...device, secret: bytes(33) },
      { ...device, credentialId: "phone" },
      { ...unlock, slotId: slot.id },
    ];
    for (const body of refused)
      expect((await call("POST", `/grants/${grant.id}/approve`, "admin", { unlock: body })).status).toBe(400);
    expect((await call("POST", `/grants/${grant.id}/approve`, "admin", { unlock: device })).status).toBe(200);
    expect(grants.get(grant.id)?.state).toBe("active");
    expect(logs).toContain(`audit ssh slot added user=ann slot=${slot.id} type=device name=device`);
  });

  test("a phone joins through a pending slot that the owner confirms, and then approves a grant", async () => {
    const { call, readyTarget, request, grants } = await setup();
    await readyTarget();
    const secret = Buffer.alloc(32, 6).toString("base64url");
    expect((await call("POST", "/unlock/slots/pending", "write", { name: "Pixel", secret })).status).toBe(403);
    const short = Buffer.alloc(31, 6).toString("base64url");
    expect((await call("POST", "/unlock/slots/pending", "admin", { name: "Pixel", secret: short })).status).toBe(400);
    expect((await call("POST", "/unlock/slots/pending", "admin", { secret })).status).toBe(400);

    const pended = await call("POST", "/unlock/slots/pending", "admin", { name: "Pixel", secret });
    expect(pended.status).toBe(200);
    const id = str(pended.body.id);
    expect(pended.body.code).toMatch(/^\d{6}$/);
    const info = await call("GET", "/unlock", "admin");
    expect(info.body.pendingPhones).toMatchObject([{ id, name: "Pixel", code: pended.body.code }]);
    expect(info.text).not.toContain(secret);
    expect((await call("GET", "/unlock", "write")).status).toBe(403);

    expect((await call("POST", `/unlock/slots/${id}/confirm`, "admin", { unlock: wrongUnlock })).status).toBe(403);
    expect((await call("POST", "/unlock/slots/nope/confirm", "admin", { unlock })).status).toBe(404);
    const confirmed = await call("POST", `/unlock/slots/${id}/confirm`, "admin", { unlock });
    expect(confirmed.status).toBe(200);
    expect(confirmed.body.slot).toMatchObject({ id, type: "device", name: "Pixel" });
    expect((await call("GET", "/unlock", "admin")).body.pendingPhones).toEqual([]);
    expect(logs).toContain(`audit ssh slot pending user=ann slot=${id} type=device name=Pixel`);

    const grant = await request();
    const phone = { method: "device", secret, slotId: id };
    expect((await call("POST", `/grants/${grant.id}/approve`, "admin", { unlock: phone })).status).toBe(200);
    expect(grants.get(grant.id)?.state).toBe("active");

    const first = (confirmed.body.slots as { id: string }[])[0]?.id ?? "";
    expect((await call("DELETE", `/unlock/slots/${first}`, "admin", { unlock: phone })).status).toBe(409);
  });

  test("a fourth waiting phone gets 409, and a hub that is not set up refuses a phone", async () => {
    const { call } = await setup();
    const secret = Buffer.alloc(32, 6).toString("base64url");
    for (const name of ["one", "two", "three"])
      expect((await call("POST", "/unlock/slots/pending", "admin", { name, secret })).status).toBe(200);
    expect((await call("POST", "/unlock/slots/pending", "admin", { name: "four", secret })).status).toBe(409);

    const empty = await setup({ setUp: false });
    expect((await empty.call("POST", "/unlock/slots/pending", "admin", { name: "one", secret })).status).toBe(409);
  });

  test("DELETE /unlock/slots/:id needs another slot, and the last slot stays", async () => {
    const { call, keys } = await setup();
    const { slot } = await addPhone(call);
    const first = defined(keys.slots().at(0)).id;
    expect((await call("DELETE", `/unlock/slots/${slot.id}`, "admin", { unlock: phone })).status).toBe(403);
    expect((await call("DELETE", "/unlock/slots/nope", "admin", { unlock })).status).toBe(403);
    const removed = await call("DELETE", `/unlock/slots/${slot.id}`, "admin", { unlock });
    expect(removed.status).toBe(200);
    expect(removed.body.slots).toMatchObject([{ id: first }]);
    expect((await call("DELETE", `/unlock/slots/${first}`, "admin", { unlock })).status).toBe(409);
  });

  test("POST /unlock/rotate keeps the slot that unlocked, keeps the keys and ends the active grants", async () => {
    const { call, keys, readyTarget, request, grants } = await setup();
    await readyTarget();
    await addPhone(call);
    const line = keys.publicLine("nas");
    const active = await request("nas", "r1");
    expect((await call("POST", `/grants/${active.id}/approve`, "admin", { unlock })).status).toBe(200);

    expect((await call("POST", "/unlock/rotate", "admin", { unlock: wrongUnlock })).status).toBe(403);
    expect(grants.get(active.id)?.state).toBe("active");
    const rotated = await call("POST", "/unlock/rotate", "admin", { unlock: phone });
    expect(rotated.status).toBe(200);
    expect(rotated.body.slots).toMatchObject([{ type: "prf", credentialId: "phone" }]);
    expect(grants.get(active.id)?.endReason).toBe("revoked");
    expect(keys.publicLine("nas")).toBe(line);

    const next = await request("nas", "r2");
    expect((await call("POST", `/grants/${next.id}/approve`, "admin", { unlock })).status).toBe(403);
    expect((await call("POST", `/grants/${next.id}/approve`, "admin", { unlock: phone })).status).toBe(200);
  });

  test("a hub with keys.json opens its keys, refuses a new key, and moves to the vault with POST /unlock/migrate", async () => {
    const legacy = new SshKeyStore();
    const recovery = newRecovery();
    const old = { method: "passphrase" as const, secret: Buffer.from(SECRET, "base64url") };
    await legacy.setup({ method: "passphrase", recoveryPublicKey: recovery.publicKey });
    await legacy.create("nas", old);
    const retired: string[] = [];
    const keys = new SshKeys(legacy, new SshVaultStore(), () => {
      retired.push("keys.json");
      return Promise.resolve();
    });
    const { call, targets, request, grants } = await setup({ keys });
    const line = keys.publicLine("nas");
    await call("PUT", "/nodes/node1", "admin", { enabled: true, sourceAddress: "192.168.1.10" });
    await call("POST", "/targets", "admin", {
      id: "nas",
      address: "10.0.0.5",
      account: "root",
      systemType: "linux",
      nodes: ["node1"],
    });
    await targets.setKeyFingerprint("nas", "SHA256:x");
    await call("POST", "/targets/nas/pin", "admin", { hostKey: HOST_KEY });
    await targets.setState("nas", "ready");
    expect((await call("GET", "/status")).body).toMatchObject({ setUp: true, vaultVersion: 1, slots: [] });
    expect((await call("GET", "/unlock")).body).toMatchObject({ slots: [], legacyKeys: [{ key: "nas" }] });

    const grant = await request();
    expect((await call("POST", `/grants/${grant.id}/approve`, "admin", { unlock })).status).toBe(200);
    expect(grants.get(grant.id)?.state).toBe("active");
    await call("POST", "/targets", "admin", {
      id: "web",
      address: "10.0.0.6",
      account: "root",
      systemType: "linux",
      nodes: ["node1"],
    });
    const refused = await call("POST", "/targets/web/key");
    expect(refused.status).toBe(409);

    const slot = await newSlot(call, "prf", phone.secret, { credentialId: phone.credentialId });
    expect((await call("POST", "/unlock/migrate", "admin", { ...slot, passphrase: WRONG })).status).toBe(403);
    expect(
      (await call("POST", "/unlock/migrate", "admin", { ...slot, passphrase: SECRET, code: recovery.code })).status,
    ).toBe(400);
    expect(retired).toEqual([]);
    const moved = await call("POST", "/unlock/migrate", "admin", { ...slot, passphrase: SECRET });
    expect(moved.status).toBe(200);
    expect(moved.body.slot).toMatchObject({ id: slot.id, type: "prf" });
    expect(retired).toEqual(["keys.json"]);
    expect((await call("GET", "/status")).body).toMatchObject({ vaultVersion: 2 });
    expect(keys.publicLine("nas")).toBe(line);
    expect((await call("POST", "/targets/web/key")).status).toBe(200);
    const after = await request("nas", "r2");
    expect((await call("POST", `/grants/${after.id}/approve`, "admin", { unlock: phone })).status).toBe(200);
  });
});

describe("passphrase length", () => {
  const encode = (text: string) => Buffer.from(text).toString("base64url");
  const pass = (text: string) => ({ method: "passphrase", secret: encode(text) });
  const NEEDS = "the passphrase needs at least 12 characters";

  test("a passphrase slot at setup refuses 11 characters and accepts 12, and no answer or log holds the text", async () => {
    const { call, keys } = await setup({ setUp: false });
    const short = await call("POST", "/setup", "admin", await newSlot(call, "passphrase", encode("elevenchars")));
    expect(short.status).toBe(400);
    expect(short.body.error).toBe(NEEDS);
    expect(short.text).not.toContain("elevenchars");
    expect(logs.join("\n")).not.toContain("elevenchars");
    expect(keys.isSetUp()).toBe(false);
    const long = await call("POST", "/setup", "admin", await newSlot(call, "passphrase", encode("twelve chars")));
    expect(long.status).toBe(200);
    expect(long.text).not.toContain("twelve chars");
    expect(logs.join("\n")).not.toContain("twelve chars");
  });

  test("the length counts characters, not bytes, and a leading byte order mark is not counted", async () => {
    const { call } = await setup({ setUp: false });
    const emoji = "\u{1F600}";
    const tooShort = [emoji.repeat(11), "\uFEFFelevenchars"];
    for (const text of tooShort)
      expect((await call("POST", "/setup", "admin", await newSlot(call, "passphrase", encode(text)))).status).toBe(400);
    expect(
      (await call("POST", "/setup", "admin", await newSlot(call, "passphrase", encode(emoji.repeat(12))))).status,
    ).toBe(200);
  });

  test("a new passphrase slot and a recovery to a passphrase need 12 characters too", async () => {
    const { call, keys, recovery } = await setup({ firstSlot: "passkey" });
    const short = await newSlot(call, "passphrase", encode("elevenchars"));
    expect((await call("POST", "/unlock/slots", "admin", { ...short, unlock: PASSKEY })).status).toBe(400);
    const recovered = await call("POST", "/recovery/begin", "admin", { code: recovery.code, ...short });
    expect(recovered.status).toBe(400);
    expect(recovered.body.error).toBe(NEEDS);
    expect(keys.slots().map((slot) => slot.type)).toEqual(["prf"]);
  });

  test("an approval accepts the 4 character passphrase of a slot that is older than the rule", async () => {
    const { call, keys, readyTarget, request, grants } = await setup({ setUp: false });
    await setUpVault(keys, { method: "passphrase", secret: new TextEncoder().encode("abcd") });
    await readyTarget();
    const grant = await request();
    expect((await call("POST", `/grants/${grant.id}/approve`, "admin", { unlock: pass("abcd") })).status).toBe(200);
    expect(grants.get(grant.id)?.state).toBe("active");
  });

  test("GET /status tells whether a key exists", async () => {
    const { call, readyTarget } = await setup();
    expect((await call("GET", "/status")).body.hasKeys).toBe(false);
    await readyTarget();
    expect((await call("GET", "/status")).body.hasKeys).toBe(true);
  });
});

describe("PATCH /targets/:id changes the nodes", () => {
  // A new managed linux target has the key file MANAGED_KEY_FILE, and the node names it back. Dropbear has none.
  const AUTH_OK = { "POST /api/ssh/authorize": { status: 200, body: { keyFile: MANAGED_KEY_FILE } } };
  const AUTH_NO_FILE = { "POST /api/ssh/authorize": { status: 204 } };

  /** An external target `nas` or a managed target `self` (on node2) with a key, two nodes with access, and the list [node1]. */
  const made = async (
    kind: "external" | "managed",
    replies2: Record<string, { status: number; body?: unknown } | Error> = AUTH_OK,
    systemType: "linux" | "dropbear" = "linux",
  ) => {
    const ctx = await setup({ replies2 });
    await ctx.call("PUT", "/nodes/node1", "admin", { enabled: true, sourceAddress: "192.168.1.10" });
    await ctx.call("PUT", "/nodes/node2", "admin", { enabled: true, sourceAddress: "192.168.1.20" });
    const id = kind === "managed" ? "self" : "nas";
    const created = await ctx.call("POST", "/targets", "admin", {
      id,
      account: "root",
      systemType,
      nodes: ["node1"],
      ...(kind === "managed" ? { managedHost: "node2" } : { address: "10.0.0.5" }),
    });
    expect(created.status).toBe(201);
    expect((await ctx.call("POST", `/targets/${id}/key`)).status).toBe(200);
    await ctx.targets.setState(id, "ready");
    ctx.node1.calls.length = 0;
    ctx.node2.calls.length = 0;
    return { ...ctx, id };
  };

  const puts = (node: { calls: Call[] }) =>
    node.calls.filter((item) => item.method === "PUT" && item.path === "/api/ssh/targets").map((item) => item.json);

  test("an admin only: a write user gets 403", async () => {
    const { call } = await made("external");
    expect((await call("PATCH", "/targets/nas", "write", { nodes: ["node1", "node2"] })).status).toBe(403);
    expect(requiredRole("PATCH", "/ssh/targets/nas")).toBe("admin");
  });

  test("the body needs state, nodes or both, and each field is checked", async () => {
    const { call, targets } = await made("external");
    const bad: unknown[] = [
      {},
      { other: 1 },
      { state: "ready" },
      { state: 5 },
      { nodes: "node1" },
      { nodes: [5] },
      { nodes: ["node1", "node1"] },
      { nodes: ["nope"] },
      { nodes: ["../x"] },
      { nodes: Array.from({ length: 201 }, (_item, index) => `n${index}`) },
      { nodes: null },
    ];

    for (const body of bad) expect((await call("PATCH", "/targets/nas", "admin", body)).status).toBe(400);
    expect(targets.get("nas")?.nodes).toEqual(["node1"]);
    expect((await call("PATCH", "/targets/none", "admin", { nodes: ["node1"] })).status).toBe(404);
  });

  test("an external target: the answer holds the new key line, and the provision route shows it too", async () => {
    const { call, targets, keys } = await made("external");
    const patched = await call("PATCH", "/targets/nas", "admin", { nodes: ["node1", "node2"] });
    expect(patched.status).toBe(200);
    expect(targets.get("nas")?.nodes).toEqual(["node1", "node2"]);
    const expected = `from="192.168.1.10,192.168.1.20",restrict ${keys.publicLine("nas")}`;
    expect(patched.body.installLine).toBe(expected);
    expect(patched.body.nodes).toEqual(["node1", "node2"]);
    expect(patched.body.lineUpdated).toBeUndefined();
    const script = await call("GET", "/targets/nas/provision");
    expect(script.body.script).toContain("192.168.1.20");
    expect(script.body.script).toContain(expected);
  });

  test("an external dropbear target: the line has no from, and a change of the nodes gives no new line", async () => {
    const { call, targets, keys } = await made("external", AUTH_NO_FILE, "dropbear");
    const line = `no-port-forwarding,no-agent-forwarding,no-X11-forwarding,no-pty ${keys.publicLine("nas")}`;
    const before = await call("GET", "/targets/nas/provision");
    expect(str(before.body.script)).toContain(line);
    expect(str(before.body.script)).not.toContain("from=");
    const patched = await call("PATCH", "/targets/nas", "admin", { nodes: ["node1", "node2"] });
    expect(patched.status).toBe(200);
    expect(targets.get("nas")?.nodes).toEqual(["node1", "node2"]);
    expect(patched.body.installLine).toBeUndefined();
    const after = await call("GET", "/targets/nas/provision");
    expect(after.body.script).toBe(before.body.script);
  });

  test("a managed dropbear target sends the line without from to its node", async () => {
    const { call, node2 } = await made("managed", AUTH_NO_FILE, "dropbear");
    expect((await call("PATCH", "/targets/self", "admin", { nodes: ["node1", "node2"] })).status).toBe(200);
    const sent = node2.calls.find((item) => item.path.endsWith("/authorize"));
    expect(str((sent?.json as { line: string }).line)).toStartWith(
      "no-port-forwarding,no-agent-forwarding,no-X11-forwarding,no-pty ssh-ed25519 ",
    );
  });

  test("the new list can leave out a node, and a state in the same body applies too", async () => {
    const { call, targets } = await made("external");
    const patched = await call("PATCH", "/targets/nas", "admin", { nodes: ["node2"], state: "draft" });
    expect(patched.status).toBe(200);
    expect(targets.get("nas")).toMatchObject({ nodes: ["node2"], state: "draft" });
    expect(patched.body.installLine).toContain('from="192.168.1.20"');
  });

  test("a list that leaves no node with access is refused with 409 and nothing changes", async () => {
    const { call, targets } = await made("external");
    await call("PUT", "/nodes/node2", "admin", { enabled: false, sourceAddress: "192.168.1.20" });
    const refused = await call("PATCH", "/targets/nas", "admin", { nodes: ["node2"] });
    expect(refused.status).toBe(409);
    expect(targets.get("nas")?.nodes).toEqual(["node1"]);
  });

  test("the old and the new nodes get the target list, and the target is on the new node only after the change", async () => {
    const { call, node1, node2 } = await made("external");
    expect((await call("PATCH", "/targets/nas", "admin", { nodes: ["node2"] })).status).toBe(200);
    expect(puts(node1)).toEqual([{ connectRequests: true, targets: [] }]);
    expect(puts(node2)).toMatchObject([
      { connectRequests: true, targets: [{ id: "nas", account: "root", address: "10.0.0.5" }] },
    ]);
  });

  test("a node that cannot be reached does not undo the change, and the answer says pushed is false", async () => {
    const { call, targets } = await made("external", {
      "PUT /api/ssh/targets": { status: 500, body: { error: "down" } },
    });
    const patched = await call("PATCH", "/targets/nas", "admin", { nodes: ["node1", "node2"] });
    expect(patched.status).toBe(200);
    expect(patched.body.pushed).toBe(false);
    expect(targets.get("nas")?.nodes).toEqual(["node1", "node2"]);
  });

  test("the grants of a removed node end, and the grants of a node that stays do not", async () => {
    const { call, grants, service, node1, node2, targets, id } = await made("external");
    await call("PATCH", `/targets/${id}`, "admin", { nodes: ["node1", "node2"] });
    await call("POST", `/targets/${id}/pin`, "admin", { hostKey: HOST_KEY });
    service.onNodeEvent("node1", "ssh.request", { requestId: "r1", instanceId: "i1", targetId: id });
    service.onNodeEvent("node2", "ssh.request", { requestId: "r2", instanceId: "i2", targetId: id });
    service.onNodeEvent("node2", "ssh.request", { requestId: "r3", instanceId: "i3", targetId: id });
    await flush();
    const byRequest = (requestId: string) => defined(grants.list().find((item) => item.requestId === requestId));
    await targets.setState(id, "ready");
    expect((await call("POST", `/grants/${byRequest("r2").id}/approve`, "admin", { unlock })).status).toBe(200);
    expect((await call("POST", `/grants/${byRequest("r1").id}/approve`, "admin", { unlock })).status).toBe(200);
    node1.calls.length = 0;
    node2.calls.length = 0;

    expect((await call("PATCH", `/targets/${id}`, "admin", { nodes: ["node1"] })).status).toBe(200);
    expect(byRequest("r2")).toMatchObject({ state: "ended", endReason: "target-disabled" });
    expect(byRequest("r3")).toMatchObject({ state: "ended", endReason: "target-disabled" });
    expect(byRequest("r1").state).toBe("active");
    await flush();
    // The node of an ended pending grant is told to reject the request, and the active one to stop.
    expect(node2.paths()).toContain("POST /api/ssh/requests/r3/reject");
    expect(node2.paths()).toContain(`DELETE /api/ssh/grants/${byRequest("r2").id}`);
    expect(node1.paths().filter((item) => item.startsWith("DELETE"))).toEqual([]);
  });

  test("a managed target gets the new line through the node, with the same key and the new sources", async () => {
    const { call, node2, keys, targets } = await made("managed");
    const patched = await call("PATCH", "/targets/self", "admin", { nodes: ["node1", "node2"] });
    expect(patched.status).toBe(200);
    expect(patched.body.lineUpdated).toBe(true);
    expect(patched.body.installLine).toBeUndefined();
    expect(targets.get("self")?.nodes).toEqual(["node1", "node2"]);
    const sent = node2.calls.find((item) => item.path === "/api/ssh/authorize");
    expect(sent?.json).toEqual({
      account: "root",
      systemType: "linux",
      line: `from="192.168.1.10,192.168.1.20",restrict ${keys.publicLine("self")}`,
      keyFile: MANAGED_KEY_FILE,
    });
  });

  test("a managed target installs the line again even when the sources do not change", async () => {
    const { call, node2, keys } = await made("managed");
    await call("PUT", "/nodes/node2", "admin", { enabled: false, sourceAddress: "192.168.1.20" });
    node2.calls.length = 0;
    // The sources of the new list equal the old ones, but the machine can be out of date (a change of node access
    // does not install a line), so the hub asks the node anyway. The script writes nothing when the line is there.
    const patched = await call("PATCH", "/targets/self", "admin", { nodes: ["node1", "node2"] });
    expect(patched.status).toBe(200);
    expect(patched.body.lineUpdated).toBe(true);
    const sent = node2.calls.filter((item) => item.path === "/api/ssh/authorize");
    expect(sent.map((item) => (item.json as { line: string }).line)).toEqual([
      `from="192.168.1.10",restrict ${keys.publicLine("self")}`,
    ]);
  });

  test("an install with the same list still reaches the node, so a line that went out of date is fixed", async () => {
    const { call, node2 } = await made("managed");
    // Node access changed after the install: the stored line on the machine is older than the sources now.
    await call("PUT", "/nodes/node1", "admin", { enabled: true, sourceAddress: "192.168.1.11" });
    node2.calls.length = 0;
    expect((await call("PATCH", "/targets/self", "admin", { nodes: ["node1"] })).status).toBe(200);
    const lines = node2.calls
      .filter((item) => item.path === "/api/ssh/authorize")
      .map((item) => (item.json as { line: string }).line);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('from="192.168.1.11"');
  });

  test("a failed install leaves the list as it was, with no grant for an added node and nothing pushed", async () => {
    const { call, node1, node2, targets, grants, service } = await made("managed", {
      "POST /api/ssh/authorize": { status: 500, body: { error: "cannot write" } },
    });
    service.onNodeEvent("node1", "ssh.request", { requestId: "r1", instanceId: "i1", targetId: "self" });
    await flush();
    const before = grants.list().length;
    node1.calls.length = 0;
    node2.calls.length = 0;
    const refused = await call("PATCH", "/targets/self", "admin", { nodes: ["node2"] });
    expect(refused.status).toBe(502);
    expect(refused.body.error).toContain("node list is as it was");
    expect(targets.get("self")?.nodes).toEqual(["node1"]);
    expect(grants.list()).toHaveLength(before);
    expect(grants.list().filter((item) => item.state === "ended")).toEqual([]);
    expect(puts(node1)).toEqual([]);
    expect(puts(node2)).toEqual([]);
    // First the new line, then the best-effort restore of the old one.
    const lines = node2.calls
      .filter((item) => item.path === "/api/ssh/authorize")
      .map((item) => (item.json as { line: string }).line);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('from="192.168.1.20"');
    expect(lines[1]).toContain('from="192.168.1.10"');
  });

  test("while the install runs, a request from an added node is not accepted", async () => {
    const { call, node2, targets, grants, service } = await made("managed");

    let release: () => void = () => {};

    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const original = node2.client.call.bind(node2.client);

    node2.client.call = async (method, path, options) => {
      if (path === "/api/ssh/authorize") await gate;
      return original(method, path, options);
    };

    const pending = call("PATCH", "/targets/self", "admin", { nodes: ["node1", "node2"] });
    await flush();
    service.onNodeEvent("node2", "ssh.request", { requestId: "late", instanceId: "i2", targetId: "self" });
    await flush();
    expect(targets.get("self")?.nodes).toEqual(["node1"]);
    expect(grants.list().filter((item) => item.requestId === "late")).toEqual([]);
    release();
    expect((await pending).status).toBe(200);
    expect(targets.get("self")?.nodes).toEqual(["node1", "node2"]);
  });

  test("a node that is down is a 502 too and the list stays", async () => {
    const { call, targets } = await made("managed", { "POST /api/ssh/authorize": new Error("connect refused") });
    expect((await call("PATCH", "/targets/self", "admin", { nodes: ["node2"] })).status).toBe(502);
    expect(targets.get("self")?.nodes).toEqual(["node1"]);
  });

  test("a failed write of the list after the install gives the original error, restores the old line, keeps the list", async () => {
    const { call, targets, node2 } = await made("managed");
    targets.setNodes = () => Promise.reject(new Error("disk full"));
    const answer = await call("PATCH", "/targets/self", "admin", { nodes: ["node2"] });
    expect(answer.status).toBe(500);
    expect(targets.get("self")?.nodes).toEqual(["node1"]);
    const lines = node2.calls
      .filter((item) => item.path === "/api/ssh/authorize")
      .map((item) => (item.json as { line: string }).line);
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain('from="192.168.1.10"');
  });

  test("a failed write of the list on an external target gives an error and the old list stays", async () => {
    const { call, targets } = await made("external");
    targets.setNodes = () => Promise.reject(new Error("disk full"));
    expect((await call("PATCH", "/targets/nas", "admin", { nodes: ["node2"] })).status).toBe(500);
    expect(targets.get("nas")?.nodes).toEqual(["node1"]);
  });

  test("a target without a key changes its list and sends nothing to a machine", async () => {
    const ctx = await setup();
    await ctx.call("PUT", "/nodes/node1", "admin", { enabled: true, sourceAddress: "192.168.1.10" });
    await ctx.call("POST", "/targets", "admin", {
      id: "self",
      account: "root",
      systemType: "linux",
      nodes: ["node1"],
      managedHost: "node2",
    });
    ctx.node2.calls.length = 0;
    const patched = await ctx.call("PATCH", "/targets/self", "admin", { nodes: ["node2"] });
    expect(patched.status).toBe(200);
    expect(ctx.targets.get("self")?.nodes).toEqual(["node2"]);
    expect(ctx.node2.paths().filter((item) => item.endsWith("/authorize"))).toEqual([]);
    expect(patched.body.installLine).toBeUndefined();
  });

  test("two changes at the same time: the second gets 409", async () => {
    const { call, node2 } = await made("managed");
    const gate: { release: () => void } = { release: () => {} };
    const wait = new Promise<void>((resolve) => (gate.release = resolve));
    const original = node2.client.call.bind(node2.client);

    node2.client.call = async (...args) => {
      await wait;
      return original(...args);
    };

    const first = call("PATCH", "/targets/self", "admin", { nodes: ["node1", "node2"] });
    await flush();
    expect((await call("PATCH", "/targets/self", "admin", { nodes: ["node1"] })).status).toBe(409);
    expect((await call("DELETE", "/targets/self")).status).toBe(409);
    gate.release();
    expect((await first).status).toBe(200);
  });
});

describe("the provisioner key", () => {
  const external = (id: string, systemType = "linux") => ({
    id,
    address: "10.0.0.5",
    port: 22,
    account: "root",
    systemType,
    nodes: ["node1"],
  });

  test("POST /targets/:id/provisioner-key makes a key with its own line and fingerprint", async () => {
    const { call, readyTarget, keys, targets, grants, request, node1 } = await setup();
    await readyTarget();
    const made = await call("POST", "/targets/nas/provisioner-key");
    expect(made.status).toBe(200);
    expect(made.body.publicLine).toMatch(/^ssh-ed25519 \S+ claude-rc-provisioner:nas$/);
    expect(made.body.fingerprint).not.toBe(targets.get("nas")?.keyFingerprint);
    expect(Object.keys(made.body).sort()).toEqual(["fingerprint", "publicLine"]);
    expect(keys.publicLine("nas", "provisioner")).toBe(defined(made.body.publicLine));
    expect(keys.publicLine("nas")).toContain("claude-rc:nas");
    expect((await call("POST", "/targets/nas/provisioner-key")).status).toBe(409);
    expect(keys.publicLine("nas", "provisioner")).toBe(defined(made.body.publicLine));
    expect((await call("POST", "/targets/nope/provisioner-key")).status).toBe(404);

    // A grant is made with the main key only: the provisioner key never signs for a grant.
    const grant = await request();
    expect((await call("POST", `/grants/${grant.id}/approve`, "admin", { unlock })).status).toBe(200);
    expect(grants.get(grant.id)?.state).toBe("active");
    const sent = node1.calls.find((item) => item.method === "POST" && item.path.endsWith("/grants"));
    expect((sent?.json as { publicKey: string }).publicKey).toBe(keys.publicLine("nas").split(" ")[1]);
    expect((sent?.json as { publicKey: string }).publicKey).not.toBe(
      keys.publicLine("nas", "provisioner").split(" ")[1],
    );
  });

  test("provisioner-key refuses a managed target and a windows target with 400", async () => {
    const { call, keys } = await setup();
    await call("PUT", "/nodes/node1", "admin", { enabled: true, sourceAddress: "192.168.1.10" });
    await call("POST", "/targets", "admin", { ...external("man"), managedHost: "node2" });
    await call("POST", "/targets", "admin", external("win", "windows"));

    for (const id of ["man", "win"]) {
      const refused = await call("POST", `/targets/${id}/provisioner-key`);
      expect(refused.status).toBe(400);
      expect(refused.text).not.toContain(SECRET);
      expect(() => keys.publicLine(id, "provisioner")).toThrow();
    }
  });

  test("provisioner-key needs no unlock, also for a target without a main key", async () => {
    const { call, keys } = await setup();
    await call("POST", "/targets", "admin", external("web"));
    expect((await call("POST", "/targets/web/provisioner-key")).status).toBe(200);
    expect(keys.publicLine("web", "provisioner")).toContain("claude-rc-provisioner:web");
    expect((await call("POST", "/targets/web/provisioner-key")).status).toBe(409);
  });

  test("salt gives the salt of the first slot for any key of a set up vault, for an older client", async () => {
    const { call, readyTarget, keys } = await setup();
    await readyTarget();
    const main = await call("GET", "/targets/nas/salt");
    const other = await call("GET", "/targets/nas/salt?key=provisioner");
    expect(other.status).toBe(200);
    expect(main.body.salt).toBe(keys.unlockInfo().slots.at(0)?.salt);
    expect(other.body.salt).toBe(main.body.salt);
    expect((await call("GET", "/targets/nas/salt?key=main")).body.salt).toBe(main.body.salt);
    expect((await call("GET", "/targets/nas/salt?key=other")).status).toBe(400);
  });

  test("a retire deletes both keys", async () => {
    const { call, readyTarget, keys } = await setup();
    await readyTarget();
    await call("POST", "/targets/nas/provisioner-key");
    expect((await call("DELETE", "/targets/nas")).status).toBe(200);
    expect(() => keys.publicLine("nas")).toThrow();
    expect(() => keys.publicLine("nas", "provisioner")).toThrow();
  });

  test("salt with key=provisioner gives 400 for a managed and a windows target", async () => {
    const { call } = await setup();
    await call("POST", "/targets", "admin", { ...external("man"), managedHost: "node2" });
    await call("POST", "/targets", "admin", external("win", "windows"));
    for (const id of ["man", "win"])
      expect((await call("GET", `/targets/${id}/salt?key=provisioner`)).status).toBe(400);
    expect((await call("GET", "/targets/man/salt")).status).toBe(200);
  });

  /** Holds the next call of a key store method until `release` runs. */
  function gate(keys: object, name: "create" | "remove") {
    let release: () => void = () => {};

    const open = new Promise<void>((resolve) => {
      release = resolve;
    });
    const target = keys as Record<string, (...args: unknown[]) => Promise<unknown>>;
    const original = target[name].bind(keys);

    let entered: () => void = () => {};

    const reached = new Promise<void>((resolve) => {
      entered = resolve;
    });

    target[name] = async (...args) => {
      entered();
      await open;
      return original(...args);
    };

    return { release, reached };
  }

  test("a retire while the provisioner key is made gives 409, and a parallel create gives 409", async () => {
    const { call, readyTarget, keys } = await setup();
    await readyTarget();
    const held = gate(keys, "create");
    const first = call("POST", "/targets/nas/provisioner-key");
    await held.reached;
    expect((await call("DELETE", "/targets/nas")).status).toBe(409);
    expect((await call("POST", "/targets/nas/provisioner-key")).status).toBe(409);
    expect((await call("DELETE", "/targets/nas/provisioner-key")).status).toBe(409);
    held.release();
    expect((await first).status).toBe(200);
    expect(keys.publicLine("nas", "provisioner")).toContain("claude-rc-provisioner:nas");
    expect((await call("DELETE", "/targets/nas")).status).toBe(200);
    expect(() => keys.publicLine("nas", "provisioner")).toThrow();
  });

  test("a create while a retire runs gives 409 and leaves no key behind", async () => {
    const { call, readyTarget, keys } = await setup();
    await readyTarget();
    const held = gate(keys, "remove");
    const retire = call("DELETE", "/targets/nas");
    await held.reached;
    expect((await call("POST", "/targets/nas/provisioner-key")).status).toBe(409);
    expect((await call("DELETE", "/targets/nas/provisioner-key")).status).toBe(409);
    expect((await call("GET", "/targets/nas/salt?key=provisioner")).status).toBe(409);
    held.release();
    expect((await retire).status).toBe(200);
    expect(() => keys.publicLine("nas", "provisioner")).toThrow();
  });

  test("two parallel main key creates give one 200 and one 409", async () => {
    const { call, keys } = await setup();
    await call("PUT", "/nodes/node1", "admin", { enabled: true, sourceAddress: "192.168.1.10" });
    await call("POST", "/targets", "admin", external("web"));
    const held = gate(keys, "create");
    const first = call("POST", "/targets/web/key");
    await held.reached;
    expect((await call("POST", "/targets/web/key")).status).toBe(409);
    expect((await call("DELETE", "/targets/web")).status).toBe(409);
    held.release();
    expect((await first).status).toBe(200);
  });

  test("DELETE provisioner-key clears the key and the fields and keeps the main key", async () => {
    const { call, readyTarget, keys, targets } = await setup();
    await readyTarget();
    expect((await call("DELETE", "/targets/nas/provisioner-key", "write")).status).toBe(403);
    expect((await call("DELETE", "/targets/nope/provisioner-key")).status).toBe(404);
    expect((await call("DELETE", "/targets/nas/provisioner-key")).status).toBe(404);

    await call("POST", "/targets/nas/provisioner-key");
    await targets.setProvisioner("nas", { fingerprint: "SHA256:x", script: "/usr/local/bin/p", source: "10.0.0.2" });
    expect((await call("DELETE", "/targets/nas/provisioner-key")).status).toBe(204);
    expect(() => keys.publicLine("nas", "provisioner")).toThrow();
    expect(targets.get("nas")?.provisionerScript).toBeUndefined();
    expect(keys.publicLine("nas")).toContain("claude-rc:nas");
    expect(
      (await keys.open("nas", { method: "passphrase", secret: new TextEncoder().encode("correct horse") })).fingerprint,
    ).toBe(targets.get("nas")?.keyFingerprint ?? "");
    // The store holds no trace of the slot, so a new key can be made.
    expect((await call("POST", "/targets/nas/provisioner-key")).status).toBe(200);
    expect(
      await keys.removeKey("nas", "main").then(
        () => "ok",
        () => "refused",
      ),
    ).toBe("refused");
    expect(keys.publicLine("nas")).toContain("claude-rc:nas");
  });
});

describe("the provisioner routes: add, change of nodes and retire", () => {
  const SCRIPT_PATH = "/home/u/.claude-rc/provisioner-nas.sh";

  /** Approves a grant on the route and gives the answer. */
  const approveCall = (call: Awaited<ReturnType<typeof setup>>["call"], grantId: string) =>
    call("POST", `/grants/${grantId}/approve`, "admin", { unlock });

  test("a write user gets 403 on the new routes", async () => {
    const { call, provisionerTarget } = await setup({ local: {} });
    await provisionerTarget();
    expect((await call("GET", "/targets/nas/provisioner-install", "write")).status).toBe(403);
    expect((await call("POST", "/targets/nas/provisioner-installed", "write", { script: SCRIPT_PATH })).status).toBe(
      403,
    );
    expect((await call("POST", "/targets/nas/reinstall", "write")).status).toBe(403);
  });

  test("provisioner-install gives a sh script with both lines and the stored sources", async () => {
    const { call, keys, provisionerTarget } = await setup({ local: {} });
    await provisionerTarget();
    const answer = await call("GET", "/targets/nas/provisioner-install");
    expect(answer.status).toBe(200);
    expect(answer.body.shell).toBe("sh");
    const script = str(answer.body.script);
    expect(script).toContain(keys.publicLine("nas", "provisioner"));
    expect(script).toContain(str(keys.publicLine("nas").split(" ")[1]));
    expect(script).toContain("192.168.1.10,192.168.1.20");
    expect(script).toContain(`from=\\"${LOCAL_SOURCE}\\"`);
    expect(script).not.toContain("PRIVATE");
  });

  test("provisioner-install refuses a managed and a windows target, and a target without its keys", async () => {
    const { call, targets } = await setup({ local: {} });
    await call("PUT", "/nodes/node1", "admin", { enabled: true, sourceAddress: "192.168.1.10" });
    await call("PUT", "/nodes/local", "admin", { enabled: true, sourceAddress: LOCAL_SOURCE });
    const add = (id: string, extra: Record<string, unknown>) =>
      call("POST", "/targets", "admin", { id, address: "10.0.0.5", account: "u", nodes: ["node1"], ...extra });
    await add("man", { systemType: "linux", managedHost: "node1" });
    await add("win", { systemType: "windows" });
    await add("rt", { systemType: "dropbear" });
    await add("bare", { systemType: "linux" });
    expect((await call("GET", "/targets/man/provisioner-install")).status).toBe(400);
    expect((await call("GET", "/targets/win/provisioner-install")).status).toBe(400);
    const router = await call("GET", "/targets/rt/provisioner-install");
    expect(router.status).toBe(409);
    expect(router.text).toContain("no key");
    const bare = await call("GET", "/targets/bare/provisioner-install");
    expect(bare.status).toBe(409);
    expect(bare.text).toContain("no key");
    await call("POST", "/targets/bare/key");
    expect((await call("GET", "/targets/bare/provisioner-install")).text).toContain("no provisioner key");
    await call("POST", "/targets/bare/provisioner-key");
    await targets.setNodeAccess("local", { enabled: false, sourceAddress: "" });
    expect((await call("GET", "/targets/bare/provisioner-install")).text).toContain(
      "turn on SSH access for the node local with a source address",
    );
    await targets.setNodeAccess("local", { enabled: true, sourceAddress: LOCAL_SOURCE });
    expect((await call("GET", "/targets/bare/provisioner-install")).status).toBe(200);
    // A pattern in a source cannot go into the script: a plain 409, not a 500.
    await targets.setNodeAccess("node1", { enabled: true, sourceAddress: "192.168.1.*" });
    const pattern = await call("GET", "/targets/bare/provisioner-install");
    expect(pattern.status).toBe(409);
  });

  test("provisioner-installed stores the fields with the source of local and the fingerprint of the stored key", async () => {
    const { call, targets, keys } = await setup({ local: {} });
    await call("PUT", "/nodes/node1", "admin", { enabled: true, sourceAddress: "192.168.1.10" });
    await call("PUT", "/nodes/local", "admin", { enabled: true, sourceAddress: LOCAL_SOURCE });
    await call("POST", "/targets", "admin", {
      id: "nas",
      address: "10.0.0.5",
      account: "u",
      systemType: "linux",
      nodes: ["node1"],
    });
    await call("POST", "/targets/nas/key");
    expect((await call("POST", "/targets/nas/provisioner-installed", "admin", { script: SCRIPT_PATH })).status).toBe(
      409,
    );
    const made = await call("POST", "/targets/nas/provisioner-key");
    const stored = await call("POST", "/targets/nas/provisioner-installed", "admin", {
      script: SCRIPT_PATH,
      fingerprint: "SHA256:forged",
      source: "1.2.3.4",
    });
    expect(stored.status).toBe(200);
    expect(targets.get("nas")).toMatchObject({
      provisionerFingerprint: made.body.fingerprint,
      provisionerScript: SCRIPT_PATH,
      provisionerSource: LOCAL_SOURCE,
    });
    expect(keys.publicLine("nas", "provisioner")).toBe(defined(made.body.publicLine));
  });

  test("provisioner-installed refuses a path that SCRIPT_PATH_RE refuses", async () => {
    const { call, provisionerTarget, targets } = await setup({ local: {} });
    await provisionerTarget();

    for (const script of [
      "relative/provisioner-nas.sh",
      "/home/u u/.claude-rc/provisioner-nas.sh",
      '/home/u"/provisioner-nas.sh',
      "/home/u,x/provisioner-nas.sh",
      "/home/u/.claude-rc/provisioner-other.sh",
      "",
    ]) {
      const refused = await call("POST", "/targets/nas/provisioner-installed", "admin", { script });
      expect([script, refused.status]).toEqual([script, 400]);
    }

    expect(targets.get("nas")?.provisionerScript).toBe(SCRIPT_PATH);
  });

  test("the add: main key, provisioner key, install script, installed, test, then one maintenance install", async () => {
    const { call, targets, runner, grants } = await setup({ local: {} });
    await call("PUT", "/nodes/node1", "admin", { enabled: true, sourceAddress: "192.168.1.10" });
    await call("PUT", "/nodes/local", "admin", { enabled: true, sourceAddress: LOCAL_SOURCE });
    await call("POST", "/targets", "admin", {
      id: "nas",
      address: "10.0.0.5",
      account: "u",
      systemType: "linux",
      nodes: ["node1"],
    });
    await call("POST", "/targets/nas/key");
    await call("POST", "/targets/nas/pin", "admin", { hostKey: HOST_KEY });
    await call("POST", "/targets/nas/provisioner-key");
    expect((await call("GET", "/targets/nas/provisioner-install")).status).toBe(200);
    // The owner runs both install scripts with `--identity`, then the hub stores the path.
    expect((await call("POST", "/targets/nas/provisioner-installed", "admin", { script: SCRIPT_PATH })).status).toBe(
      200,
    );
    await targets.setState("nas", "ready");
    const started = await call("POST", "/targets/nas/reinstall");
    expect(started.status).toBe(202);
    expect(started.body.maintenance).toMatchObject({
      state: "pending",
      targetId: "nas",
      maintenance: { action: "install" },
    });
    expect(runner.commands()).toEqual([]);
    const approved = await approveCall(call, str(defined(started.body.maintenance).id));
    expect(approved.status).toBe(200);
    expect(approved.body).toMatchObject({ state: "ended", endReason: "done", maintenance: { result: "done" } });
    expect(runner.commands()).toEqual(["sources 192.168.1.10", "on", "status"]);
    expect(grants.list().filter((grant) => grant.maintenance)).toHaveLength(1);
  });

  test("a failed reinstall answers 502 with the detail and changes no target field", async () => {
    const runner = fakeRunner({ on: { code: 4, stderr: "error guard nothing was written\n" } });
    const { call, provisionerTarget, targets } = await setup({ local: { runner } });
    await provisionerTarget();
    const before = targets.get("nas");
    const started = await call("POST", "/targets/nas/reinstall");
    const approved = await approveCall(call, str(defined(started.body.maintenance).id));
    expect(approved.status).toBe(502);
    expect(approved.text).toContain("the key line was not put back on the machine");
    expect(approved.text).toContain("guard");
    expect(targets.get("nas")).toEqual(before);
  });

  test("PATCH of a target with a provisioner answers 202 and stores nothing yet", async () => {
    const { call, provisionerTarget, targets, runner, node1, node2 } = await setup({ local: {} });
    await provisionerTarget();
    const pushes = () => [...node1.paths(), ...node2.paths()].filter((path) => path === "PUT /api/ssh/targets").length;
    const before = pushes();
    const answer = await call("PATCH", "/targets/nas", "admin", { nodes: ["node2"] });
    expect(answer.status).toBe(202);
    expect(answer.body.maintenance).toMatchObject({
      state: "pending",
      nodeId: "local",
      instanceId: "maintenance",
      maintenance: {
        action: "sources",
        fromNodes: ["node1", "node2"],
        toNodes: ["node2"],
        fromSources: ["192.168.1.10", "192.168.1.20"],
        toSources: ["192.168.1.20"],
      },
    });
    expect(targets.get("nas")?.nodes).toEqual(["node1", "node2"]);
    expect(runner.commands()).toEqual([]);
    expect(pushes()).toBe(before);
    expect(answer.body.installLine).toBeUndefined();
  });

  test("PATCH that keeps no old address needs confirm and answers 409 without it", async () => {
    const { call, provisionerTarget, targets } = await setup({ local: {} });
    await provisionerTarget("nas", ["node1"]);
    const refused = await call("PATCH", "/targets/nas", "admin", { nodes: ["node2"] });
    expect(refused.status).toBe(409);
    expect(refused.body.error).toBe(
      "the new list allows none of the addresses that work now: send it again with confirm",
    );
    expect((await call("PATCH", "/targets/nas", "admin", { nodes: ["node2"], confirm: "yes" })).status).toBe(400);
    expect((await call("PATCH", "/targets/nas", "admin", { nodes: ["node2"], confirm: false })).status).toBe(409);
    const accepted = await call("PATCH", "/targets/nas", "admin", { nodes: ["node2"], confirm: true });
    expect(accepted.status).toBe(202);
    expect(targets.get("nas")?.nodes).toEqual(["node1"]);
  });

  test("PATCH of a dropbear target with a provisioner needs no confirm: the line has no address to lose", async () => {
    const { call, provisionerTarget, targets } = await setup({ local: {} });
    await provisionerTarget("rt", ["node1"], "dropbear");
    const accepted = await call("PATCH", "/targets/rt", "admin", { nodes: ["node2"] });
    expect(accepted.status).toBe(202);
    expect(accepted.body.maintenance).toMatchObject({
      maintenance: { action: "sources", toSources: ["192.168.1.20"] },
    });
    expect(targets.get("rt")?.nodes).toEqual(["node1"]);
  });

  test("PATCH with state and nodes together is refused for a target with a provisioner, and state alone works", async () => {
    const { call, provisionerTarget, targets } = await setup({ local: {} });
    await provisionerTarget();
    expect((await call("PATCH", "/targets/nas", "admin", { nodes: ["node2"], state: "disabled" })).status).toBe(400);
    const state = await call("PATCH", "/targets/nas", "admin", { state: "disabled" });
    expect(state.status).toBe(200);
    expect(targets.get("nas")?.state).toBe("disabled");
  });

  test("approve of sources stores the list, ends the grants of removed nodes and pushes", async () => {
    const { call, provisionerTarget, targets, runner, grants, service, node1, node2 } = await setup({ local: {} });
    await provisionerTarget();
    // A session grant of node1, which leaves the list.
    service.onNodeEvent("node1", "ssh.request", { requestId: "r1", instanceId: "inst1", targetId: "nas" });
    await flush();
    const session = grants.list().find((grant) => grant.requestId === "r1");
    expect((await call("POST", `/grants/${session?.id}/approve`, "admin", { unlock })).status).toBe(200);
    const started = await call("PATCH", "/targets/nas", "admin", { nodes: ["node2"] });
    const pushedBefore = node2.paths().filter((path) => path === "PUT /api/ssh/targets").length;
    const approved = await approveCall(call, str(defined(started.body.maintenance).id));
    expect(approved.status).toBe(200);
    expect(approved.body).toMatchObject({
      id: defined(started.body.maintenance).id,
      state: "ended",
      endReason: "done",
      maintenance: { result: "done", changed: true },
      lineUpdated: true,
      pushed: true,
      target: { id: "nas", nodes: ["node2"] },
    });
    expect(runner.commands()).toEqual(["sources 192.168.1.20", "status"]);
    expect(targets.get("nas")?.nodes).toEqual(["node2"]);
    expect(grants.get(str(session?.id))).toMatchObject({ state: "ended", endReason: "target-disabled" });
    expect(node2.paths().filter((path) => path === "PUT /api/ssh/targets").length).toBe(pushedBefore + 1);
    expect(node1.paths()).toContain("PUT /api/ssh/targets");
    expect(service.maintenanceFor("nas")).toBeUndefined();
  });

  test("a failed sources run keeps the list, restores the old sources and answers 502", async () => {
    const runner = fakeRunner({
      sources: (command) =>
        command === "sources 192.168.1.20"
          ? { code: 255, stderr: "ssh: connect to host 10.0.0.5 port 22: Connection timed out\n" }
          : { code: 0, stdout: `ok ${command}\n` },
    });
    const { call, provisionerTarget, targets, grants } = await setup({ local: { runner } });
    await provisionerTarget();
    const started = await call("PATCH", "/targets/nas", "admin", { nodes: ["node2"] });
    const approved = await approveCall(call, str(defined(started.body.maintenance).id));
    expect(approved.status).toBe(502);
    expect(approved.body.error).toStartWith(
      "the key line on the machine was not updated, so the node list is as it was: ",
    );
    expect(runner.commands()).toEqual(["sources 192.168.1.20", "sources 192.168.1.10,192.168.1.20"]);
    expect(targets.get("nas")?.nodes).toEqual(["node1", "node2"]);
    expect(grants.get(str(defined(started.body.maintenance).id))?.maintenance).toMatchObject({
      result: "failed",
      changed: false,
    });
    // The lock clears: a new change can start.
    expect((await call("PATCH", "/targets/nas", "admin", { nodes: ["node2"] })).status).toBe(202);
  });

  test("a status that does not match after sources counts as a failure", async () => {
    const runner = fakeRunner({ status: { code: 0, stdout: "ok status absent 192.168.1.20\n" } });
    const { call, provisionerTarget, targets } = await setup({ local: { runner } });
    await provisionerTarget();
    const started = await call("PATCH", "/targets/nas", "admin", { nodes: ["node2"] });
    const approved = await approveCall(call, str(defined(started.body.maintenance).id));
    expect(approved.status).toBe(502);
    expect(approved.body.error).toContain("does not hold the list after the run");
    expect(runner.commands()).toEqual(["sources 192.168.1.20", "status", "sources 192.168.1.10,192.168.1.20"]);
    expect(targets.get("nas")?.nodes).toEqual(["node1", "node2"]);
  });

  test("a failed setNodes after a good run restores the old sources", async () => {
    const { call, provisionerTarget, targets, runner, grants } = await setup({ local: {} });
    await provisionerTarget();
    const started = await call("PATCH", "/targets/nas", "admin", { nodes: ["node2"] });
    const spy = spyOn(targets, "setNodes").mockImplementation(() => Promise.reject(new Error("disk full")));
    const approved = await approveCall(call, str(defined(started.body.maintenance).id));
    spy.mockRestore();
    expect(approved.status).toBe(500);
    expect(runner.commands()).toEqual(["sources 192.168.1.20", "status", "sources 192.168.1.10,192.168.1.20"]);
    expect(targets.get("nas")?.nodes).toEqual(["node1", "node2"]);
    expect(grants.get(str(defined(started.body.maintenance).id))?.maintenance).toMatchObject({
      result: "failed",
      changed: false,
      detail: "the change was not stored: disk full",
    });
  });

  test("a setNodes that ends after the time limit is undone and the old sources go back", async () => {
    const { call, provisionerTarget, targets, runner, timers, service } = await setup({
      local: { commitTimeoutMs: 5_000 },
    });
    await provisionerTarget();
    const started = await call("PATCH", "/targets/nas", "admin", { nodes: ["node2"] });
    const real = targets.setNodes.bind(targets);
    let release: (() => void) | undefined;
    const spy = spyOn(targets, "setNodes").mockImplementation(async (id, list) => {
      spy.mockRestore();
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      await real(id, list);
    });
    const approving = approveCall(call, str(defined(started.body.maintenance).id));
    for (let round = 0; round < 500 && !release; round++) await Bun.sleep(10);
    expect(release).toBeDefined();
    await timers.advance(5_000);
    const approved = await approving;
    expect(approved.status).toBe(502);
    expect(approved.body.error).toBe("the change could not be stored in time");
    expect(runner.commands()).toEqual(["sources 192.168.1.20", "status", "sources 192.168.1.10,192.168.1.20"]);
    // The stalled write still holds the lock: no new change starts before the store is final.
    expect(service.maintenanceFor("nas")?.id).toBe(defined(started.body.maintenance).id);
    const second = await call("PATCH", "/targets/nas", "admin", { nodes: ["node1"] });
    expect(second.status).toBe(409);
    expect(second.body.error).toBe("a maintenance request waits for this target");
    expect((await call("POST", "/targets/nas/reinstall")).status).toBe(409);
    expect((await call("DELETE", "/targets/nas")).status).toBe(409);
    // The late write lands, and the route writes the old list back.
    release?.();
    for (let round = 0; round < 100 && service.maintenanceFor("nas"); round++) await flush();
    expect(service.maintenanceFor("nas")).toBeUndefined();
    expect(targets.get("nas")?.nodes).toEqual(["node1", "node2"]);
    expect(logs.some((line) => line.includes("late commit undone"))).toBe(true);
    // The store and the machine agree: the last list sent to the target is the one of the stored nodes.
    const machine = runner
      .commands()
      .filter((command) => command.startsWith("sources "))
      .at(-1);
    expect(machine).toBe(`sources ${targets.sourcesOf(targets.get("nas") ?? { nodes: [] }).join(",")}`);
    // Now a new change starts.
    expect((await call("PATCH", "/targets/nas", "admin", { nodes: ["node2"] })).status).toBe(202);
  });

  test("a late undo that fails logs the class of the error, not its text", async () => {
    const { call, provisionerTarget, targets, timers, service } = await setup({ local: { commitTimeoutMs: 5_000 } });
    await provisionerTarget();
    const started = await call("PATCH", "/targets/nas", "admin", { nodes: ["node2"] });
    const real = targets.setNodes.bind(targets);
    let release: (() => void) | undefined;
    const spy = spyOn(targets, "setNodes").mockImplementation(async (id, list) => {
      spy.mockRestore();
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      await real(id, list);
    });
    const undo = spyOn(targets, "setNodesIf").mockImplementation(() =>
      Promise.reject(new Error("EACCES /var/lib/secret/targets.json")),
    );
    const approving = approveCall(call, str(defined(started.body.maintenance).id));
    for (let round = 0; round < 500 && !release; round++) await Bun.sleep(10);
    await timers.advance(5_000);
    expect((await approving).status).toBe(502);
    release?.();
    for (let round = 0; round < 100 && service.maintenanceFor("nas"); round++) await flush();
    undo.mockRestore();
    const line = logs.find((item) => item.includes("late commit undo failed="));
    expect(line).toEndWith("late commit undo failed=Error");
    expect(logs.join("\n")).not.toContain("/var/lib/secret");
  });

  test("an approve while the DELETE still sets up the request says to try again in a moment", async () => {
    const { call, provisionerTarget, targets, grants } = await setup({ local: {} });
    await provisionerTarget();
    const real = targets.setState.bind(targets);
    let release: (() => void) | undefined;
    const spy = spyOn(targets, "setState").mockImplementation(async (id, state) => {
      spy.mockRestore();
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      await real(id, state);
    });
    const deleting = call("DELETE", "/targets/nas");
    for (let round = 0; round < 500 && !release; round++) await Bun.sleep(10);
    const waiting = grants.list().find((grant) => grant.maintenance?.action === "uninstall");
    expect(waiting?.state).toBe("pending");
    const early = await approveCall(call, str(waiting?.id));
    expect(early.status).toBe(409);
    expect(early.body.error).toBe("the request is still being set up or another change runs: try again in a moment");
    expect(grants.get(str(waiting?.id))?.state).toBe("pending");
    release?.();
    expect((await deleting).status).toBe(202);
    const approved = await approveCall(call, str(waiting?.id));
    expect(approved.body.retired).toMatchObject({ line: "removed" });
  });

  test("a revoke of an uninstall before any step ran is a deny: the target stays disabled", async () => {
    const { call, provisionerTarget, targets, keys, grants, local, runner } = await setup({ local: {} });
    await provisionerTarget();
    const started = await call("DELETE", "/targets/nas");
    const id = str(defined(started.body.maintenance).id);
    const realCall = local.client.call.bind(local.client);

    local.client.call = (method, path, options) => {
      // The owner revokes while the grant reaches local.
      if (method === "POST" && path === "/api/ssh/grants") grants.revoke(id, "admin");
      return realCall(method, path, options);
    };

    const approved = await approveCall(call, id);
    expect(approved.status).toBe(409);
    expect(approved.body.error).toContain("retire it without cleanup");
    expect(runner.commands()).toEqual([]);
    expect(targets.get("nas")?.state).toBe("disabled");
    expect(keys.publicLine("nas", "provisioner")).toBeTruthy();
    expect(grants.get(id)).toMatchObject({ state: "ended", endReason: "revoked" });
    expect((await call("DELETE", "/targets/nas?cleanup=none")).body).toMatchObject({ line: "manual" });
  });

  test("a revoke of an uninstall after its step started still retires with line failed", async () => {
    const box: { grants?: Awaited<ReturnType<typeof setup>>["grants"] } = {};
    const runner = fakeRunner({
      uninstall: () => {
        const active = box.grants?.list().find((grant) => grant.maintenance && grant.state === "active");
        if (active) box.grants?.revoke(active.id, "admin");
        return { code: 255, stderr: "ssh: connection closed\n" };
      },
    });
    const made = await setup({ local: { runner } });
    box.grants = made.grants;
    await made.provisionerTarget();
    const started = await made.call("DELETE", "/targets/nas");
    const approved = await approveCall(made.call, str(defined(started.body.maintenance).id));
    expect(approved.status).toBe(200);
    expect(approved.body).toMatchObject({ endReason: "revoked", maintenance: { started: true } });
    expect(approved.body.retired).toMatchObject({ line: "failed" });
    expect(made.targets.get("nas")).toBeUndefined();
  });

  test("a key route and a retire at the same time leave no orphan key", async () => {
    const { call, keys } = await setup({ local: {} });
    await call("PUT", "/nodes/node1", "admin", { enabled: true, sourceAddress: "192.168.1.10" });
    await call("PUT", "/nodes/local", "admin", { enabled: true, sourceAddress: LOCAL_SOURCE });

    for (const [id, route] of [
      ["k1", "key"],
      ["k2", "provisioner-key"],
    ] as const) {
      await call("POST", "/targets", "admin", {
        id,
        address: "10.0.0.5",
        account: "u",
        systemType: "linux",
        nodes: ["node1"],
      });
      if (route === "provisioner-key") await call("POST", `/targets/${id}/key`);
      const [made, retired] = await Promise.all([
        call("POST", `/targets/${id}/${route}`),
        call("DELETE", `/targets/${id}`),
      ]);
      // The two take turns: the retire removes the new key, finds the key route busy (409), or runs first.
      expect([200, 404], route).toContain(made.status);
      expect([200, 409], route).toContain(retired.status);
      if (retired.status === 200) expect(() => keys.publicLine(id, route === "key" ? "main" : "provisioner")).toThrow();
    }
  });

  test("provisioner-install gives the router version for a dropbear target", async () => {
    const { call } = await setup({ local: {} });
    await call("PUT", "/nodes/node1", "admin", { enabled: true, sourceAddress: "192.168.1.10" });
    await call("PUT", "/nodes/local", "admin", { enabled: true, sourceAddress: LOCAL_SOURCE });
    await call("POST", "/targets", "admin", {
      id: "rt",
      address: "10.0.0.5",
      account: "admin",
      nodes: ["node1"],
      systemType: "dropbear",
    });
    await call("POST", "/targets/rt/key");
    await call("POST", "/targets/rt/provisioner-key");
    const found = await call("GET", "/targets/rt/provisioner-install");
    expect(found.status).toBe(200);
    expect(found.body.shell).toBe("sh");
    const script = str(found.body.script);
    expect(script).toContain('nvram set "sshd_authkeys=$nvv"');
    expect(script).toContain("/jffs/scripts");
    expect(script).toContain("no-port-forwarding,no-agent-forwarding,no-X11-forwarding,no-pty,command=");
    expect(script).not.toContain("PRIVATE");
  });

  test("provisioner-installed takes only the fixed router path for a dropbear target", async () => {
    const { call, targets } = await setup({ local: {} });
    await call("PUT", "/nodes/node1", "admin", { enabled: true, sourceAddress: "192.168.1.10" });
    await call("PUT", "/nodes/local", "admin", { enabled: true, sourceAddress: LOCAL_SOURCE });
    await call("POST", "/targets", "admin", {
      id: "rt",
      address: "10.0.0.5",
      account: "admin",
      nodes: ["node1"],
      systemType: "dropbear",
    });
    await call("POST", "/targets/rt/key");
    await call("POST", "/targets/rt/provisioner-key");

    for (const script of ["/home/u/.claude-rc/provisioner-rt.sh", "/tmp/jffs/scripts/claude-rc-provisioner-rt.sh"]) {
      expect((await call("POST", "/targets/rt/provisioner-installed", "admin", { script })).status, script).toBe(400);
    }

    const done = await call("POST", "/targets/rt/provisioner-installed", "admin", {
      script: "/jffs/scripts/claude-rc-provisioner-rt.sh",
    });
    expect(done.status).toBe(200);
    expect(targets.get("rt")?.provisionerScript).toBe("/jffs/scripts/claude-rc-provisioner-rt.sh");
  });

  test("provisioner-installed refuses a target without a main key", async () => {
    const { call, keys } = await setup({ local: {} });
    await call("PUT", "/nodes/node1", "admin", { enabled: true, sourceAddress: "192.168.1.10" });
    await call("PUT", "/nodes/local", "admin", { enabled: true, sourceAddress: LOCAL_SOURCE });
    const add = (id: string, systemType: string) =>
      call("POST", "/targets", "admin", { id, address: "10.0.0.5", account: "u", nodes: ["node1"], systemType });
    await add("bare", "linux");
    // A provisioner key without the main key: there is no main line for the script to switch.
    await keys.create("bare", "provisioner");
    const bare = await call("POST", "/targets/bare/provisioner-installed", "admin", {
      script: "/home/u/.claude-rc/provisioner-bare.sh",
    });
    expect(bare.status).toBe(409);
    expect(bare.text).toContain("no key");
  });

  test("a second PATCH while one waits answers 409, and a deny clears the lock", async () => {
    const { call, provisionerTarget } = await setup({ local: {} });
    await provisionerTarget();
    const started = await call("PATCH", "/targets/nas", "admin", { nodes: ["node2"] });
    const second = await call("PATCH", "/targets/nas", "admin", { nodes: ["node1"] });
    expect(second.status).toBe(409);
    expect(second.body.error).toBe("a maintenance request waits for this target");
    expect((await call("PATCH", "/targets/nas", "admin", { state: "disabled" })).status).toBe(409);
    expect((await call("DELETE", "/targets/nas")).status).toBe(409);
    expect((await call("DELETE", "/targets/nas?cleanup=none")).status).toBe(409);
    expect((await call("POST", "/targets/nas/reinstall")).status).toBe(409);
    expect((await call("DELETE", "/targets/nas/provisioner-key")).status).toBe(409);
    expect((await call("POST", "/targets/nas/provisioner-installed", "admin", { script: SCRIPT_PATH })).status).toBe(
      409,
    );
    // The approve sheet still gets the salt of the provisioner key.
    expect((await call("GET", "/targets/nas/salt?key=provisioner")).status).toBe(200);
    expect((await call("POST", `/grants/${defined(started.body.maintenance).id}/deny`)).status).toBe(200);
    expect((await call("PATCH", "/targets/nas", "admin", { nodes: ["node1"] })).status).toBe(202);
  });

  test("an expired request clears the lock and changes nothing", async () => {
    const { call, provisionerTarget, timers, targets, runner } = await setup({ local: {} });
    await provisionerTarget();
    await call("PATCH", "/targets/nas", "admin", { nodes: ["node2"] });
    await timers.advance(10 * 60_000);
    expect(targets.get("nas")?.nodes).toEqual(["node1", "node2"]);
    expect(runner.commands()).toEqual([]);
    expect((await call("PATCH", "/targets/nas", "admin", { nodes: ["node2"] })).status).toBe(202);
  });

  test("PATCH of a target without a provisioner keeps installLine", async () => {
    const { call, readyTarget, targets } = await setup({ local: {} });
    await readyTarget();
    await call("PUT", "/nodes/node2", "admin", { enabled: true, sourceAddress: "192.168.1.20" });
    const answer = await call("PATCH", "/targets/nas", "admin", { nodes: ["node2"] });
    expect(answer.status).toBe(200);
    expect(str(answer.body.installLine)).toStartWith('from="192.168.1.20",restrict ssh-ed25519 ');
    expect(targets.get("nas")?.nodes).toEqual(["node2"]);
  });

  test("approve after the provisioner key went away answers 409 and ends the grant", async () => {
    const { call, provisionerTarget, keys, grants, runner } = await setup({ local: {} });
    await provisionerTarget();
    const started = await call("PATCH", "/targets/nas", "admin", { nodes: ["node2"] });
    await keys.removeKey("nas", "provisioner");
    const approved = await approveCall(call, str(defined(started.body.maintenance).id));
    expect(approved.status).toBe(409);
    expect(approved.body.error).toBe("this target has no provisioner");
    expect(grants.get(str(defined(started.body.maintenance).id))?.state).toBe("ended");
    expect(runner.commands()).toEqual([]);
  });

  test("DELETE of a target with a provisioner answers 202 and keeps the target disabled", async () => {
    const { call, provisionerTarget, targets, keys, grants, service, runner } = await setup({ local: {} });
    await provisionerTarget();
    service.onNodeEvent("node1", "ssh.request", { requestId: "r1", instanceId: "inst1", targetId: "nas" });
    await flush();
    const session = grants.list().find((grant) => grant.requestId === "r1");
    expect((await call("POST", `/grants/${session?.id}/approve`, "admin", { unlock })).status).toBe(200);
    const answer = await call("DELETE", "/targets/nas");
    expect(answer.status).toBe(202);
    expect(answer.body.maintenance).toMatchObject({
      state: "pending",
      maintenance: { action: "uninstall" },
    });
    expect(targets.get("nas")?.state).toBe("disabled");
    expect(keys.publicLine("nas")).toBeTruthy();
    expect(keys.publicLine("nas", "provisioner")).toBeTruthy();
    // The session grant ends as today, and the maintenance grant survives the disable.
    expect(grants.get(str(session?.id))).toMatchObject({ state: "ended", endReason: "target-disabled" });
    expect(grants.get(str(defined(answer.body.maintenance).id))?.state).toBe("pending");
    expect(runner.commands()).toEqual([]);
    expect((await call("DELETE", "/targets/nas")).status).toBe(409);
  });

  test("approve of uninstall deletes both keys and the target with line removed", async () => {
    const { call, provisionerTarget, targets, keys, runner, node1 } = await setup({ local: {} });
    await provisionerTarget();
    const started = await call("DELETE", "/targets/nas");
    const approved = await approveCall(call, str(defined(started.body.maintenance).id));
    expect(approved.status).toBe(200);
    expect(approved.body).toMatchObject({
      id: defined(started.body.maintenance).id,
      state: "ended",
      maintenance: { result: "done" },
      retired: { id: "nas", account: "u", address: "10.0.0.5", managed: false, line: "removed" },
    });
    expect(defined(approved.body.retired).comments).toBeUndefined();
    expect(runner.commands()).toEqual(["uninstall"]);
    expect(targets.get("nas")).toBeUndefined();
    expect(() => keys.publicLine("nas")).toThrow();
    expect(() => keys.publicLine("nas", "provisioner")).toThrow();
    expect(node1.paths()).toContain("PUT /api/ssh/targets");
    expect(logs).toContain("audit ssh target=nas retired line=removed");
  });

  test("a failed uninstall still retires with line failed and names both comments", async () => {
    const runner = fakeRunner({ uninstall: { code: 255, stderr: "ssh: connect to host 10.0.0.5: No route\n" } });
    const { call, provisionerTarget, targets, keys } = await setup({ local: { runner } });
    await provisionerTarget();
    const started = await call("DELETE", "/targets/nas");
    const approved = await approveCall(call, str(defined(started.body.maintenance).id));
    expect(approved.status).toBe(200);
    expect(approved.body.maintenance).toMatchObject({ result: "failed" });
    expect(approved.body.retired).toMatchObject({
      id: "nas",
      line: "failed",
      comments: ["claude-rc:nas", "claude-rc-provisioner:nas"],
      script: SCRIPT_PATH,
    });
    expect(str(defined(approved.body.retired).detail)).toContain("claude-rc:nas");
    expect(str(defined(approved.body.retired).detail)).toContain("claude-rc-provisioner:nas");
    expect(targets.get("nas")).toBeUndefined();
    expect(() => keys.publicLine("nas", "provisioner")).toThrow();
  });

  test("an uninstall whose grant local cannot take still retires with line failed", async () => {
    const { call, provisionerTarget, targets, runner } = await setup({
      local: { replies: { "POST /api/ssh/grants": { status: 500, body: { error: "the agent did not start" } } } },
    });
    await provisionerTarget();
    const started = await call("DELETE", "/targets/nas");
    const approved = await approveCall(call, str(defined(started.body.maintenance).id));
    expect(approved.status).toBe(200);
    expect(approved.body.retired).toMatchObject({ line: "failed" });
    expect(str(defined(approved.body.retired).detail)).toContain("the agent did not start");
    expect(runner.commands()).toEqual([]);
    expect(targets.get("nas")).toBeUndefined();
  });

  test("a wrong unlock on an uninstall keeps the target and the grant pending", async () => {
    const { call, provisionerTarget, targets, grants } = await setup({ local: {} });
    await provisionerTarget();
    const started = await call("DELETE", "/targets/nas");
    const wrong = await call("POST", `/grants/${defined(started.body.maintenance).id}/approve`, "admin", {
      unlock: wrongUnlock,
    });
    expect(wrong.status).toBe(403);
    expect(targets.get("nas")?.state).toBe("disabled");
    expect(grants.get(str(defined(started.body.maintenance).id))?.state).toBe("pending");
  });

  test("a denied uninstall keeps the target, and cleanup=none retires with line manual", async () => {
    const { call, provisionerTarget, targets, keys, runner } = await setup({ local: {} });
    await provisionerTarget();
    const started = await call("DELETE", "/targets/nas");
    expect((await call("POST", `/grants/${defined(started.body.maintenance).id}/deny`)).status).toBe(200);
    expect(targets.get("nas")?.state).toBe("disabled");
    expect(keys.publicLine("nas", "provisioner")).toBeTruthy();
    expect((await call("DELETE", "/targets/nas?cleanup=all")).status).toBe(400);
    const retired = await call("DELETE", "/targets/nas?cleanup=none");
    expect(retired.status).toBe(200);
    expect(retired.body).toMatchObject({
      id: "nas",
      line: "manual",
      comments: ["claude-rc:nas", "claude-rc-provisioner:nas"],
      script: SCRIPT_PATH,
    });
    expect(targets.get("nas")).toBeUndefined();
    expect(() => keys.publicLine("nas", "provisioner")).toThrow();
    expect(runner.commands()).toEqual([]);
  });

  test("an expired uninstall request keeps the target disabled, and a new DELETE asks again", async () => {
    const { call, provisionerTarget, targets, timers } = await setup({ local: {} });
    await provisionerTarget();
    await call("DELETE", "/targets/nas");
    await timers.advance(10 * 60_000);
    expect(targets.get("nas")?.state).toBe("disabled");
    const again = await call("DELETE", "/targets/nas");
    expect(again.status).toBe(202);
    expect(again.body.maintenance).toMatchObject({ state: "pending", maintenance: { action: "uninstall" } });
  });

  test("a DELETE that the preconditions refuse changes nothing", async () => {
    const { call, provisionerTarget, targets, grants } = await setup({ local: {} });
    await provisionerTarget();
    await targets.setNodeAccess("local", { enabled: true, sourceAddress: "192.168.1.104" });
    const refused = await call("DELETE", "/targets/nas");
    expect(refused.status).toBe(409);
    expect(refused.body.error).toContain("claude-rc ssh target provisioner nas --identity <file>");
    expect(targets.get("nas")?.state).toBe("ready");
    expect(grants.list().filter((grant) => grant.maintenance)).toEqual([]);
  });

  test("the maintenance grant survives endGrantsOf of a disable and of a node change", async () => {
    const { call, provisionerTarget, targets, grants } = await setup({ local: {} });
    // `local` is a session node of the target too, and it leaves the list.
    await provisionerTarget("nas", ["local", "node1"]);
    const started = await call("PATCH", "/targets/nas", "admin", { nodes: ["node1"] });
    expect(started.status).toBe(202);
    const approved = await approveCall(call, str(defined(started.body.maintenance).id));
    expect(approved.status).toBe(200);
    expect(approved.body).toMatchObject({ endReason: "done", maintenance: { result: "done" } });
    expect(targets.get("nas")?.nodes).toEqual(["node1"]);

    // The disable of a retire runs while the uninstall grant waits.
    const retire = await call("DELETE", "/targets/nas");
    expect(grants.get(str(defined(retire.body.maintenance).id))?.state).toBe("pending");
    const done = await approveCall(call, str(defined(retire.body.maintenance).id));
    expect(done.body).toMatchObject({ endReason: "done", retired: { line: "removed" } });
  });

  test("PUT /nodes/local with a new address lists the stale provisioners", async () => {
    const { call, provisionerTarget } = await setup({ local: {} });
    await provisionerTarget();
    await provisionerTarget("web");
    const same = await call("PUT", "/nodes/local", "admin", { enabled: true, sourceAddress: LOCAL_SOURCE });
    expect(same.body.staleProvisioners).toEqual([]);
    const moved = await call("PUT", "/nodes/local", "admin", { enabled: true, sourceAddress: "192.168.1.104" });
    expect(moved.status).toBe(200);
    expect(moved.body.staleProvisioners).toEqual(["nas", "web"]);
    const off = await call("PUT", "/nodes/local", "admin", { enabled: false, sourceAddress: "" });
    expect(off.body.staleProvisioners).toEqual(["nas", "web"]);
    const other = await call("PUT", "/nodes/node1", "admin", { enabled: true, sourceAddress: "192.168.1.11" });
    expect(other.body.staleProvisioners).toBeUndefined();
  });

  test("no answer and no log line holds a key, an unlock or the output of the script", async () => {
    const { call, provisionerTarget, runner } = await setup({ local: {} });
    await provisionerTarget();
    const started = await call("PATCH", "/targets/nas", "admin", { nodes: ["node2"] });
    const approved = await approveCall(call, str(defined(started.body.maintenance).id));
    const text = [started.text, approved.text, ...logs].join("\n");
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain("ok sources");
    expect(text).not.toContain("PRIVATE KEY");
    expect(runner.commands()).toHaveLength(2);
  });
});
