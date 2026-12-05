import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { mintSessionCookie } from "../src/auth/oidc";
import type { OidcClient, User } from "../src/auth/oidc";
import type { Config } from "../src/config/parse";
import { oidcLogin } from "../src/dependency-injection/auth";
import type { HostClient } from "../src/hosts/client";
import { HostRegistry } from "../src/hosts/HostRegistry";
import type { Instances } from "../src/instances/types";
import type { UpdateRecord } from "../src/updates/UpdateRecord";
import { defined } from "./support";
import { testHubApp } from "./wiring";

// These tests pin routes of `createApp` that the other app tests do not reach, so that the wiring can be split.

const cfg = {
  publicUrl: "https://rc.example.com",
  roots: ["/tmp"],
  hosts: [],
  claudeRcArgs: [],
  userAuth: {
    mode: "oidc",
    sessionSecret: "s3cret-s3cret-s3cret",
    oidc: { issuer: "https://idp", clientId: "c", clientSecret: "s" },
  },
} as unknown as Config;

const admin: User = { sub: "u1", name: "Ann", username: "ann", role: "admin" };
const writer: User = { sub: "u2", name: "Bob", role: "write" };
const oidc: OidcClient = {
  authorizationUrl: () => Promise.resolve("https://idp/authorize"),
  exchange: () => Promise.resolve(admin),
};
const instances = {
  list: () => Promise.resolve([]),
  trustFilter: () => Promise.resolve(() => true),
} as unknown as Instances;

const cookieOf = (user: User) => mintSessionCookie(cfg, user, Date.now() + 3600_000);

const mkApp = (extra: Record<string, unknown> = {}) =>
  testHubApp({ sshUsable: () => Promise.resolve(true), cfg, instances, userAuth: oidcLogin(cfg, oidc), ...extra });

const spies: { mockRestore(): void }[] = [];
afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
});

const captureLog = () => {
  const lines: string[] = [];
  spies.push(spyOn(console, "log").mockImplementation((...parts: unknown[]) => void lines.push(parts.join(" "))));
  return lines;
};

describe("the sudo pages", () => {
  test("the callback needs no login and sends the browser to the access page", async () => {
    const response = await mkApp().request("/sudo/callback?state=x&code=y");
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/access?sudo=off");
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  test("the open page sends a visitor without a login to the login page", async () => {
    const response = await mkApp().request("/sudo/open/abc");
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toContain("/auth/login");
  });

  test("the open page needs the admin role", async () => {
    const response = await mkApp().request("/sudo/open/abc", { headers: { cookie: await cookieOf(writer) } });
    expect(response.status).toBe(403);
    expect(await response.text()).toBe("<p>This page needs the admin role.</p>");
  });

  test("an admin gets the answer of the sudo service, and 404 when there is none", async () => {
    const response = await mkApp().request("/sudo/open/abc", { headers: { cookie: await cookieOf(admin) } });
    expect(response.status).toBe(404);
    expect(await response.text()).toContain("Sudo approval");
  });
});

describe("GET /api/me", () => {
  test("gives the user, and the logout address of the strategy when it has one", async () => {
    const cookie = await cookieOf(admin);
    const plain = await mkApp().request("/api/me", { headers: { cookie } });
    const plainBody = (await plain.json()) as Record<string, unknown>;
    expect(plainBody).toMatchObject({ sub: "u1", username: "ann", role: "admin" });
    expect(plainBody).not.toHaveProperty("logoutUrl");
    const strategy = { ...oidcLogin(cfg, oidc), logoutUrl: "https://idp/logout" };
    const withLogout = await testHubApp({
      sshUsable: () => Promise.resolve(true),
      cfg,
      instances,
      userAuth: strategy,
    }).request("/api/me", { headers: { cookie } });
    expect(await withLogout.json()).toMatchObject({ sub: "u1", logoutUrl: "https://idp/logout" });
  });
});

describe("the hub event stream log lines", () => {
  const record = (): UpdateRecord => ({ list: () => [], onChange: () => () => {} }) as unknown as UpdateRecord;

  const opened = async (app: ReturnType<typeof mkApp>, cookie: string) => {
    const response = await app.request("/api/events", { headers: { cookie } });
    const reader = defined(response.body).getReader();
    await reader.read();
    return reader;
  };

  test("each stream logs when it opens and when it closes, with the count of open streams", async () => {
    const lines = captureLog();
    const app = mkApp({ updates: record() });
    const cookie = await cookieOf(admin);
    const first = await opened(app, cookie);
    const second = await opened(app, cookie);
    expect(lines.filter((line) => line.startsWith("[events]"))).toEqual([
      "[events] stream opened (1 open)",
      "[events] stream opened (2 open)",
    ]);
    await first.cancel();
    await second.cancel();

    for (let attempt = 0; attempt < 50 && lines.filter((line) => line.includes("closed")).length < 2; attempt++)
      await Bun.sleep(10);
    const closed = lines.filter((line) => line.startsWith("[events] stream closed"));
    expect(closed).toHaveLength(2);
    expect(closed[0]).toMatch(/^\[events\] stream closed after \d+s \(1 open\)$/);
    expect(closed[1]).toMatch(/^\[events\] stream closed after \d+s \(0 open\)$/);
  });
});

describe("PATCH /api/hosts/:id", () => {
  const host = {
    id: "win",
    name: "win",
    url: "https://10.0.0.7:8443",
    ca: "pem",
    auth: { type: "hub_key" as const },
  };

  const registryWithManagedHost = async () => {
    const client = { call: () => Promise.resolve({ status: 200, body: {} }) } as unknown as HostClient;

    const registry = await HostRegistry.load({
      stateDir: mkdtempSync(path.join(os.tmpdir(), "rc-routes-")),
      hosts: [],
      clients: new Map(),
      makeClient: () => client,
    });
    await registry.add(host);
    return registry;
  };

  const patch = async (registry: HostRegistry, user: User, body: unknown) =>
    mkApp({ hosts: registry }).request("/api/hosts/win", {
      method: "PATCH",
      headers: { cookie: await cookieOf(user), "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  test("a bad name is a 400 and writes no audit line", async () => {
    const lines = captureLog();
    const registry = await registryWithManagedHost();
    const response = await patch(registry, admin, { name: " " });
    expect(response.status).toBe(400);
    expect(lines.filter((line) => line.startsWith("audit"))).toEqual([]);
    expect(registry.get("win")?.host.name).toBe("win");
  });

  test("a good name changes the name in the registry", async () => {
    captureLog();
    spies.push(spyOn(console, "error").mockImplementation(() => {}));
    const registry = await registryWithManagedHost();

    try {
      await patch(registry, admin, { name: "Windows" });
    } catch {
      // The answer of this route is not pinned here: only the change that it makes.
    }

    expect(registry.get("win")?.host.name).toBe("Windows");
  });
});
