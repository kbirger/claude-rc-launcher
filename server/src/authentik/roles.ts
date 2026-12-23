import { ApiError, textOf } from "./ctx";
import type { Ctx, Json } from "./ctx";
import type { Settings } from "./settings";

/**
 * The scope mapping: the role claim from the groups, and the run-as claim from the attribute `runAsClaim` of the user
 * and of each group, merged. An attribute can be one account name or a list. The hub reads the run-as claim only when
 * `user_auth.run_as_claim` names it.
 */
export const mappingExpression = (
  claim: string,
  runAsClaim: string,
): string => `groups = list(request.user.ak_groups.all())
roles = [g.attributes.get("${claim}") for g in groups]
run_as = []
for source in [request.user] + groups:
    value = source.attributes.get("${runAsClaim}") or []
    run_as += value if isinstance(value, list) else [value]
return {"${claim}": [r for r in roles if r], "${runAsClaim}": sorted({a for a in run_as if isinstance(a, str) and a})}`;

/** What a policy binding of an application is for, in words. `expected` names what the binding should be. */
export const describeBinding = (json: Json, expected: string): string =>
  json.user_obj?.username
    ? `the user ${json.user_obj.username}`
    : json.group_obj?.name
      ? `the group ${json.group_obj.name}`
      : json.policy_obj?.name
        ? `the policy ${json.policy_obj.name}`
        : `something that is not ${expected}`;

const MAPPING_PATHS = ["/api/v3/propertymappings/provider/scope/", "/api/v3/propertymappings/scope/"] as const;

/** The scope mapping by its name, and the path that answered. Older authentik versions keep the mapping under another path. */
async function findMapping(ctx: Ctx, name: string): Promise<{ mapping?: Json; path: string }> {
  const [current, older] = MAPPING_PATHS;

  try {
    return { mapping: await ctx.find(current, "name", name), path: current };
  } catch (error) {
    if (!(error instanceof ApiError && error.status === 404)) throw error;
    return { mapping: await ctx.find(older, "name", name), path: older };
  }
}

/** Makes the scope mapping or sets it right. It returns the id of the mapping, which a plan that would make it does not have. */
async function ensureMapping(ctx: Ctx, settings: Settings): Promise<string | undefined> {
  const expression = mappingExpression(settings.claim, settings.runAsClaim);
  const { mapping, path } = await findMapping(ctx, settings.mappingName);

  if (!mapping) {
    const made = await ctx.write(
      `create the scope mapping "${settings.mappingName}" (scope ${settings.scope})`,
      "POST",
      path,
      { name: settings.mappingName, scope_name: settings.scope, expression },
    );
    return textOf(made?.pk);
  }

  if (mapping.expression === expression && mapping.scope_name === settings.scope)
    ctx.log(`ok: the scope mapping "${settings.mappingName}" is up to date`);
  else
    await ctx.write(`update the scope mapping "${settings.mappingName}"`, "PATCH", `${path}${mapping.pk}/`, {
      scope_name: settings.scope,
      expression,
    });

  return textOf(mapping.pk);
}

/** Makes one role group or sets its role attribute right. It returns the group, which a plan that would make it does not have. */
async function ensureGroup(ctx: Ctx, settings: Settings, group: Settings["groups"][number]): Promise<Json | undefined> {
  const found = await ctx.find("/api/v3/core/groups/?include_users=true", "name", group.name);

  if (!found)
    return ctx.write(
      `create the group "${group.name}" with ${settings.claim}: ${group.role}`,
      "POST",
      "/api/v3/core/groups/",
      { name: group.name, attributes: { [settings.claim]: group.role } },
    );

  if (found.attributes?.[settings.claim] === group.role)
    ctx.log(`ok: the group "${group.name}" has ${settings.claim}: ${group.role}`);
  else
    await ctx.write(
      `set ${settings.claim}: ${group.role} on the group "${group.name}"`,
      "PATCH",
      `/api/v3/core/groups/${found.pk}/`,
      { attributes: { ...(found.attributes ?? {}), [settings.claim]: group.role } },
    );

  return found;
}

/** Whether the group lists the user as a member. */
const listsUser = (group: Json | undefined, user: Json): boolean =>
  user.pk !== undefined && Boolean(group?.users?.includes(user.pk));

/** Puts the admin user in the admin group. A plan may say so for a group that it would make. */
async function ensureAdminMember(ctx: Ctx, settings: Settings, groups: Map<string, Json | undefined>): Promise<void> {
  const { adminUser, adminGroup } = settings;
  if (!adminUser) return;
  const user = await ctx.find("/api/v3/core/users/", "username", adminUser);

  if (!user) {
    ctx.problems.push(`user not found: ${adminUser}`);
    return;
  }

  const group = groups.get(adminGroup);
  if (listsUser(group, user)) ctx.log(`ok: ${adminUser} is in "${adminGroup}"`);
  else if (group)
    await ctx.write(`add ${adminUser} to "${adminGroup}"`, "POST", `/api/v3/core/groups/${group.pk}/add_user/`, {
      pk: user.pk,
    });
  else if (ctx.apply) ctx.problems.push(`group not found: ${adminGroup}`);
  else await ctx.write(`add ${adminUser} to "${adminGroup}"`, "POST", "(new group)/add_user/", {});
}

/** The scope mapping, the role groups, and the admin user. */
export async function ensureRoles(
  ctx: Ctx,
  settings: Settings,
): Promise<{ mappingPk?: string; groups: Map<string, Json | undefined> }> {
  const mappingPk = await ensureMapping(ctx, settings);
  const groups = new Map<string, Json | undefined>();
  for (const group of settings.groups) groups.set(group.name, await ensureGroup(ctx, settings, group));

  await ensureAdminMember(ctx, settings, groups);
  return { mappingPk, groups };
}
