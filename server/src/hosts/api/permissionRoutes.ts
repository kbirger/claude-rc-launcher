import type { Context, Hono } from "hono";
import { parseRuleEdit } from "../../sessions";
import { readJson } from "../../shared/requests";
import { runAudited } from "../auditedcall";
import type { HostAuditLog } from "../HostAuditLog";
import type { ForwardKit } from "./forwardkit";

type Scope = "user" | "project" | "local";
const USER_ONLY: readonly Scope[] = ["user"];
const SESSION_SCOPES: readonly Scope[] = ["user", "project", "local"];

/** The permission rules of an instance and of a session: read them, and add or remove a rule. */
export function permissionRoutes(remote: Hono, kit: ForwardKit, audit: HostAuditLog): void {
  const { forwardJson, instanceId, sessionId, sessionsBase, requestTimeoutMs } = kit;
  const sessionPath = (context: Context) => `${sessionsBase(context)}/${sessionId(context)}`;
  const userRules = (context: Context) => `/api/instances/${instanceId(context)}/permissions/rules`;
  const sessionRules = (context: Context) => `${sessionPath(context)}/permissions/rules`;

  // Rule edits. The hub checks the body, forwards it as it is, and writes its own audit line (no file content, no text of a blocked call).
  const ruleEdit = (
    method: "POST" | "DELETE",
    scopes: readonly Scope[],
    path: (context: Context) => string,
    allowNudge = false,
  ) =>
    forwardJson(async (context, hostClient) => {
      const edit = parseRuleEdit(await readJson(context), scopes, { allowNudge, remove: method === "DELETE" });
      const target = { user: kit.userOf(context), host: kit.clientOf(context).id, instance: instanceId(context) };
      const json = {
        scope: edit.scope,
        list: edit.list,
        rule: edit.rule,
        expectedHash: edit.expectedHash,
        ...(edit.nudge ? { nudge: true } : {}),
      };
      const call = () => hostClient.call(method, path(context), { json, timeoutMs: requestTimeoutMs });
      return runAudited(call, audit.ruleEdit(target, method, edit));
    });

  remote.get(
    "/instances/:id/permissions",
    forwardJson((context, hostClient) =>
      hostClient.call("GET", `/api/instances/${instanceId(context)}/permissions`, { timeoutMs: requestTimeoutMs }),
    ),
  );
  remote.get(
    "/instances/:id/sessions/:sid/permissions",
    forwardJson((context, hostClient) =>
      hostClient.call("GET", `${sessionPath(context)}/permissions`, { timeoutMs: requestTimeoutMs }),
    ),
  );
  remote.post("/instances/:id/permissions/rules", ruleEdit("POST", USER_ONLY, userRules));
  remote.delete("/instances/:id/permissions/rules", ruleEdit("DELETE", USER_ONLY, userRules));
  remote.post("/instances/:id/sessions/:sid/permissions/rules", ruleEdit("POST", SESSION_SCOPES, sessionRules, true));
  remote.delete(
    "/instances/:id/sessions/:sid/permissions/rules",
    ruleEdit("DELETE", SESSION_SCOPES, sessionRules, true),
  );
}
