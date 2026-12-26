import type { HostInfo } from "../hosts";
import type { UpdateEntry } from "./api";
import { isBehind, isTestBuild, releaseOf } from "../../shared/version";
import { stepText } from "./updateoutput";

export type BannerItem =
  | { kind: "hub-update"; target: string }
  | { kind: "node-update"; hosts: { id: string; name: string; target: string }[] }
  | { kind: "nodes-after-hub"; hosts: string[] }
  | { kind: "hub-local-build" }
  | { kind: "by-hand"; host: string; message: string }
  | { kind: "offline-after-hub-update"; hosts: string[] }
  | { kind: "failed"; host: string; error: string; id?: string }
  /** `waiting`: the machine still checks, and the warning can go away by itself. */
  | { kind: "warning"; host: string; warning: string; id: string; waiting?: true }
  | { kind: "updating"; host: string; name: string; step?: string }
  | { kind: "reinstall-service"; hosts: string[] }
  | { kind: "latest-unknown" };

const OFFLINE_WINDOW_MS = 10 * 60_000;
export const BY_HAND_NODE = "run claude-rc node update on it once";
const BY_HAND_HUB =
  "the update finished, but the hub is still behind the latest release. Run claude-rc node update on the hub machine, then read the hub journal for lines that start with [update]";
const ROLLED_BACK = "the new version did not start, the old version was restored";

const RUNNING_MAX_MS = 10 * 60_000;
export const lastEntry = (updates: UpdateEntry[], id: string) =>
  [...updates].reverse().find((updateEntry) => updateEntry.host === id);
// A running entry older than 10 minutes counts as dead (the server lets a new update replace it).
export const isRunning = (updateEntry: UpdateEntry | undefined, now: Date) =>
  updateEntry?.status === "running" && now.getTime() - Date.parse(updateEntry.startedAt) <= RUNNING_MAX_MS;

// A local build (`0.12.4+branch.sha`) is compared by the release it is based on. Only `dev` and the like cannot be compared.
const unknownVersion = (value?: string) => value !== undefined && releaseOf(value) === undefined;

// A machine is offered an update only to a release that is an upgrade. A test build is never a target. A machine that
// runs a test build is offered one only when the release is at or above the number of its build. This also guards
// against a hub that does not have this rule and marks a test build as stale. Gives the release, or nothing.
function offeredTarget(host: HostInfo): string | undefined {
  const { target } = host;
  if (!target || isTestBuild(target)) return undefined;
  if (!isTestBuild(host.version) && !isTestBuild(host.clientVersion)) return target;
  return isBehind(host.version, target) || isBehind(host.clientVersion, target) ? target : undefined;
}

type BannerOptions = {
  hosts: HostInfo[];
  updates: UpdateEntry[];
  latestError: boolean;
  now: Date;
};

type HostEntry = { id: string; entry: UpdateEntry };

// A client download that fails with 404 is not the service asset problem that BY_HAND_NODE explains.
const CLIENT_FAILED = /^the client update failed/i;

// Only right after the update. Later, a stale hub means that a newer release came out since.
function hubNeedsHand(entry: UpdateEntry, hub: HostInfo | undefined, now: Date): boolean {
  const age = now.getTime() - Date.parse(entry.finishedAt ?? entry.startedAt);
  return entry.status === "updated" && !!hub?.stale && age <= OFFLINE_WINDOW_MS;
}

function nodeNeedsHand(entry: UpdateEntry): boolean {
  const { error } = entry;
  if (entry.status !== "failed" || !error) return false;
  return !CLIENT_FAILED.test(error) && /404|not found/i.test(error);
}

/** What the banner model reads from the hosts and the update entries, worked out once. */
class BannerContext {
  readonly hosts: HostInfo[];
  readonly now: Date;
  readonly latestError: boolean;
  readonly hub: HostInfo | undefined;
  /** The last entry of each host that has one, in the order that the hosts first appear in the updates. */
  readonly entries: HostEntry[];
  /** The hosts that need an update by hand (the id, with the advice for it). */
  readonly byHand: Map<string, string>;

  constructor(options: BannerOptions) {
    this.hosts = options.hosts;
    this.now = options.now;
    this.latestError = options.latestError;
    this.hub = options.hosts.find((host) => host.id === "local");
    this.entries = [...new Set(options.updates.map((update) => update.host))].flatMap((id) => {
      const entry = lastEntry(options.updates, id);
      return entry ? [{ id, entry }] : [];
    });
    this.byHand = this.findByHand();
  }

