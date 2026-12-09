/** How the read of a process tree ended: it worked, the session is gone, or the read failed. */
export type TreeState = "ok" | "ended" | "error";

/** One process. `bytes`: its own memory. `total`: with all its children. */
export interface ProcessNode {
  pid: number;
  ppid: number;
  name: string;
  target?: string;
  bytes: number;
  total: number;
}

/** The `tree` event of the process tree stream: the whole state each time. */
export interface TreeUpdate {
  status: "loading" | TreeState | "offline" | "unsupported" | "busy";
  scannedAt?: string;
  processes?: ProcessNode[];
  truncated?: true;
}

/** The events of `GET /api/process-trees/events`. */
export interface ProcessTreeStreamEvents {
  tree: TreeUpdate;
}
