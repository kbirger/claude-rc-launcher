// The refusals of a maintenance plan, one check at a time. SshService.test.ts checks that a refusal reaches the caller
// and makes no grant.
import { describe, expect, test } from "bun:test";
import { HttpError } from "../../../src/shared/HttpError";
import { MaintenancePlanner, NO_MAINTENANCE_NODE, NO_SSH_PROGRAM } from "../../../src/ssh/hub/MaintenancePlanner";
import type { MaintenancePlannerDeps } from "../../../src/ssh/hub/MaintenancePlanner";
import { SshKeys } from "../../../src/ssh/hub/SshKeys";
import { SshKeyStore } from "../../../src/ssh/hub/SshKeyStore";
import type { UnlockSecret } from "../../../src/ssh/hub/SshKeyStore";
import { SshVaultStore } from "../../../src/ssh/hub/SshVaultStore";
import { newRecovery } from "../../../src/ssh/hub/wrap";
import { TargetError, TargetStore } from "../../../src/ssh/TargetStore";
import type { Target } from "../../../src/ssh/TargetStore";
import { defined } from "../../support";
import { memoryKeys, setUpVault } from "../vaultkeys";

const unlock: UnlockSecret = { method: "passphrase", secret: new TextEncoder().encode("correct horse") };
const HOST_KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHostKeyHostKeyHostKeyHostKeyHostKeyHostKeyHost";
const LOCAL_SOURCE = "192.168.1.103";
const SCRIPT = "/home/u/.claude-rc/provisioner-nas.sh";

interface SetupOptions {
  managed?: boolean;
  provisioner?: boolean;
  hostKey?: boolean;
  checks?: Partial<RunnerChecks>;
}

type RunnerChecks = Omit<MaintenancePlannerDeps, "keys" | "targets">;

/** A hub that runs the maintenance itself, as the host `local`. Its other nodes are node1 and node2. */
const hubRunsIt: RunnerChecks = {
  maintenanceNode: "local",
  isNode: (hostId) => ["node1", "node2"].includes(hostId),
  localReady: () => true,
  hasSsh: () => true,
};

/** A ready target `nas` for node1, with a provisioner installed from the source of `local`, and its planner. */
async function setup(options: SetupOptions = {}) {
  const keys = memoryKeys();
  const recovery = { code: await setUpVault(keys, unlock) };
  const targets = new TargetStore();
  await targets.add({
    id: "nas",
    address: "10.0.0.5",
    port: 22,
    account: "u",
    systemType: "linux",
    nodes: ["node1"],
    ...(options.managed ? { managedHost: "node1" } : {}),
  });
  await keys.create("nas");
  if (options.hostKey !== false) await targets.setHostKey("nas", HOST_KEY);
  await targets.setNodeAccess("node1", { enabled: true, sourceAddress: "192.168.1.10" });
  await targets.setNodeAccess("node2", { enabled: true, sourceAddress: "192.168.1.20" });
  await targets.setNodeAccess("local", { enabled: true, sourceAddress: LOCAL_SOURCE });

  if (options.provisioner !== false && !options.managed) {
    const made = await keys.create("nas", "provisioner");
    await targets.setProvisioner("nas", { fingerprint: made.fingerprint, script: SCRIPT, source: LOCAL_SOURCE });
  }

  const planner = new MaintenancePlanner({
    keys,
    targets,
    ...hubRunsIt,
    ...options.checks,
  });
  const target = (): Target => defined(targets.get("nas"));

  return { planner, keys, targets, recovery, target };
}

/** The status and text of the refusal of `fn`, or undefined when it gives a plan. */
function refusalOf(fn: () => unknown): { status: number; message: string } | undefined {
  try {
    fn();
  } catch (error) {
    if (error instanceof TargetError || error instanceof HttpError)
      return { status: error.status, message: error.message };
    throw error;
  }

  return undefined;
}

