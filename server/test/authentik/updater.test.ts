import { describe, expect, test } from "bun:test";
import { makeCtx } from "../../src/authentik/ctx";
import type { ApplyWait } from "../../src/authentik/ctx";
import { authentikSetupMain } from "../../src/authentik/main";
import { DEFAULTS, sudoNames } from "../../src/authentik/settings";
import type { Settings } from "../../src/authentik/settings";
import { runSetup } from "../../src/authentik/setup";
import { sudoStructureProblems } from "../../src/authentik/sudochecks";
import { ReadBack } from "../../src/platform/linux/ReadBack";
import { defined, rejection } from "../support";
import { fakeAuthentik } from "./fake";

const SUDO: Settings = { ...DEFAULTS, sudo: true };
const INSTANCES = "/api/v3/managed/blueprints/";
const ROLES = "/api/v3/rbac/roles/";

const setup = (fake: ReturnType<typeof fakeAuthentik>, apply: boolean, wait?: ApplyWait) => {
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
        ...(wait ? { wait } : {}),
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
    expect(account.roles).toEqual([role.pk]);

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
    const byModel = (model: string) =>
      authentik.grants.filter((grant) => grant.model === model && !grant.global).length;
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
    expect(authentik.grants.filter((grant) => !grant.global)).toHaveLength(12);
    // The two rights on a whole model, so that the checks of the update see bindings that nobody granted.
    expect(authentik.grants.filter((grant) => grant.global).map((grant) => grant.permission)).toEqual([
      "authentik_flows.view_flowstagebinding",
      "authentik_policies.view_policybinding",
    ]);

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
    // The change of the instance and its apply.
    expect(outcome.changes).toBe(2);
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

  test("the instance that authentik made for the release file is taken over, not doubled", async () => {
    const authentik = fakeAuthentik({ autoInstance: true });
    const [auto] = authentik.collections[INSTANCES];
    const outcome = await setup(authentik, true).run();

    expect(authentik.collections[INSTANCES]).toHaveLength(1);
    expect(outcome.updater?.instance).toBe(String(auto.pk));
    expect(auto).toMatchObject({
      name: "claude-rc sudo",
      path: "claude-rc/sudo.yaml",
      context: { public_url: "https://rc.example.com", slug: "claude-rc-sudo", admin_group: "ak-clauderc-admins" },
    });
    expect(authentik.writes().some((call) => call.method === "POST" && call.path === INSTANCES)).toBe(false);
  });

  describe("the apply of the instance", () => {
    const applies = (authentik: ReturnType<typeof fakeAuthentik>) =>
      authentik.calls.filter(
        (call) => call.method === "POST" && call.path.endsWith("/apply/") && call.path.startsWith(INSTANCES),
      );

    test("a new instance is applied once and ends successful", async () => {
      const authentik = fakeAuthentik();
      const outcome = await setup(authentik, true).run();
      expect(outcome.changes).toBeGreaterThan(0);
      expect(applies(authentik)).toHaveLength(1);
      expect(authentik.collections[INSTANCES][0]).toMatchObject({
        status: "successful",
        last_applied_hash: "fake-sha512",
      });
    });

    test("an instance that authentik made with an empty context is patched, then applied", async () => {
      const authentik = fakeAuthentik({ autoInstance: true });
      const outcome = await setup(authentik, true).run();
      const methods = authentik
        .writes()
        .filter((call) => call.path.startsWith(INSTANCES))
        .map((call) => call.method);
      expect(methods.slice(0, 2)).toEqual(["PATCH", "POST"]);
      expect(applies(authentik)).toHaveLength(1);
      expect(outcome.changes).toBeGreaterThan(0);
      expect(authentik.collections[INSTANCES][0]).toMatchObject({ status: "successful" });
    });

    test("an unchanged successful instance is not applied, and counts no change", async () => {
      const authentik = fakeAuthentik();
      await setup(authentik, true).run();
      const before = applies(authentik).length;
      const outcome = await setup(authentik, true).run();
      expect(applies(authentik)).toHaveLength(before);
      expect(outcome.changes).toBe(0);
    });

    test("an unchanged instance in error is applied, so a second run repairs it", async () => {
      const authentik = fakeAuthentik();
      await setup(authentik, true).run();
      Object.assign(authentik.collections[INSTANCES][0], { status: "error" });
      const before = applies(authentik).length;
      const outcome = await setup(authentik, true).run();
      expect(applies(authentik)).toHaveLength(before + 1);
      expect(outcome.changes).toBeGreaterThan(0);
      expect(authentik.collections[INSTANCES][0]).toMatchObject({ status: "successful" });
    });

    test("an apply that ends in error is a problem that names the status", async () => {
      // The fake fails an apply when the context has no public_url. Here the PATCH loses the context, as if
      // authentik had refused to keep it.
      const failing = fakeAuthentik({ autoInstance: true });
      const real = failing.fetch;
      const patched = ((input: string, init?: RequestInit) => {
        if (init?.method === "PATCH" && input.includes(INSTANCES) && init.body) {
          const sent = JSON.parse(init.body as string) as Record<string, unknown>;
          delete sent.context;

          return real(input, { ...init, body: JSON.stringify(sent) });
        }

        return real(input, init);
      }) as typeof fetch;
      const message = (
        await rejection(
          runSetup({
            url: "https://auth.example.com/",
            token: "t",
            apply: true,
            removeOldHub: false,
            settings: SUDO,
            publicUrl: "https://rc.example.com",
            fetch: patched,
            log: () => undefined,
          }),
        )
      ).message;
      expect(message).toContain('status "error"');
      expect(message).toContain("Customization, Blueprints");
      // No token was made, so no key is lost.
      expect(failing.tokens).toHaveLength(0);
    });

    test("a stale error is not final: the setup waits for the late apply of the worker", async () => {
      // The apply call answers at once. The instance still shows the old `error` for two more reads.
      const authentik = fakeAuthentik({ autoInstance: true, applyAfterReads: 3 });
      const waits: number[] = [];
      const run = setup(authentik, true, {
        stepMs: 3000,
        waitMs: 60000,
        sleep: (ms) => Promise.resolve(void waits.push(ms)),
      });
      const outcome = await run.run();
      expect(outcome.changes).toBeGreaterThan(0);
      expect(waits.length).toBeGreaterThanOrEqual(2);
      expect(waits.every((ms) => ms === 3000)).toBe(true);
      expect(authentik.collections[INSTANCES][0]).toMatchObject({ status: "successful" });
    });

    test("a worker that never applies gives a timeout problem, not the stale status", async () => {
      const authentik = fakeAuthentik({ autoInstance: true, applyAfterReads: Infinity });
      // The old status is `successful`, so a message that repeats it would mislead.
      Object.assign(authentik.collections[INSTANCES][0], { status: "successful" });
      const waits: number[] = [];
      const run = setup(authentik, true, {
        stepMs: 3000,
        waitMs: 9000,
        sleep: (ms) => Promise.resolve(void waits.push(ms)),
      });
      const message = (await rejection(run.run())).message;
      expect(waits).toEqual([3000, 3000, 3000]);
      expect(message).toContain("did not apply");
      expect(message).toContain("within 9 seconds");
      expect(message).toContain("worker");
      expect(message).toContain('last status was "successful"');
      expect(message).not.toContain("after the apply");
      expect(authentik.tokens).toHaveLength(0);
    });

    test("a plan describes the apply and sends none", async () => {
      const authentik = fakeAuthentik({ autoInstance: true });
      const plan = setup(authentik, false);
      await plan.run();
      expect(plan.log.some((line) => line.startsWith("would apply the blueprint instance"))).toBe(true);
      expect(authentik.calls.some((call) => call.method === "POST" && call.path.endsWith("/apply/"))).toBe(false);
    });
  });

  test("a missing release file is named, when authentik refuses the instance", async () => {
    const authentik = fakeAuthentik({ blueprintFile: false });
    const run = setup(authentik, true);
    const message = (await rejection(run.run())).message;
    expect(message).toContain("claude-rc-sudo-blueprint.yaml");
    expect(message).toContain("claude-rc/sudo.yaml");
    expect(authentik.collections[INSTANCES]).toHaveLength(0);
  });

  describe("the checks as the view token", () => {
    const names = sudoNames("claude-rc-sudo");
    const asViewer = (authentik: ReturnType<typeof fakeAuthentik>) =>
      makeCtx({
        url: "https://auth.example.com",
        token: String(authentik.tokens[0].key),
        apply: false,
        fetch: authentik.fetch,
        log: () => undefined,
      });

    const addStrays = (authentik: ReturnType<typeof fakeAuthentik>) => {
      const flow = defined(authentik.flows.find((json) => json.slug === "claude-rc-sudo-authorization"));
      const stages = authentik.collections["/api/v3/stages/prompt/stages/"];
      const bindings = authentik.collections["/api/v3/flows/bindings/"];
      const promptStage = defined(stages.find((json) => json.name === "claude-rc-sudo prompt"));
      const promptBinding = defined(bindings.find((json) => json.stage === promptStage.pk));
      bindings.push({ pk: "extra", policybindingmodel_ptr_id: "pbm-x", target: flow.pk, stage: "other", order: 5 });
      authentik.bindings.push({
        pk: "on-stage",
        target: String(promptBinding.policybindingmodel_ptr_id),
        policy: "p2",
        policy_obj: { name: "skip the prompt" },
      });
    };

    test("it finds an extra stage binding and a policy on a stage binding that were added by hand", async () => {
      const authentik = fakeAuthentik();
      await setup(authentik, true).run();
      expect(await sudoStructureProblems(asViewer(authentik), names)).toEqual([]);

      addStrays(authentik);
      const problems = (await sudoStructureProblems(asViewer(authentik), names)).join("; ");
      expect(problems).toContain("has another stage");
      expect(problems).toContain("has a policy binding for the policy skip the prompt");
      expect(
        authentik.calls.filter((call) => call.auth === `Bearer ${String(authentik.tokens[0].key)}`),
      ).not.toHaveLength(0);
    });

    test("without the two rights on the whole model, the same token would not see them", async () => {
      const authentik = fakeAuthentik();
      await setup(authentik, true).run();
      addStrays(authentik);
      const kept = authentik.grants.filter((grant) => !grant.global);
      authentik.grants.splice(0, authentik.grants.length, ...kept);
      expect(await sudoStructureProblems(asViewer(authentik), names)).toEqual([]);
    });

    test("the application is found by its slug, and a missing one is a problem", async () => {
      const authentik = fakeAuthentik();
      await setup(authentik, true).run();
      authentik.bindings.push({
        pk: "stray",
        target: defined(authentik.apps.find((json) => json.slug === "claude-rc-sudo")).pk,
        policy: "p1",
      });
      expect((await sudoStructureProblems(asViewer(authentik), names)).join("; ")).toContain(
        '"claude-rc-sudo" has a binding for',
      );

      authentik.apps.splice(
        authentik.apps.findIndex((json) => json.slug === "claude-rc-sudo"),
        1,
      );
      expect(await sudoStructureProblems(asViewer(authentik), names)).toContain(
        "application not found: claude-rc-sudo",
      );
      expect(await sudoStructureProblems(asViewer(authentik), names, { plan: true })).toEqual([]);
    });
  });

  test("a token of the name that belongs to another account is reported, not reused", async () => {
    const authentik = fakeAuthentik();
    authentik.tokens.push({ pk: "t", identifier: "claude-rc-sudo-updater", intent: "api", user: 7, key: "other" });
    expect((await rejection(setup(authentik, true).run())).message).toContain("does not belong to the service account");
  });

  describe("an account, a role or a token that exists by the name must be view-only", () => {
    const NAME = "claude-rc-sudo-updater";
    const account = (authentik: ReturnType<typeof fakeAuthentik>) =>
      defined(authentik.users.find((json) => json.username === NAME));
    const role = (authentik: ReturnType<typeof fakeAuthentik>) =>
      defined(authentik.collections[ROLES].find((json) => json.name === NAME));

    test("an account that is not a service account is refused", async () => {
      const authentik = fakeAuthentik();
      authentik.users.push({ pk: 300, username: NAME, type: "internal" });
      expect((await rejection(setup(authentik, true).run())).message).toContain("not a service account");
    });

    test("a superuser account and an account in a group are refused", async () => {
      const authentik = fakeAuthentik();
      await setup(authentik, true).run();
      Object.assign(account(authentik), { is_superuser: true, groups: ["g1"] });
      const message = (await rejection(setup(authentik, true).run())).message;
      expect(message).toContain("it is a superuser");
      expect(message).toContain("it is in a group");
    });

    test("an account with another role is refused", async () => {
      const authentik = fakeAuthentik();
      await setup(authentik, true).run();
      account(authentik).roles = [role(authentik).pk, "other-role"];
      expect((await rejection(setup(authentik, true).run())).message).toContain("another role");
    });

    test("a role with a right that is not a view right is reported, and the right is not removed", async () => {
      const authentik = fakeAuthentik();
      await setup(authentik, true).run();
      authentik.grants.push({
        role: String(role(authentik).pk),
        model: "authentik_core.user",
        object_pk: "",
        permission: "authentik_core.change_user",
        global: true,
      });
      const before = authentik.grants.length;
      const message = (await rejection(setup(authentik, true).run())).message;
      expect(message).toContain("not view rights (change_user)");
      expect(authentik.grants).toHaveLength(before);
    });

    describe("a refused object is found before anything is written", () => {
      /** Every write of the updater part. A refused setup must make none of them. */
      const updaterWrites = (authentik: ReturnType<typeof fakeAuthentik>) =>
        authentik.calls
          .filter(
            (call) =>
              call.path.includes("/add_user/") ||
              call.path.includes("/assign/") ||
              call.path.endsWith("/view_key/") ||
              call.path.endsWith("/service_account/") ||
              (call.method === "POST" && [INSTANCES, ROLES, "/api/v3/core/tokens/"].includes(call.path)),
          )
          .map((call) => `${call.method} ${call.path}`);

      const refuse = async (authentik: ReturnType<typeof fakeAuthentik>, text: string) => {
        expect((await rejection(setup(authentik, true).run())).message).toContain(text);
        expect(updaterWrites(authentik)).toEqual([]);
        expect(authentik.grants).toHaveLength(0);
        expect(authentik.tokens).toHaveLength(0);
      };

      test.each([
        ["a user that is not a service account", { type: "internal" }, "not a service account"],
        ["a superuser", { type: "service_account", is_superuser: true }, "it is a superuser"],
        ["an account in a group", { type: "service_account", groups: ["g1"] }, "it is in a group"],
      ])("%s", async (_name, fields, text) => {
        const authentik = fakeAuthentik();
        authentik.users.push({ pk: 300, username: NAME, ...fields });
        await refuse(authentik, text);
      });

      test("a role with a right that is not a view right", async () => {
        const authentik = fakeAuthentik();
        authentik.collections[ROLES].push({ pk: "role-1", name: NAME });
        authentik.grants.push({
          role: "role-1",
          model: "authentik_core.user",
          object_pk: "",
          permission: "authentik_core.change_user",
          global: true,
        });
        expect((await rejection(setup(authentik, true).run())).message).toContain("not view rights (change_user)");
        expect(updaterWrites(authentik)).toEqual([]);
        expect(authentik.grants).toHaveLength(1);
        expect(authentik.tokens).toHaveLength(0);
      });

      test("a token that belongs to another user", async () => {
        const authentik = fakeAuthentik();
        authentik.tokens.push({ pk: "t", identifier: NAME, intent: "api", user: 7, key: "other" });
        expect((await rejection(setup(authentik, true).run())).message).toContain(
          "does not belong to the service account",
        );
        expect(updaterWrites(authentik)).toEqual([]);
        expect(authentik.grants).toHaveLength(0);
        expect(authentik.tokens).toHaveLength(1);
      });

      test("a plan names the same problem and writes nothing", async () => {
        const authentik = fakeAuthentik();
        authentik.users.push({ pk: 300, username: NAME, type: "service_account", is_superuser: true });
        expect((await rejection(setup(authentik, false).run())).message).toContain("it is a superuser");
        expect(authentik.writes()).toHaveLength(0);
      });
    });

    test("the read-back refuses a token of a superuser", async () => {
      const authentik = fakeAuthentik();
      await setup(authentik, true).run();
      const asToken = (key: string) =>
        makeCtx({
          url: "https://auth.example.com",
          token: key,
          apply: false,
          fetch: authentik.fetch,
          log: () => undefined,
        });
      expect(await ReadBack.viewerProblem(asToken(String(authentik.tokens[0].key)))).toBeUndefined();
      account(authentik).is_superuser = true;
      expect(await ReadBack.viewerProblem(asToken(String(authentik.tokens[0].key)))).toContain("superuser");
    });
  });

  test("a token file that cannot be written does not lose the key", async () => {
    const authentik = fakeAuthentik();
    const lines: string[] = [];
    const original = console.log;
    console.log = (line: unknown) => void lines.push(String(line));

    try {
      const code = await authentikSetupMain(
        [
          "--public-url",
          "https://rc.example.com",
          "--sudo",
          "--apply",
          "--updater-token-file",
          "/nonexistent-dir/updater.token",
        ],
        { AUTHENTIK_URL: "https://auth.example.com", AUTHENTIK_TOKEN: "sekret-token" },
        authentik.fetch,
      );
      expect(code).toBe(0);
    } finally {
      console.log = original;
    }

    const output = lines.join("\n");
    expect(output).toContain("could not be written");
    expect(output).toContain(String(authentik.tokens[0].key));
  });
});
