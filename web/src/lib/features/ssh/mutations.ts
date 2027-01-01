import type { QueryClient } from "@tanstack/svelte-query";
import type { AppShell, SshTestResult } from "../../shared/appshell";
import {
  addSlot,
  approveGrant,
  authorizeManaged,
  beginRecovery,
  confirmPhone,
  createKey,
  createProvisionerKey,
  createTarget,
  deleteTarget,
  denyGrant,
  migrateVault,
  patchTarget,
  patchTargetNodes,
  pinHostKey,
  pinManaged,
  putNode,
  revokeGrant,
  reinstallTarget,
  removeSlot,
  scanHostKey,
  setup,
  testTarget,
  type NewSlot,
  type NewTarget,
  type SeedProof,
  type Unlock,
} from "./api";
import { SSH_KEY } from "./queries";

// The recovery code is in the answer of the setup call, and only there. `gcTime: 0` drops the mutation from the cache
// as soon as nothing watches it. The caller reads the code from the return value of `mutateAsync`, resets the
// mutation at once and never reads `mutation.data`. Nothing here refetches the status: the form does that after the
// owner has typed back a part of the code, because a page that shows the status would otherwise drop the form.
export const setupMutation = () => ({
  mutationKey: [...SSH_KEY, "setup"] as const,
  mutationFn: (body: NewSlot) => setup(body),
  gcTime: 0,
});

// The node and target changes refetch what the page shows: the status for a node, the targets for a target.
export const putNodeMutation = (client: QueryClient) => ({
  mutationKey: [...SSH_KEY, "put-node"] as const,
  mutationFn: ({ host, enabled, sourceAddress }: { host: string; enabled: boolean; sourceAddress: string }) =>
    putNode(host, { enabled, sourceAddress }),
  onSettled: () => client.invalidateQueries({ queryKey: [...SSH_KEY, "status"] }),
});

export const patchTargetMutation = (client: QueryClient) => ({
  mutationKey: [...SSH_KEY, "patch-target"] as const,
  mutationFn: ({ id, state }: { id: string; state: "disabled" | "draft" }) => patchTarget(id, state),
  onSettled: () => client.invalidateQueries({ queryKey: [...SSH_KEY, "targets"] }),
});

// A target with a provisioner answers these three with a maintenance grant, so the list of grants refetches too.
const refreshTargetsAndGrants = (client: QueryClient) =>
  Promise.all([
    client.invalidateQueries({ queryKey: [...SSH_KEY, "targets"] }),
    client.invalidateQueries({ queryKey: [...SSH_KEY, "grants"] }),
  ]);

export const patchTargetNodesMutation = (client: QueryClient) => ({
  mutationKey: [...SSH_KEY, "patch-target-nodes"] as const,
  mutationFn: ({ id, nodes, confirm }: { id: string; nodes: string[]; confirm?: boolean }) =>
    patchTargetNodes(id, nodes, confirm),
  onSettled: () => refreshTargetsAndGrants(client),
});

export const deleteTargetMutation = (client: QueryClient) => ({
  mutationKey: [...SSH_KEY, "delete-target"] as const,
  mutationFn: ({ id, cleanup }: { id: string; cleanup?: "none" }) => deleteTarget(id, cleanup),
  onSettled: () => refreshTargetsAndGrants(client),
});

export const reinstallTargetMutation = (client: QueryClient) => ({
  mutationKey: [...SSH_KEY, "reinstall-target"] as const,
  mutationFn: (id: string) => reinstallTarget(id),
  onSettled: () => refreshTargetsAndGrants(client),
});

export const createProvisionerKeyMutation = (client: QueryClient) => ({
  mutationKey: [...SSH_KEY, "create-provisioner-key"] as const,
  mutationFn: (id: string) => createProvisionerKey(id),
  onSettled: () => refreshTargets(client),
});

// The wizard calls. The one that carries an unlock (`test`) keeps no data: `gcTime: 0` drops the mutation as
// soon as nothing watches it, and the caller resets it in a `finally`, so that the secret in the variables lives only
// for the call. Each call refetches the targets, because the list shows the state of the target.
const refreshTargets = (client: QueryClient) => client.invalidateQueries({ queryKey: [...SSH_KEY, "targets"] });

export const createTargetMutation = (client: QueryClient) => ({
  mutationKey: [...SSH_KEY, "create-target"] as const,
  mutationFn: (body: NewTarget) => createTarget(body),
  onSettled: () => refreshTargets(client),
});

export const createKeyMutation = (client: QueryClient) => ({
  mutationKey: [...SSH_KEY, "create-key"] as const,
  mutationFn: (id: string) => createKey(id),
  onSettled: () => refreshTargets(client),
});

export const testTargetMutation = (client: QueryClient) => ({
  mutationKey: [...SSH_KEY, "test-target"] as const,
  mutationFn: ({ id, node, unlock }: { id: string; node: string; unlock: Unlock }) => testTarget(id, node, unlock),
  gcTime: 0,
  onSettled: () => refreshTargets(client),
});