describe("MaintenancePlanner refusals", () => {
  test("a managed target", async () => {
    const { planner, target } = await setup({ managed: true });
    expect(refusalOf(() => planner.plan(target(), "install", undefined))).toEqual({
      status: 409,
      message: "the target is a managed target",
    });
  });

  test("a target without a provisioner", async () => {
    const { planner, target } = await setup({ provisioner: false });
    expect(refusalOf(() => planner.plan(target(), "install", undefined))).toEqual({
      status: 409,
      message: "this target has no provisioner",
    });
  });

  test("a hub that cannot reach its own node `local` answers 501", async () => {
    const { planner, target } = await setup({ checks: { localReady: () => false } });
    expect(refusalOf(() => planner.plan(target(), "install", undefined))).toEqual({
      status: 501,
      message: "the hub cannot run maintenance on this system",
    });
  });

  test("a hub without an ssh program", async () => {
    const { planner, target } = await setup({ checks: { hasSsh: () => false } });
    expect(refusalOf(() => planner.plan(target(), "install", undefined))).toEqual({
      status: 409,
      message: NO_SSH_PROGRAM,
    });
  });

  test("a hub that runs no sessions and names no maintenance node", async () => {
    const { planner, target } = await setup({ checks: { maintenanceNode: undefined } });
    expect(refusalOf(() => planner.plan(target(), "install", undefined))).toEqual({
      status: 409,
      message: NO_MAINTENANCE_NODE,
    });
  });

  test("a maintenance node that the hub does not know", async () => {
    const { planner, target } = await setup({ checks: { maintenanceNode: "gone" } });
    expect(refusalOf(() => planner.plan(target(), "install", undefined))).toEqual({
      status: 409,
      message: "the maintenance node gone is not a node of the hub",
    });
  });

  test("a maintenance node whose source is not the one of the provisioner", async () => {
    const { planner, target } = await setup({ checks: { maintenanceNode: "node2" } });
    const refusal = refusalOf(() => planner.plan(target(), "install", undefined));
    expect(refusal?.status).toBe(409);
    expect(refusal?.message).toStartWith("the source address of node2 changed since the provisioner was installed");
  });

  test("a maintenance node needs no `ssh` program and no grant routes on the hub", async () => {
    const { planner, targets, target } = await setup({
      checks: { maintenanceNode: "node2", localReady: () => false, hasSsh: () => false },
    });
    await targets.setNodeAccess("node2", { enabled: true, sourceAddress: LOCAL_SOURCE });
    expect(planner.plan(target(), "install", undefined).action).toBe("install");
  });

  test("`local` without SSH access", async () => {
    const { planner, targets, target } = await setup();
    await targets.setNodeAccess("local", { enabled: false, sourceAddress: LOCAL_SOURCE });
    expect(refusalOf(() => planner.plan(target(), "install", undefined))).toEqual({
      status: 409,
      message: "turn on SSH access for the node local with a source address",
    });
  });

  test("a source of `local` that changed since the install names the repair command", async () => {
    const { planner, targets, target } = await setup();
    await targets.setNodeAccess("local", { enabled: true, sourceAddress: "192.168.1.104" });
    const refusal = refusalOf(() => planner.plan(target(), "install", undefined));
    expect(refusal?.status).toBe(409);
    expect(refusal?.message).toContain("claude-rc ssh target provisioner nas --identity <file>");
  });

  test("a target whose key waits for a re-lock on a hub that still uses keys.json", async () => {
    const { targets, target } = await setup();
    const legacy = new SshKeyStore();
    const recovery = newRecovery();
    await legacy.setup({ method: "passphrase", recoveryPublicKey: recovery.publicKey });
    await legacy.create("nas", unlock);
    await legacy.create("nas", unlock, "provisioner");
    await legacy.beginRecovery({ code: recovery.code, method: "passphrase" });
    const keys = new SshKeys(legacy, new SshVaultStore(), () => Promise.resolve());
    const planner = new MaintenancePlanner({ keys, targets, ...hubRunsIt });
    expect(refusalOf(() => planner.plan(target(), "install", undefined))).toEqual({
      status: 409,
      message: "this target needs its key to be recovered",
    });
  });

  test("a target without a pinned host key", async () => {
    const { planner, target } = await setup({ hostKey: false });
    expect(refusalOf(() => planner.plan(target(), "install", undefined))).toEqual({
      status: 409,
      message: "the host key of the target is not pinned",
    });
  });

  test("a new node list for an action other than sources is 400", async () => {
    const { planner, target } = await setup();
    expect(refusalOf(() => planner.plan(target(), "install", ["node2"]))?.status).toBe(400);
  });

  test("sources without a list, or with a repeated or invalid id, is 400", async () => {
    const { planner, target } = await setup();
    for (const toNodes of [undefined, ["node2", "node2"], ["no such id!"]])
      expect([toNodes, refusalOf(() => planner.plan(target(), "sources", toNodes))?.status]).toEqual([toNodes, 400]);
  });

  test("a new list without an enabled source", async () => {
    const { planner, targets, target } = await setup();
    await targets.setNodeAccess("node2", { enabled: false, sourceAddress: "192.168.1.20" });
    expect(refusalOf(() => planner.plan(target(), "sources", ["node2"]))).toEqual({
      status: 409,
      message: "no node of the new list has access enabled with a source address",
    });
  });

  test("install with no enabled source in the stored list", async () => {
    const { planner, targets, target } = await setup();
    await targets.setNodeAccess("node1", { enabled: false, sourceAddress: "192.168.1.10" });
    expect(refusalOf(() => planner.plan(target(), "install", undefined))).toEqual({
      status: 409,
      message: "no node of this target has access enabled with a source address",
    });
  });
});

describe("MaintenancePlanner plans", () => {
  test("sources holds both lists and both source lists", async () => {
    const { planner, target } = await setup();
    expect(planner.plan(target(), "sources", ["node1", "node2"])).toEqual({
      action: "sources",
      fromNodes: ["node1"],
      toNodes: ["node1", "node2"],
      fromSources: ["192.168.1.10"],
      toSources: ["192.168.1.10", "192.168.1.20"],
    });
  });

  test("uninstall needs no enabled source", async () => {
    const { planner, targets, target } = await setup();
    await targets.setNodeAccess("node1", { enabled: false, sourceAddress: "192.168.1.10" });
    expect(planner.plan(target(), "uninstall", undefined)).toEqual({
      action: "uninstall",
      fromNodes: ["node1"],
      fromSources: [],
    });
  });
});