  get hubRunning(): boolean {
    return this.isRunning("local");
  }

  isRunning(id: string): boolean {
    return isRunning(this.entries.find((hostEntry) => hostEntry.id === id)?.entry, this.now);
  }

  nameOf(id: string): string {
    return this.hosts.find((host) => host.id === id)?.name ?? id;
  }

  /** The nodes that answer (not the hub). */
  okNodes(): HostInfo[] {
    return this.hosts.filter((host) => host.id !== "local" && host.status === "ok");
  }

  private findByHand(): Map<string, string> {
    const advice = new Map<string, string>();

    for (const { id, entry } of this.entries) {
      const message = this.handAdvice(id, entry);
      if (message) advice.set(id, message);
    }

    return advice;
  }

  private handAdvice(id: string, entry: UpdateEntry): string | undefined {
    if (id === "local") return hubNeedsHand(entry, this.hub, this.now) ? BY_HAND_HUB : undefined;
    return nodeNeedsHand(entry) ? BY_HAND_NODE : undefined;
  }
}

type Section = (ctx: BannerContext) => BannerItem[];

const updatingItems: Section = (ctx) =>
  ctx.entries
    .filter(({ entry }) => isRunning(entry, ctx.now))
    .map(({ id, entry }): BannerItem => {
      const step = stepText(entry);
      return { kind: "updating", host: id, name: ctx.nameOf(id), ...(step ? { step } : {}) };
    });

const hubUpdateItems: Section = (ctx) => {
  const target = ctx.hub?.stale ? offeredTarget(ctx.hub) : undefined;
  return target && !ctx.hubRunning ? [{ kind: "hub-update", target }] : [];
};

function nodesToUpdate(ctx: BannerContext): { id: string; name: string; target: string }[] {
  return ctx.okNodes().flatMap((host) => {
    const target = offeredTarget(host);
    return host.stale && target && !ctx.isRunning(host.id) ? [{ id: host.id, name: host.name, target }] : [];
  });
}

// A node can only be updated to the version of the hub. While the hub is behind the latest release, the nodes that
// are behind it too (and are not offered an update) wait for the hub update. They are named so that none looks forgotten.
function nodesWaitingForHub(ctx: BannerContext, offered: { id: string }[]): string[] {
  const latest = ctx.hub?.target;
  if (!ctx.hub?.stale || !latest) return [];
  return ctx
    .okNodes()
    .filter(
      (host) =>
        !offered.some((node) => node.id === host.id) &&
        !ctx.isRunning(host.id) &&
        (isBehind(host.version, latest) || isBehind(host.clientVersion, latest)),
    )
    .map((host) => host.name);
}

const nodeUpdateItems: Section = (ctx) => {
  if (ctx.hubRunning) return [];
  const offered = nodesToUpdate(ctx);
  const waiting = nodesWaitingForHub(ctx, offered);
  const items: BannerItem[] = [];
  if (offered.length) items.push({ kind: "node-update", hosts: offered });
  if (waiting.length) items.push({ kind: "nodes-after-hub", hosts: waiting });
  return items;
};

const hubLocalBuildItems: Section = (ctx) =>
  ctx.hub && unknownVersion(ctx.hub.version) ? [{ kind: "hub-local-build" }] : [];

const byHandItems: Section = (ctx) =>
  [...ctx.byHand].map(([id, message]): BannerItem => ({ kind: "by-hand", host: ctx.nameOf(id), message }));

const offlineAfterHubUpdateItems: Section = (ctx) => {
  const entry = ctx.entries.find((hostEntry) => hostEntry.id === "local")?.entry;
  if (entry?.status !== "updated" || !entry.finishedAt) return [];
  const age = ctx.now.getTime() - Date.parse(entry.finishedAt);
  const offline = ctx.hosts.filter((host) => host.status === "offline").map((host) => host.name);
  return age <= OFFLINE_WINDOW_MS && offline.length ? [{ kind: "offline-after-hub-update", hosts: offline }] : [];
};

function failedItem(ctx: BannerContext, { id, entry }: HostEntry): BannerItem[] {
  const host = ctx.nameOf(id);
  if (entry.status === "failed" || entry.status === "unknown")
    return entry.error ? [{ kind: "failed", host, error: entry.error, id }] : [];
  if (entry.status === "rolled back") return [{ kind: "failed", host, error: entry.error || ROLLED_BACK, id }];
  return [];
}

const failedItems: Section = (ctx) =>
  ctx.entries.filter(({ id }) => !ctx.byHand.has(id)).flatMap((hostEntry) => failedItem(ctx, hostEntry));

