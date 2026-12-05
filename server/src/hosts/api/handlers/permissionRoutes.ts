import { parseRuleEdit } from "../../../sessions";
import { readJson } from "../../../shared/requests";
import { runAudited } from "../../auditedcall";
import { forwardedJson } from "./remote";
import type { RemoteContext, RemoteRoute } from "./remote";

type Scope = "user" | "project" | "local";

const USER_ONLY: readonly Scope[] = ["user"];
const SESSION_SCOPES: readonly Scope[] = ["user", "project", "local"];

const timeout = (context: RemoteContext) => ({ timeoutMs: context.var.forwardKit.requestTimeoutMs });

const sessionPath = (context: RemoteContext) => {
  const { sessionsBase, sessionId } = context.var.forwardKit;

  return `${sessionsBase(context)}/${sessionId(context)}`;
};

const userRules = (context: RemoteContext) =>
  `/api/instances/${context.var.forwardKit.instanceId(context)}/permissions/rules`;

const sessionRules = (context: RemoteContext) => `${sessionPath(context)}/permissions/rules`;

interface RuleRoute {
  method: "POST" | "DELETE";
  scopes: readonly Scope[];
  path: (context: RemoteContext) => string;
  allowNudge: boolean;
}

// Rule edits. The hub checks the body, forwards it as it is, and writes its own audit line (no file content, no text of a blocked call).
const ruleEdit = ({ method, scopes, path, allowNudge }: RuleRoute): RemoteRoute =>
  forwardedJson(async (context, hostClient) => {
    const edit = parseRuleEdit(await readJson(context), scopes, { allowNudge, remove: method === "DELETE" });
    const { forwardKit: kit, remoteAudit: audit } = context.var;
    const target = { user: kit.userOf(context), host: kit.clientOf(context).id, instance: kit.instanceId(context) };
    const json = {
      scope: edit.scope,
      list: edit.list,
      rule: edit.rule,
      expectedHash: edit.expectedHash,
      ...(edit.nudge ? { nudge: true } : {}),
    };
    const call = () => hostClient.call(method, path(context), { json, ...timeout(context) });

    return runAudited(call, audit.ruleEdit(target, method, edit));
  });

export const remoteUserRule = (method: "POST" | "DELETE"): RemoteRoute =>
  ruleEdit({ method, scopes: USER_ONLY, path: userRules, allowNudge: false });

export const remoteSessionRule = (method: "POST" | "DELETE"): RemoteRoute =>
  ruleEdit({ method, scopes: SESSION_SCOPES, path: sessionRules, allowNudge: true });

export const remoteUserPermissions = forwardedJson((context, hostClient) =>
  hostClient.call("GET", `/api/instances/${context.var.forwardKit.instanceId(context)}/permissions`, timeout(context)),
);

export const remoteSessionPermissions = forwardedJson((context, hostClient) =>
  hostClient.call("GET", `${sessionPath(context)}/permissions`, timeout(context)),
);
