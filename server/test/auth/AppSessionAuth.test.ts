import { Hono } from "hono";
import { SignJWT } from "jose";
import { ResponseBodyError } from "openid-client";
import { describe, expect, spyOn, test } from "bun:test";
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import type { KeyObject } from "node:crypto";
import { APP_PROOF_TYPE } from "../../src/auth/AppProof";
import { mintSessionCookie } from "../../src/auth/oidc";
import type { OidcClient, User } from "../../src/auth/oidc";
import type { Config } from "../../src/config/parse";
import { oidcLogin } from "../../src/dependency-injection/auth";
import { defined } from "../support";

const HUB = "https://rc.example.com";
const admin: User = { sub: "u1", name: "Ann", username: "ann", role: "admin" };

const mkCfg = (allowedUsers?: string[]): Config =>
  ({
    publicUrl: HUB,
    userAuth: {
      mode: "oidc",
      sessionSecret: "s3cret-s3cret-s3cret",
      oidc: { issuer: "https://idp", clientId: "c", clientSecret: "s" },
      ...(allowedUsers ? { allowedUsers } : {}),
    },
  }) as Config;

interface Phone {
  privateKey: KeyObject;
  publicKey: KeyObject;
}

const newPhone = (): Phone => generateKeyPairSync("ec", { namedCurve: "P-256" });

/** The provider's error answer to a refresh grant. */
const refusal = (error: string) =>
  new ResponseBodyError("server responded with an error in the response body", {
    cause: { error },
    response: new Response(null, { status: 400 }),
  });

function build(options: { cfg?: Config; refreshed?: User; refresh?: OidcClient["refresh"] } = {}) {
  const clock = { now: 1_000_000_000 };
  const cfg = options.cfg ?? mkCfg();
  const oidc: OidcClient = {
    authorizationUrl: (urlOptions) => Promise.resolve(`https://idp/authorize?state=${urlOptions.state}`),
    exchange: () => Promise.resolve(admin),
    exchangeForApp: () => Promise.resolve({ user: admin, refreshToken: "refresh-1" }),
    refresh:
      options.refresh ??
      ((token) =>
        token === "refresh-1"
          ? Promise.resolve({ user: options.refreshed ?? admin, refreshToken: "refresh-2" })
          : Promise.reject(refusal("invalid_grant"))),
  };
  const ua = oidcLogin(cfg, oidc, () => clock.now);
  const app = new Hono();
  app.route("/auth", defined(ua.routes));
  app.use("/cli/api/*", defined(ua.appSessions).middleware());
  app.get("/cli/api/me", (context) => context.json({ user: context.get("user" as never) }));
  return { app, clock, cfg };
}

const challengeOf = (text: string) => createHash("sha256").update(text).digest("base64url");

/** Logs a phone in and gives its cookie value (the bearer) and refresh token. */
async function logIn(app: Hono, phone: Phone) {
  const codeVerifier = randomBytes(32).toString("base64url");
  const start = await app.request(`/auth/app/start?challenge=${challengeOf(codeVerifier)}`);
  const stateCookie = defined(start.headers.getSetCookie().find((line) => line.startsWith("oidc_state=")));
  const state = defined(new URL(defined(start.headers.get("location"))).searchParams.get("state"));
  const callback = await app.request(`/auth/callback?code=c1&state=${state}`, {
    headers: { cookie: stateCookie.split(";")[0] },
  });
  const ticket = defined(new URL(defined(callback.headers.get("location"))).searchParams.get("ticket"));
  const redeemed = await app.request("/auth/app/redeem", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ticket, verifier: codeVerifier, key: phone.publicKey.export({ format: "jwk" }) }),
  });
  return (await redeemed.json()) as { cookie: { value: string }; refreshToken: string };
}

interface ProofOptions {
  method?: string;
  url?: string;
  at?: number;
  jti?: string;
}

function proof(phone: Phone, nowMs: number, options: ProofOptions = {}): Promise<string> {
  return new SignJWT({ htm: options.method ?? "GET", htu: options.url ?? `${HUB}/cli/api/me` })
    .setProtectedHeader({ alg: "ES256", typ: APP_PROOF_TYPE, jwk: phone.publicKey.export({ format: "jwk" }) })
    .setIssuedAt(Math.floor((options.at ?? nowMs) / 1000))
    .setJti(options.jti ?? randomUUID())
    .sign(phone.privateKey);
}

const call = (app: Hono, bearer: string, appProof?: string) =>
  app.request("/cli/api/me", {
    headers: { authorization: `Bearer ${bearer}`, ...(appProof ? { "app-proof": appProof } : {}) },
  });

