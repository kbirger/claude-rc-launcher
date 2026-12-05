import type { Context, Handler } from "hono";
import type { Instances } from "../../../instances";
import { readJson } from "../../../shared/requests";
import { ClaudeSettings } from "../../ClaudeSettings";
import { NODE_SCOPES } from "../../requests";
import type { RuleEditor, RuleEditRequest } from "../../RuleEditor";
import type { SessionCatalog } from "../../SessionCatalog";
import type { LayerScope } from "../../SettingsFile";
import { sessionLookup } from "./lookup";

/** What the router puts on the context for these handlers. */
export interface PermissionsVariables {
  permissionBackend: Instances;
  permissionCatalog: Pick<SessionCatalog, "instance">;
  permissionEditor: Pick<RuleEditor, "run">;
  /** Tests: replaces the root check of the writer. */
  permissionIsRoot: (() => boolean) | undefined;
}

type Route = Handler<{ Variables: PermissionsVariables }>;

type PermissionContext = Context<{ Variables: PermissionsVariables }>;

/** What differs between the four edit routes: the action, the scopes, and where the file of a scope is. */
interface EditRoute {
  action: "add" | "remove";
  scopes: readonly LayerScope[];
  allowNudge: boolean;
  settingsFile: RuleEditRequest["settingsFile"];
}

const lookupOf = (context: PermissionContext) =>
  sessionLookup(context.var.permissionBackend, context.var.permissionCatalog);

const rootOption = (context: PermissionContext) =>
  context.var.permissionIsRoot ? { isRoot: context.var.permissionIsRoot } : {};

/** Reads the body, hands the edit to the editor and gives its status and answer. */
async function edit(context: PermissionContext, route: EditRoute) {
  const body = await readJson(context);
  const { home, sessionOf } = lookupOf(context);

  // The login middleware of the node stores the caller as a string.
  const caller = context.get("caller" as never) as string | undefined;

  const result = await context.var.permissionEditor.run({
    ...route,
    body,
    caller: caller ?? "unknown",
    instance: context.req.param("id") ?? "",
    nudgeTarget: async () => {
      const target = await home(context);
      const session = await sessionOf(context);

      return { home: target.home, identity: target.identity, sessionId: session.id };
    },
  });

  return context.json(result.body, result.status as 400);
}

const userSettings = async (context: PermissionContext) => {
  const target = await lookupOf(context).home(context);

  return ClaudeSettings.forHome({ home: target.home, ownerUid: target.identity?.uid, ...rootOption(context) });
};

const sessionFile = async (context: PermissionContext, scope: LayerScope) => {
  const { home, sessionOf } = lookupOf(context);
  const target = await home(context);
  const session = await sessionOf(context);

  return (await session.settings({ ownerUid: target.identity?.uid, ...rootOption(context) })).file(scope);
};

/** An edit of the user file of the instance. */
export function editUserRule(action: "add" | "remove"): Route {
  return (context) =>
    edit(context, {
      action,
      scopes: ["user"],
      allowNudge: false,
      settingsFile: async () => (await userSettings(context)).file("user"),
    });
}

/** An edit of the user, project or local file of the session. */
export function editSessionRule(action: "add" | "remove"): Route {
  return (context) =>
    edit(context, {
      action,
      scopes: NODE_SCOPES,
      allowNudge: true,
      settingsFile: (scope) => sessionFile(context, scope),
    });
}

export const userPermissions: Route = async (context) => context.json(await (await userSettings(context)).layers());

export const sessionPermissions: Route = async (context) => {
  const { home, sessionOf } = lookupOf(context);
  const target = await home(context);
  const session = await sessionOf(context);

  return context.json(await session.permissions({ ownerUid: target.identity?.uid, ...rootOption(context) }));
};

export const blockedCalls: Route = async (context) =>
  context.json(await (await lookupOf(context).sessionOf(context)).blocked());
