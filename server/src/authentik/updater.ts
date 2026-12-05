/**
 * The access that lets a node bring the sudo objects to the release version without a write token. The one-time setup
 * makes: the blueprint instance that points at the release file in the blueprint folder, a service account for the
 * updater, a role that can only VIEW the sudo objects, and an API token for the account. No right names the provider,
 * because the provider holds the client secret. The token is the only secret of this part, and only a creation returns it.
 */
import { EXPRESSIONS, expectObjects, isFound, sudoModel } from "../../../scripts/authentik/blueprint-model";
import type { ExpectObject as Expected } from "../../../scripts/authentik/blueprint-model";
import { ApiError, guarded } from "./ctx";
import type { Ctx, Json, Pk } from "./ctx";
import type { Settings } from "./settings";

export const BLUEPRINT_INSTANCE_NAME = "claude-rc sudo";
/** The release blueprint file, relative to the blueprint folder that authentik watches. */
export const BLUEPRINT_PATH = "claude-rc/sudo.yaml";

const INSTANCES = "/api/v3/managed/blueprints/";
const INSTANCE_MODEL = "authentik_blueprints.blueprintinstance";
const ROLES = "/api/v3/rbac/roles/";
const ASSIGNED = "/api/v3/rbac/permissions/assigned_by_roles/";
const PERMISSIONS = "/api/v3/rbac/permissions/";
const APPLICATIONS = "/api/v3/core/applications/";
/** The models that the role may view as a whole, so that the checks of the update see bindings that nobody granted. */
const GLOBAL_VIEWS = ["authentik_flows.flowstagebinding", "authentik_policies.policybinding"];

export interface UpdaterResult {
  /** The key of the API token. Only a run that made the token has it. */
  token?: string;
  /** The id of the blueprint instance. */
  instance?: string;
}

/** The same values as the context in `expect.json`: `{slug}`, `{admin_group}` and `{public_url}`. */
const fill = (text: string, values: Record<string, string>) =>
  text.replace(/\{(\w+)\}/g, (whole, name: string) => values[name] ?? whole);

const listPath = (path: string) =>
  path === APPLICATIONS ? `${path}?superuser_full_list=true` : `${path}?page_size=200`;

/** The view permission of a model, `app.view_name` for `app.name`. */
function viewPermission(model: string): string {
  const [app, name] = model.split(".");
  return `${app}.view_${name}`;
}

/**
 * The model of each API list path, from the release model. This keeps the rights in step with it: a new kind of object
 * in the model gets its view right here, and an unknown path stops the setup.
 */
function modelsByPath(): Map<string, string> {
  const models = new Map<string, string>();

  for (const object of sudoModel(EXPRESSIONS)) {
    if (object.path) models.set(object.path, object.model);

    for (const value of [...Object.values(object.identifiers), ...Object.values(object.attrs)].flat())
      if (isFound(value)) models.set(value.find.path, value.find.model);
  }

  return models;
}

/** One object that the view token must see. */
interface Target {
  model: string;
  pk: string;
  what: string;
}

const sameJson = (have: unknown, want: unknown) => JSON.stringify(sortKeys(have)) === JSON.stringify(sortKeys(want));

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => [key, sortKeys(item)]),
  );
}

