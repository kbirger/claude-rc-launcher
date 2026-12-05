export interface ProcessRow {
  pid: number;
  ppid: number;
  name: string;
  target?: string;
  bytes: number;
}

/** `uid` is set on Linux: each process of the tree must run as it. `procStart` is checked on Windows. */
export interface SessionRoot {
  pid: number;
  procStart?: string;
  uid?: number;
}

export interface ProcessReader {
  /** The rows of the tree under each root, by root pid. A root that is gone or refused has no entry. One call reads the process table once. */
  read(roots: SessionRoot[], options: { targets: boolean }): Promise<Map<number, ProcessRow[]>>;
}
