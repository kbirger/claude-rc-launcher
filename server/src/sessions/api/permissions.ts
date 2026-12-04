/*
 * The HTTP routes that show and edit the permission rules, and show the blocked tool calls. They are a thin layer over
 * ClaudeSettings (ClaudeSettings.ts), RuleEditor (RuleEditor.ts) and Session.permissions, Session.settings and
 * Session.blocked (Session.ts). See docs/superpowers/specs/2026-11-14-permissions-design.md.
 *
 * Mount at `/instances/:id`:
 *   GET /permissions                 the user settings file of the instance (the home folder of its user).
 *   GET /sessions/:sid/permissions   every settings layer that applies to the session, highest precedence first.
 *   GET /sessions/:sid/blocked       the blocked tool calls of the session transcript, newest first.
 *   POST|DELETE /permissions/rules                 add or remove one rule in the user file.
 *   POST|DELETE /sessions/:sid/permissions/rules   the same in the user, project or local file of the session.
 * The body of an edit is { scope, list, rule, expectedHash } and, on a session route, an optional nudge: true. The nudge
 * is for an add to the allow list only (a remove or another list gives 400). After the write the node tells the live
 * session to try again, and the answer is the updated Layer plus { nudge: result }. The answer is the updated Layer. A
 * failed edit is { error } with the status of its SettingsError. Every edit writes one audit line (caller, instance,
 * scope, action, list, rule, status, nudge). The nudge field is off, sent, or the reason it was not sent. The rule is
 * written with JSON.stringify. The line never holds file content or text of a blocked call.
 */
import { Hono } from "hono";
import type { Context } from "hono";
import type { Instances } from "../../instances";
import { readJson } from "../../shared/requests";
import { ClaudeSettings } from "../ClaudeSettings";
import type { nudge as realNudge } from "../nudge";
import { NODE_SCOPES } from "../requests";
import { RuleEditor } from "../RuleEditor";
import type { RuleEditRequest } from "../RuleEditor";
import type { SessionCatalog } from "../SessionCatalog";
import type { LayerScope } from "../SettingsFile";
import { sessionLookup } from "./session";

export interface PermissionsApiDeps {
  instances: Instances;
  sessions: SessionCatalog;
  /** Where the audit lines go (tests replace it). Defaults to console.log. */
  log?: (line: string) => void;
  /** Tests: replace the root check of the writer. */
  isRoot?: () => boolean;
  /** Tests: replace the nudge (the send to the live session). */
  nudge?: typeof realNudge;
}

/** What differs between the four edit routes: the action, the scopes, and where the file of a scope is. */
interface EditRoute {
  action: "add" | "remove";
  scopes: readonly LayerScope[];
  allowNudge: boolean;
  settingsFile: RuleEditRequest["settingsFile"];
}

const printLine = (line: string): void => {
  console.log(line);
};

export function permissionsApi(deps: PermissionsApiDeps): Hono {
  const { home, sessionOf } = sessionLookup(deps.instances, deps.sessions);
  const editor = new RuleEditor({ log: deps.log ?? printLine, nudge: deps.nudge });
  const rootOpt = deps.isRoot ? { isRoot: deps.isRoot } : {};
  const hono = new Hono();

  /** Reads the body, hands the edit to the editor and gives its status and answer. */
  async function edit(context: Context, route: EditRoute) {
    const body = await readJson(context);

    const result = await editor.run({
      ...route,
      body,
      caller: String(context.get("caller" as never) ?? "unknown"),
      instance: context.req.param("id") ?? "",
      nudgeTarget: async () => {
        const target = await home(context);
        const session = await sessionOf(context);
        return { home: target.home, identity: target.identity, sessionId: session.id };
      },
    });
    return context.json(result.body, result.status as 400);
  }

  const userFile = async (context: Context) => {
    const target = await home(context);
    return ClaudeSettings.forHome({ home: target.home, ownerUid: target.identity?.uid, ...rootOpt }).file("user");
  };

  const sessionFile = async (context: Context, scope: LayerScope) => {
    const target = await home(context);
    const session = await sessionOf(context);
    return (await session.settings({ ownerUid: target.identity?.uid, ...rootOpt })).file(scope);
  };

  const userRoute = (context: Context, action: "add" | "remove"): EditRoute => ({
    action,
    scopes: ["user"],
    allowNudge: false,
    settingsFile: () => userFile(context),
  });

  const sessionRoute = (context: Context, action: "add" | "remove"): EditRoute => ({
    action,
    scopes: NODE_SCOPES,
    allowNudge: true,
    settingsFile: (scope) => sessionFile(context, scope),
  });

  hono.post("/permissions/rules", (context) => edit(context, userRoute(context, "add")));
  hono.delete("/permissions/rules", (context) => edit(context, userRoute(context, "remove")));
  hono.post("/sessions/:sid/permissions/rules", (context) => edit(context, sessionRoute(context, "add")));
  hono.delete("/sessions/:sid/permissions/rules", (context) => edit(context, sessionRoute(context, "remove")));

  hono.get("/permissions", async (context) => {
    const target = await home(context);
    return context.json(
      await ClaudeSettings.forHome({ home: target.home, ownerUid: target.identity?.uid, ...rootOpt }).layers(),
    );
  });

  hono.get("/sessions/:sid/permissions", async (context) => {
    const target = await home(context);
    const session = await sessionOf(context);
    return context.json(await session.permissions({ ownerUid: target.identity?.uid, ...rootOpt }));
  });

  hono.get("/sessions/:sid/blocked", async (context) => context.json(await (await sessionOf(context)).blocked()));

  return hono;
}
