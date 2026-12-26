import { Hono } from "hono";
import {
  authorizeKey,
  closeGrant,
  deauthorizeLine,
  grantStatus,
  hostKey,
  noSshGrants,
  openGrant,
  probeGrant,
  rejectRequest,
  resetGrants,
  runGrant,
  scanHost,
  setTargets,
  signResult,
} from "./handlers/node";
import type { SshManagedVariables, SshNodeVariables } from "./handlers/node";

// The routes of a node for SSH grants. The node holds no private key. For each grant it runs an agent socket
// (ssh/node/GrantAgent.ts), writes an `ssh` config file and a known_hosts file, and asks the hub to sign when the SSH client
// asks for a signature. A session of an instance on this node reaches the target through that socket. The grant rules
// are in `NodeGrantManager` (ssh/node/NodeGrantManager.ts): the routes parse a request, call it and map a `NodeGrantError`.
// The broker is the other way round: the node CLI asks for access, the node tells the hub with an `ssh.request` event,
// and the hub answers through `POST /grants` (with the request id) or `POST /requests/:id/reject`.
// `POST /grants/:id/run` runs one command of the provisioner script through a maintenance grant of the hub. A hub in
// another account or on another machine cannot use the files of the grant, so the node runs `ssh` for it.
// A node that has no SSH wiring mounts `unsupportedSshApi` instead, and its grant routes answer 501.
// The managed routes (`sshManagedApi`) are a separate router. A managed target is a machine that runs the launcher as a
// node of this hub. The hub reads the sshd host key of the node and asks the node to add a key line to the
// `authorized_keys` list of an account, so the owner needs no SSH key of their own. These routes also work on a
// Windows node. An install into another key file of a Linux target first checks that sshd reads it (ManagedKeyInstaller).

/** The routes of a node that has no SSH grants (a Windows node with SSH turned off): every route answers 501. */
export function unsupportedSshApi(): Hono {
  const app = new Hono();
  app.all("*", noSshGrants);

  return app;
}

export function sshNodeApi(deps: {
  grants: SshNodeVariables["nodeGrants"];
  broker: SshNodeVariables["nodeSignBroker"];
  keyscan: SshNodeVariables["nodeKeyscan"];
}): Hono<{ Variables: SshNodeVariables }> {
  const app = new Hono<{ Variables: SshNodeVariables }>();

  app.use("*", async (context, next) => {
    context.set("nodeGrants", deps.grants);
    context.set("nodeSignBroker", deps.broker);
    context.set("nodeKeyscan", deps.keyscan);
    await next();
  });
  app.get("/status", grantStatus);
  app.post("/grants", openGrant);
  app.post("/requests/:requestId/reject", rejectRequest);
  app.put("/targets", setTargets);
  app.post("/grants/:id/probe", probeGrant);
  app.post("/grants/:id/run", runGrant);
  app.delete("/grants/:id", closeGrant);
  app.post("/sign-result", signResult);
  app.post("/reset", resetGrants);
  app.post("/scan", scanHost);

  return app;
}

/** The managed target routes: `GET /hostkey`, `POST /authorize` and `POST /deauthorize`. They work on every node. */
export function sshManagedApi(deps: {
  installer: SshManagedVariables["managedInstaller"];
}): Hono<{ Variables: SshManagedVariables }> {
  const app = new Hono<{ Variables: SshManagedVariables }>();

  app.use("*", async (context, next) => {
    context.set("managedInstaller", deps.installer);
    await next();
  });
  app.get("/hostkey", hostKey);
  app.post("/authorize", authorizeKey);
  app.post("/deauthorize", deauthorizeLine);

  return app;
}
