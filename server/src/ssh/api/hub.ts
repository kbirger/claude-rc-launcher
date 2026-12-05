import { Hono } from "hono";
import type { Context, MiddlewareHandler } from "hono";
import type { User } from "../../auth";
import { logToken } from "../../roles";
import { HttpError } from "../../shared/HttpError";
import { readObject } from "../../shared/requests";
import { GrantError } from "../hub/GrantStore";
import type { Grant, GrantStore, Maintenance } from "../hub/GrantStore";
import { NodeError } from "../hub/NodeError";
import { KeyError } from "../hub/SshKeyStore";
import type { SshKeyStore } from "../hub/SshKeyStore";
import type { SshService } from "../hub/SshService";
import { SshTargetService } from "../hub/SshTargetService";
import type { ApproveResult } from "../hub/SshTargetService";
import { TargetLocks } from "../hub/TargetLocks";
import { newRecovery } from "../hub/wrap";
import { HOST_KEY_RE, installNotes, TargetError } from "../TargetStore";
import type { Target, TargetStore } from "../TargetStore";
import {
  parseMethod,
  parseMinutes,
  parseNewTarget,
  parseTargetChange,
  recoveryCode,
  slotOf,
  text,
} from "./hubrequests";
import { UnlockParser } from "./UnlockParser";

// The routes of SSH delegation on the hub, mounted at `/ssh` of the browser API and of the CLI API. They set up the
// unlock method, manage targets and the access of nodes, install and pin keys, and approve, deny and revoke grants.
// Until `POST /setup` has run, every route but `GET /status` and `POST /setup` answers 409. An unlock in a body is
// `{ method, secret }` with the secret in base64url. No route returns a secret, a private key or an unlock. The
// recovery code is returned once, by `POST /setup`. Every write writes one audit line with the user and the role.
// The minimum role of each route is in `roles.ts`.
//
// An external target with a provisioner (a provisioner key and an installed script) changes through a maintenance grant:
// a PATCH with `nodes`, a DELETE and `POST /targets/:id/reinstall` answer `202 { maintenance: <grant> }` and change
// nothing yet. The owner approves that grant with `POST /grants/:id/approve` and a new unlock of the provisioner key.
// Only then does the hub run the script on the target, and only after a good run does it store the change (the new
// node list, or the delete of the target). The answer of that approve is the grant, with the extra fields below:
// - `sources`: 200 `{ ...grant, target, pushed, lineUpdated: true }`, or 502 when the run failed (the list stays).
// - `uninstall`: 200 `{ ...grant, retired: <the retire answer> }`. A failed run still retires, with `line: "failed"`.
// - `install`: 200 with the grant, or 502 when the run failed.
// A deny or an expiry of the grant changes nothing. A pending grant lives in memory only: after a restart of the hub it
// is gone, the node list is as it was, and a retire leaves the target `disabled` with both keys. The owner then sends
// the DELETE again, or `DELETE /targets/:id?cleanup=none` (the retire without the run, `line: "manual"`).

export interface SshApiOptions {
  service: SshService;
  keys: SshKeyStore;
  targets: TargetStore;
  grants: GrantStore;
  /** The host name of the URL of a remote node, or `undefined` for `local` and for an id that is not a host. */
  hostAddress: (hostId: string) => string | undefined;
  /** The ids of all hosts, for the node list of `GET /status`. */
  hostIds: () => string[];
  /** The name of the user of the request. */
  user: (context: Context) => string;
  /** Where the audit lines go. Default: the console. */
  audit?: (line: string) => void;
}

/** What each group of routes needs: the options, the rules of targets and the reader of unlocks. */
interface RouteKit {
  options: SshApiOptions;
  domain: SshTargetService;
  unlock: UnlockParser;
  /** The target of the `:id` of the route, or 404. */
  needTarget: (context: Context) => Target;
}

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
function auditWrites(options: SshApiOptions, audit: (line: string) => void): MiddlewareHandler {
  return async (context, next) => {
    await next();
    if (READ_METHODS.has(context.req.method)) return;
    const user = context.get("user" as never) as User | undefined;
    audit(
      `audit user=${logToken(options.user(context))} role=${user?.role ?? "read"} ssh ${context.req.method} ${new URL(context.req.url).pathname} ${context.res.status}`,
    );
  };
}