/** The blueprint instance. Its path is the release file, and its context holds the values that differ per deployment. */
async function ensureInstance(ctx: Ctx, settings: Settings, publicUrl: string): Promise<Json | undefined> {
  const what = `the blueprint instance "${BLUEPRINT_INSTANCE_NAME}"`;
  const body = {
    name: BLUEPRINT_INSTANCE_NAME,
    path: BLUEPRINT_PATH,
    enabled: true,
    context: { public_url: publicUrl, slug: settings.sudoSlug, admin_group: settings.adminGroup },
  };
  // Authentik makes an instance by itself, named after the blueprint, when the file lands in the watched folder. That
  // instance has no context, so it fails. It is taken over: the one on the release path comes first, then the one by name.
  const byPath = await guarded(`read ${what}`, () => ctx.find(`${INSTANCES}?page_size=200`, "path", BLUEPRINT_PATH));
  const found =
    byPath ?? (await guarded(`read ${what}`, () => ctx.find(`${INSTANCES}?page_size=200`, "name", body.name)));
  const needFile = `the release file claude-rc-sudo-blueprint.yaml must be in the blueprint folder that authentik watches, as ${BLUEPRINT_PATH}`;

  // Authentik refuses a path whose file does not exist. A 400 then says what is missing.
  const refused = async (text: string, step: () => Promise<Json | undefined>) => {
    try {
      return await guarded(text, step);
    } catch (error) {
      if (error instanceof ApiError && error.status === 400)
        throw new Error(`authentik refused to ${text}. Most likely ${needFile}. ${error.message}`);
      throw error;
    }
  };

  if (!found) {
    ctx.log(`note: ${needFile}`);
    const made = await refused(`make ${what}`, () => ctx.write(`make ${what}`, "POST", INSTANCES, body));
    await applyInstance(ctx, what, made?.pk);
    return made;
  }

  const differs = (["name", "path", "enabled", "context"] as const).filter(
    (field) => !sameJson(found[field], body[field]),
  );

  if (differs.length === 0) {
    if (found.status === "successful") {
      ctx.log(`ok: ${what} is up to date`);
      return found;
    }
    // A change of the context does not make authentik apply the file again. An instance that a former run left in
    // `error` stays so until an apply, so the setup applies it now.

    ctx.log(`${what} is up to date, but its status is ${String(found.status)}`);
    await applyInstance(ctx, what, found.pk);
    return found;
  }

  // Authentik 2026.8.4 refuses a PATCH that names neither `path` nor `content`, so the path goes in each change.
  const change = { path: BLUEPRINT_PATH, ...Object.fromEntries(differs.map((field) => [field, body[field]])) };
  const text = `update ${what} (${differs.join(", ")})`;
  await refused(text, () => ctx.write(text, "PATCH", `${INSTANCES}${String(found.pk)}/`, change));
  await applyInstance(ctx, what, found.pk);
  return found;
}

/**
 * Applies the blueprint instance and waits for the result. Authentik applies a file when the file changes, on an
 * explicit apply and in its hourly scan, but not when the context changes. So the setup applies it itself, with the
 * admin token. The agent of a node never does this.
 */
async function applyInstance(ctx: Ctx, what: string, pk: Pk | undefined): Promise<void> {
  const text = `apply ${what}`;
  const path = `${INSTANCES}${pk === undefined ? "<pk>" : String(pk)}/`;
  // The apply is a task of the worker: the call answers at once, and the status of the instance changes later. The
  // time of the last apply tells a new result from the old one.
  const before = ctx.apply && pk !== undefined ? await guarded(`read ${what}`, () => ctx.call("GET", path)) : undefined;
  await guarded(text, () => ctx.write(text, "POST", `${path}apply/`));
  if (!ctx.apply || pk === undefined) return;
  await waitForApply(ctx, what, { path, before });
}

/**
 * Records the result of an apply when it is final: the file was applied, or it failed. An error is final only when it
 * comes from this apply. Else the worker may not have run it yet. It returns whether the result is final.
 */
function settleApply(ctx: Ctx, what: string, status: unknown): boolean {
  if (status === "successful") {
    ctx.log(`ok: ${what} is applied`);
    return true;
  }

  if (status !== "error") return false;
  ctx.problems.push(
    `${what} has the status "error" after the apply. Look at the blueprint instance in authentik (Customization, Blueprints)`,
  );
  return true;
}

/** Whether the instance was applied since `before` was read. Only then is its status the result of this apply. */
const appliedSince = (read: Json | undefined, before: Json | undefined): boolean =>
  read?.last_applied !== before?.last_applied;

