import { describe, expect, spyOn, test } from "bun:test";
import { MANAGED_KEY_FILE } from "../../../src/ssh/constants";
import { GrantStore } from "../../../src/ssh/hub/GrantStore";
import { NodeError } from "../../../src/ssh/hub/NodeError";
import type { UnlockSecret } from "../../../src/ssh/hub/SshKeyStore";
import type { SshService } from "../../../src/ssh/hub/SshService";
import { SshTargetService } from "../../../src/ssh/hub/SshTargetService";
import { TargetLocks } from "../../../src/ssh/hub/TargetLocks";
import { CONFIRM_NODES_SUFFIX, CONFIRM_NODES_TEXT } from "../../../src/ssh/provisioner";
import { TargetError, TargetStore } from "../../../src/ssh/TargetStore";
import { vaultKeys } from "../vaultkeys";

const passphrase = (text: string): UnlockSecret => ({ method: "passphrase", secret: new TextEncoder().encode(text) });
const GOOD = "correct horse battery";
const OLD_HOST_KEY = "ssh-ed25519 AAAAold";
const NEW_HOST_KEY = "ssh-ed25519 AAAAnew";

interface FakeOptions {
  /** `authorizeManaged` with a new list throws this. */
  authorizeFails?: Error;
  /** A pending maintenance grant blocks the target. */
  busy?: boolean;
  /** The host that runs the maintenance. Default: `local`. */
  maintenanceNode?: string | undefined;
}

async function setup(options: FakeOptions = {}) {
  const { keys } = await vaultKeys(passphrase(GOOD));
  const targets = new TargetStore();
  // The state of the target at the moment that a grant of it ends.
  const endedAt: (string | undefined)[] = [];
  const grants = new GrantStore({
    audit: () => {},
    onEnd: ({ targetId }) => endedAt.push(targets.get(targetId)?.state),
  });
  const authorized: (string[] | undefined)[] = [];
  const requested: unknown[] = [];
  const pushed: string[] = [];
  const service = {
    maintenanceNode: "maintenanceNode" in options ? options.maintenanceNode : "local",
    maintenanceFor: () => (options.busy ? { id: "g" } : undefined),
    pushTargets: (hostId: string) => {
      pushed.push(hostId);
      return Promise.resolve();
    },
    readManagedHostKeys: () =>
      Promise.resolve([
        { line: NEW_HOST_KEY, fingerprint: "SHA256:new" },
        { line: OLD_HOST_KEY, fingerprint: "SHA256:old" },
      ]),
    authorizeManaged: (_id: string, nodes?: string[]) => {
      authorized.push(nodes);
      return nodes && options.authorizeFails ? Promise.reject(options.authorizeFails) : Promise.resolve();
    },
    requestMaintenance: (input: unknown) => {
      requested.push(input);
      return { id: "g1", targetId: "t1", state: "pending" };
    },
  } as unknown as SshService;
  const lines: string[] = [];
  const domain = new SshTargetService({
    service,
    keys,
    targets,
    grants,
    locks: new TargetLocks(service),
    hostAddress: (host) => (host === "node1" ? "node1.example" : undefined),
    hostIds: () => ["local", "node1", "node2"],
    audit: (line) => lines.push(line),
  });
  await targets.setNodeAccess("node1", { enabled: true, sourceAddress: "10.0.0.1" });
  await targets.setNodeAccess("node2", { enabled: true, sourceAddress: "10.0.0.2" });
  return { keys, targets, grants, domain, authorized, requested, lines, pushed, endedAt };
}

async function refusal(work: Promise<unknown>): Promise<Error> {
  try {
    await work;
  } catch (error) {
    if (error instanceof Error) return error;
    throw error;
  }

  throw new Error("the work was not refused");
}

/** The status of a `TargetError`, else `undefined`. */
const statusOf = (error: Error): number | undefined => (error instanceof TargetError ? error.status : undefined);

const external = { account: "u", systemType: "linux" as const, nodes: ["node1"], address: "t.example" };

