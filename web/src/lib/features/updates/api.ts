import { hostUrl, request } from "../../shared/http";

export type UpdateEntry = {
  host: string;
  startedAt: string;
  finishedAt?: string;
  startedBy: string;
  from: string;
  to?: string;
  status: "running" | "updated" | "up-to-date" | "failed" | "rolled back" | "unknown";
  error?: string;
  step?: string;
  stepDetail?: string;
  warning?: string;
};
export type LogLine = { line: string; at: string };
export type Latest = { version: string; checkedAt: string };
export type HistoryItem = { entry: UpdateEntry; lines: LogLine[] };

export const getLatest = () => request<Latest>("GET", "/api/latest");
export const getHistory = () => request<Record<string, HistoryItem[]>>("GET", "/api/updates/history");
export const getUpdates = () => request<UpdateEntry[]>("GET", "/api/updates");
// The body carries at most the release; the hub picks the download itself.
export const updateHost = (host: string, release?: string) =>
  request<{ status: string; from: string; to?: string; clients?: unknown; error?: string }>(
    "POST",
    `${hostUrl(host)}/update`,
    release ? { release } : {},
  );

export type ReleaseNote = {
  version: string;
  name: string;
  body: string;
  url: string;
  publishedAt: string;
  breakingSteps?: string;
  manualSteps?: string;
  manualHubSteps?: string;
  manualNodeSteps?: string;
};
export type ReleaseNotes = {
  releases: ReleaseNote[];
  complete: boolean;
  breaking: boolean;
  /** Manual steps for every machine, for the hub only and for the nodes only. */
  manual: boolean;
  manualHub: boolean;
  manualNode: boolean;
};
export const getReleaseNotes = (from: string, to: string) =>
  request<ReleaseNotes>("GET", `/api/release-notes?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`);
