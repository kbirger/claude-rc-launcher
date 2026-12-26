import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { mintSessionCookie } from "../src/auth/oidc";
import type { OidcClient } from "../src/auth/oidc";
import type { Config } from "../src/config/parse";
import { ensureNodeCert } from "../src/hosts/tls";
import { startHub } from "../src/hubmain";
import type { Instances } from "../src/instances";
import { DEFAULT_ROLES } from "../src/roles";
import { defined, noSkill, rejectsWith } from "./support";
import { testDriver } from "./testdriver";

// These tests pin what `startHub` logs, refuses and serves, so that its wiring can be split into steps.

const tmp = () => realpathSync(mkdtempSync(path.join(os.tmpdir(), "rc-hubmain-")));
const stoppers: (() => void)[] = [];
afterAll(() => {
  stoppers.forEach((stop) => {
    stop();
  });
});

const stubOidc: OidcClient = {
  authorizationUrl: () => Promise.resolve("https://idp/authorize"),
  exchange: () => Promise.resolve({ sub: "u1", name: "Ann" }),
};
const user = { sub: "u1", name: "Ann", username: "kir", role: "admin" as const };

const instances = {
  list: () => Promise.resolve([{ id: "0123456789ab", path: "/p", name: "hub-one", state: "active", startedAt: null }]),
  stop: () => Promise.resolve(),
  logs: () => Promise.resolve(""),
  trustFilter: () => Promise.resolve(() => false),
} as unknown as Instances;

const hubConfig = (record: Record<string, unknown> = {}) =>
  ({
    scope: "system",
    unitDir: "/x",
    serviceUser: "root",
    serviceHome: "/root",
    servicePath: "/bin",
    claudeBin: "/bin/claude",
    claudeRcArgs: [],
    namePrefix: "",
    mode: "hub",
    stateDir: tmp(),
    name: "hub",
    port: 0,
    host: "127.0.0.1",
    publicUrl: "https://rc.example.com",
    roots: [tmp()],
    userAuth: {
      mode: "oidc",
      sessionSecret: "s3cret-s3cret-s3cret",
      oidc: { issuer: "https://idp", clientId: "c", clientSecret: "s", allowInsecure: false },
      roles: { ...DEFAULT_ROLES, defaultRole: "admin" },
    },
    hosts: [],
    ...record,
  }) as unknown as Config;

const cliVerify = () => Promise.resolve({ sub: "u1", name: "Ann", preferred_username: "kir", exp: 4_000_000_000 });

interface Output {
  log: string[];
  warn: string[];
  error: string[];
}

/** Starts a hub with fake instances and returns what it wrote to the console while it started. */
async function start(cfg: Config, ownInstances: () => Instances = () => instances) {
  const output: Output = { log: [], warn: [], error: [] };
  const saved = { log: console.log, warn: console.warn, error: console.error };
  console.log = (...parts: unknown[]) => void output.log.push(parts.join(" "));
  console.warn = (...parts: unknown[]) => void output.warn.push(parts.join(" "));
  console.error = (...parts: unknown[]) => void output.error.push(parts.join(" "));

  try {
    const hub = await startHub(cfg, {
      driver: testDriver(cfg, { instances: ownInstances, identityFor: undefined }),
      oidc: stubOidc,
      cliVerify,
      sshDir: path.join(tmp(), "ssh"),
      deploySkill: noSkill,
    });
    stoppers.push(() => {
      hub.stop();
    });
    return { hub, output };
  } finally {
    console.log = saved.log;
    console.warn = saved.warn;
    console.error = saved.error;
  }
}

