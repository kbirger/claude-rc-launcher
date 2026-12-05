import type { Context, ErrorHandler, Handler, MiddlewareHandler } from "hono";
import type { User } from "../../../auth";
import { logToken } from "../../../roles";
import { HttpError } from "../../../shared/HttpError";
import { readObject } from "../../../shared/requests";
import { GrantError } from "../../hub/GrantStore";
import type { Grant, GrantStore, Maintenance } from "../../hub/GrantStore";
import { NodeError } from "../../hub/NodeError";
import { KeyError } from "../../hub/SshKeyStore";
import type { SshKeyStore } from "../../hub/SshKeyStore";
import type { SshService } from "../../hub/SshService";
import type { ApproveResult, SshTargetService } from "../../hub/SshTargetService";
import { newRecovery } from "../../hub/wrap";
import { HOST_KEY_RE, installNotes, TargetError } from "../../TargetStore";
import type { Target, TargetStore } from "../../TargetStore";
import {
  parseMethod,
  parseMinutes,
  parseNewTarget,
  parseTargetChange,
  recoveryCode,
  slotOf,
  text,
} from "../hubrequests";
import type { UnlockParser } from "../UnlockParser";

/** What the router puts on the context for these handlers. */
export interface SshHubVariables {
  sshService: SshService;
  sshKeys: SshKeyStore;
  sshTargets: TargetStore;
  sshGrants: GrantStore;
  /** The rules and the locks of targets. */
  sshDomain: SshTargetService;
  sshUnlock: UnlockParser;
  /** The ids of all hosts, for the node list of `GET /status`. */
  sshHostIds: () => string[];
  /** The name of the user of the request. */
  sshUser: (context: Context) => string;
  /** Where the audit lines go. */
  sshAudit: (line: string) => void;
  /** A setup that runs now. One for each router. */
  sshSettingUp: { busy: boolean };
}

type Route = Handler<{ Variables: SshHubVariables }>;

type Guard = MiddlewareHandler<{ Variables: SshHubVariables }>;

/** The target of the `:id` of the route, or 404. */
const needTarget = (context: Context<{ Variables: SshHubVariables }>): Target =>
  context.var.sshDomain.need(context.req.param("id") ?? "");

/** The work of a maintenance grant: the action, the lists as plain strings and the result. No key, no secret. */
function maintenanceProjection(work: Maintenance) {
  return {
    action: work.action,
    fromNodes: [...work.fromNodes],
    ...(work.toNodes ? { toNodes: [...work.toNodes] } : {}),
    fromSources: [...work.fromSources],
    ...(work.toSources ? { toSources: [...work.toSources] } : {}),
    ...maintenanceProgress(work),
  };
}

/** How the run of a maintenance grant went, as far as it is known. */
function maintenanceProgress(work: Maintenance) {
  return {
    ...(work.result !== undefined ? { result: work.result } : {}),
    ...(work.detail !== undefined ? { detail: work.detail } : {}),
    ...(work.changed !== undefined ? { changed: work.changed } : {}),
    ...(work.started !== undefined ? { started: work.started } : {}),
  };
}

/** The grant without anything that the page does not need. */
function projection(grant: Grant) {
  return {
    id: grant.id,
    nodeId: grant.nodeId,
    instanceId: grant.instanceId,
    targetId: grant.targetId,
    minutes: grant.minutes,
    ...(grant.reason !== undefined ? { reason: grant.reason } : {}),
    test: grant.test,
    state: grant.state,
    requestedAt: grant.requestedAt,
    ...lifeProjection(grant),
    ...(grant.maintenance ? { maintenance: maintenanceProjection(grant.maintenance) } : {}),
  };
}

/** The approval and the end of a grant, as far as they happened. */
function lifeProjection(grant: Grant) {
  return {
    ...(grant.approvedAt !== undefined ? { approvedAt: grant.approvedAt } : {}),
    ...(grant.endsAt !== undefined ? { endsAt: grant.endsAt } : {}),
    ...(grant.approvedBy !== undefined ? { approvedBy: grant.approvedBy } : {}),
    ...(grant.endReason !== undefined ? { endReason: grant.endReason } : {}),
  };
}

