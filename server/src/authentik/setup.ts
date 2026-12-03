/**
 * Sets up authentik for the hub (see docs/authentication.md, "Authentik setup script"). It shows the plan and changes nothing, unless `apply` is set.
 * It can run again: it changes only what differs.
 */
import { ensureApplications } from "./apps";
import type { AppsResult } from "./apps";
import { checkBlueprintFolder, realFolderIo } from "./blueprintfolder";
import type { FolderIo } from "./blueprintfolder";
import { makeCtx } from "./ctx";
import type { ApplyWait, Json, Pk } from "./ctx";
import { describeBinding, ensureRoles } from "./roles";
import { DEFAULTS } from "./settings";
import type { Settings } from "./settings";
import { ensureSudo } from "./sudo";
import type { SudoResult } from "./sudo";
import { ensureUpdaterAccess } from "./updater";
import type { UpdaterResult } from "./updater";

export interface Options {
  url: string;
  token: string;
  adminUser?: string;
  apply: boolean;
  removeOldHub: boolean;
  settings?: Settings;
  /** The public address of the hub. Without it, the script does not create the providers and applications. */
  publicUrl?: string;
  /** The blueprint folder of the authentik host. With the sudo part, the setup checks it when it exists on this machine. */
  blueprintFolder?: string;
  /** The disk for the folder check. Tests replace it. */
  folderIo?: FolderIo;
  fetch?: typeof fetch;
  log?: (line: string) => void;
  /** The wait for the apply of the blueprint instance. Tests make it short. */
  wait?: ApplyWait;
}

/** Runs the plan. Throws when a provider, a group, or the user that the plan needs is missing, after it has done what it can. */
export async function runSetup(
  options: Options,
): Promise<{ changes: number; apps?: AppsResult; sudo?: SudoResult; updater?: UpdaterResult }> {
  const settings: Settings = {
    ...(options.settings ?? DEFAULTS),
    ...(options.adminUser ? { adminUser: options.adminUser } : {}),
    removeOldHub: options.removeOldHub,
  };
  const ctx = makeCtx(options);

  // A local check, before the first write: the agent refuses an unsafe folder, and authentik refuses an instance without
  // its file. In a plan the setup goes on, so that the plan shows everything, and the problems stop it at the end.
  if (settings.sudo && options.blueprintFolder) {
    const folder = checkBlueprintFolder(options.blueprintFolder, options.folderIo ?? realFolderIo());
    for (const note of folder.notes) ctx.log(note);
    ctx.problems.push(...folder.problems);
    if (options.apply && ctx.problems.length) throw new Error(ctx.problems.join("; "));
  }

  const { mappingPk, groups } = await ensureRoles(ctx, settings);

  let apps: AppsResult | undefined;

  if (options.publicUrl) apps = await ensureApplications(ctx, settings, options.publicUrl, mappingPk);
  else {
    for (const name of [settings.webApp.provider, settings.cliApp.provider]) {
      const json = await ctx.find("/api/v3/providers/oauth2/", "name", name);

      if (!json) {
        ctx.problems.push(`provider not found: ${name}`);
        continue;
      }

      const have: string[] = json.property_mappings ?? [];
      if (mappingPk && have.includes(mappingPk)) ctx.log(`ok: "${name}" has the mapping`);
      else
        await ctx.write(`add the mapping to "${name}"`, "PATCH", `/api/v3/providers/oauth2/${json.pk}/`, {
          property_mappings: [...have, ...(mappingPk ? [mappingPk] : [])],
        });
    }
  }

  // Access: a member of a role group may sign in to both applications. Without a binding, authentik answers "Permission denied".
  for (const slug of [settings.webApp.slug, settings.cliApp.slug]) {
    const app = await ctx.find("/api/v3/core/applications/?superuser_full_list=true", "slug", slug);

    if (!app && !ctx.apply && options.publicUrl) {
      ctx.log(`would let the role groups sign in to "${slug}", after the application exists`);
      continue;
    }

    if (!app) {
      ctx.problems.push(`application not found: ${slug}`);
      continue;
    }

    // "any": one role group is enough. In "all" mode a user would need every binding, so nobody could sign in.
    if (app.policy_engine_mode === "any") ctx.log(`ok: "${slug}" lets in a member of any role group`);
    else
      await ctx.write(
        `set the policy engine mode of "${slug}" to "any"`,
        "PATCH",
        `/api/v3/core/applications/${slug}/`,
        { policy_engine_mode: "any" },
      );
    const bound: Json[] =
      (await ctx.call("GET", `/api/v3/policies/bindings/?target=${app.pk}&page_size=200`))?.results ?? [];
    // Access comes from the role groups only. Any other binding, such as one for a single user, is reported and left in place.
    const roleGroupPks = new Set<Pk>();
    for (const json of groups.values()) if (json?.pk !== undefined) roleGroupPks.add(json.pk);

    for (const json of bound) {
      if (json.group !== undefined && roleGroupPks.has(json.group)) continue;
      ctx.problems.push(
        `"${slug}" has a binding for ${describeBinding(json, "a role group")}. Access must come from the role groups only, so remove it in authentik`,
      );
    }

    for (const [groupIndex, entry] of settings.groups.entries()) {
      const group = groups.get(entry.name);
      if (group?.pk && bound.some((json) => json.group === group.pk))
        ctx.log(`ok: "${entry.name}" can sign in to "${slug}"`);
      else
        await ctx.write(`let the group "${entry.name}" sign in to "${slug}"`, "POST", "/api/v3/policies/bindings/", {
          target: app.pk,
          ...(group?.pk ? { group: group.pk } : {}),
          order: 10 + groupIndex,
          enabled: true,
          negate: false,
          timeout: 30,
        });
    }
  }

  // Sudo approval: only when the operator asks for it. Its redirect goes to the hub, so it needs the public address.
  let sudo: SudoResult | undefined;
  let updater: UpdaterResult | undefined;

  if (settings.sudo) {
    if (options.publicUrl) {
      sudo = await ensureSudo(ctx, settings, options.publicUrl);
      updater = await ensureUpdaterAccess(ctx, settings, options.publicUrl);
    } else ctx.problems.push("the sudo part needs --public-url");
  }

  // The old hub-to-node application and provider. This cannot be undone, so it needs its own flag.
  if (settings.removeOldHub) {
    const app = await ctx.find(
      "/api/v3/core/applications/?superuser_full_list=true",
      "slug",
      settings.oldHub.application,
    );
    if (app)
      await ctx.write(
        `delete the application "${settings.oldHub.application}"`,
        "DELETE",
        `/api/v3/core/applications/${settings.oldHub.application}/`,
      );
    else ctx.log(`ok: the application "${settings.oldHub.application}" is already gone`);
    const prov = await ctx.find("/api/v3/providers/oauth2/", "name", settings.oldHub.provider);
    if (prov)
      await ctx.write(
        `delete the provider "${settings.oldHub.provider}"`,
        "DELETE",
        `/api/v3/providers/oauth2/${prov.pk}/`,
      );
    else ctx.log(`ok: the provider "${settings.oldHub.provider}" is already gone`);
  }

  if (ctx.problems.length) throw new Error(ctx.problems.join("; "));
  const changes = ctx.changes();
  ctx.log(
    options.apply
      ? `finished: ${changes} change(s) made`
      : `plan only: ${changes} change(s) needed. Run again with --apply to make them`,
  );
  return { changes, ...(apps ? { apps } : {}), ...(sudo ? { sudo } : {}), ...(updater ? { updater } : {}) };
}
