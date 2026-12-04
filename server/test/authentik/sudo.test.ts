import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { makeCtx } from "../../src/authentik/ctx";
import { DEFAULTS, sudoNames } from "../../src/authentik/settings";
import type { Settings } from "../../src/authentik/settings";
import { runSetup } from "../../src/authentik/setup";
import { jwkFingerprint, SUDO_EXPRESSIONS } from "../../src/authentik/sudo";
import { sudoStructureProblems } from "../../src/authentik/sudochecks";
import type { StructureOptions } from "../../src/authentik/sudochecks";
import { defined, rejection } from "../support";
import { fakeAuthentik, fakeJwk } from "./fake";
import type { Json } from "./fake";

const SUDO: Settings = { ...DEFAULTS, sudo: true };
const PROMPTS = "/api/v3/stages/prompt/prompts/";
const POLICIES = "/api/v3/policies/expression/";
const PASSKEY = "/api/v3/stages/authenticator/validate/";
const STAGES = "/api/v3/stages/prompt/stages/";
const FLOW_BINDINGS = "/api/v3/flows/bindings/";

const setup = (fake: ReturnType<typeof fakeAuthentik>, apply: boolean, settings: Settings = SUDO) => {
  const log: string[] = [];
  return {
    log,
    run: () =>
      runSetup({
        url: "https://auth.example.com/",
        token: "sekret-token",
        apply,
        removeOldHub: false,
        settings,
        publicUrl: "https://rc.example.com",
        fetch: fake.fetch,
        log: (line: string) => log.push(line),
      }),
  };
};

const named = (items: Json[], name: string): Json => defined(items.find((json) => json.name === name));

