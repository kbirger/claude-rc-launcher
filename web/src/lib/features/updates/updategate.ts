import { isBehind, releaseOf } from "../../shared/version";
import type { HostInfo } from "../hosts";
import type { ReleaseNotes } from "./api";

export type Range = { from: string; to: string };
export type Gate = "open" | "loading" | "review" | "unknown" | "locked";

/** `from` is the older of the service and the client version. Undefined when neither can be compared. */
export function pendingRange(host: HostInfo, target: string): Range | undefined {
  const service = releaseOf(host.version);
  const client = releaseOf(host.clientVersion);
  const from = client && (!service || isBehind(client, service)) ? client : service;
  return from ? { from, to: target } : undefined;
}

export function gateOf(range: Range | undefined, query: { data?: ReleaseNotes; isError: boolean }): Gate {
  if (!range) return "unknown";
  const notes = query.data;
  if (!notes) return query.isError ? "unknown" : "loading";
  if (notes.manual) return "locked";
  if (notes.breaking) return "review";
  return notes.complete ? "open" : "unknown";
}

const PRECEDENCE: Gate[] = ["locked", "loading", "unknown", "review", "open"];

/** The gate of several updates together: the first of locked, loading, unknown, review, open that one of them has. */
export function combineGates(gates: Gate[]): Gate {
  return PRECEDENCE.find((gate) => gates.includes(gate)) ?? "open";
}