describe("startHub: what it refuses", () => {
  test("a config that is not a hub", async () => {
    const cfg = hubConfig({ mode: "node" });
    await rejectsWith(startHub(cfg, { driver: testDriver(cfg) }), "startHub needs mode = hub");
  });

  test("a hub without user_auth", async () => {
    const cfg = hubConfig({ userAuth: undefined });
    const saved = { log: console.log, warn: console.warn };

    console.log = () => {};

    console.warn = () => {};

    try {
      await rejectsWith(
        startHub(cfg, {
          driver: testDriver(cfg, { instances: () => instances, identityFor: undefined }),
          sshDir: path.join(tmp(), "ssh"),
        }),
        "hub configuration has no user_auth",
      );
    } finally {
      console.log = saved.log;
      console.warn = saved.warn;
    }
  });
});

describe("startHub: what it writes to the console", () => {
  test("the hub key comes first, then the address and the public URL", async () => {
    const { hub, output } = await start(hubConfig());
    expect(output.log[0]).toMatch(/^hub key [0-9a-f]{16} public_key=[A-Za-z0-9_-]+$/);
    const start_ = output.log.findIndex((line) => line.startsWith("listening on "));
    expect(output.log[start_]).toBe(`listening on 127.0.0.1:${hub.port}`);
    expect(output.log[start_ + 1]).toBe("public URL: https://rc.example.com");
  });

  test("a plain http issuer is a warning with the reason", async () => {
    const cfg = hubConfig({
      userAuth: {
        mode: "oidc",
        sessionSecret: "s3cret-s3cret-s3cret",
        oidc: { issuer: "http://idp", clientId: "c", clientSecret: "s", allowInsecure: true },
        roles: { ...DEFAULT_ROLES, defaultRole: "admin" },
      },
    });
    const { output } = await start(cfg);
    expect(output.warn).toContain(
      "warning: user_auth.oidc.issuer uses plain http; ID tokens are not signature-verified, so a network attacker could forge logins. Use https in production.",
    );
    const { output: quiet } = await start(hubConfig());
    expect(quiet.warn.filter((line) => line.includes("plain http"))).toEqual([]);
  });

  test("the sudo line says why sudo approval is off", async () => {
    const sudo = { issuer: "https://idp/application/o/sudo/", clientId: "sudo", clientSecret: "x".repeat(40) };
    const none = await start(hubConfig());
    expect(none.output.log).toContain(
      "sudo approval: devices only (no [sudo] table in the configuration, so no authentik)",
    );
    const noUrl = await start(hubConfig({ sudo, publicUrl: "" }));
    expect(noUrl.output.warn).toContain(
      "sudo approval: devices only (public_url is empty, so there is no redirect address for authentik)",
    );
    const on = await start(hubConfig({ sudo }));
    expect(on.output.log).toContain("sudo approval: enabled");
    expect(on.output.warn.filter((line) => line.startsWith("sudo approval"))).toEqual([]);
  });

  test("the cli login line shows when cli_auth is set", async () => {
    const cliAuth = { issuer: "https://idp", clientId: "cli", jwksUrl: "https://idp/jwks" };
    expect((await start(hubConfig({ cliAuth }))).output.log).toContain("cli login: enabled");
    const withoutCli = (await start(hubConfig())).output.log;
    expect(withoutCli).not.toContain("cli login: enabled");
    expect(withoutCli).toContain("app login: enabled");
  });

  test("the host line lists each host with its URL, and is left out without hosts", async () => {
    const pem = (await ensureNodeCert({ dir: tmp(), names: ["nas.internal"] })).certPem;

    const hosts = [
      { id: "nas", name: "NAS", url: "https://127.0.0.1:1", ca: pem, auth: { type: "hub_key" } },
      { id: "pi", name: "Pi", url: "https://127.0.0.1:2", ca: pem, auth: { type: "hub_key" } },
    ];

    const { output } = await start(hubConfig({ hosts }));
    expect(output.log).toContain("hosts: nas (https://127.0.0.1:1), pi (https://127.0.0.1:2)");
    expect((await start(hubConfig())).output.log.some((line) => line.startsWith("hosts: "))).toBe(false);
  });

  test("the lines come in a fixed order", async () => {
    const sudo = { issuer: "https://idp/application/o/sudo/", clientId: "sudo", clientSecret: "x".repeat(40) };
    const cliAuth = { issuer: "https://idp", clientId: "cli", jwksUrl: "https://idp/jwks" };
    const { output } = await start(hubConfig({ sudo, cliAuth }));
    const prefixes = ["hub key", "listening on", "public URL", "hosts", "cli login", "sudo approval"];
    const own = output.log.map((line) => prefixes.find((prefix) => line.startsWith(prefix))).filter(Boolean);
    expect(own).toEqual(["hub key", "listening on", "public URL", "cli login", "sudo approval"]);
  });
});