/** The answer of an approve. */
function approveAnswer(result: ApproveResult) {
  if (result.kind === "sources")
    return { ...projection(result.grant), target: result.target, pushed: result.pushed, lineUpdated: true };
  if (result.kind === "uninstall") return { ...projection(result.grant), retired: result.retired };
  return projection(result.grant);
}

/** The status of the answer to a key error. */
function keyErrorStatus(error: KeyError): 400 | 403 | 409 {
  if (error.code === "wrong-unlock" || error.code === "wrong-recovery-code") return 403;
  return error.code === "bad-recovery-key" ? 400 : 409;
}

/** True for an error that carries its own status. */
function hasStatus(error: Error): error is HttpError | GrantError | TargetError {
  return error instanceof HttpError || error instanceof GrantError || error instanceof TargetError;
}

function keyErrorAnswer(error: KeyError): { status: number; body: string } {
  const body = error.code === "wrong-recovery-code" ? "wrong recovery code" : error.message;

  return { status: keyErrorStatus(error), body };
}

/** The status and the text of the answer to an error of a route. An error that is not one of ours is logged and hidden. */
function errorAnswer(error: Error): { status: number; body: string } {
  if (hasStatus(error)) return { status: error.status, body: error.message };
  if (error instanceof KeyError) return keyErrorAnswer(error);
  if (error instanceof NodeError) return { status: 502, body: error.message };
  console.error(error);

  return { status: 500, body: "internal error" };
}

/** The methods that change nothing, so they write no audit line. */
const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** Writes one audit line for each write: the user, the role, the method, the path and the status. */
export const auditSshWrites: Guard = async (context, next) => {
  await next();
  if (READ_METHODS.has(context.req.method)) return;
  const user = context.get("user" as never) as User | undefined;
  context.var.sshAudit(
    `audit user=${logToken(context.var.sshUser(context))} role=${user?.role ?? "read"} ssh ${context.req.method} ${new URL(context.req.url).pathname} ${context.res.status}`,
  );
};

export const wipeUnlock: Guard = (context, next) => context.var.sshUnlock.wipe(context, next);

export const needSetUp: Guard = async (context, next) => {
  if (!context.var.sshKeys.isSetUp()) throw new HttpError(409, "SSH access is not set up");
  await next();
};

export const answerSshError: ErrorHandler = (error, context) => {
  const { status, body } = errorAnswer(error);

  return context.json({ error: body }, status as 400);
};

export const sshStatus: Route = (context) => context.json(context.var.sshDomain.status());

export const setUpSsh: Route = async (context) => {
  const body = await readObject(context);
  const method = parseMethod(body);
  const settingUp = context.var.sshSettingUp;
  if (context.var.sshKeys.isSetUp() || settingUp.busy) throw new HttpError(409, "SSH access is set up already");
  settingUp.busy = true;

  try {
    const recovery = newRecovery();
    await context.var.sshKeys.setup({ ...method, recoveryPublicKey: recovery.publicKey });
    context.header("cache-control", "no-store");
    return context.json({ recoveryCode: recovery.code });
  } finally {
    settingUp.busy = false;
  }
};

export const beginRecovery: Route = async (context) => {
  const body = await readObject(context);
  const code = recoveryCode(body);
  const method = parseMethod(body);
  return context.json(await context.var.sshDomain.beginRecovery({ code, ...method }, context.var.sshUser(context)));
};

export const setNodeAccess: Route = async (context) => {
  const host = context.req.param("host") ?? "";
  const body = await readObject(context);
  if (typeof body.enabled !== "boolean") throw new HttpError(400, "enabled must be true or false");
  if (typeof body.sourceAddress !== "string") throw new HttpError(400, "sourceAddress is required");
  const result = await context.var.sshDomain.setNodeAccess(host, {
    enabled: body.enabled,
    sourceAddress: body.sourceAddress,
  });
  return context.json({
    host,
    enabled: body.enabled,
    sourceAddress: body.sourceAddress,
    pushed: result.pushed,
    ...(result.staleProvisioners ? { staleProvisioners: result.staleProvisioners } : {}),
  });
};