/** Reads the instance until the apply has a result, or until the wait is over. Then it records a problem. */
async function waitForApply(ctx: Ctx, what: string, instance: { path: string; before?: Json }): Promise<void> {
  let status: unknown;

  for (let waited = 0; ; waited += ctx.wait.stepMs) {
    const read = await guarded(`read ${what}`, () => ctx.call("GET", instance.path));
    status = read?.status;
    if (appliedSince(read, instance.before) && settleApply(ctx, what, status)) return;
    if (waited >= ctx.wait.waitMs) break;

    await ctx.wait.sleep(ctx.wait.stepMs);
  }

  // No fresh result: the status that was read may be the one from before the apply.
  ctx.problems.push(
    `authentik did not apply ${what} within ${Math.round(ctx.wait.waitMs / 1000)} seconds. Check that the authentik worker runs. The last status was "${String(status)}". Look at the blueprint instance in authentik (Customization, Blueprints)`,
  );
}

/**
 * What the setup finds, before it writes anything. A found object that could give the token more than view is a problem
 * here. The setup then stops before its first write: a refused account must not get a role, rights or a token.
 */
interface Found {
  account?: Json;
  role?: Json;
  token?: Json;
}

const accountName = (name: string) => `the service account "${name}"`;
const roleText = (name: string) => `the role "${name}"`;
const tokenName = (identifier: string) => `the API token "${identifier}"`;

/** Reads the service account, and records a problem when it can do more than view. It writes nothing. */
async function checkAccount(ctx: Ctx, name: string): Promise<Json | undefined> {
  const what = accountName(name);
  const found = await guarded(`read ${what}`, () => ctx.find("/api/v3/core/users/?page_size=200", "username", name));
  if (!found) return undefined;

  // An account that exists by this name is reused only when it can do nothing but view. Else the token would too.
  const faults: string[] = [];
  if (found.type !== "service_account") faults.push(`it is not a service account (type ${String(found.type)})`);
  if (found.is_superuser === true) faults.push("it is a superuser");
  if (Array.isArray(found.groups) && found.groups.length > 0) faults.push("it is in a group");

  if (faults.length > 0)
    ctx.problems.push(
      `${what} exists, but ${faults.join(" and ")}. Delete it or change it in authentik, and the setup makes a new one that can only view`,
    );
  return found;
}

/**
 * Reads the role, the rights that it holds and the roles of the account, and records a problem for what is more than
 * view. It writes nothing. A role that exists by this name may hold rights that nobody here granted. They are reported,
 * not removed.
 */
async function checkRole(ctx: Ctx, name: string, account: Json | undefined): Promise<Json | undefined> {
  const what = roleText(name);
  const found = await guarded(`read ${what}`, () => ctx.find(`${ROLES}?page_size=200`, "name", name));
  if (found?.pk !== undefined) await checkHeldRights(ctx, what, found.pk);
  if (account?.pk !== undefined) await checkOtherRoles(ctx, what, { account: account.pk, role: found?.pk });
  return found;
}

/** Records a problem for each right of the role that is not a view right. */
async function checkHeldRights(ctx: Ctx, what: string, rolePk: Pk): Promise<void> {
  const held = await guarded(`read the permissions of ${what}`, () =>
    ctx.call("GET", `${PERMISSIONS}?role=${encodeURIComponent(String(rolePk))}&page_size=200`),
  );
  const extra = (held?.results ?? [])
    .map((item) => (typeof item.codename === "string" ? item.codename : ""))
    .filter((codename) => codename !== "" && !codename.startsWith("view_"));

  if (extra.length > 0)
    ctx.problems.push(
      `${what} holds rights that are not view rights (${extra.join(", ")}). Remove them in authentik, because the update token must only view`,
    );
}

/** The account may have only this role. Another role can give the token more rights than view. */
async function checkOtherRoles(ctx: Ctx, what: string, ids: { account: Pk; role?: Pk }): Promise<void> {
  const user = await guarded("read the service account", () =>
    ctx.call("GET", `/api/v3/core/users/${String(ids.account)}/`),
  );
  const roles: unknown = user?.roles;
  if (Array.isArray(roles) && roles.some((item) => item !== ids.role))
    ctx.problems.push(
      `the service account has another role than ${what}. Remove the account from the other roles in authentik`,
    );
}