describe("the sudo part of the authentik setup", () => {
  test("a plan names every sudo object and writes nothing", async () => {
    const authentik = fakeAuthentik();
    const { log, run } = setup(authentik, false);
    await run();
    expect(authentik.writes()).toEqual([]);
    const would = log.filter((line) => line.startsWith("would "));

    for (const name of [
      'the key pair "claude-rc-sudo signing"',
      'the stage "claude-rc-sudo passkey"',
      'the prompt field "claude-rc-sudo show"',
      'the prompt field "claude-rc-sudo check"',
      'the policy "claude-rc-sudo validate"',
      'the stage "claude-rc-sudo prompt"',
      'the flow "claude-rc-sudo-authorization"',
      '"claude-rc-sudo prompt" to the flow "claude-rc-sudo-authorization"',
      '"claude-rc-sudo passkey" to the flow "claude-rc-sudo-authorization"',
      'the provider "Provider for claude-rc-sudo"',
      'the application "claude-rc-sudo"',
      `"${DEFAULTS.adminGroup}" open "claude-rc-sudo"`,
    ])
      expect(would.some((line) => line.includes(name))).toBe(true);
  });

  test("without --sudo, no sudo object is read or made", async () => {
    const authentik = fakeAuthentik();
    await setup(authentik, true, DEFAULTS).run();
    expect(authentik.calls.some((call) => call.path.includes("/stages/") || call.path.includes("sudo"))).toBe(false);
  });

  test("apply makes the objects with the settings of the spec", async () => {
    const authentik = fakeAuthentik();
    await setup(authentik, true).run();
    const { collections } = authentik;

    const key = named(authentik.keys, "claude-rc-sudo signing");
    expect(key.private_key_type).toBe("ec");
    expect(
      authentik.writes().find((call) => call.path === "/api/v3/crypto/certificatekeypairs/generate/")?.body,
    ).toMatchObject({ common_name: "claude-rc-sudo signing", alg: "ecdsa" });

    const passkey = named(collections[PASSKEY], "claude-rc-sudo passkey");
    expect(passkey).toMatchObject({
      device_classes: ["webauthn"],
      not_configured_action: "deny",
      last_auth_threshold: "seconds=0",
      webauthn_user_verification: "required",
    });

    const show = named(collections[PROMPTS], "claude-rc-sudo show");
    expect(show).toMatchObject({
      field_key: "sudo_display",
      type: "static",
      initial_value: SUDO_EXPRESSIONS.show,
      initial_value_expression: true,
    });
    const check = named(collections[PROMPTS], "claude-rc-sudo check");
    expect(check).toMatchObject({
      field_key: "sudo_check",
      type: "text",
      required: true,
      initial_value: SUDO_EXPRESSIONS.check,
      initial_value_expression: true,
    });

    const policy = named(collections[POLICIES], "claude-rc-sudo validate");
    expect(policy.expression).toBe(SUDO_EXPRESSIONS.validate);
    const stage = named(collections[STAGES], "claude-rc-sudo prompt");
    expect(stage.fields).toEqual([show.pk, check.pk]);
    expect(stage.validation_policies).toEqual([policy.pk]);

    const flow = defined(authentik.flows.find((json) => json.slug === "claude-rc-sudo-authorization"));
    expect(flow).toMatchObject({ designation: "authorization", authentication: "require_authenticated" });
    const flowBindings = collections[FLOW_BINDINGS].filter((json) => json.target === flow.pk);
    expect(flowBindings.map((json) => [json.stage, json.order])).toEqual([
      [stage.pk, 10],
      [passkey.pk, 20],
    ]);

    const provider = named(authentik.providers, "Provider for claude-rc-sudo");
    expect(provider).toMatchObject({
      client_type: "confidential",
      grant_types: ["authorization_code"],
      sub_mode: "user_username",
      redirect_uris: [{ matching_mode: "strict", url: "https://rc.example.com/sudo/callback" }],
      signing_key: key.pk,
      authorization_flow: flow.pk,
      invalidation_flow: "flow-default-provider-invalidation-flow",
      property_mappings: ["managed-openid"],
      access_code_validity: "minutes=1",
    });
    const app = defined(authentik.apps.find((json) => json.slug === "claude-rc-sudo"));
    expect(app.provider).toBe(provider.pk);
  });

  test("no policy binding is made for the flow or a stage binding, because authentik caches those", async () => {
    const authentik = fakeAuthentik();
    await setup(authentik, true).run();
    const appPks = new Set(authentik.apps.map((json) => json.pk));
    expect(authentik.bindings.every((json) => appPks.has(json.target))).toBe(true);
  });

  test("only the admin role group may open the sudo application", async () => {
    const authentik = fakeAuthentik();
    await setup(authentik, true).run();
    const app = defined(authentik.apps.find((json) => json.slug === "claude-rc-sudo"));
    const admins = named(authentik.groups, DEFAULTS.adminGroup);
    expect(authentik.bindings.filter((json) => json.target === app.pk).map((json) => json.group)).toEqual([admins.pk]);
  });

  test("a binding on the sudo application for anything else is reported", async () => {
    const authentik = fakeAuthentik();
    await setup(authentik, true).run();
    const app = defined(authentik.apps.find((json) => json.slug === "claude-rc-sudo"));
    const writers = named(authentik.groups, "ak-clauderc-writers");
    authentik.bindings.push({ pk: "stray", target: app.pk, group: writers.pk, group_obj: { name: writers.name } });
    expect((await rejection(setup(authentik, true).run())).message).toMatch(
      /"claude-rc-sudo" has a binding for the group ak-clauderc-writers/,
    );
  });

  for (const drift of [{ negate: true }, { enabled: false }])
    test(`an admin binding with ${JSON.stringify(drift)} is set back to enabled and not negated`, async () => {
      const authentik = fakeAuthentik();
      await setup(authentik, true).run();
      const app = defined(authentik.apps.find((json) => json.slug === "claude-rc-sudo"));
      const binding = defined(authentik.bindings.find((json) => json.target === app.pk));
      Object.assign(binding, drift);

      const plan = setup(authentik, false);
      expect((await plan.run()).changes).toBe(1);
      expect(plan.log).toContain(
        `would enable the binding of "${DEFAULTS.adminGroup}" on "claude-rc-sudo" and turn off its negate`,
      );
      expect(plan.log.some((line) => line.startsWith("ok: ") && line.includes("can open"))).toBe(false);

      await setup(authentik, true).run();
      expect(binding).toMatchObject({ enabled: true, negate: false });
      expect(authentik.bindings.filter((json) => json.target === app.pk)).toHaveLength(1);
    });

  test("a policy on the flow or on a stage binding is reported and left in place", async () => {
    const authentik = fakeAuthentik();
    await setup(authentik, true).run();
    const flow = defined(authentik.flows.find((json) => json.slug === "claude-rc-sudo-authorization"));
    const promptStage = named(authentik.collections[STAGES], "claude-rc-sudo prompt");
    const promptBinding = defined(authentik.collections[FLOW_BINDINGS].find((json) => json.stage === promptStage.pk));
    // Policies bind to the policy binding model of the flow and of the stage binding, not to their pk.
    authentik.bindings.push(
      {
        pk: "on-flow",
        target: String(flow.policybindingmodel_ptr_id),
        policy: "p1",
        policy_obj: { name: "flow gate" },
      },
      {
        pk: "on-stage",
        target: String(promptBinding.policybindingmodel_ptr_id),
        policy: "p2",
        policy_obj: { name: "skip the prompt" },
      },
    );
    const message = (await rejection(setup(authentik, true).run())).message;
    expect(message).toContain('the flow "claude-rc-sudo-authorization" has a policy binding for the policy flow gate');
    expect(message).toContain(
      'a stage binding of the flow "claude-rc-sudo-authorization" has a policy binding for the policy skip the prompt',
    );
    for (const pk of ["on-flow", "on-stage"]) expect(authentik.bindings.map((json) => json.pk)).toContain(pk);
    expect(authentik.writes().some((call) => call.method === "DELETE")).toBe(false);
  });

  test("a stage that is bound twice to the flow is reported", async () => {
    const authentik = fakeAuthentik();
    await setup(authentik, true).run();
    const flow = defined(authentik.flows.find((json) => json.slug === "claude-rc-sudo-authorization"));
    const passkey = named(authentik.collections[PASSKEY], "claude-rc-sudo passkey");
    authentik.collections[FLOW_BINDINGS].push({
      pk: "again",
      policybindingmodel_ptr_id: "pbm-again",
      target: flow.pk,
      stage: passkey.pk,
      order: 30,
    });
    expect((await rejection(setup(authentik, true).run())).message).toContain(
      'the stage "claude-rc-sudo passkey" is bound 2 times to the flow "claude-rc-sudo-authorization"',
    );
  });

  test("a key pair with the sudo name that is not ECDSA is reported, and the provider keeps its key", async () => {
    const authentik = fakeAuthentik();
    await setup(authentik, true).run();
    const provider = named(authentik.providers, "Provider for claude-rc-sudo");
    const before = provider.signing_key;
    const index = authentik.keys.findIndex((json) => json.name === "claude-rc-sudo signing");
    authentik.keys.splice(index, 1, { pk: "rsa-key", name: "claude-rc-sudo signing", private_key_type: "rsa" });
    const writes = authentik.writes().length;

    expect((await rejection(setup(authentik, true).run())).message).toContain("is not an ECDSA key");
    expect(provider.signing_key).toBe(before);
    expect(authentik.writes()).toHaveLength(writes);
  });

  test("a new setup with a key pair that is not ECDSA makes no provider", async () => {
    const authentik = fakeAuthentik();
    authentik.keys.push({ pk: "rsa-key", name: "claude-rc-sudo signing", private_key_type: "rsa" });
    expect((await rejection(setup(authentik, true).run())).message).toContain("is not an ECDSA key");
    expect(authentik.providers.some((json) => json.name === "Provider for claude-rc-sudo")).toBe(false);
  });

  test("an existing application with the sudo slug and another provider is reported and not taken over", async () => {
    const authentik = fakeAuthentik();
    authentik.apps.push({ pk: "taken", slug: "claude-rc-sudo", provider: 20 });
    expect((await rejection(setup(authentik, true).run())).message).toContain(
      'the application "claude-rc-sudo" exists and uses another provider than "Provider for claude-rc-sudo"',
    );
    expect(defined(authentik.apps.find((json) => json.slug === "claude-rc-sudo")).provider).toBe(20);
    expect(authentik.writes().some((call) => call.path.startsWith("/api/v3/core/applications/claude-rc-sudo"))).toBe(
      false,
    );
    expect(authentik.bindings.some((json) => json.target === "taken")).toBe(false);
  });

  test("an existing application with the sudo slug and no provider is linked to the sudo provider", async () => {
    const authentik = fakeAuthentik();
    authentik.apps.push({ pk: "empty", slug: "claude-rc-sudo", provider: null as unknown as undefined });
    await setup(authentik, true).run();
    const provider = named(authentik.providers, "Provider for claude-rc-sudo");
    expect(defined(authentik.apps.find((json) => json.slug === "claude-rc-sudo")).provider).toBe(provider.pk);
  });

  test("a provider with another issuer mode is set back to per_provider", async () => {
    const authentik = fakeAuthentik();
    await setup(authentik, true).run();
    const provider = named(authentik.providers, "Provider for claude-rc-sudo");
    expect(provider.issuer_mode).toBe("per_provider");
    provider.issuer_mode = "global";
    const plan = setup(authentik, false);
    await plan.run();
    expect(plan.log).toContain('would update the provider "Provider for claude-rc-sudo" (issuer_mode)');
    await setup(authentik, true).run();
    expect(provider.issuer_mode).toBe("per_provider");
  });

  test("a second run changes nothing", async () => {
    const authentik = fakeAuthentik();
    await setup(authentik, true).run();
    const count = authentik.writes().length;
    const { log, run } = setup(authentik, true);
    expect((await run()).changes).toBe(0);
    expect(authentik.writes()).toHaveLength(count);
    expect(log.some((line) => line.startsWith("done:"))).toBe(false);
  });

  test("a changed expression is reported and set back", async () => {
    const authentik = fakeAuthentik();
    await setup(authentik, true).run();
    named(authentik.collections[PROMPTS], "claude-rc-sudo show").initial_value = "return 'approve me'";
    named(authentik.collections[POLICIES], "claude-rc-sudo validate").expression = "return True";

    const plan = setup(authentik, false);
    expect((await plan.run()).changes).toBe(2);
    expect(plan.log).toContain('would update the prompt field "claude-rc-sudo show" (initial_value)');
    expect(plan.log).toContain('would update the policy "claude-rc-sudo validate" (expression)');

    await setup(authentik, true).run();
    expect(named(authentik.collections[PROMPTS], "claude-rc-sudo show").initial_value).toBe(SUDO_EXPRESSIONS.show);
    expect(named(authentik.collections[POLICIES], "claude-rc-sudo validate").expression).toBe(
      SUDO_EXPRESSIONS.validate,
    );
  });

  test("a provider with other grants or another redirect is set back", async () => {
    const authentik = fakeAuthentik();
    await setup(authentik, true).run();
    const provider = named(authentik.providers, "Provider for claude-rc-sudo");
    provider.grant_types = ["authorization_code", "refresh_token"];
    provider.redirect_uris = [{ matching_mode: "regex", url: ".*" }];
    await setup(authentik, true).run();
    expect(provider.grant_types).toEqual(["authorization_code"]);
    expect(provider.redirect_uris).toEqual([{ matching_mode: "strict", url: "https://rc.example.com/sudo/callback" }]);
  });

  test("apply returns the issuer, the client, the JWK and its fingerprint", async () => {
    const authentik = fakeAuthentik();
    const outcome = await setup(authentik, true).run();
    const provider = named(authentik.providers, "Provider for claude-rc-sudo");
    const key = named(authentik.keys, "claude-rc-sudo signing");
    const sudo = defined(outcome.sudo);
    expect(sudo.issuer).toBe("https://auth.example.com/application/o/claude-rc-sudo/");
    expect(sudo.clientId).toBe(defined(provider.client_id));
    expect(sudo.clientSecret).toBe(defined(provider.client_secret));
    // The published key has `alg` and `use` too. The result keeps only the members that the nodes pin.
    expect(sudo.jwk).toEqual(fakeJwk(String(key.pk)));
    const canonical = `{"crv":"P-256","kty":"EC","x":"x-${key.pk}","y":"y-${key.pk}"}`;
    expect(sudo.fingerprint).toBe(createHash("sha256").update(canonical).digest("hex"));
  });

  test("a plan returns no sudo values", async () => {
    const authentik = fakeAuthentik();
    expect((await setup(authentik, false).run()).sudo).toBeUndefined();
  });

  test("a 403 names the object and asks for an admin token", async () => {
    const authentik = fakeAuthentik({ forbid: [PROMPTS] });
    const message = (await rejection(setup(authentik, true).run())).message;
    expect(message).toContain('the prompt field "claude-rc-sudo show"');
    expect(message).toContain("the token needs admin rights in authentik");
  });

  test("the web and CLI providers never take the sudo key, also when it sorts first", async () => {
    const authentik = fakeAuthentik({ providers: [], apps: [] });
    authentik.keys.unshift({
      pk: "sudo-key",
      name: "claude-rc-sudo signing",
      private_key_type: "ec",
      jwk: fakeJwk("sudo-key"),
    });
    await setup(authentik, true).run();
    for (const name of [DEFAULTS.webApp.provider, DEFAULTS.cliApp.provider])
      expect(named(authentik.providers, name).signing_key).toBe("key-1");
    expect(named(authentik.providers, "Provider for claude-rc-sudo").signing_key).toBe("sudo-key");
  });
});