const needSetUp =
  (keys: SshKeyStore): MiddlewareHandler =>
  async (_context, next) => {
    if (!keys.isSetUp()) throw new HttpError(409, "SSH access is not set up");
    await next();
  };

/**
 * The routes parse and check a request, call one method of `SshTargetService` (or of `SshService` and the stores for
 * a plain read or write) and map its result. The rules and the locks of targets live in `SshTargetService` and
 * `TargetLocks`.
 */
export function sshApi(options: SshApiOptions): Hono {
  const { service, keys, targets, grants } = options;
  const audit =
    options.audit ??
    ((line: string) => {
      console.log(line);
    });
  const domain = new SshTargetService({
    service,
    keys,
    targets,
    grants,
    locks: new TargetLocks(service),
    hostAddress: options.hostAddress,
    hostIds: options.hostIds,
    audit,
  });
  const unlock = new UnlockParser(keys);
  const kit: RouteKit = {
    options,
    domain,
    unlock,
    needTarget: (context) => domain.need(context.req.param("id") ?? ""),
  };
  const hono = new Hono();

  hono.onError((error, context) => {
    const { status, body } = errorAnswer(error);
    return context.json({ error: body }, status as 400);
  });
  hono.use("*", auditWrites(options, audit));
  hono.use("*", unlock.wipe);
  for (const path of ["/recovery/*", "/nodes/*", "/targets", "/targets/*", "/grants", "/grants/*"])
    hono.use(path, needSetUp(keys));

  mountSetupRoutes(hono, kit);
  mountTargetRoutes(hono, kit);
  mountKeyRoutes(hono, kit);
  mountMachineRoutes(hono, kit);
  mountGrantRoutes(hono, kit);
  return hono;
}

/** The status, the setup of the unlock method, the recovery and the access of nodes. */
function mountSetupRoutes(hono: Hono, { options, domain }: RouteKit): void {
  const { keys } = options;
  let settingUp = false;

  hono.get("/status", (context) => context.json(domain.status()));

  hono.post("/setup", async (context) => {
    const body = await readObject(context);
    const method = parseMethod(body);
    if (keys.isSetUp() || settingUp) throw new HttpError(409, "SSH access is set up already");
    settingUp = true;

    try {
      const recovery = newRecovery();
      await keys.setup({ ...method, recoveryPublicKey: recovery.publicKey });
      context.header("cache-control", "no-store");
      return context.json({ recoveryCode: recovery.code });
    } finally {
      settingUp = false;
    }
  });

  hono.post("/recovery/begin", async (context) => {
    const body = await readObject(context);
    const code = recoveryCode(body);
    const method = parseMethod(body);
    return context.json(await domain.beginRecovery({ code, ...method }, options.user(context)));
  });

  hono.put("/nodes/:host", async (context) => {
    const host = context.req.param("host");
    const body = await readObject(context);
    if (typeof body.enabled !== "boolean") throw new HttpError(400, "enabled must be true or false");
    if (typeof body.sourceAddress !== "string") throw new HttpError(400, "sourceAddress is required");
    const result = await domain.setNodeAccess(host, { enabled: body.enabled, sourceAddress: body.sourceAddress });
    return context.json({
      host,
      enabled: body.enabled,
      sourceAddress: body.sourceAddress,
      pushed: result.pushed,
      ...(result.staleProvisioners ? { staleProvisioners: result.staleProvisioners } : {}),
    });
  });
}