describe("startHub: what it serves and stops", () => {
  test("the API needs a login, and the host list has the local host", async () => {
    const cfg = hubConfig();
    const { hub } = await start(cfg);
    const url = (route: string) => `http://127.0.0.1:${hub.port}${route}`;
    expect((await fetch(url("/api/hosts"))).status).toBe(401);
    const cookie = await mintSessionCookie(cfg, user, Date.now() + 3600_000);
    const response = await fetch(url("/api/hosts"), { headers: { cookie } });
    expect(response.status).toBe(200);
    const list = (await response.json()) as { id: string; name: string; status: string }[];
    expect(list.map(({ id, name, status }) => ({ id, name, status }))).toEqual([
      { id: "local", name: "hub", status: "ok" },
    ]);
    const items = await fetch(url("/api/hosts/local/instances"), { headers: { cookie } });
    expect(await items.json()).toMatchObject([{ name: "hub-one" }]);
  });

  test("a hub with local_node none shows itself without sessions, and never reads the instances of the driver", async () => {
    const cfg = hubConfig({ localNode: "none" });
    const { hub } = await start(cfg, () => {
      throw new Error("the hub runs no sessions");
    });
    const cookie = await mintSessionCookie(cfg, user, Date.now() + 3600_000);
    const get = (route: string) => fetch(`http://127.0.0.1:${hub.port}/api${route}`, { headers: { cookie } });

    expect(await (await get("/hosts")).json()).toMatchObject([
      { id: "local", name: "hub", status: "ok", sessions: false, hubOnly: true },
    ]);
    expect((await get("/hosts/local/node")).status).toBe(200);

    for (const route of ["/instances", "/folders", "/ssh/status", "/events"]) {
      const response = await get(`/hosts/local${route}`);
      expect([route, response.status]).toEqual([route, 404]);
      expect(await response.json()).toEqual({
        error: "this hub runs no sessions of its own: choose a node",
      });
    }

    const nodes = (await (await get("/ssh/nodes")).json()) as { nodes?: unknown };
    expect(JSON.stringify(nodes)).not.toContain('"local"');
  });

  test("the sudo and ssh routes are mounted", async () => {
    const cfg = hubConfig();
    const { hub } = await start(cfg);
    const cookie = await mintSessionCookie(cfg, user, Date.now() + 3600_000);
    const response = await fetch(`http://127.0.0.1:${hub.port}/api/ssh/nodes`, { headers: { cookie } });
    expect(response.status).not.toBe(404);
  });

  test("stop closes the port", async () => {
    const { hub } = await start(hubConfig());
    expect((await fetch(`http://127.0.0.1:${hub.port}/api/hosts`)).status).toBe(401);
    hub.stop();
    const outcome = await fetch(`http://127.0.0.1:${hub.port}/api/hosts`).then(
      () => "answered",
      () => "refused",
    );
    expect(outcome).toBe("refused");
  });

  test("the hub key is the same after a restart on the same state folder", async () => {
    const stateDir = tmp();
    const first = await start(hubConfig({ stateDir }));
    first.hub.stop();
    const second = await start(hubConfig({ stateDir }));
    expect(defined(second.output.log[0])).toBe(defined(first.output.log[0]));
  });
});
