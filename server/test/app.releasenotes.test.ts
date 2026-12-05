import type { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mintSessionCookie } from "../src/auth/oidc";
import type { OidcClient, User } from "../src/auth/oidc";
import type { Config } from "../src/config/parse";
import { oidcLogin } from "../src/dependency-injection/auth";
import type { Instances } from "../src/instances/types";
import type { createReleaseList, ReleaseNotes } from "../src/updates/releaselist";
import { testHubApp } from "./wiring";

/** SSH requests work on the node of these tests. */
const sshUsable = () => Promise.resolve(true);

const user: User = { sub: "u1", name: "Ann", email: "a@x.io" };
const oidc: OidcClient = {
  authorizationUrl() {
    return Promise.resolve("https://idp/authorize");
  },
  exchange() {
    return Promise.resolve(user);
  },
};
let cfg: Config;
let cookie: string;

beforeAll(async () => {
  cfg = {
    publicUrl: "https://rc.example.com",
    roots: [],
    hosts: [],
    userAuth: {
      mode: "oidc",
      sessionSecret: "s3cret-s3cret-s3cret",
      oidc: { issuer: "https://idp", clientId: "c", clientSecret: "s" },
    },
  } as unknown as Config;
  cookie = await mintSessionCookie(cfg, user, Date.now() + 3600_000);
});
afterAll(() => {});

describe("GET /api/release-notes", () => {
  const notes: ReleaseNotes = {
    releases: [
      { version: "0.9.0", name: "v0.9.0", body: "b", url: "https://x/0.9.0", publishedAt: "2026-11-09T00:00:00Z" },
    ],
    complete: true,
    breaking: false,
    manual: false,
    manualHub: false,
    manualNode: false,
  };
  const withList = (releaseList?: ReturnType<typeof createReleaseList>) =>
    testHubApp({
      sshUsable,
      cfg,
      instances: {} as unknown as Instances,
      userAuth: oidcLogin(cfg, oidc),
      ...(releaseList ? { releaseList } : {}),
    });
  const get = async (app: Hono, qs: string) => await app.request(`/api/release-notes${qs}`, { headers: { cookie } });

  test("returns the slice for from and to", async () => {
    const calls: [string, string][] = [];
    const app = withList({
      between: (from, to) => {
        calls.push([from, to]);
        return Promise.resolve(notes);
      },
    });
    const response = await get(app, "?from=0.8.0&to=0.9.0");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(notes);
    expect(calls).toEqual([["0.8.0", "0.9.0"]]);
  });

  test("answers 400 when from or to is missing", async () => {
    const app = withList({ between: () => Promise.resolve(notes) });

    for (const qs of ["", "?from=0.8.0", "?to=0.9.0", "?from=&to=0.9.0"]) {
      expect((await get(app, qs)).status).toBe(400);
    }
  });

  test("answers 501 when the host has no release list", async () => {
    const response = await get(withList(), "?from=0.8.0&to=0.9.0");
    expect(response.status).toBe(501);
    expect(await response.json()).toEqual({ error: "release notes are not available on this host" });
  });

  test("needs the same login as /api/latest", async () => {
    const app = testHubApp({
      sshUsable,
      cfg,
      instances: {} as unknown as Instances,
      userAuth: oidcLogin(cfg, oidc),
      latest: { get: () => Promise.resolve({ version: "1", checkedAt: "x" }), peek: () => undefined },
      releaseList: { between: () => Promise.resolve(notes) },
    });
    const url = "/api/release-notes?from=0.8.0&to=0.9.0";
    const ref = await app.request("/api/latest");
    const response = await app.request(url);
    expect(ref.status).toBe(401);
    expect(response.status).toBe(ref.status);
    expect(await response.text()).toBe(await ref.text());
    const ok = await app.request(url, { headers: { cookie } });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual(notes);
  });
});
