import type { HostInfo } from "../hosts";
import type { UpdateEntry } from "./api";

// TEMPORARY: canned states to try the Updates page and its animation without a real update.
// Delete this file, UpdateMockPanel.svelte and their use in routes/updates/+page.svelte when the animation is settled.
export type MockName = "none" | "available" | "started" | "complete" | "failed";
export const MOCK_NAMES: { name: MockName; label: string }[] = [
  { name: "none", label: "No updates" },
  { name: "available", label: "Updates available" },
  { name: "started", label: "Hub update started" },
  { name: "complete", label: "Update complete" },
  { name: "failed", label: "Update failed" },
];

const OLD = "0.11.0";
const NEW = "0.12.0";

/** The states in which the hosts still run the old version. */
const BEHIND = new Set<MockName>(["available", "started", "failed"]);

const ago = (now: Date, ms: number) => new Date(now.getTime() - ms).toISOString();

/** The history entry of the states that have one. */
const MOCK_UPDATES: Partial<Record<MockName, (now: Date) => UpdateEntry>> = {
  started: (now) => ({
    host: "local",
    startedAt: now.toISOString(),
    startedBy: "mock",
    from: OLD,
    status: "running",
    step: "downloading",
  }),
  complete: (now) => ({
    host: "local",
    startedAt: ago(now, 20_000),
    finishedAt: now.toISOString(),
    startedBy: "mock",
    from: OLD,
    to: NEW,
    status: "updated",
  }),
  failed: (now) => ({
    host: "local",
    startedAt: ago(now, 8_000),
    finishedAt: now.toISOString(),
    startedBy: "mock",
    from: OLD,
    status: "failed",
    error: "the download failed: connection reset",
    step: "failed",
  }),
};

export function mockState(name: MockName, now = new Date()): { hosts: HostInfo[]; updates: UpdateEntry[] } {
  const behind = BEHIND.has(name);
  const version = behind ? OLD : NEW;
  const hosts: HostInfo[] = [
    { id: "local", name: "hub", status: "ok", version, clientVersion: version, target: NEW, stale: behind },
    {
      id: "node-1",
      name: "node-1",
      status: "ok",
      version,
      clientVersion: version,
      target: NEW,
      stale: behind,
      platform: "linux",
    },
  ];
  const update = MOCK_UPDATES[name]?.(now);
  return { hosts, updates: update ? [update] : [] };
}
