// What other features may import from SSH access. A feature imports ssh/ only through this file. The platform folders
// do too: platform/linux/ and platform/windows/ build their SSH wiring from these parts.
export { publicKeyBlob, publicKeyLine } from "./agentproto";
export { GrantAgent } from "./node/GrantAgent";
export { InstanceAgent } from "./node/InstanceAgent";
export type { InstanceAgentOptions } from "./node/InstanceAgent";
export { UnixAgentTransport } from "./node/UnixAgentTransport";
export type { UnixAgentTransportOptions } from "./node/UnixAgentTransport";
export type { AgentTransport, ConnectionHandler, RawConnection } from "./node/agenttransport";
export type { GrantAgentFactory } from "./node/NodeGrantManager";
export { GrantTable } from "./node/GrantTable";
export { PendingSigns } from "./node/PendingSigns";
export type { AccessResult, TargetSummary } from "./node/SshBroker";
export { MANAGED_KEY_FILE } from "./constants";
// The real runner of a maintenance grant. Only the wiring of a platform creates it.
export { createRunner as createMaintenanceSsh } from "./sshrunner";
export type { SshRunner } from "./sshrunner";
export { AGENT_VARIABLE } from "./node/clientconfig";
export { ClientConfigFiles } from "./node/ClientConfigFiles";
export type { ConfigCheck } from "./node/clientconfig";
export type { AccountFiles } from "./node/accountfiles";
export { entryAt, realEntry } from "./node/ownedentry";
export { accountRunAs, checkConfig, dropinSshdReads, runCommand, runScript } from "./node/commands";
export type { ScriptRunner } from "./node/commands";
export {
  createPrivateFile,
  ensureInstanceFolder,
  ensureTopFolder,
  listenStaged,
  MAX_SOCKET_PATH,
  removeEntry,
  removeQuietly,
  stageFits,
  writeNewFile,
} from "./node/files";
export type { Chown } from "./node/files";
export { SshdDropin } from "./node/SshdDropin";
export type { CommandResult, SshdMachine } from "./node/SshdDropin";
export type {
  NodeSsh,
  NodeSshFactory,
  NodeSshOptions,
  SshManagedOptions,
  SshManagedRoutes,
  SshNodeOptions,
} from "./node/types";
export type { ClientStatus, GrantPlatform, GrantSetup, Owner } from "./node/GrantPlatform";
export { SSH_SKILL, ensureSkill, renderSkill, skillVersion } from "./node/skill";
export type { SkillUser } from "./node/skill";
export { SshBroker } from "./node/SshBroker";
export { serialSync, withSync } from "./node/syncing";
export type { SerialSync } from "./node/syncing";