describe("SshTargetService.addTarget", () => {
  test("a managed target takes the address of its host, and local needs a known source", async () => {
    const { domain } = await setup();
    const managed = await domain.addTarget({ ...external, id: "m1", address: undefined, managedHost: "node1" });
    expect(managed.address).toBe("node1.example");
    expect(managed.port).toBe(22);

    const local = await refusal(domain.addTarget({ ...external, id: "m2", address: undefined, managedHost: "local" }));
    expect(local).toBeInstanceOf(TargetError);
    expect(statusOf(local)).toBe(400);
    expect(local.message).toBe("give the address of this host: the hub cannot tell it");

    const none = await refusal(domain.addTarget({ ...external, id: "e1", address: undefined }));
    expect(none.message).toBe("address is required");
  });

  test("addTarget gives a new managed linux target the key file authorized_keys.claude-rc", async () => {
    const { domain, targets } = await setup();
    const made = await domain.addTarget({ ...external, id: "m1", managedHost: "node1" });
    expect(MANAGED_KEY_FILE).toBe("authorized_keys.claude-rc");
    expect(made.keyFile).toBe("authorized_keys.claude-rc");
    expect(targets.get("m1")?.keyFile).toBe("authorized_keys.claude-rc");
  });

  test("addTarget gives no key file to synology, windows, dropbear and external targets", async () => {
    const { domain } = await setup();

    for (const systemType of ["synology", "windows", "dropbear"] as const) {
      const made = await domain.addTarget({ ...external, id: `m-${systemType}`, systemType, managedHost: "node1" });
      expect(made).not.toHaveProperty("keyFile");
    }

    for (const systemType of ["linux", "synology", "windows", "dropbear"] as const) {
      const made = await domain.addTarget({ ...external, id: `e-${systemType}`, systemType });
      expect(made).not.toHaveProperty("keyFile");
    }
  });

  test("addTarget stores an explicit authorized_keys as no key file", async () => {
    const { domain, targets } = await setup();
    const made = await domain.addTarget({ ...external, id: "m1", managedHost: "node1", keyFile: "authorized_keys" });
    expect(made).not.toHaveProperty("keyFile");
    expect(targets.get("m1")).not.toHaveProperty("keyFile");

    const synology = { ...external, id: "s1", systemType: "synology" as const, managedHost: "node1" };
    const nas = await domain.addTarget({ ...synology, keyFile: "authorized_keys" });
    expect(nas).not.toHaveProperty("keyFile");
  });

  test("addTarget keeps a named key file", async () => {
    const { domain } = await setup();
    const linux = await domain.addTarget({ ...external, id: "m1", managedHost: "node1", keyFile: "authorized_keys2" });
    expect(linux.keyFile).toBe("authorized_keys2");
    const synology = { ...external, id: "s1", systemType: "synology" as const, managedHost: "node1" };
    const nas = await domain.addTarget({ ...synology, keyFile: MANAGED_KEY_FILE });
    expect(nas.keyFile).toBe(MANAGED_KEY_FILE);
  });
});

describe("SshTargetService.setNodeAccess", () => {
  test("a change of local names the provisioners that it makes stale", async () => {
    const { domain, targets } = await setup();
    await targets.setNodeAccess("local", { enabled: true, sourceAddress: "10.0.0.9" });
    await targets.add({ ...external, id: "t1", port: 22 });
    await targets.setProvisioner("t1", {
      fingerprint: "SHA256:x",
      script: "/home/u/provisioner-t1.sh",
      source: "10.0.0.9",
    });

    expect(await domain.setNodeAccess("local", { enabled: true, sourceAddress: "10.0.0.9" })).toEqual({
      pushed: true,
      staleProvisioners: [],
    });
    expect(await domain.setNodeAccess("local", { enabled: true, sourceAddress: "10.0.0.8" })).toEqual({
      pushed: true,
      staleProvisioners: ["t1"],
    });
    expect(await domain.setNodeAccess("node1", { enabled: false, sourceAddress: "" })).toEqual({ pushed: true });
    const unknown = await refusal(domain.setNodeAccess("nope", { enabled: false, sourceAddress: "" }));
    expect(statusOf(unknown)).toBe(404);
  });

  test("with a maintenance node, only a change of that node makes provisioners stale", async () => {
    const { domain, targets } = await setup({ maintenanceNode: "node2" });
    await targets.add({ ...external, id: "t1", port: 22 });
    await targets.setProvisioner("t1", { fingerprint: "SHA256:x", script: "/home/u/p.sh", source: "10.0.0.2" });
    expect(domain.status().maintenanceNode).toBe("node2");
    expect(await domain.setNodeAccess("local", { enabled: true, sourceAddress: "10.0.0.8" })).toEqual({ pushed: true });
    expect(await domain.setNodeAccess("node2", { enabled: true, sourceAddress: "10.0.0.7" })).toEqual({
      pushed: true,
      staleProvisioners: ["t1"],
    });
  });

  test("the status of a hub without a maintenance node names none", async () => {
    const { domain } = await setup({ maintenanceNode: undefined });
    expect(domain.status()).not.toHaveProperty("maintenanceNode");
  });
});

