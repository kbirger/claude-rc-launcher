/**
 * Sets up authentik for the hub (see docs/authentication.md, "Authentik setup script"). It shows the plan and changes nothing, unless `apply` is set.
 * It can run again: it changes only what differs.
 */
import { AppAccess } from "./AppAccess";
import { ensureApplications } from "./apps";
import type { AppsResult } from "./apps";
import { checkBlueprintFolder, realFolderIo } from "./blueprintfolder";
import type { FolderIo } from "./blueprintfolder";
import { makeCtx } from "./ctx";
import type { ApplyWait, Ctx } from "./ctx";
import { ensureRoles } from "./roles";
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

export interface SetupResult {
  changes: number;
  apps?: AppsResult;
  sudo?: SudoResult;
  updater?: UpdaterResult;
}

function resolveSettings(options: Options): Settings {
  return {
    ...(options.settings ?? DEFAULTS),
    ...(options.adminUser ? { adminUser: options.adminUser } : {}),
    removeOldHub: options.removeOldHub,
  };
}

/**
 * A local check, before the first write: the agent refuses an unsafe folder, and authentik refuses an instance without
 * its file. In a plan the setup goes on, so that the plan shows everything, and the problems stop it at the end.
 */
function checkSudoFolder(ctx: Ctx, settings: Settings, options: Options): void {
  if (!settings.sudo || !options.blueprintFolder) return;
  const folder = checkBlueprintFolder(options.blueprintFolder, options.folderIo ?? realFolderIo());
  for (const note of folder.notes) ctx.log(note);
  ctx.problems.push(...folder.problems);
  if (options.apply && ctx.problems.length) throw new Error(ctx.problems.join("; "));
}

/** Without a public address the setup makes no provider. It only adds the role mapping to the two that exist. */
async function addMappingToProviders(ctx: Ctx, settings: Settings, mappingPk: string | undefined): Promise<void> {
  for (const name of [settings.webApp.provider, settings.cliApp.provider]) {
    const json = await ctx.find("/api/v3/providers/oauth2/", "name", name);

    if (!json) {
      ctx.problems.push(`provider not found: ${name}`);
      continue;
    }

    const have: string[] = json.property_mappings ?? [];

    if (mappingPk && have.includes(mappingPk)) {
      ctx.log(`ok: "${name}" has the mapping`);
      continue;
    }

    await ctx.write(`add the mapping to "${name}"`, "PATCH", `/api/v3/providers/oauth2/${json.pk}/`, {
      property_mappings: [...have, ...(mappingPk ? [mappingPk] : [])],
    });
  }
}

/** Sudo approval: only when the operator asks for it. Its redirect goes to the hub, so it needs the public address. */
async function ensureSudoParts(
  ctx: Ctx,
  settings: Settings,
  publicUrl: string | undefined,
): Promise<{ sudo?: SudoResult; updater?: UpdaterResult }> {
  if (!settings.sudo) return {};

  if (!publicUrl) {
    ctx.problems.push("the sudo part needs --public-url");
    return {};
  }

  const sudo = await ensureSudo(ctx, settings, publicUrl);
  const updater = await ensureUpdaterAccess(ctx, settings, publicUrl);
  return { sudo, updater };
}

/** The old hub-to-node application and provider. This cannot be undone, so it needs its own flag. */
async function removeOldHub(ctx: Ctx, oldHub: Settings["oldHub"]): Promise<void> {
  const app = await ctx.find("/api/v3/core/applications/?superuser_full_list=true", "slug", oldHub.application);
  if (app)
    await ctx.write(
      `delete the application "${oldHub.application}"`,
      "DELETE",
      `/api/v3/core/applications/${oldHub.application}/`,
    );
  else ctx.log(`ok: the application "${oldHub.application}" is already gone`);

  const prov = await ctx.find("/api/v3/providers/oauth2/", "name", oldHub.provider);
  if (prov)
    await ctx.write(`delete the provider "${oldHub.provider}"`, "DELETE", `/api/v3/providers/oauth2/${prov.pk}/`);
  else ctx.log(`ok: the provider "${oldHub.provider}" is already gone`);
}

/** Stops with every problem that the run found. Otherwise it says how many changes were made, or are needed. */
function finish(ctx: Ctx): number {
  if (ctx.problems.length) throw new Error(ctx.problems.join("; "));
  const changes = ctx.changes();
  ctx.log(
    ctx.apply
      ? `finished: ${changes} change(s) made`
      : `plan only: ${changes} change(s) needed. Run again with --apply to make them`,
  );
  return changes;
}

/** Runs the plan. Throws when a provider, a group, or the user that the plan needs is missing, after it has done what it can. */
export async function runSetup(options: Options): Promise<SetupResult> {
  const settings = resolveSettings(options);
  const ctx = makeCtx(options);
  checkSudoFolder(ctx, settings, options);

  const { mappingPk, groups } = await ensureRoles(ctx, settings);
  let apps: AppsResult | undefined;
  if (options.publicUrl) apps = await ensureApplications(ctx, settings, options.publicUrl, mappingPk);
  else await addMappingToProviders(ctx, settings, mappingPk);

  await new AppAccess(ctx, settings, groups, Boolean(options.publicUrl)).ensure();
  const { sudo, updater } = await ensureSudoParts(ctx, settings, options.publicUrl);
  if (settings.removeOldHub) await removeOldHub(ctx, settings.oldHub);

  const changes = finish(ctx);
  return { changes, ...(apps ? { apps } : {}), ...(sudo ? { sudo } : {}), ...(updater ? { updater } : {}) };
}
