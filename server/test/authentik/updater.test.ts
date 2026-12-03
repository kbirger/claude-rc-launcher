import { describe, expect, test } from "bun:test";
import { DEFAULTS } from "../../src/authentik/settings";
import type { Settings } from "../../src/authentik/settings";
import { runSetup } from "../../src/authentik/setup";
import { defined } from "../support";
import { fakeAuthentik } from "./fake";

const SUDO: Settings = { ...DEFAULTS, sudo: true };
const INSTANCES = "/api/v3/managed/blueprints/";
const ROLES = "/api/v3/rbac/roles/";

const setup = (fake: ReturnType<typeof fakeAuthentik>, apply: boolean) => {
  const log: string[] = [];
  return {
    log,
    run: () =>
      runSetup({
        url: "https://auth.example.com/",
        token: "sekret-token",
        apply,
        removeOldHub: false,
        settings: SUDO,
        publicUrl: "https://rc.example.com",
        fetch: fake.fetch,
        log: (line: string) => log.push(line),
      }),
  };
};

describe("the updater access of the sudo setup", () => {
  test("a first run makes the blueprint instance, the account, the role, the rights and the API token", async () => {
    const authentik = fakeAuthentik();
    const outcome = await setup(authentik, true).run();

    const [instance] = authentik.collections[INSTANCES];
    expect(instance).toMatchObject({
      name: "claude-rc sudo",
      path: "claude-rc/sudo.yaml",
      context: { public_url: "https://rc.example.com", slug: "claude-rc-sudo", admin_group: "ak-clauderc-admins" },
    });
    expect(outcome.updater?.instance).toBe(String(instance.pk));

    const account = defined(authentik.users.find((json) => json.username === "claude-rc-sudo-updater"));
    const role = defined(authentik.collections[ROLES].find((json) => json.name === "claude-rc-sudo-updater"));
    expect(role.users).toEqual([account.pk]);

    const [token] = authentik.tokens;
    expect(token).toMatchObject({ intent: "api", user: account.pk, expiring: false });
    expect(outcome.updater?.token).toBe(token.key as string);
    // Only the admin token wrote anything. The key came from `view_key`.
    expect(authentik.calls.every((call) => call.auth === "Bearer sekret-token")).toBe(true);
    expect(authentik.calls.some((call) => call.path.endsWith("/view_key/"))).toBe(true);
  });

  test("the role can only view, on exactly the objects of the model, the admin group, the bindings and the instance", async () => {
    const authentik = fakeAuthentik();
    await setup(authentik, true).run();
    const role = defined(authentik.collections[ROLES].find((json) => json.name === "claude-rc-sudo-updater"));

    expect(authentik.grants.every((grant) => grant.role === role.pk)).toBe(true);
    expect(authentik.grants.every((grant) => /^[a-z_]+\.view_[a-z]+$/.test(grant.permission))).toBe(true);
    const byModel = (model: string) => authentik.grants.filter((grant) => grant.model === model).length;
    expect(byModel("authentik_flows.flowstagebinding")).toBe(2);
    expect(byModel("authentik_flows.flow")).toBe(1);
    expect(byModel("authentik_stages_prompt.prompt")).toBe(2);
    expect(byModel("authentik_stages_prompt.promptstage")).toBe(1);
    expect(byModel("authentik_policies_expression.expressionpolicy")).toBe(1);
    expect(byModel("authentik_stages_authenticator_validate.authenticatorvalidatestage")).toBe(1);
    expect(byModel("authentik_core.application")).toBe(1);
    expect(byModel("authentik_policies.policybinding")).toBe(1);
    expect(byModel("authentik_core.group")).toBe(1);
    expect(byModel("authentik_blueprints.blueprintinstance")).toBe(1);
    expect(authentik.grants).toHaveLength(12);

    const group = defined(authentik.groups.find((json) => json.name === DEFAULTS.adminGroup));
    expect(authentik.grants.find((grant) => grant.model === "authentik_core.group")?.object_pk).toBe(String(group.pk));
  });

  test("no right names the provider, because it holds the client secret", async () => {
    const authentik = fakeAuthentik();
    await setup(authentik, true).run();
    const provider = defined(authentik.providers.find((json) => json.name === "Provider for claude-rc-sudo"));
    expect(authentik.grants.some((grant) => /provider/i.test(grant.model) || /provider/i.test(grant.permission))).toBe(
      false,
    );
    expect(authentik.grants.some((grant) => grant.object_pk === String(provider.pk))).toBe(false);
    expect(
      authentik.calls.some((call) => call.path.includes("assign") && /provider/i.test(JSON.stringify(call.body))),
    ).toBe(false);
  });

  test("a second run changes nothing and returns no token", async () => {
    const authentik = fakeAuthentik();
    await setup(authentik, true).run();
    const writes = authentik.writes().length;

    const again = setup(authentik, true);
    const outcome = await again.run();
    expect(outcome.changes).toBe(0);
    expect(outcome.updater?.token).toBeUndefined();
    expect(authentik.writes()).toHaveLength(writes);
    expect(authentik.tokens).toHaveLength(1);
  });

  test("a plan describes the new objects and makes none", async () => {
    const authentik = fakeAuthentik();
    const plan = setup(authentik, false);
    await plan.run();
    expect(authentik.writes()).toHaveLength(0);
    expect(plan.log).toContain('would make the blueprint instance "claude-rc sudo"');
    expect(plan.log.some((line) => line.includes("claude-rc-sudo-updater"))).toBe(true);
    expect(authentik.tokens).toHaveLength(0);
  });

  test("a changed path or context of the instance is set back", async () => {
    const authentik = fakeAuthentik();
    await setup(authentik, true).run();
    const [instance] = authentik.collections[INSTANCES];
    Object.assign(instance, { path: "other.yaml", context: { public_url: "https://old.example.com" } });
    const outcome = await setup(authentik, true).run();
    expect(outcome.changes).toBe(1);
    expect(instance).toMatchObject({ path: "claude-rc/sudo.yaml", context: { public_url: "https://rc.example.com" } });
  });

  test("without --sudo, nothing of the updater is made", async () => {
    const authentik = fakeAuthentik();
    const outcome = await runSetup({
      url: "https://auth.example.com/",
      token: "t",
      apply: true,
      removeOldHub: false,
      settings: DEFAULTS,
      publicUrl: "https://rc.example.com",
      fetch: authentik.fetch,
      log: () => undefined,
    });
    expect(outcome.updater).toBeUndefined();
    expect(authentik.tokens).toHaveLength(0);
  });
});