/** The list, the add, the change and the retire of targets. */
function mountTargetRoutes(hono: Hono, { options, domain, needTarget }: RouteKit): void {
  hono.get("/targets", (context) => context.json(options.targets.list()));

  hono.post("/targets", async (context) => {
    const target = await domain.addTarget(parseNewTarget(await readObject(context)));
    return context.json(target, 201);
  });

  hono.get("/targets/:id", (context) => {
    const target = needTarget(context);
    return context.json({ ...target, notes: installNotes(target.systemType) });
  });

  // A change of the nodes of one target runs one at a time. A retire of the same target waits out with 409.
  // The body holds `state`, `nodes` or both, and `confirm`: read `SshTargetService.changeTarget`. A target with a
  // provisioner answers `202 { maintenance }` for a new list. A managed target whose machine does not take the new
  // line answers 502, and the list is as it was. An external target gets the new line in the answer (`installLine`),
  // and `GET /targets/:id/provision` gives it later.
  hono.patch("/targets/:id", async (context) => {
    needTarget(context);
    const change = parseTargetChange(await readObject(context), options.hostIds);
    const result = await domain.changeTarget(context.req.param("id"), { ...change, by: options.user(context) });
    if (result.kind === "maintenance") return context.json({ maintenance: projection(result.grant) }, 202);
    return context.json({
      ...result.target,
      ...(result.pushed !== undefined ? { pushed: result.pushed } : {}),
      ...(result.installLine !== undefined ? { installLine: result.installLine } : {}),
      ...(result.lineUpdated ? { lineUpdated: result.lineUpdated } : {}),
    });
  });

  // A retire deletes the target: read `SshTargetService.retire`. A second retire of the same id gets 409 while the
  // first runs. An external target with a provisioner answers `202 { maintenance }` for the action `uninstall`, and the
  // approve of that grant removes both key lines from the machine and then retires. A deny or an expiry of the grant
  // leaves the target `disabled` with both keys. `?cleanup=none` skips the run and retires at once (`line: "manual"`).
  hono.delete("/targets/:id", async (context) => {
    const cleanup = context.req.query("cleanup");
    if (cleanup !== undefined && cleanup !== "none") throw new HttpError(400, "cleanup must be none");
    const result = await domain.retire(context.req.param("id"), {
      manual: cleanup === "none",
      by: options.user(context),
    });
    if (result.kind === "maintenance") return context.json({ maintenance: projection(result.grant) }, 202);
    return context.json(result.report);
  });
}

/** The salt, the re-wrap, the main key, the provisioner key and its install. */
function mountKeyRoutes(hono: Hono, { options, domain, unlock, needTarget }: RouteKit): void {
  hono.get("/targets/:id/salt", async (context) => {
    const target = needTarget(context);
    const slot = slotOf(context.req.query("key"));
    return context.json(await domain.salt(target, slot));
  });

  hono.post("/targets/:id/rewrap", async (context) => {
    const target = needTarget(context);
    const body = await readObject(context);
    const code = recoveryCode(body);
    const secret = unlock.parse(context, body.unlock);
    const slot = slotOf(body.key);
    await domain.rewrap(target, { code, unlock: secret }, slot, options.user(context));
    return context.body(null, 204);
  });

  hono.post("/targets/:id/key", async (context) => {
    const target = needTarget(context);
    const body = await readObject(context);
    return context.json(await domain.createKey(target.id, unlock.parse(context, body.unlock)));
  });

  // The provisioner key: a second key that the hub holds for an external target. It is made like the main key, with
  // its own salt. A managed target and a windows target have none (a managed node maintains its own key file, and the
  // script is a POSIX sh script). A second POST gives 409. To repair or replace the key: DELETE the key here, POST a new
  // one, and install it on the target with the owner's own `--identity` key (the bootstrap path). The DELETE does not
  // touch the main key, and the owner is not locked out, because the script on the target still takes the old line
  // until the owner replaces it by hand. Both routes hold the lock of the target, so a retire or a PATCH waits (409).
  hono.post("/targets/:id/provisioner-key", async (context) => {
    const target = needTarget(context);
    const body = await readObject(context);
    return context.json(await domain.createProvisionerKey(target, unlock.parse(context, body.unlock)));
  });

  hono.delete("/targets/:id/provisioner-key", async (context) => {
    const target = needTarget(context);
    await domain.removeProvisionerKey(target, options.user(context));
    return context.body(null, 204);
  });

  // The install of a provisioner, after the key: the owner runs this script on the target with the own key of the owner
  // (`--identity`), next to the install of the main line. It writes the script and its state file and adds the
  // provisioner line, which allows the source of `local` only. Then `provisioner-installed` stores the path that the
  // script printed, and `reinstall` ends the add with one maintenance `install` (one more unlock).
  hono.get("/targets/:id/provisioner-install", (context) =>
    context.json(domain.provisionerInstallScript(needTarget(context))),
  );

  // The fingerprint comes from the stored key and the source from the access of `local` now, never from the body.
  hono.post("/targets/:id/provisioner-installed", async (context) => {
    const target = needTarget(context);
    const body = await readObject(context);
    return context.json(await domain.recordProvisionerInstall(target, body.script, options.user(context)));
  });

  // Puts the main line back on the target with the stored list (`sources`, `on`, `status`): the end of an add, and a
  // repair. It answers `202 { maintenance }`, and the approve runs it.
  hono.post("/targets/:id/reinstall", (context) => {
    const grant = domain.reinstall(needTarget(context), options.user(context));
    return context.json({ maintenance: projection(grant) }, 202);
  });
}