export const listTargets: Route = (context) => context.json(context.var.sshTargets.list());

export const addTarget: Route = async (context) => {
  const target = await context.var.sshDomain.addTarget(parseNewTarget(await readObject(context)));
  return context.json(target, 201);
};

export const showTarget: Route = (context) => {
  const target = needTarget(context);
  return context.json({ ...target, notes: installNotes(target.systemType) });
};

// A change of the nodes of one target runs one at a time. A retire of the same target waits out with 409.
// The body holds `state`, `nodes` or both, and `confirm`: read `SshTargetService.changeTarget`. A target with a
// provisioner answers `202 { maintenance }` for a new list. A managed target whose machine does not take the new
// line answers 502, and the list is as it was. An external target gets the new line in the answer (`installLine`),
// and `GET /targets/:id/provision` gives it later.
export const changeTarget: Route = async (context) => {
  const { id } = needTarget(context);
  const change = parseTargetChange(await readObject(context), context.var.sshHostIds);
  const result = await context.var.sshDomain.changeTarget(id, { ...change, by: context.var.sshUser(context) });
  if (result.kind === "maintenance") return context.json({ maintenance: projection(result.grant) }, 202);
  return context.json({
    ...result.target,
    ...(result.pushed !== undefined ? { pushed: result.pushed } : {}),
    ...(result.installLine !== undefined ? { installLine: result.installLine } : {}),
    ...(result.lineUpdated ? { lineUpdated: result.lineUpdated } : {}),
  });
};

// A retire deletes the target: read `SshTargetService.retire`. A second retire of the same id gets 409 while the
// first runs. An external target with a provisioner answers `202 { maintenance }` for the action `uninstall`, and the
// approve of that grant removes both key lines from the machine and then retires. A deny or an expiry of the grant
// leaves the target `disabled` with both keys. `?cleanup=none` skips the run and retires at once (`line: "manual"`).
export const retireTarget: Route = async (context) => {
  const cleanup = context.req.query("cleanup");
  if (cleanup !== undefined && cleanup !== "none") throw new HttpError(400, "cleanup must be none");
  const result = await context.var.sshDomain.retire(context.req.param("id") ?? "", {
    manual: cleanup === "none",
    by: context.var.sshUser(context),
  });
  if (result.kind === "maintenance") return context.json({ maintenance: projection(result.grant) }, 202);
  return context.json(result.report);
};

export const targetSalt: Route = async (context) => {
  const target = needTarget(context);
  const slot = slotOf(context.req.query("key"));
  return context.json(await context.var.sshDomain.salt(target, slot));
};

export const rewrapKey: Route = async (context) => {
  const target = needTarget(context);
  const body = await readObject(context);
  const code = recoveryCode(body);
  const secret = context.var.sshUnlock.parse(context, body.unlock);
  const slot = slotOf(body.key);
  await context.var.sshDomain.rewrap(target, { code, unlock: secret }, slot, context.var.sshUser(context));
  return context.body(null, 204);
};

export const createKey: Route = async (context) => {
  const target = needTarget(context);
  const body = await readObject(context);
  return context.json(
    await context.var.sshDomain.createKey(target.id, context.var.sshUnlock.parse(context, body.unlock)),
  );
};

// The provisioner key: a second key that the hub holds for an external target. It is made like the main key, with
// its own salt. A managed target and a windows target have none (a managed node maintains its own key file, and the
// script is a POSIX sh script). A second POST gives 409. To repair or replace the key: DELETE the key here, POST a new
// one, and install it on the target with the owner's own `--identity` key (the bootstrap path). The DELETE does not
// touch the main key, and the owner is not locked out, because the script on the target still takes the old line
// until the owner replaces it by hand. Both routes hold the lock of the target, so a retire or a PATCH waits (409).
export const createProvisionerKey: Route = async (context) => {
  const target = needTarget(context);
  const body = await readObject(context);
  return context.json(
    await context.var.sshDomain.createProvisionerKey(target, context.var.sshUnlock.parse(context, body.unlock)),
  );
};

