import { Hono } from "hono";
import { describe, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { APP_LOGIN_LINK, thumbprintOf } from "../../src/auth/AppLogin";
import type { OidcClient, User } from "../../src/auth/oidc";
import type { Config } from "../../src/config/parse";
import { oidcLogin } from "../../src/dependency-injection/auth";
import { defined } from "../support";

const user: User = { sub: "u1", name: "Ann", role: "admin" };

const mkCfg = (allowedUsers?: string[]): Config =>
  ({
    publicUrl: "https://rc.example.com",
    userAuth: {
      mode: "oidc",
      sessionSecret: "s3cret-s3cret-s3cret",
      oidc: { issuer: "https://idp", clientId: "c", clientSecret: "s" },
      ...(allowedUsers ? { allowedUsers } : {}),
    },
  }) as Config;

function stub() {
  const offline: (boolean | undefined)[] = [];
  const oidc: OidcClient = {
    authorizationUrl(options) {
      offline.push(options.offline);
      return Promise.resolve(`https://idp/authorize?state=${options.state}`);
    },
    exchange: () => Promise.resolve(user),
    exchangeForApp: () => Promise.resolve({ user, refreshToken: "refresh-1" }),
  };
  return { oidc, offline };
}

function build(options: { cfg?: Config; clock?: { now: number } } = {}) {
  const clock = options.clock ?? { now: 1_000_000 };
  const recorder = stub();
  const ua = oidcLogin(options.cfg ?? mkCfg(), recorder.oidc, () => clock.now);
  const app = new Hono();
  app.route("/auth", defined(ua.routes));
  app.use("*", ua.middleware);
  app.get("/api/me", (context) => context.json({ user: context.get("user" as never) }));
  return { app, offline: recorder.offline, clock };
}

const verifier = () => randomBytes(32).toString("base64url");
const challengeOf = (text: string) => createHash("sha256").update(text).digest("base64url");
const phoneKey = () => generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey.export({ format: "jwk" });

/** Runs the browser-tab part of an app login and gives the ticket of the app link. */
async function ticketFor(app: Hono, codeVerifier: string): Promise<string> {
  const start = await app.request(`/auth/app/start?challenge=${challengeOf(codeVerifier)}`);
  expect(start.status).toBe(302);
  const stateCookie = defined(start.headers.getSetCookie().find((line) => line.startsWith("oidc_state=")));
  const state = defined(new URL(defined(start.headers.get("location"))).searchParams.get("state"));
  const callback = await app.request(`/auth/callback?code=c1&state=${state}`, {
    headers: { cookie: stateCookie.split(";")[0] },
  });
  expect(callback.status).toBe(302);
  expect(callback.headers.getSetCookie().some((line) => line.startsWith("session="))).toBe(false);
  const location = defined(callback.headers.get("location"));
  expect(location.startsWith(`${APP_LOGIN_LINK}?ticket=`)).toBe(true);
  return defined(new URL(location).searchParams.get("ticket"));
}

const redeem = (app: Hono, body: unknown) =>
  app.request("/auth/app/redeem", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

describe("app login", () => {
  test("a challenge that is not 43 base64url characters is refused", async () => {
    const response = await build().app.request("/auth/app/start?challenge=short");
    expect(response.status).toBe(400);
  });

  test("the app login asks for a refresh token; the browser login does not", async () => {
    const rig = build();
    await rig.app.request("/auth/login");
    await rig.app.request(`/auth/app/start?challenge=${challengeOf(verifier())}`);
    expect(rig.offline).toEqual([undefined, true]);
  });

  test("a ticket, its verifier and a phone key give a session cookie and the refresh token", async () => {
    const { app } = build();
    const codeVerifier = verifier();
    const ticket = await ticketFor(app, codeVerifier);
    const response = await redeem(app, { ticket, verifier: codeVerifier, key: phoneKey() });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      cookie: { name: string; value: string; secure: boolean };
      refreshToken: string;
    };
    expect(body.refreshToken).toBe("refresh-1");
    expect(body.cookie).toMatchObject({ name: "session", secure: true });
    const me = await app.request("/api/me", { headers: { cookie: `session=${body.cookie.value}` } });
    expect(((await me.json()) as { user: User }).user.sub).toBe("u1");
  });

  test("a wrong verifier, a late ticket, a changed ticket or a bad key gets nothing", async () => {
    const rig = build();
    const codeVerifier = verifier();
    const ticket = await ticketFor(rig.app, codeVerifier);
    const key = phoneKey();
    expect((await redeem(rig.app, { ticket, verifier: verifier(), key })).status).toBe(401);
    const changed = ticket.slice(0, -2) + (ticket.endsWith("AA") ? "BB" : "AA");
    expect((await redeem(rig.app, { ticket: changed, verifier: codeVerifier, key })).status).toBe(401);
    expect((await redeem(rig.app, { ticket, verifier: codeVerifier, key: { kty: "EC" } })).status).toBe(401);
    rig.clock.now += 61_000;
    expect((await redeem(rig.app, { ticket, verifier: codeVerifier, key })).status).toBe(401);
  });

  test("a user who is not allowed gets no ticket", async () => {
    const { app } = build({ cfg: mkCfg(["someone-else"]) });
    const codeVerifier = verifier();
    const start = await app.request(`/auth/app/start?challenge=${challengeOf(codeVerifier)}`);
    const stateCookie = defined(start.headers.getSetCookie().find((line) => line.startsWith("oidc_state=")));
    const state = defined(new URL(defined(start.headers.get("location"))).searchParams.get("state"));
    const callback = await app.request(`/auth/callback?code=c1&state=${state}`, {
      headers: { cookie: stateCookie.split(";")[0] },
    });
    expect(callback.status).toBe(403);
  });

  test("the thumbprint follows RFC 7638 and refuses keys that are not P-256", () => {
    const east = "f83OJ3D2xF1Bg8vub9tLe1gHMzV76e8Tus9uPHvRVEU";
    const north = "x_FEzRu9m36HLN_tue659LNpXW6pCyStikYjKIWI5a0";
    const jwk: Record<string, string> = {
      kty: "EC",
      crv: "P-256",
      ...Object.fromEntries([
        ["x", east],
        ["y", north],
      ]),
    };
    expect(thumbprintOf(jwk)).toBe(
      createHash("sha256").update(`{"crv":"P-256","kty":"EC","x":"${east}","y":"${north}"}`).digest("base64url"),
    );
    expect(thumbprintOf({ ...jwk, crv: "P-384" })).toBeUndefined();
    expect(thumbprintOf({ ...jwk, ["x"]: "not-a-point" })).toBeUndefined();
  });
});