/** Reads the token and records a problem when it is not an API token of the service account. It writes nothing. */
async function checkToken(ctx: Ctx, identifier: string, account: Json | undefined): Promise<Json | undefined> {
  const what = tokenName(identifier);
  const found = await guarded(`read ${what}`, () =>
    ctx.find("/api/v3/core/tokens/?page_size=200", "identifier", identifier),
  );
  if (!found) return undefined;

  if (found.intent !== undefined && found.intent !== "api")
    ctx.problems.push(
      `${what} exists, but it is not an API token. Delete it in authentik, and the setup makes a new one`,
    );
  // With no account yet, the token cannot be the account's. A plan does not say that: it has made nothing.
  else if (account === undefined ? ctx.apply : String(found.user) !== String(account.pk))
    ctx.problems.push(
      `${what} exists, but it does not belong to the service account. Delete it in authentik, and the setup makes a new one`,
    );
  return found;
}

/** The service account. Authentik also makes an app password for it. That token does not work for the API, so it is not used. */
async function ensureAccount(ctx: Ctx, name: string, found: Json | undefined): Promise<Pk | undefined> {
  const what = accountName(name);

  if (found) {
    ctx.log(`ok: ${what} exists`);
    return found.pk;
  }

  const made = await guarded(`make ${what}`, () =>
    ctx.write(`make ${what}`, "POST", "/api/v3/core/users/service_account/", {
      name,
      create_group: false,
      expiring: false,
    }),
  );
  return made?.user_pk as Pk | undefined;
}

/** The role of the account, with the account as its member. */
async function ensureRole(
  ctx: Ctx,
  name: string,
  account: Pk | undefined,
  found: Json | undefined,
): Promise<Json | undefined> {
  const what = roleText(name);
  const role = found ?? (await guarded(`make ${what}`, () => ctx.write(`make ${what}`, "POST", ROLES, { name })));
  if (found) ctx.log(`ok: ${what} exists`);
  if (account !== undefined) await ensureMembership(ctx, what, account, { found, role });
  return role;
}

/** Adds the account to the role. `found` is the role from before the run, and `role` is the one that exists now. */
async function ensureMembership(
  ctx: Ctx,
  what: string,
  account: Pk,
  roles: { found: Json | undefined; role: Json | undefined },
): Promise<void> {
  const { found, role } = roles;
  const text = `add the account to ${what}`;
  if (await isMember(ctx, account, found)) ctx.log(`ok: the account is in ${what}`);
  else if (role?.pk !== undefined || !ctx.apply)
    await guarded(text, () => ctx.write(text, "POST", `${ROLES}${String(role?.pk)}/add_user/`, { pk: account }));
}

/**
 * Whether the account is in the role. Membership is read from the account, which lists its roles. If it does not, the
 * account is added again: that call is idempotent in authentik, and it counts as a change.
 */
async function isMember(ctx: Ctx, account: Pk, role: Json | undefined): Promise<boolean> {
  const user = await guarded("read the service account", () =>
    ctx.call("GET", `/api/v3/core/users/${String(account)}/`),
  );
  const roles: unknown = user?.roles;
  return role?.pk !== undefined && Array.isArray(roles) && roles.includes(role.pk);
}

/**
 * The objects that the view token must see: each object of the release model, and each object that a `match` of the
 * model resolves through (the flow, the stages, the application and the admin group). Objects that do not exist yet
 * are left out. A plan can be in that state.
 */
