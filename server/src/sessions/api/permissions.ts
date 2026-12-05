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
import {
  blockedCalls,
  editSessionRule,
  editUserRule,
  sessionPermissions,
  userPermissions,
} from "./handlers/permissions";
import type { PermissionsVariables } from "./handlers/permissions";

export interface PermissionsApiDeps {
  instances: PermissionsVariables["permissionBackend"];
  sessions: PermissionsVariables["permissionCatalog"];
  editor: PermissionsVariables["permissionEditor"];
  /** Tests: replace the root check of the writer. */
  isRoot?: () => boolean;
}

export function permissionsApi(deps: PermissionsApiDeps): Hono<{ Variables: PermissionsVariables }> {
  const hono = new Hono<{ Variables: PermissionsVariables }>();

  hono.use("*", async (context, next) => {
    context.set("permissionBackend", deps.instances);
    context.set("permissionCatalog", deps.sessions);
    context.set("permissionEditor", deps.editor);
    context.set("permissionIsRoot", deps.isRoot);
    await next();
  });
  hono.post("/permissions/rules", editUserRule("add"));
  hono.delete("/permissions/rules", editUserRule("remove"));
  hono.post("/sessions/:sid/permissions/rules", editSessionRule("add"));
  hono.delete("/sessions/:sid/permissions/rules", editSessionRule("remove"));
  hono.get("/permissions", userPermissions);
  hono.get("/sessions/:sid/permissions", sessionPermissions);
  hono.get("/sessions/:sid/blocked", blockedCalls);

  return hono;
}