describe("SshTargetService.changeTarget", () => {
  test("a managed node that does not take the new line keeps the old list and gets the old line back", async () => {
    const { domain, keys, targets, authorized, lines } = await setup({ authorizeFails: new Error("node down") });
    await targets.add({ ...external, id: "t1", port: 22, managedHost: "node1" });
    await keys.create("t1");

    const error = await refusal(domain.changeTarget("t1", { nodes: ["node2"], by: "ann" }));
    expect(error).toBeInstanceOf(NodeError);
    expect(error.message).toBe("the key line on the machine was not updated, so the node list is as it was: node down");
    expect(authorized).toEqual([["node2"], undefined]);
    expect(targets.get("t1")?.nodes).toEqual(["node1"]);
    expect(lines).toContain('audit ssh target=t1 nodes change failed="node down"');
    // The lock is free again.
    expect((await domain.changeTarget("t1", { state: "disabled", by: "ann" })).kind).toBe("changed");
  });

  test("a store that fails after a good install puts the old line back and keeps the store error", async () => {
    const { domain, keys, targets, authorized } = await setup();
    await targets.add({ ...external, id: "t1", port: 22, managedHost: "node1" });
    await keys.create("t1");
    const spy = spyOn(targets, "setNodes").mockImplementation(() => Promise.reject(new Error("disk full")));

    const error = await refusal(domain.changeTarget("t1", { nodes: ["node2"], by: "ann" }));
    spy.mockRestore();
    expect(error.message).toBe("disk full");
    expect(authorized).toEqual([["node2"], undefined]);
  });

  test("a good managed change answers lineUpdated, an external change the new line", async () => {
    const { domain, keys, targets } = await setup();
    await targets.add({ ...external, id: "m1", port: 22, managedHost: "node1" });
    await keys.create("m1");
    const managed = await domain.changeTarget("m1", { nodes: ["node1", "node2"], by: "ann" });
    expect(managed).toMatchObject({ kind: "changed", pushed: true, lineUpdated: true });
    expect(managed).not.toHaveProperty("installLine");

    await targets.add({ ...external, id: "e1", port: 22 });
    await keys.create("e1");
    const outside = await domain.changeTarget("e1", { nodes: ["node2"], by: "ann" });
    expect(outside.kind === "changed" && outside.installLine).toContain('from="10.0.0.2"');
  });

  test("a target with a provisioner asks for a grant, and a list that locks out needs confirm", async () => {
    const { domain, keys, targets, requested } = await setup();
    await targets.add({ ...external, id: "t1", port: 22 });
    await keys.create("t1");
    await keys.create("t1", "provisioner");
    await targets.setProvisioner("t1", {
      fingerprint: "SHA256:x",
      script: "/home/u/provisioner-t1.sh",
      source: "1.2.3.4",
    });

    const both = await refusal(domain.changeTarget("t1", { nodes: ["node2"], state: "disabled", by: "ann" }));
    expect(statusOf(both)).toBe(400);
    const lockOut = await refusal(domain.changeTarget("t1", { nodes: ["node2"], by: "ann" }));
    expect(statusOf(lockOut)).toBe(409);
    expect(lockOut.message).toBe(`${CONFIRM_NODES_TEXT}${CONFIRM_NODES_SUFFIX}`);
    expect(requested).toEqual([]);

    const asked = await domain.changeTarget("t1", { nodes: ["node2"], confirm: true, by: "ann" });
    expect(asked.kind).toBe("maintenance");
    expect(requested).toEqual([{ targetId: "t1", action: "sources", toNodes: ["node2"], by: "ann" }]);
    expect(targets.get("t1")?.nodes).toEqual(["node1"]);
  });

  test("a maintenance grant of the target refuses the change", async () => {
    const { domain, targets } = await setup({ busy: true });
    await targets.add({ ...external, id: "t1", port: 22 });
    const error = await refusal(domain.changeTarget("t1", { state: "disabled", by: "ann" }));
    expect(statusOf(error)).toBe(409);
  });
});