async function viewTargets(ctx: Ctx, settings: Settings, publicUrl: string): Promise<Target[]> {
  const values = { slug: settings.sudoSlug, admin_group: settings.adminGroup, public_url: publicUrl };
  const models = modelsByPath();
  const targets = new Map<string, Target>();

  const add = (path: string, json: Json | undefined, what: string) => {
    const model = models.get(path);
    if (!model) throw new Error(`the blueprint model has no model for ${path}`);
    if (json?.pk !== undefined) targets.set(`${path}#${String(json.pk)}`, { model, pk: String(json.pk), what });
  };

  const named = async (reference: { path: string; key: string; value: string }) => {
    const value = fill(reference.value, values);
    const json = await guarded(`read ${value}`, () => ctx.find(listPath(reference.path), reference.key, value));
    add(reference.path, json, `${reference.key} ${value}`);
    return json;
  };

  for (const object of expectObjects()) {
    if (object.key !== undefined && object.value !== undefined) {
      await named({ path: object.path, key: object.key, value: object.value });
      continue;
    }

    const wanted = await resolveMatch(object, named);
    if (!wanted) continue;
    const [[field, first]] = Object.entries(wanted.pks);
    const listed = await guarded(`read ${object.path}`, () =>
      ctx.call("GET", `${object.path}?${field}=${String(first)}&page_size=200`),
    );
    const found = listed?.results?.find((json) =>
      Object.entries(wanted.all).every(([name, value]) => json[name] === value),
    );
    add(object.path, found, `${object.path} ${JSON.stringify(wanted.all)}`);
  }

  return [...targets.values()];
}

/** The `match` of an object with each reference replaced by the pk of the object that it names. `undefined` when one is missing. */
async function resolveMatch(
  object: Expected,
  named: (reference: { path: string; key: string; value: string }) => Promise<Json | undefined>,
): Promise<{ all: Record<string, unknown>; pks: Record<string, unknown> } | undefined> {
  const all: Record<string, unknown> = {};
  const pks: Record<string, unknown> = {};

  for (const [field, value] of Object.entries(object.match ?? {})) {
    if (typeof value !== "object") {
      all[field] = value;
      continue;
    }

    const json = await named(value);
    if (json?.pk === undefined) return undefined;
    all[field] = json.pk;
    pks[field] = json.pk;
  }

  return Object.keys(pks).length > 0 ? { all, pks } : undefined;
}

/** Gives the role the view permission on each target. It asks first, so that a second run changes nothing. */
async function ensureViewRights(ctx: Ctx, roleName: string, role: Json | undefined, targets: Target[]): Promise<void> {
  if (role?.pk === undefined) {
    // A plan: the role does not exist yet, so its rights cannot be read.
    if (ctx.apply) ctx.problems.push(`the role "${roleName}" is missing after it was made`);
    else await ctx.write(`give the role "${roleName}" view rights on the sudo objects`, "POST", ASSIGNED);
    return;
  }

  // With object rights only, authentik lists just the objects that were granted, so the checks could not see an extra
  // stage binding or a policy on a binding that someone added by hand. View on all bindings holds no secret.
  const globals: ViewTarget[] = GLOBAL_VIEWS.map((model) => ({ model, what: `all of ${model}` }));

  for (const target of [...targets, ...globals]) {
    if (await holdsView(ctx, { name: roleName, pk: role.pk }, target)) continue;
    await grantView(ctx, { name: roleName, pk: role.pk }, target);
  }
}

/** What the role must be able to view. Without a `pk`, it is the whole model. */
interface ViewTarget {
  model: string;
  pk?: string;
  what: string;
}

/** The rights that an entry lists for the target: those on the whole model, or those on the one object. */
const listedRights = (entry: Json | undefined, pk: string | undefined): unknown =>
  pk === undefined ? entry?.model_permissions : entry?.object_permissions;

/** Whether the role already has the view right on the target. An object right is listed apart from a right on the whole model. */
async function holdsView(ctx: Ctx, role: { name: string; pk: Pk }, target: ViewTarget): Promise<boolean> {
  const { model, pk } = target;
  const query = `${ASSIGNED}?model=${model}${pk === undefined ? "" : `&object_pk=${encodeURIComponent(pk)}`}`;
  const assigned = await guarded(`read the rights of the role "${role.name}"`, () => ctx.call("GET", query));
  const entry = assigned?.results?.find((json) => json.role_pk === role.pk);
  const listed = listedRights(entry, pk);
  if (!Array.isArray(listed)) return false;
  return (listed as { codename?: string }[]).some((item) => item.codename === viewPermission(model).split(".")[1]);
}

