import { ApiError, hostUrl, request } from "../../shared/http";

export type SpawnMode = "same-dir" | "worktree";
// `sshRequests` and `sudoRequests` are missing on an old node: that reads as off.
export type InstanceSettings = {
  createSession: boolean;
  spawnMode: SpawnMode;
  sshRequests?: boolean;
  sudoRequests?: boolean;
};
export type SettingsPatch = Partial<InstanceSettings>;
// The built-in values of a node. The page uses them only for a node whose help has no `defaults`.
export const DEFAULT_SETTINGS: InstanceSettings = { createSession: true, spawnMode: "same-dir" };

// The labels and explanations of the settings, as the node sends them. The page shows only this text: it has no copy of its own.
// The text comes from the node, so the page renders it as text, never as HTML.
export type SettingsHelp = {
  settings: {
    key: "createSession" | "spawnMode" | "sshRequests" | "sudoRequests";
    label: string;
    values: { value: boolean | string; label: string; explanation: string }[];
    limits?: string;
  }[];
  /** The settings that a start with no settings gets on this node. The operator list decides them. An older node does not send them. */
  defaults?: InstanceSettings;
};

// An old node has no settings: the field is missing.
export type Instance = {
  id: string;
  path: string;
  name: string;
  state: string;
  startedAt: string | null;
  user?: string;
  settings?: InstanceSettings;
  /** Bytes of process memory. Missing on an old node and for an instance that does not run. */
  memory?: number;
};

/** The time of the last read of the list of each host, by the clock of its node. A pushed list that is older is dropped. */
export const lastReadAt = new Map<string, string>();
/** The last list that the stream applied for each host, with the time of its scan. */
export const pushedLists = new Map<string, { scannedAt: string; instances: Instance[] }>();
/** The hosts whose node is too old to push its list. Only their lists are polled. */
export const unsupportedHosts = new Set<string>();

export type StartOpts = { user?: string; addTrust?: boolean; createSession?: boolean; spawnMode?: SpawnMode };

export async function listInstances(host: string): Promise<Instance[]> {
  let readAt: string | null | undefined;
  const list = await request<Instance[]>("GET", `${hostUrl(host)}/instances`, undefined, (res) => {
    readAt = res.headers?.get("x-instances-read-at");
    if (readAt) lastReadAt.set(host, readAt);
  });
  // A list that the node scanned after this read started is newer: the node will not send it again.
  const pushed = pushedLists.get(host);
  return readAt && pushed && pushed.scannedAt > readAt ? pushed.instances : list;
}

export const startInstance = (host: string, path: string, name?: string, opts?: StartOpts) => {
  const { user, addTrust, createSession, spawnMode } = opts ?? {};
  return request<Instance>("POST", `${hostUrl(host)}/instances`, {
    path,
    ...(name ? { name } : {}),
    ...(user ? { user } : {}),
    ...(addTrust ? { addTrust: true } : {}),
    ...(createSession !== undefined ? { createSession } : {}),
    ...(spawnMode !== undefined ? { spawnMode } : {}),
  });
};

export const stopInstance = (host: string, id: string) =>
  request<void>("DELETE", `${hostUrl(host)}/instances/${encodeURIComponent(id)}`);
export const pauseInstance = (host: string, id: string) =>
  request<void>("POST", `${hostUrl(host)}/instances/${encodeURIComponent(id)}/pause`);
export const resumeInstance = (host: string, id: string) =>
  request<void>("POST", `${hostUrl(host)}/instances/${encodeURIComponent(id)}/resume`);
export const getLogs = async (host: string, id: string, lines = 100) =>
  (await request<{ log: string }>("GET", `${hostUrl(host)}/instances/${encodeURIComponent(id)}/logs?lines=${lines}`))
    .log;

/** The settings help of the node. Null for an old node, which answers 404, or for an answer that is not a help object. */
export async function getInstanceSettingsHelp(host: string): Promise<SettingsHelp | null> {
  try {
    const response = await request<SettingsHelp>("GET", `${hostUrl(host)}/instance-settings`);
    return response && Array.isArray(response.settings) ? response : null;
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return null;
    throw error;
  }
}

/**
 * Changes the settings and restarts the instance. A refused or undone change answers 409 with the reason and the old settings.
 * `applied` is false when the instance is paused: the node only saved the change. An older node does not send it.
 */
export const updateInstanceSettings = (host: string, id: string, patch: SettingsPatch) =>
  request<{ instance: Instance; previous: InstanceSettings; applied?: boolean }>(
    "PATCH",
    `${hostUrl(host)}/instances/${encodeURIComponent(id)}`,
    patch,
  );
/** Restarts one instance with its current settings. */
export const restartInstance = (host: string, id: string) =>
  request<void>("POST", `${hostUrl(host)}/instances/${encodeURIComponent(id)}/restart`);