// A part of an update failed while the update went on (for example the authentik blueprint).
const warningItems: Section = (ctx) =>
  ctx.entries.flatMap(({ id, entry }): BannerItem[] =>
    entry.warning && entry.status !== "running"
      ? [
          {
            kind: "warning",
            host: ctx.nameOf(id),
            warning: entry.warning,
            id,
            ...(entry.authentikCheck === undefined ? {} : { waiting: true }),
          },
        ]
      : [],
  );

// The binary update never rewrites the service definition. A node that reports an older one needs install.ps1 again.
const reinstallItems: Section = (ctx) => {
  const hosts = ctx
    .okNodes()
    .filter((host) => host.definition && host.definition.installed < host.definition.required)
    .map((host) => host.name);
  return hosts.length ? [{ kind: "reinstall-service", hosts }] : [];
};

const latestUnknownItems: Section = (ctx) => (ctx.latestError ? [{ kind: "latest-unknown" }] : []);

// The order of the sections is the order of the items in the banner.
const SECTIONS: Section[] = [
  updatingItems,
  hubUpdateItems,
  nodeUpdateItems,
  hubLocalBuildItems,
  byHandItems,
  offlineAfterHubUpdateItems,
  failedItems,
  warningItems,
  reinstallItems,
  latestUnknownItems,
];

export function bannerModel(options: BannerOptions): BannerItem[] {
  const ctx = new BannerContext(options);
  return SECTIONS.flatMap((section) => section(ctx));
}

export function bannerKey(item: BannerItem): string {
  switch (item.kind) {
    case "hub-update":
      return `hub-update:${item.target}`;
    case "node-update":
      return `node-update:${item.hosts
        .map((host) => `${host.id}@${host.target}`)
        .sort()
        .join(",")}`;
    case "nodes-after-hub":
      return `after-hub:${[...item.hosts].sort().join(",")}`;
    case "updating":
      return `updating:${item.host}`;
    case "by-hand":
      return `by-hand:${item.host}`;
    case "offline-after-hub-update":
      return `offline:${[...item.hosts].sort().join(",")}`;
    case "reinstall-service":
      return `reinstall:${[...item.hosts].sort().join(",")}`;
    case "warning":
      return `warning:${item.id}:${item.warning}`;
    case "failed":
      return `failed:${item.id ?? ""}:${item.host}:${item.error}`;
    default:
      return item.kind;
  }
}

// Errors of update calls made from this page, by host name. A call error is dropped when the model already reports
// the host (failed, by-hand, updating); the rest are shown as failed items. The final list has unique keys.
export function mergeCallErrors(items: BannerItem[], callErrors: Record<string, CallError>): BannerItem[] {
  const reported = new Set<string>();

  for (const item of items) {
    if (item.kind === "failed" || item.kind === "by-hand") reported.add(item.host);
    if (item.kind === "updating") reported.add(item.name);
  }

  const out = [...items];
  for (const [host, callError] of Object.entries(callErrors))
    if (!reported.has(host)) out.push({ kind: "failed", host, error: callError.error });
  const seen = new Set<string>();
  return out.filter((item) => {
    const key = bannerKey(item);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export type CallError = { error: string; at: number };

// The host finished an update after the call was made: the call error is out of date.
function finishedAfter(updateEntry: UpdateEntry | undefined, callError: CallError): boolean {
  if (updateEntry?.status !== "updated" && updateEntry?.status !== "up-to-date") return false;
  return Date.parse(updateEntry.finishedAt ?? updateEntry.startedAt) > callError.at;
}

// A call error is kept while the host is still stale, does not run an update and did not finish one after the call.
function callErrorHolds(callError: CallError, hostInfo: HostInfo | undefined, updates: UpdateEntry[], now: Date) {
  if (!hostInfo?.stale) return false;
  const updateEntry = lastEntry(updates, hostInfo.id);
  return !isRunning(updateEntry, now) && !finishedAfter(updateEntry, callError);
}

// Drops call errors that are out of date: the host finished an update after the call, is no longer stale, or runs a new update.
export function pruneCallErrors(
  callErrors: Record<string, CallError>,
  hosts: HostInfo[],
  updates: UpdateEntry[],
  now: Date,
): Record<string, CallError> {
  const kept = Object.entries(callErrors).filter(([name, callError]) =>
    callErrorHolds(
      callError,
      hosts.find((host) => host.name === name),
      updates,
      now,
    ),
  );
  return Object.fromEntries(kept);
}
