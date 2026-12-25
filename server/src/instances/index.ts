// What other features may import from instances. A feature imports instances/ only through this file.
export {
  ChangeLock,
  isValidPatch,
  PROBE_INTERVAL_MS,
  REFUSED_EXIT_CODE,
  sameSettings,
  SETTLE_MS,
  settleReason,
  waitSettled,
} from "./ChangeLock";
export type { ProbeResult } from "./ChangeLock";
export { InstanceWriteGuard } from "./InstanceWriteGuard";
export { OperationGuard } from "./OperationGuard";
export { RunAsPolicy, runAsPolicyFor, withDefaultCeiling } from "./RunAsPolicy";
export type { RunAsActor, RunAsCeiling, RunAsCheck } from "./RunAsPolicy";
export { refreshDaemonUnits } from "./daemonrefresh";
export type { DirOwner } from "./folders";
export { repoKind } from "./repokind";
export type { RepoKind } from "./repokind";
export {
  parseCloneRequest,
  parseLoginRequest,
  parseMkdirRequest,
  parseRestartRequest,
  parseSettingsPatch,
  parseStartRequest,
} from "./requests";
export { argsWith, settingsFromArgs } from "./settings";
export type { InstanceSettings, SettingsPatch, SpawnMode } from "./settings";
export { isTrustCovered } from "./trustcover";
export type { TrustCheck } from "./trustcover";
export { defaultName, instanceId, isValidName } from "./naming";
export type { BackgroundProcess, Instance, Instances, TrustOwner, TrustStore, UpdateResult, UsersInfo } from "./types";
export { InstanceIndex } from "./InstanceIndex";
export type { InstancesEvent, InstancesPayload } from "./InstanceIndex";
export { listWithMemory } from "./memorylist";
export type { BackgroundLookup } from "./memorylist";
export { InstancesStore } from "./InstancesStore";
export type { InstanceHostPart } from "#contracts/instances";
export type { InstanceStoreChange } from "./InstancesStore";
export { HubInstanceFeed } from "./HubInstanceFeed";
export { InstanceList } from "./InstanceList";
export { NodeInstanceFeed } from "./NodeInstanceFeed";
