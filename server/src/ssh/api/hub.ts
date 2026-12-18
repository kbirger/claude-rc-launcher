import { Hono } from "hono";
import {
  addTarget,
  approveGrant,
  authorizeTarget,
  changeTarget,
  createKey,
  createProvisionerKey,
  denyGrant,
  listGrants,
  listTargets,
  pinHostKey,
  pinManagedKey,
  provisionTarget,
  provisionerInstalled,
  provisionerScript,
  reinstallTarget,
  removeProvisionerKey,
  retireTarget,
  revokeGrant,
  rewrapKey,
  scanTarget,
  setNodeAccess,
  showTarget,
  sshStatus,
  targetSalt,
  testTarget,
  answerSshError,
  auditSshWrites,
  needSetUp,
  wipeUnlock,
} from "./handlers/hub";
import type { SshHubVariables } from "./handlers/hub";
import {
  addSlot,
  beginRecovery,
  beginSlot,
  confirmPhone,
  migrateVault,
  pendPhone,
  removeSlot,
  rotateVault,
  setUpSsh,
  unlockInfo,
} from "./handlers/unlock";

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

export interface SshApiDeps {
  service: SshHubVariables["sshService"];
  keys: SshHubVariables["sshKeys"];
  unlockSlots: SshHubVariables["sshUnlockSlots"];
  targets: SshHubVariables["sshTargets"];
  grants: SshHubVariables["sshGrants"];
  domain: SshHubVariables["sshDomain"];
  unlock: SshHubVariables["sshUnlock"];
  hostIds: SshHubVariables["sshHostIds"];
  user: SshHubVariables["sshUser"];
  audit: SshHubVariables["sshAudit"];
}

/** The routes of the setup, the recovery and the unlock slots. */
function unlockRoutes(hono: Hono<{ Variables: SshHubVariables }>): void {
  hono.post("/setup", setUpSsh);
  hono.post("/recovery/begin", beginRecovery);
  hono.get("/unlock", unlockInfo);
  hono.post("/unlock/slots/begin", beginSlot);
  hono.post("/unlock/slots", addSlot);
  hono.post("/unlock/slots/pending", pendPhone);
  hono.post("/unlock/slots/:id/confirm", confirmPhone);
  hono.delete("/unlock/slots/:id", removeSlot);
  hono.post("/unlock/rotate", rotateVault);
  hono.post("/unlock/migrate", migrateVault);
}

/** The paths that answer 409 until `POST /setup` has run. */
const NEEDS_SETUP = [
  "/recovery/*",
  "/unlock",
  "/unlock/slots/pending",
  "/unlock/slots/:id/confirm",
  "/unlock/rotate",
  "/unlock/migrate",
  "/nodes/*",
  "/targets",
  "/targets/*",
  "/grants",
  "/grants/*",
];

export function sshApi(deps: SshApiDeps): Hono<{ Variables: SshHubVariables }> {
  const hono = new Hono<{ Variables: SshHubVariables }>();
  const settingUp = { busy: false };

  hono.onError(answerSshError);
  hono.use("*", async (context, next) => {
    context.set("sshService", deps.service);
    context.set("sshKeys", deps.keys);
    context.set("sshUnlockSlots", deps.unlockSlots);
    context.set("sshTargets", deps.targets);
    context.set("sshGrants", deps.grants);
    context.set("sshDomain", deps.domain);
    context.set("sshUnlock", deps.unlock);
    context.set("sshHostIds", deps.hostIds);
    context.set("sshUser", deps.user);
    context.set("sshAudit", deps.audit);
    context.set("sshSettingUp", settingUp);
    await next();
  });
  hono.use("*", auditSshWrites);
  hono.use("*", wipeUnlock);
  for (const path of NEEDS_SETUP) hono.use(path, needSetUp);
  hono.get("/status", sshStatus);
  unlockRoutes(hono);
  hono.put("/nodes/:host", setNodeAccess);
  hono.get("/targets", listTargets);
  hono.post("/targets", addTarget);
  hono.get("/targets/:id", showTarget);
  hono.patch("/targets/:id", changeTarget);
  hono.delete("/targets/:id", retireTarget);
  hono.get("/targets/:id/salt", targetSalt);
  hono.post("/targets/:id/rewrap", rewrapKey);
  hono.post("/targets/:id/key", createKey);
  hono.post("/targets/:id/provisioner-key", createProvisionerKey);
  hono.delete("/targets/:id/provisioner-key", removeProvisionerKey);
  hono.get("/targets/:id/provisioner-install", provisionerScript);
  hono.post("/targets/:id/provisioner-installed", provisionerInstalled);
  hono.post("/targets/:id/reinstall", reinstallTarget);
  hono.post("/targets/:id/scan", scanTarget);
  hono.post("/targets/:id/pin", pinHostKey);
  hono.post("/targets/:id/pin-managed", pinManagedKey);
  hono.get("/targets/:id/provision", provisionTarget);
  hono.post("/targets/:id/authorize", authorizeTarget);
  hono.post("/targets/:id/test", testTarget);
  hono.get("/grants", listGrants);
  hono.post("/grants/:id/approve", approveGrant);
  hono.post("/grants/:id/deny", denyGrant);
  hono.post("/grants/:id/revoke", revokeGrant);

  return hono;
}
