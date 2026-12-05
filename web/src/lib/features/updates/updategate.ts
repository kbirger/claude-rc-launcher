import { isBehind, isTestBuild, releaseOf } from "../../shared/version";
import type { HostInfo } from "../hosts";
import type { ReleaseNotes } from "./api";

export type Range = { from: string; to: string };
export type Gate = "open" | "loading" | "review" | "unknown" | "locked";

/** `from` is the older of the service and the client version. Undefined when neither can be compared. */
export function pendingRange(host: HostInfo, target: string): Range | undefined {
  // A test build stays as it is: the server then reads the notes of its own release number too.
  const known = (value?: string) => (isTestBuild(value) ? value : releaseOf(value));
  const service = known(host.version);
  const client = known(host.clientVersion);
  const from = client && (!service || isBehind(client, service)) ? client : service;
  return from ? { from, to: target } : undefined;
}

/** Whether the notes ask for a manual update of this host. */
const needsManual = (notes: ReleaseNotes, id: string) =>
  notes.manual || (id === "local" ? notes.manualHub : notes.manualNode);

export function gateOf(range: Range | undefined, id: string, query: { data?: ReleaseNotes; isError: boolean }): Gate {
  if (!range) return "unknown";
  const notes = query.data;
  if (!notes) return query.isError ? "unknown" : "loading";
  if (needsManual(notes, id)) return "locked";
  if (notes.breaking) return "review";
  return notes.complete ? "open" : "unknown";
}