export const removeProvisionerKey: Route = async (context) => {
  const target = needTarget(context);
  await context.var.sshDomain.removeProvisionerKey(target, context.var.sshUser(context));
  return context.body(null, 204);
};

// The install of a provisioner, after the key: the owner runs this script on the target with the own key of the owner
// (`--identity`), next to the install of the main line. It writes the script and its state file and adds the
// provisioner line, which allows the source of `local` only. Then `provisioner-installed` stores the path that the
// script printed, and `reinstall` ends the add with one maintenance `install` (one more unlock).
export const provisionerScript: Route = (context) =>
  context.json(context.var.sshDomain.provisionerInstallScript(needTarget(context)));

// The fingerprint comes from the stored key and the source from the access of `local` now, never from the body.
export const provisionerInstalled: Route = async (context) => {
  const target = needTarget(context);
  const body = await readObject(context);
  return context.json(
    await context.var.sshDomain.recordProvisionerInstall(target, body.script, context.var.sshUser(context)),
  );
};

// Puts the main line back on the target with the stored list (`sources`, `on`, `status`): the end of an add, and a
// repair. It answers `202 { maintenance }`, and the approve runs it.
export const reinstallTarget: Route = (context) => {
  const grant = context.var.sshDomain.reinstall(needTarget(context), context.var.sshUser(context));
  return context.json({ maintenance: projection(grant) }, 202);
};

export const scanTarget: Route = async (context) => {
  const target = needTarget(context);
  const body = await readObject(context);
  return context.json({ keys: await context.var.sshService.scanHostKey(target.id, text(body, "node")) });
};

export const pinHostKey: Route = async (context) => {
  const target = needTarget(context);
  const body = await readObject(context);
  const hostKey = text(body, "hostKey");
  if (!HOST_KEY_RE.test(hostKey)) throw new HttpError(400, "hostKey must be `<type> <base64>`");
  await context.var.sshTargets.setHostKey(target.id, hostKey);
  return context.json(context.var.sshTargets.get(target.id));
};

export const pinManagedKey: Route = async (context) => {
  const target = needTarget(context);
  return context.json({ keys: await context.var.sshService.pinManaged(target.id) });
};

export const provisionTarget: Route = (context) => context.json(context.var.sshDomain.provision(needTarget(context)));

export const authorizeTarget: Route = async (context) => {
  const target = needTarget(context);
  const { sshdCheck } = await context.var.sshService.authorizeManaged(target.id);
  return context.json({ ok: true, ...(sshdCheck !== undefined ? { sshdCheck } : {}) });
};

export const testTarget: Route = async (context) => {
  const target = needTarget(context);
  const body = await readObject(context);
  const node = text(body, "node");
  const secret = context.var.sshUnlock.parse(context, body.unlock);
  return context.json(await context.var.sshService.test(target.id, node, context.var.sshUser(context), secret));
};

export const listGrants: Route = (context) => context.json(context.var.sshGrants.list().map(projection));

// For a maintenance grant, the approve runs the action and commits the change: read the comment at the top.
export const approveGrant: Route = async (context) => {
  const body = await readObject(context);
  const secret = context.var.sshUnlock.parse(context, body.unlock);
  const minutes = parseMinutes(body);
  const result = await context.var.sshDomain.approve(
    context.req.param("id") ?? "",
    secret,
    minutes,
    context.var.sshUser(context),
  );
  return context.json(approveAnswer(result));
};

export const denyGrant: Route = (context) =>
  context.json(projection(context.var.sshGrants.deny(context.req.param("id") ?? "", context.var.sshUser(context))));

export const revokeGrant: Route = async (context) =>
  context.json(
    projection(await context.var.sshService.revoke(context.req.param("id") ?? "", context.var.sshUser(context))),
  );