describe("SshTargetService disable", () => {
  test("the target refuses new requests before its grants end, because a login then asks again at once", async () => {
    const { domain, targets, grants, endedAt } = await setup();
    await targets.add({ ...external, id: "t1", port: 22 });
    grants.request({ nodeId: "node1", instanceId: "i1", targetId: "t1", trigger: "connect" });
    await domain.changeTarget("t1", { state: "disabled", by: "ann" });
    expect(endedAt).toEqual(["disabled"]);
  });
});

describe("SshTargetService host key", () => {
  /** A target with the old host key, a pending and an active grant of it, a maintenance grant and one of another target. */
  async function pinned() {
    const ctx = await setup();
    await ctx.targets.add({ ...external, id: "t1", port: 22, nodes: ["node1", "node2"] });
    await ctx.targets.add({ ...external, id: "t2", port: 22 });
    await ctx.targets.setHostKey("t1", OLD_HOST_KEY);
    const input = { nodeId: "node1", instanceId: "i1", targetId: "t1" };
    const pending = ctx.grants.request({ ...input, trigger: "connect" });
    const active = ctx.grants.request(input);
    const key = { fingerprint: "f", publicBlob: new Uint8Array(1), sign: () => new Uint8Array(1), destroy: () => {} };
    ctx.grants.approve(active.id, "ann", key);
    const work = ctx.grants.request({
      ...input,
      maintenance: { action: "uninstall", fromNodes: ["node1"], fromSources: ["10.0.0.1"] },
    });
    const other = ctx.grants.request({ ...input, targetId: "t2" });
    const states = () => [pending, active, work, other].map(({ id }) => ctx.grants.get(id)?.state);
    return { ...ctx, states };
  }

  test("a new host key ends the grants of the target, but no maintenance grant, and tells its nodes", async () => {
    const { domain, targets, states, pushed } = await pinned();
    const target = await domain.pinHostKey("t1", NEW_HOST_KEY);
    expect(target?.hostKey).toBe(NEW_HOST_KEY);
    expect(targets.get("t1")?.hostKey).toBe(NEW_HOST_KEY);
    expect(states()).toEqual(["ended", "ended", "pending", "pending"]);
    expect(pushed).toEqual(["node1", "node2"]);
  });

  test("the same host key ends no grant and tells no node", async () => {
    const { domain, states, pushed } = await pinned();
    await domain.pinHostKey("t1", OLD_HOST_KEY);
    expect(states()).toEqual(["pending", "active", "pending", "pending"]);
    expect(pushed).toEqual([]);
  });

  test("the first host key of a target tells its nodes and keeps a waiting request", async () => {
    const { domain, grants, targets, pushed } = await setup();
    await targets.add({ ...external, id: "t1", port: 22 });
    const grant = grants.request({ nodeId: "node1", instanceId: "i1", targetId: "t1" });
    await domain.pinHostKey("t1", NEW_HOST_KEY);
    expect(grants.get(grant.id)?.state).toBe("pending");
    expect(pushed).toEqual(["node1"]);
  });

  test("pinManaged pins the first key of the node and acts on a change in the same way", async () => {
    const { domain, targets, states, pushed } = await pinned();
    const found = await domain.pinManaged("t1");
    expect(found.map((key) => key.line)).toEqual([NEW_HOST_KEY, OLD_HOST_KEY]);
    expect(targets.get("t1")?.hostKey).toBe(NEW_HOST_KEY);
    expect(states()).toEqual(["ended", "ended", "pending", "pending"]);
    expect(pushed).toEqual(["node1", "node2"]);
  });

  test("an unknown target is a 404", async () => {
    const { domain } = await setup();
    expect(statusOf(await refusal(domain.pinHostKey("nope", NEW_HOST_KEY)))).toBe(404);
  });
});

describe("SshTargetService.recordProvisionerInstall", () => {
  test("the script path must be the one of this target, before the lock and the key checks", async () => {
    const { domain, targets } = await setup({ busy: true });
    const target = await targets.add({ ...external, id: "t1", port: 22 });
    const error = await refusal(domain.recordProvisionerInstall(target, "/home/u/provisioner-t2.sh", "ann"));
    expect(statusOf(error)).toBe(400);
    expect(error.message).toBe("script must be the absolute path of the provisioner script of this target");
    const router = await targets.add({ ...external, id: "r1", port: 22, systemType: "dropbear" });
    const routerError = await refusal(domain.recordProvisionerInstall(router, "/home/u/provisioner-r1.sh", "ann"));
    expect(statusOf(routerError)).toBe(400);
  });
});
