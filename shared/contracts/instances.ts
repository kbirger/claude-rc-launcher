import type { StoreStreamEvents } from "./stream";

export type SpawnMode = "same-dir" | "worktree";

/** The settings of an instance. `sshRequests` and `sudoRequests` are missing on an old node: that reads as off. */
export interface InstanceSettings {
  createSession: boolean;
  spawnMode: SpawnMode;
  sshRequests?: boolean;
  sudoRequests?: boolean;
}

/** An instance as a node sends it. An old node has no settings: the field is missing. */
export interface Instance {
  id: string;
  path: string;
  name: string;
  state: string;
  startedAt: string | null;
  user?: string;
  settings?: InstanceSettings;
  /** Bytes of process memory, background sessions included. Absent when unknown or paused. An older node does not send it. */
  memory?: number;
}

export interface InstanceHostStatus {
  id: string;
  name: string;
  /** `unsupported` is a node that is older than this hub: the web reads its list over HTTP. */
  status: "ok" | "offline" | "error" | "loading" | "unsupported";
  error?: string;
  scannedAt?: string;
}

/** One host of the instance stream: its status and its instances. */
export interface InstanceHostPart {
  host: InstanceHostStatus;
  instances: Instance[];
}

/** The answer of the hub: the local node first, then the hosts in registry order. */
export interface InstancesSnapshot {
  hosts: InstanceHostPart[];
}

/** `GET /api/instances/events`. */
export type InstancesStreamEvents = StoreStreamEvents<InstancesSnapshot, InstanceHostPart>;
