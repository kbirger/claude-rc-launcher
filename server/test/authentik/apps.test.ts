import { describe, expect, test } from "bun:test";
import { ensureApplications } from "../../src/authentik/apps";
import { makeCtx } from "../../src/authentik/ctx";
import { DEFAULTS } from "../../src/authentik/settings";
import { defined, rejection } from "../support";
import { fakeAuthentik } from "./fake";

const PUBLIC = "https://rc.example.com";
const empty = (options: Parameters<typeof fakeAuthentik>[0] = {}) =>
  fakeAuthentik({ providers: [], apps: [], ...options });

const ctxOf = (returnType: ReturnType<typeof fakeAuthentik>, apply = true) => {
  const log: string[] = [];
  return {
    log,
    ctx: makeCtx({
      url: "https://auth.example.com/",
      token: "sekret-token",
      apply,
      fetch: returnType.fetch,
      log: (line) => log.push(line),
    }),
  };
};

const post = (returnType: ReturnType<typeof fakeAuthentik>, path: string, item = 0) =>
  defined(returnType.calls.filter((call) => call.method === "POST" && call.path === path)[item]?.body);

describe("ensureApplications", () => {
  test("creates the web provider as confidential with a strict redirect to the callback", async () => {
    const harness = empty();
    await ensureApplications(ctxOf(harness).ctx, DEFAULTS, PUBLIC, "map-1");
    const web = post(harness, "/api/v3/providers/oauth2/", 0);
    expect(web.name).toBe(DEFAULTS.webApp.provider);
    expect(web.client_type).toBe("confidential");
    expect(web.redirect_uris).toEqual([{ matching_mode: "strict", url: "https://rc.example.com/auth/callback" }]);
  });
  test("the web provider allows offline_access, for the phone app's login through the hub", async () => {
    const harness = empty();
    await ensureApplications(ctxOf(harness).ctx, DEFAULTS, PUBLIC, "map-1");
    expect(post(harness, "/api/v3/providers/oauth2/", 0).property_mappings).toContain("managed-offline_access");
  });
  test("creates the CLI provider as public with a loopback pattern and offline_access", async () => {
    const harness = empty();
    await ensureApplications(ctxOf(harness).ctx, DEFAULTS, PUBLIC, "map-1");
    const cli = post(harness, "/api/v3/providers/oauth2/", 1);
    expect(cli.client_type).toBe("public");
    const [entry, ...rest] = cli.redirect_uris as { matching_mode: string; url: string }[];
    expect(entry.matching_mode).toBe("regex");
    // The phone app logs in through the hub now, so the CLI provider has the loopback redirect only.
    expect(rest).toEqual([]);
    const re = new RegExp(entry.url);
    expect(re.test("http://127.0.0.1:41234/callback")).toBe(true);
    expect(re.test("http://evil.example/callback")).toBe(false);
    expect(re.test("http://127.0.0.1:41234/callback/../x")).toBe(false);
    expect(cli.property_mappings).toContain("managed-offline_access");
  });
  test("both providers use the signing key, the flows, the default scope mappings and the role mapping", async () => {
    const harness = empty();
    await ensureApplications(ctxOf(harness).ctx, DEFAULTS, PUBLIC, "map-1");

    for (const entry of [0, 1]) {
      const response = post(harness, "/api/v3/providers/oauth2/", entry);
      expect(response.signing_key).toBe("key-1");
      expect(response.authorization_flow).toBe("flow-default-provider-authorization-implicit-consent");
      expect(response.invalidation_flow).toBe("flow-default-provider-invalidation-flow");
      expect(response.property_mappings).toEqual(
        expect.arrayContaining(["managed-openid", "managed-email", "managed-profile", "map-1"]) as string[],
      );
    }
  });
  test("creates both applications with the slugs and links the providers", async () => {
    const harness = empty();
    await ensureApplications(ctxOf(harness).ctx, DEFAULTS, PUBLIC, "map-1");
    expect(harness.apps.map((json) => [json.slug, json.name])).toEqual([
      [DEFAULTS.webApp.slug, DEFAULTS.webApp.name],
      [DEFAULTS.cliApp.slug, DEFAULTS.cliApp.name],
    ]);
    expect(harness.apps.map((json) => json.provider)).toEqual(harness.providers.map((json) => json.pk));
  });
  test("returns the issuer, the client ids, the web secret and the CLI jwks url", async () => {
    const harness = empty();
    const appsResult = await ensureApplications(ctxOf(harness).ctx, DEFAULTS, PUBLIC, "map-1");
    expect(appsResult.issuer).toBe("https://auth.example.com/application/o/claude-rc-launcher/");
    expect(appsResult.cliJwksUrl).toBe("https://auth.example.com/application/o/claude-rc-cli/jwks/");
    expect(appsResult.webClientId).toBe(`cid-${harness.providers[0].pk}`);
    expect(appsResult.webClientSecret).toBe(`fake-secret-${harness.providers[0].pk}`);
    expect(appsResult.cliClientId).toBe(`cid-${harness.providers[1].pk}`);
  });
  test("a second run makes no write call and still returns the secret", async () => {
    const harness = empty();
    await ensureApplications(ctxOf(harness).ctx, DEFAULTS, PUBLIC, "map-1");
    const before = harness.writes().length;
    const { ctx } = ctxOf(harness);
    const appsResult = await ensureApplications(ctx, DEFAULTS, PUBLIC, "map-1");
    expect(ctx.changes()).toBe(0);
    expect(harness.writes()).toHaveLength(before);
    expect(appsResult.webClientSecret).toBe(`fake-secret-${harness.providers[0].pk}`);
  });
  test("a plan makes no write call and returns no secret", async () => {
    const harness = empty();
    const { ctx, log } = ctxOf(harness, false);
    const appsResult = await ensureApplications(ctx, DEFAULTS, PUBLIC, "map-1");
    expect(harness.writes()).toEqual([]);
    expect(appsResult.webClientSecret).toBeUndefined();
    expect(log.some((item) => item.startsWith("would create the provider"))).toBe(true);
    expect(appsResult.issuer).toBe("https://auth.example.com/application/o/claude-rc-launcher/");
  });
  test("an existing provider with a wrong redirect is repaired", async () => {
    const harness = empty();
    await ensureApplications(ctxOf(harness).ctx, DEFAULTS, PUBLIC, "map-1");
    harness.providers[0].redirect_uris = [{ matching_mode: "strict", url: "https://old.example.com/auth/callback" }];
    const { ctx } = ctxOf(harness);
    await ensureApplications(ctx, DEFAULTS, PUBLIC, "map-1");
    expect(ctx.changes()).toBe(1);
    expect(harness.providers[0].redirect_uris).toEqual([
      { matching_mode: "strict", url: "https://rc.example.com/auth/callback" },
    ]);
  });
  test("an older authentik that wants a string for the redirect gets one", async () => {
    const harness = empty({ redirectAsString: true });
    await ensureApplications(ctxOf(harness).ctx, DEFAULTS, PUBLIC, "map-1");
    expect(typeof harness.providers[0].redirect_uris).toBe("string");
    expect(harness.providers[0].redirect_uris).toBe("https://rc.example.com/auth/callback");
  });
  test("the token never appears in a log line", async () => {
    const harness = empty();
    const { ctx, log } = ctxOf(harness);
    await ensureApplications(ctx, DEFAULTS, PUBLIC, "map-1");
    expect(log.join("\n")).not.toContain("sekret-token");
    expect(log.join("\n")).not.toContain("fake-secret");
  });
  test("an existing provider without a signing key or flows is repaired", async () => {
    const harness = empty();
    await ensureApplications(ctxOf(harness).ctx, DEFAULTS, PUBLIC, "map-1");
    Reflect.deleteProperty(harness.providers[1], "signing_key");
    const { ctx } = ctxOf(harness);
    await ensureApplications(ctx, DEFAULTS, PUBLIC, "map-1");
    expect(ctx.changes()).toBe(1);
    expect(harness.providers[1].signing_key).toBe("key-1");
  });
  test("an existing provider of the wrong client type is a problem, not a silent success", async () => {
    const harness = empty();
    await ensureApplications(ctxOf(harness).ctx, DEFAULTS, PUBLIC, "map-1");
    harness.providers[0].client_type = "public";
    const { ctx } = ctxOf(harness);
    await ensureApplications(ctx, DEFAULTS, PUBLIC, "map-1");
    expect(ctx.problems.join(" ")).toContain("client type");
  });
  test("an existing application that links to another provider is relinked", async () => {
    const harness = empty();
    await ensureApplications(ctxOf(harness).ctx, DEFAULTS, PUBLIC, "map-1");
    harness.apps[0].provider = 999;
    const { ctx } = ctxOf(harness);
    await ensureApplications(ctx, DEFAULTS, PUBLIC, "map-1");
    expect(ctx.changes()).toBe(1);
    expect(harness.apps[0].provider).toBe(harness.providers[0].pk as number);
  });
  test("a missing flow stops the creation and makes no write", async () => {
    const harness = empty({ noFlows: true });
    const { ctx } = ctxOf(harness);
    await ensureApplications(ctx, DEFAULTS, PUBLIC, "map-1");
    expect(harness.writes()).toEqual([]);
    expect(ctx.problems.join(" ")).toContain("flow not found");
  });
  test("a provider of the wrong client type gets no write, and the problem names the type that it must have", async () => {
    const harness = empty();
    await ensureApplications(ctxOf(harness).ctx, DEFAULTS, PUBLIC, "map-1");
    harness.providers[0].client_type = "public";
    const before = harness.writes().length;
    const { ctx } = ctxOf(harness);
    await ensureApplications(ctx, DEFAULTS, PUBLIC, "map-1");
    expect(harness.writes()).toHaveLength(before);
    expect(ctx.problems).toEqual([
      `the provider "${DEFAULTS.webApp.provider}" has client type public, but it must be confidential. Change it in authentik or delete the provider`,
    ]);
  });
  test("an existing provider that lacks a mapping gets it added and keeps its own", async () => {
    const harness = empty();
    await ensureApplications(ctxOf(harness).ctx, DEFAULTS, PUBLIC, "map-1");
    harness.providers[0].property_mappings = ["own-mapping"];
    const { ctx, log } = ctxOf(harness);
    await ensureApplications(ctx, DEFAULTS, PUBLIC, "map-1");
    expect(ctx.changes()).toBe(1);
    expect(log).toContain(`done: update the provider "${DEFAULTS.webApp.provider}"`);
    expect(harness.providers[0].property_mappings).toEqual([
      "own-mapping",
      "managed-openid",
      "managed-email",
      "managed-profile",
      "managed-offline_access",
      "map-1",
    ]);
  });
  test("both new providers allow the code grant and the refresh token", async () => {
    const harness = empty();
    await ensureApplications(ctxOf(harness).ctx, DEFAULTS, PUBLIC, "map-1");

    for (const entry of [0, 1]) {
      expect(post(harness, "/api/v3/providers/oauth2/", entry).grant_types).toEqual([
        "authorization_code",
        "refresh_token",
      ]);
    }
  });
  test("an existing provider without the refresh token grant gets it added and keeps its own grants", async () => {
    const harness = empty();
    await ensureApplications(ctxOf(harness).ctx, DEFAULTS, PUBLIC, "map-1");
    harness.providers[0].grant_types = ["authorization_code", "device_code"];
    const { ctx } = ctxOf(harness);
    await ensureApplications(ctx, DEFAULTS, PUBLIC, "map-1");
    expect(ctx.changes()).toBe(1);
    expect(harness.providers[0].grant_types).toEqual(["authorization_code", "device_code", "refresh_token"]);
  });
  test("an authentik without grant types on its providers gets no grant write", async () => {
    const harness = empty();
    await ensureApplications(ctxOf(harness).ctx, DEFAULTS, PUBLIC, "map-1");
    Reflect.deleteProperty(harness.providers[0], "grant_types");
    const { ctx } = ctxOf(harness);
    await ensureApplications(ctx, DEFAULTS, PUBLIC, "map-1");
    expect(ctx.changes()).toBe(0);
  });
  test("both new providers replace the refresh token in the last week of its life", async () => {
    const harness = empty();
    await ensureApplications(ctxOf(harness).ctx, DEFAULTS, PUBLIC, "map-1");

    for (const entry of [0, 1]) {
      expect(post(harness, "/api/v3/providers/oauth2/", entry).refresh_token_threshold).toBe("days=7");
    }
  });
  test.each([
    ["the value of the web form is raised", "hours=1", "days=7", 1],
    ["a value that the owner chose stays", "seconds=0", "seconds=0", 0],
  ])("the refresh token threshold of an existing provider: %s", async (_name, before, after, changes) => {
    const harness = empty();
    await ensureApplications(ctxOf(harness).ctx, DEFAULTS, PUBLIC, "map-1");
    harness.providers[0].refresh_token_threshold = before;
    const { ctx } = ctxOf(harness);
    await ensureApplications(ctx, DEFAULTS, PUBLIC, "map-1");
    expect(ctx.changes()).toBe(changes);
    expect(harness.providers[0].refresh_token_threshold).toBe(after);
  });
  test("an existing provider with a changed authorization flow or invalidation flow is set back", async () => {
    const harness = empty();
    await ensureApplications(ctxOf(harness).ctx, DEFAULTS, PUBLIC, "map-1");
    harness.providers[0].authorization_flow = "other-flow";
    harness.providers[1].invalidation_flow = "other-flow";
    const { ctx } = ctxOf(harness);
    await ensureApplications(ctx, DEFAULTS, PUBLIC, "map-1");
    expect(ctx.changes()).toBe(2);
    expect(harness.providers[0].authorization_flow).toBe("flow-default-provider-authorization-implicit-consent");
    expect(harness.providers[1].invalidation_flow).toBe("flow-default-provider-invalidation-flow");
  });
  test("an existing provider with a string redirect is repaired with a string, and a plan only says so", async () => {
    const harness = empty({ redirectAsString: true });
    await ensureApplications(ctxOf(harness).ctx, DEFAULTS, PUBLIC, "map-1");
    harness.providers[0].redirect_uris = "https://old.example.com/auth/callback";
    const plan = ctxOf(harness, false);
    await ensureApplications(plan.ctx, DEFAULTS, PUBLIC, "map-1");
    expect(plan.log).toContain(`would update the provider "${DEFAULTS.webApp.provider}"`);
    expect(harness.providers[0].redirect_uris).toBe("https://old.example.com/auth/callback");
    await ensureApplications(ctxOf(harness).ctx, DEFAULTS, PUBLIC, "map-1");
    expect(harness.providers[0].redirect_uris).toBe("https://rc.example.com/auth/callback");
  });
  test("a provider that is up to date is logged as ok and not written", async () => {
    const harness = empty();
    await ensureApplications(ctxOf(harness).ctx, DEFAULTS, PUBLIC, "map-1");
    const { ctx, log } = ctxOf(harness);
    await ensureApplications(ctx, DEFAULTS, PUBLIC, "map-1");
    expect(log).toContain(`ok: the provider "${DEFAULTS.webApp.provider}" is up to date`);
    expect(log).toContain(`ok: the provider "${DEFAULTS.cliApp.provider}" is up to date`);
  });
  test("a 400 that is not about the redirect is not retried", async () => {
    const harness = empty({ rejectProviders: true });
    const { ctx } = ctxOf(harness);
    expect((await rejection(ensureApplications(ctx, DEFAULTS, PUBLIC, "map-1"))).message).toMatch(/HTTP 400/);
    expect(
      harness.calls.filter((call) => call.method === "POST" && call.path === "/api/v3/providers/oauth2/"),
    ).toHaveLength(1);
  });
});
