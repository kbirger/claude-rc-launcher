/** How an update of one machine stands. */
export type UpdateStatus = "running" | "updated" | "up-to-date" | "failed" | "rolled back" | "unknown";

/** The last update of one machine. */
export interface UpdateEntry {
  host: string;
  startedAt: string;
  finishedAt?: string;
  startedBy: string;
  from: string;
  to?: string;
  status: UpdateStatus;
  error?: string;
  /** Only while `status` is `running`. */
  step?: string;
  stepDetail?: string;
  /** A part of the update failed while the update itself went on, such as the authentik blueprint. */
  warning?: string;
  /** While the machine still waits for authentik: the id of its checks. Their result clears or replaces `warning`. */
  authentikCheck?: string;
}

/** One line of the output of an update. */
export interface LogLine {
  line: string;
  at: string;
}

/** A line of output with the machine that wrote it: the `log` event. */
export type HostLogLine = LogLine & { host: string };

/** The state of a node as the hub sees it on the node stream. */
export interface Presence {
  host: string;
  status: "online" | "offline" | "restarting" | "error";
  version?: string;
  reason?: string;
  at: string;
}

/** The `snapshot` event. `logs` is optional because the browser guards it. */
export interface HubSnapshot {
  updates: UpdateEntry[];
  logs?: Record<string, LogLine[]>;
  presence: Presence[];
}

/** The events of `GET /api/events`. */
export interface HubStreamEvents {
  snapshot: HubSnapshot;
  update: UpdateEntry;
  log: HostLogLine;
  presence: Presence;
}