describe("app session as a bearer", () => {
  test("a session with a proof of its phone key gets in", async () => {
    const rig = build();
    const phone = newPhone();
    const grant = await logIn(rig.app, phone);
    const response = await call(rig.app, grant.cookie.value, await proof(phone, rig.clock.now));
    expect(response.status).toBe(200);
    expect(((await response.json()) as { user: User }).user.sub).toBe("u1");
  });

  test("no proof, another key, an old proof, another address or a reused proof is refused", async () => {
    const rig = build();
    const phone = newPhone();
    const bearer = (await logIn(rig.app, phone)).cookie.value;
    const now = rig.clock.now;
    expect((await call(rig.app, bearer)).status).toBe(401);
    expect((await call(rig.app, bearer, await proof(newPhone(), now))).status).toBe(401);
    expect((await call(rig.app, bearer, await proof(phone, now, { at: now - 60_000 }))).status).toBe(401);
    expect((await call(rig.app, bearer, await proof(phone, now, { url: `${HUB}/cli/api/other` }))).status).toBe(401);
    const once = await proof(phone, now, { jti: "same" });
    expect((await call(rig.app, bearer, once)).status).toBe(200);
    expect((await call(rig.app, bearer, once)).status).toBe(401);
  });

  test("a browser session cookie, which names no phone key, is never a bearer", async () => {
    const rig = build();
    const phone = newPhone();
    const cookie = await mintSessionCookie(rig.cfg, admin, rig.clock.now + 60_000);
    const value = cookie.slice("session=".length);
    expect((await call(rig.app, value, await proof(phone, rig.clock.now))).status).toBe(401);
  });
});

describe("renew", () => {
  const renew = async (rig: ReturnType<typeof build>, phone: Phone, bearer: string, refreshToken: string) =>
    rig.app.request("/auth/app/renew", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${bearer}`,
        "app-proof": await proof(phone, rig.clock.now, { method: "POST", url: `${HUB}/auth/app/renew` }),
      },
      body: JSON.stringify({ refreshToken }),
    });

  test("an ended session and its refresh token give a new session for the same key", async () => {
    const rig = build({ refreshed: { ...admin, role: "read" } });
    const phone = newPhone();
    const grant = await logIn(rig.app, phone);
    rig.clock.now += 13 * 3600 * 1000;
    expect((await call(rig.app, grant.cookie.value, await proof(phone, rig.clock.now))).status).toBe(401);
    const response = await renew(rig, phone, grant.cookie.value, grant.refreshToken);
    expect(response.status).toBe(200);
    const renewed = (await response.json()) as { cookie: { value: string }; refreshToken: string };
    expect(renewed.refreshToken).toBe("refresh-2");
    const me = await call(rig.app, renewed.cookie.value, await proof(phone, rig.clock.now));
    expect(((await me.json()) as { user: User }).user.role).toBe("read");
  });

  test("a provider that sends no new refresh token leaves the app with the old one", async () => {
    const rig = build({ refresh: () => Promise.resolve({ user: admin }) });
    const phone = newPhone();
    const grant = await logIn(rig.app, phone);
    const response = await renew(rig, phone, grant.cookie.value, grant.refreshToken);
    expect(response.status).toBe(200);
    expect(((await response.json()) as { refreshToken: string }).refreshToken).toBe("refresh-1");
  });

  test.each([
    ["is unreachable", new Error("fetch failed"), 502, "fetch failed"],
    ["has a fault of its own", refusal("server_error"), 502, "server_error"],
    ["refuses the refresh token", refusal("invalid_grant"), 401, "invalid_grant"],
  ])("a provider that %s gives the right status and a log line", async (_name, error, status, reason) => {
    const log = spyOn(console, "error").mockImplementation(() => undefined);

    try {
      const rig = build({ refresh: () => Promise.reject(error) });
      const phone = newPhone();
      const grant = await logIn(rig.app, phone);
      expect((await renew(rig, phone, grant.cookie.value, grant.refreshToken)).status).toBe(status);
      expect(log.mock.calls).toEqual([[`The renewal of an app login failed: ${reason}`]]);
    } finally {
      log.mockRestore();
    }
  });

  test("a refresh token without the phone key, or one the provider refuses, gets nothing", async () => {
    const rig = build();
    const phone = newPhone();
    const grant = await logIn(rig.app, phone);
    expect((await renew(rig, newPhone(), grant.cookie.value, grant.refreshToken)).status).toBe(401);
    expect((await renew(rig, phone, grant.cookie.value, "stolen-or-old")).status).toBe(401);
  });

  test("a user who is no longer allowed is refused at the renewal", async () => {
    const rig = build({ cfg: mkCfg(["ann"]), refreshed: { ...admin, username: "someone-else" } });
    const phone = newPhone();
    const grant = await logIn(rig.app, phone);
    expect((await renew(rig, phone, grant.cookie.value, grant.refreshToken)).status).toBe(401);
  });
});