/** The routes that reach the machine of a target: the host key scan and pin, the install line, and the test. */
function mountMachineRoutes(hono: Hono, { options, domain, unlock, needTarget }: RouteKit): void {
  const { service, targets } = options;

  hono.post("/targets/:id/scan", async (context) => {
    const target = needTarget(context);
    const body = await readObject(context);
    return context.json({ keys: await service.scanHostKey(target.id, text(body, "node")) });
  });

  hono.post("/targets/:id/pin", async (context) => {
    const target = needTarget(context);
    const body = await readObject(context);
    const hostKey = text(body, "hostKey");
    if (!HOST_KEY_RE.test(hostKey)) throw new HttpError(400, "hostKey must be `<type> <base64>`");
    await targets.setHostKey(target.id, hostKey);
    return context.json(targets.get(target.id));
  });

  hono.post("/targets/:id/pin-managed", async (context) => {
    const target = needTarget(context);
    return context.json({ keys: await service.pinManaged(target.id) });
  });

  hono.get("/targets/:id/provision", (context) => context.json(domain.provision(needTarget(context))));

  hono.post("/targets/:id/authorize", async (context) => {
    const target = needTarget(context);
    const { sshdCheck } = await service.authorizeManaged(target.id);
    return context.json({ ok: true, ...(sshdCheck !== undefined ? { sshdCheck } : {}) });
  });

  hono.post("/targets/:id/test", async (context) => {
    const target = needTarget(context);
    const body = await readObject(context);
    const node = text(body, "node");
    const secret = unlock.parse(context, body.unlock);
    return context.json(await service.test(target.id, node, options.user(context), secret));
  });
}

/** The list, the approve, the deny and the revoke of grants. */
function mountGrantRoutes(hono: Hono, { options, domain, unlock }: RouteKit): void {
  const { service, grants } = options;

  hono.get("/grants", (context) => context.json(grants.list().map(projection)));

  // For a maintenance grant, the approve runs the action and commits the change: read the comment at the top.
  hono.post("/grants/:id/approve", async (context) => {
    const body = await readObject(context);
    const secret = unlock.parse(context, body.unlock);
    const minutes = parseMinutes(body);
    const result = await domain.approve(context.req.param("id"), secret, minutes, options.user(context));
    return context.json(approveAnswer(result));
  });

  hono.post("/grants/:id/deny", (context) =>
    context.json(projection(grants.deny(context.req.param("id"), options.user(context)))),
  );

  hono.post("/grants/:id/revoke", async (context) =>
    context.json(projection(await service.revoke(context.req.param("id"), options.user(context)))),
  );
}
