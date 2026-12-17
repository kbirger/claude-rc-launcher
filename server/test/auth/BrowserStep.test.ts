import { Hono } from "hono";
import { describe, expect, test } from "bun:test";
import { browserStepApi } from "../../src/auth/api/browserstep";
import type { OidcClient, User } from "../../src/auth/oidc";
import type { Config } from "../../src/config/parse";
import { oidcLogin } from "../../src/dependency-injection/auth";
import { defined } from "../support";

const admin: User = { sub: "u1", name: "Ann", role: "admin" };
const cfg = {
  publicUrl: "https://rc.example.com/",
  userAuth: {
    mode: "oidc",
    sessionSecret: "s3cret-s3cret-s3cret",
    oidc: { issuer: "https://idp", clientId: "c", clientSecret: "s" },
  },
} as unknown as Config;
const oidc: OidcClient = {
  authorizationUrl: () => Promise.resolve("https://idp/authorize"),
  exchange: () => Promise.resolve(admin),
};

function build() {
  const clock = { now: 1_000_000 };
  const ua = oidcLogin(cfg, oidc, () => clock.now);
  const steps = defined(ua.browserSteps);
  const app = new Hono();
  app.route("/auth", defined(ua.routes));
  app.use("/cli/api/*", async (context, next) => {
    context.set("user" as never, admin as never);
    await next();
  });
  app.route("/cli/api/browser-step", browserStepApi(steps));
  app.use("/api/*", ua.middleware);
  app.get("/api/me", (context) => context.json({ user: context.get("user" as never) }));
  return { app, clock };
}

const ask = (app: Hono, path: unknown) =>
  app.request("/cli/api/browser-step", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ path }),
  });

describe("browser steps of the app", () => {
  test.each([["//evil.example/x"], ["https://evil.example/"], ["/\\evil"], ["relative"], [42]])(
    "%p is not a page of the hub",
    async (path) => {
      expect((await ask(build().app, path)).status).toBe(400);
    },
  );

  test("a link logs the tab in for a few minutes, marks it as a step and opens the page", async () => {
    const { app } = build();
    const issued = (await (await ask(app, "/settings/ssh")).json()) as { url: string; id: string };
    expect(issued.url.startsWith("https://rc.example.com/auth/step?t=")).toBe(true);
    const opened = await app.request(issued.url.replace("https://rc.example.com", ""));
    expect(opened.status).toBe(302);
    expect(opened.headers.get("location")).toBe("/settings/ssh");
    const cookies = opened.headers.getSetCookie();
    const session = defined(cookies.find((line) => line.startsWith("session=")));
    expect(session).toContain("Max-Age=900");
    expect(session).toContain("HttpOnly");
    expect(cookies.find((line) => line.startsWith("app_step="))).toStartWith(`app_step=${issued.id};`);
    const me = await app.request("/api/me", { headers: { cookie: session.split(";")[0] } });
    expect(((await me.json()) as { user: User }).user.sub).toBe("u1");
  });

  test("a late or changed link is refused", async () => {
    const rig = build();
    const issued = (await (await ask(rig.app, "/settings/ssh")).json()) as { url: string };
    const path = issued.url.replace("https://rc.example.com", "");
    const changed = path.slice(0, -2) + (path.endsWith("AA") ? "BB" : "AA");
    expect((await rig.app.request(changed)).status).toBe(400);
    rig.clock.now += 61_000;
    expect((await rig.app.request(path)).status).toBe(400);
  });
});