/** The same test inside the app: the app unlocks with the phone's own key, so no secret is on the page. */
export const phoneTestMutation = (client: QueryClient, shell: Pick<AppShell, "sshTest"> | undefined) => ({
  mutationKey: [...SSH_KEY, "phone-test"] as const,
  mutationFn: async ({ id, node }: { id: string; node: string }): Promise<SshTestResult> =>
    shell ? shell.sshTest(id, node) : { result: "failed" },
  onSettled: () => refreshTargets(client),
});

export const scanHostKeyMutation = () => ({
  mutationKey: [...SSH_KEY, "scan-host-key"] as const,
  mutationFn: ({ id, node }: { id: string; node: string }) => scanHostKey(id, node),
});

export const pinHostKeyMutation = (client: QueryClient) => ({
  mutationKey: [...SSH_KEY, "pin-host-key"] as const,
  mutationFn: ({ id, hostKey }: { id: string; hostKey: string }) => pinHostKey(id, hostKey),
  onSettled: () => refreshTargets(client),
});

export const pinManagedMutation = (client: QueryClient) => ({
  mutationKey: [...SSH_KEY, "pin-managed"] as const,
  mutationFn: (id: string) => pinManaged(id),
  onSettled: () => refreshTargets(client),
});

export const authorizeManagedMutation = () => ({
  mutationKey: [...SSH_KEY, "authorize-managed"] as const,
  mutationFn: (id: string) => authorizeManaged(id),
});

// The grant calls. Each one refetches the grants, because the list shows the state of the grant. The approval carries an
// unlock, so it keeps no data: `gcTime: 0` drops the mutation as soon as nothing watches it, and the caller resets it in
// a `finally`, so that the secret in the variables lives only for the call.
const refreshGrants = (client: QueryClient) => client.invalidateQueries({ queryKey: [...SSH_KEY, "grants"] });

export const approveGrantMutation = (client: QueryClient) => ({
  mutationKey: [...SSH_KEY, "approve-grant"] as const,
  mutationFn: ({ id, unlock, minutes }: { id: string; unlock: Unlock; minutes?: number }) =>
    approveGrant(id, unlock, minutes),
  gcTime: 0,
  // A maintenance approval changes the targets too: the nodes, or the delete of the target.
  onSettled: () => refreshTargetsAndGrants(client),
});

export const denyGrantMutation = (client: QueryClient) => ({
  mutationKey: [...SSH_KEY, "deny-grant"] as const,
  mutationFn: (id: string) => denyGrant(id),
  onSettled: () => refreshGrants(client),
});

export const revokeGrantMutation = (client: QueryClient) => ({
  mutationKey: [...SSH_KEY, "revoke-grant"] as const,
  mutationFn: (id: string) => revokeGrant(id),
  onSettled: () => refreshGrants(client),
});

// The recovery and slot calls carry a secret: the recovery code, the secret of a new slot or an unlock. They keep no
// data: `gcTime: 0` drops the mutation as soon as nothing watches it, and the caller resets it in a `finally`, so that
// the secret in the variables lives only for the call. Each call refetches the status, because the status holds the
// slots and the version of the store.
const refreshStatus = (client: QueryClient) => client.invalidateQueries({ queryKey: [...SSH_KEY, "status"] });

export const beginRecoveryMutation = (client: QueryClient) => ({
  mutationKey: [...SSH_KEY, "begin-recovery"] as const,
  mutationFn: (body: NewSlot & { code: string }) => beginRecovery(body),
  gcTime: 0,
  onSettled: () => refreshStatus(client),
});

export const addSlotMutation = (client: QueryClient) => ({
  mutationKey: [...SSH_KEY, "add-slot"] as const,
  mutationFn: (body: NewSlot & { unlock: Unlock }) => addSlot(body),
  gcTime: 0,
  onSettled: () => refreshStatus(client),
});

// A confirmed phone leaves the list of waiting phones and joins the slots of the status.
export const confirmPhoneMutation = (client: QueryClient) => ({
  mutationKey: [...SSH_KEY, "confirm-phone"] as const,
  mutationFn: ({ id, unlock }: { id: string; unlock: Unlock }) => confirmPhone(id, unlock),
  gcTime: 0,
  onSettled: () => Promise.all([refreshStatus(client), client.invalidateQueries({ queryKey: [...SSH_KEY, "unlock"] })]),
});

export const removeSlotMutation = (client: QueryClient) => ({
  mutationKey: [...SSH_KEY, "remove-slot"] as const,
  mutationFn: ({ id, unlock }: { id: string; unlock: Unlock }) => removeSlot(id, unlock),
  gcTime: 0,
  onSettled: () => refreshStatus(client),
});

export const migrateVaultMutation = (client: QueryClient) => ({
  mutationKey: [...SSH_KEY, "migrate-vault"] as const,
  mutationFn: (body: NewSlot & SeedProof) => migrateVault(body),
  gcTime: 0,
  onSettled: () => refreshStatus(client),
});