async function grantView(ctx: Ctx, role: { name: string; pk: Pk }, target: ViewTarget): Promise<void> {
  const { model, pk, what } = target;
  const text = `let the role "${role.name}" view ${what}`;
  await guarded(text, () =>
    ctx.write(text, "POST", `${ASSIGNED}${String(role.pk)}/assign/`, {
      permissions: [viewPermission(model)],
      ...(pk === undefined ? {} : { model, object_pk: pk }),
    }),
  );
}

/** The API token of the account. Authentik shows the key on request, so it is read once, right after the creation. */
async function ensureToken(
  ctx: Ctx,
  identifier: string,
  account: Pk | undefined,
  found: Json | undefined,
): Promise<string | undefined> {
  const what = tokenName(identifier);

  if (found) {
    ctx.log(`ok: ${what} exists`);
    return undefined;
  }

  await guarded(`make ${what}`, () =>
    ctx.write(`make ${what}`, "POST", "/api/v3/core/tokens/", {
      identifier,
      intent: "api",
      user: account,
      expiring: false,
      description: "Reads the sudo objects, for the update of a node. It can view only.",
    }),
  );
  if (!ctx.apply) return undefined;
  const reply = await guarded(`read the key of ${what}`, () =>
    ctx.call("GET", `/api/v3/core/tokens/${encodeURIComponent(identifier)}/view_key/`),
  );
  const key = reply?.key;
  if (typeof key !== "string") ctx.problems.push(`${what} was made, but authentik gave no key`);
  return typeof key === "string" ? key : undefined;
}

/** All the reads and checks of the updater part. None of them writes. */
async function checkUpdater(ctx: Ctx, name: string): Promise<Found> {
  const account = await checkAccount(ctx, name);
  const role = await checkRole(ctx, name, account);
  const token = await checkToken(ctx, name, account);
  return { account, role, token };
}

/** The part of the result that names the blueprint instance. */
const instancePart = (pk: Pk | undefined): UpdaterResult => (pk !== undefined ? { instance: String(pk) } : {});

/**
 * Makes the blueprint instance, the service account `<slug>-updater`, its role with view rights and its API token.
 * It returns the key only when it made the token. A second run changes nothing.
 * It reads and checks the account, the role and the token first. When a check finds a problem, it stops before its first
 * write, and that includes the blueprint instance: no write at all is simpler to reason about than a part of the writes.
 */
export async function ensureUpdaterAccess(ctx: Ctx, settings: Settings, publicUrl: string): Promise<UpdaterResult> {
  const name = `${settings.sudoSlug}-updater`;
  const before = ctx.problems.length;
  const checked = await checkUpdater(ctx, name);
  if (ctx.problems.length > before) return {};

  const instancePk = (await ensureInstance(ctx, settings, publicUrl))?.pk;
  // A failed apply stops the setup before it makes an account or a token. A token made now would be lost with the
  // error, because only its creation shows the key. The next run applies the instance again.
  if (ctx.problems.length > before) return instancePart(instancePk);
  const accountPk = await ensureAccount(ctx, name, checked.account);
  const role = await ensureRole(ctx, name, accountPk, checked.role);
  const targets = await viewTargets(ctx, settings, publicUrl);
  if (instancePk !== undefined)
    targets.push({
      model: INSTANCE_MODEL,
      pk: String(instancePk),
      what: `the blueprint instance "${BLUEPRINT_INSTANCE_NAME}"`,
    });
  await ensureViewRights(ctx, name, role, targets);
  const token = await ensureToken(ctx, name, accountPk, checked.token);
  return {
    ...(token ? { token } : {}),
    ...instancePart(instancePk),
  };
}