describe("jwkFingerprint", () => {
  test("is the SHA-256 hex of crv, kty, x and y in that order, without spaces", () => {
    /* eslint-disable id-length -- `x` and `y` are the member names that the JWK format defines */
    const jwk = {
      kid: "ignored",
      kty: "EC" as const,
      crv: "P-256" as const,
      x: "f83OJ3D2xF1Bg8vub9tLe1gHMzV76e8Tus9uPHvRVEU",
      y: "x_FEzRu9m36HLN_tue659LNpXW6pCyStikYjKIWI5a0",
    };
    /* eslint-enable id-length */
    expect(jwkFingerprint(jwk)).toBe("a0a232c2f194a53553cb1310ddbc0821e414b9d7ebfc290b323084d7d1020fe5");
  });
});

describe("sudoStructureProblems", () => {
  const check = async (fake: ReturnType<typeof fakeAuthentik>) =>
    sudoStructureProblems(
      makeCtx({ url: "https://auth.example.com", token: "view-token", apply: false, fetch: fake.fetch, log: () => {} }),
      sudoNames("claude-rc-sudo"),
    );

  const built = async () => {
    const authentik = fakeAuthentik();
    await setup(authentik, true).run();
    return authentik;
  };

  test("a correct setup has no problem and the check only reads", async () => {
    const authentik = await built();
    const before = authentik.calls.length;
    expect(await check(authentik)).toEqual([]);
    expect(authentik.calls.slice(before).every((call) => call.method === "GET")).toBe(true);
  });

  test("an extra stage on the flow is reported", async () => {
    const authentik = await built();
    const flow = defined(authentik.flows.find((json) => json.slug === "claude-rc-sudo-authorization"));
    authentik.collections[FLOW_BINDINGS].push({
      pk: "extra",
      policybindingmodel_ptr_id: "pbm-x",
      target: flow.pk,
      stage: "other-stage",
      order: 5,
    });
    expect((await check(authentik)).join("; ")).toContain('the flow "claude-rc-sudo-authorization" has another stage');
  });

  test("a changed order is reported", async () => {
    const authentik = await built();
    const passkey = named(authentik.collections[PASSKEY], "claude-rc-sudo passkey");
    const binding = defined(authentik.collections[FLOW_BINDINGS].find((json) => json.stage === passkey.pk));
    binding.order = 30;
    expect((await check(authentik)).join("; ")).toContain('"claude-rc-sudo passkey"');
    expect((await check(authentik)).join("; ")).toContain("order 30");
  });

  test("a policy on a stage binding is reported", async () => {
    const authentik = await built();
    const promptStage = named(authentik.collections[STAGES], "claude-rc-sudo prompt");
    const binding = defined(authentik.collections[FLOW_BINDINGS].find((json) => json.stage === promptStage.pk));
    authentik.bindings.push({
      pk: "on-stage",
      target: String(binding.policybindingmodel_ptr_id),
      policy: "p2",
      policy_obj: { name: "skip the prompt" },
    });
    expect((await check(authentik)).join("; ")).toContain("has a policy binding for the policy skip the prompt");
  });

  describe("the exact problems, and the plan and admin group options", () => {
    const FLOW = 'the flow "claude-rc-sudo-authorization"';
    const checkWith = async (fake: ReturnType<typeof fakeAuthentik>, options?: StructureOptions) =>
      sudoStructureProblems(
        makeCtx({ url: "https://auth.example.com", token: "t", apply: false, fetch: fake.fetch, log: () => {} }),
        sudoNames("claude-rc-sudo"),
        options,
      );

    const unbind = (authentik: Awaited<ReturnType<typeof built>>, stageName: string, collection: string) => {
      const stage = named(authentik.collections[collection], stageName);
      const bindings = authentik.collections[FLOW_BINDINGS];
      bindings.splice(
        bindings.findIndex((json) => json.stage === stage.pk),
        1,
      );
    };

    test("a stage without a binding is a problem, but not in a plan", async () => {
      const authentik = await built();
      unbind(authentik, "claude-rc-sudo passkey", PASSKEY);
      expect(await checkWith(authentik)).toEqual([`the stage "claude-rc-sudo passkey" is not bound to ${FLOW}`]);
      expect(await checkWith(authentik, { plan: true })).toEqual([]);
    });

    test("a wrong order is a problem with both orders, but not in a plan", async () => {
      const authentik = await built();
      const prompt = named(authentik.collections[STAGES], "claude-rc-sudo prompt");
      defined(authentik.collections[FLOW_BINDINGS].find((json) => json.stage === prompt.pk)).order = 15;
      expect(await checkWith(authentik)).toEqual([
        `the stage "claude-rc-sudo prompt" is at order 15 in ${FLOW}, not 10`,
      ]);
      expect(await checkWith(authentik, { plan: true })).toEqual([]);
    });

    test("a bound twice stage is reported also in a plan", async () => {
      const authentik = await built();
      const flow = defined(authentik.flows.find((json) => json.slug === "claude-rc-sudo-authorization"));
      const passkey = named(authentik.collections[PASSKEY], "claude-rc-sudo passkey");
      authentik.collections[FLOW_BINDINGS].push({
        pk: "again",
        policybindingmodel_ptr_id: "pbm-again",
        target: flow.pk,
        stage: passkey.pk,
        order: 30,
      });
      const expected = [
        `the stage "claude-rc-sudo passkey" is bound 2 times to ${FLOW}. Remove the extra bindings in authentik`,
      ];
      expect(await checkWith(authentik)).toEqual(expected);
      expect(await checkWith(authentik, { plan: true })).toEqual(expected);
    });

    test("a missing flow and a missing application are problems, but not in a plan", async () => {
      const authentik = fakeAuthentik();
      expect(await checkWith(authentik)).toEqual([
        "flow not found: claude-rc-sudo-authorization",
        "application not found: claude-rc-sudo",
      ]);
      expect(await checkWith(authentik, { plan: true })).toEqual([]);
    });

    test("without an admin group name, a binding for a group is allowed and any other binding is not", async () => {
      const authentik = await built();
      const app = defined(authentik.apps.find((json) => json.slug === "claude-rc-sudo"));
      const writers = named(authentik.groups, "ak-clauderc-writers");
      authentik.bindings.push({
        pk: "other-group",
        target: app.pk,
        group: writers.pk,
        group_obj: { name: writers.name },
      });
      expect(await checkWith(authentik)).toEqual([]);
      authentik.bindings.push({ pk: "user", target: app.pk, user: 7, user_obj: { username: "kir" } });
      expect(await checkWith(authentik)).toEqual([
        '"claude-rc-sudo" has a binding for the user kir. Only the admin role group may approve sudo, so remove it in authentik',
      ]);
    });

    test("with the admin group name, only a binding for that group is allowed", async () => {
      const authentik = await built();
      const app = defined(authentik.apps.find((json) => json.slug === "claude-rc-sudo"));
      const writers = named(authentik.groups, "ak-clauderc-writers");
      expect(await checkWith(authentik, { adminGroup: DEFAULTS.adminGroup })).toEqual([]);
      authentik.bindings.push({
        pk: "other-group",
        target: app.pk,
        group: writers.pk,
        group_obj: { name: writers.name },
      });
      expect(await checkWith(authentik, { adminGroup: DEFAULTS.adminGroup })).toEqual([
        `"claude-rc-sudo" has a binding for the group ak-clauderc-writers. Only the admin role group may approve sudo, so remove it in authentik`,
      ]);
    });
  });
});
