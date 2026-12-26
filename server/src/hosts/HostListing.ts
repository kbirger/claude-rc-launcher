import type { Hono } from "hono";
import { isHubOnly } from "../config";
import type { Config } from "../config";
import { LOCAL_HOST } from "../shared/hostid";
import { isObject } from "../shared/requests";
import { installableRelease, isStale, normalizeVersion, releaseOf, stalestVersion } from "../shared/versions";
import type { LatestRelease } from "../updates";
import { HostError } from "./client";
import type { HostFailure } from "./client";
import type { HostEntry } from "./HostRegistry";

export interface HostInfo {
  id: string;
  name: string;
  status: "ok" | "offline" | "error";
  error?: string;
  source?: "config" | "managed";
  version?: string;
  clientVersion?: string;
  noClient?: true;
  platform?: string;
  definition?: { installed: number; required: number };
  stale: boolean;
  target?: string;
  sessions?: boolean;
  /** Set on `local` when the hub runs no sessions of its own: the entry is only the hub process and its update. */
  hubOnly?: true;
}

/** The longest a cached latest release is trusted before the host list asks for a new one (as in `createLatestRelease`). */
const LATEST_MAX_AGE_MS = 300_000;
const OFFLINE: HostFailure[] = ["unreachable", "timeout"];

/** The oldest known version among the `clients` of a node's `/node` body, or undefined. */
function clientVersionOf(body: unknown): string | undefined {
  if (!isObject(body) || !Array.isArray(body.clients)) return undefined;
  return stalestVersion(
    body.clients.map((client) => (isObject(client) && typeof client.version === "string" ? client.version : undefined)),
  );
}

/** The version that the node reports for itself. */
const versionOf = (body: unknown): string | undefined =>
  isObject(body) && typeof body.version === "string" ? body.version : undefined;

/** The platform that the node reports (`win32`, `linux`), at most 20 characters. */
const platformOf = (body: unknown): string | undefined =>
  isObject(body) && typeof body.platform === "string" ? body.platform.slice(0, 20) : undefined;

const isVersionNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 9999;

/** The service definition version that a node reports. Only two whole numbers from 0 to 9999 count. */
const definitionOf = (body: unknown): { installed: number; required: number } | undefined => {
  const definition = isObject(body) ? body.definition : undefined;
  return isObject(definition) && isVersionNumber(definition.installed) && isVersionNumber(definition.required)
    ? { installed: definition.installed, required: definition.required }
    : undefined;
};

/** True when the `/node` body lists no client at all: `clients` is an empty array. */
const noClientOf = (body: unknown): boolean =>
  isObject(body) && Array.isArray(body.clients) && body.clients.length === 0;

/** `stale` and `target` of a host: stale only when `target` is known and the host or its clients are older. */
function staleness(
  target: string | undefined,
  version: string | undefined,
  clientVersion: string | undefined,
): { stale: boolean; target?: string } {
  if (target === undefined) return { stale: false };
  return { stale: isStale(version, target) || isStale(clientVersion, target), target };
}

/** The entry of a node that answered with its `/node` body. */
function okInfo(entry: HostEntry, body: unknown, hubTarget: string | undefined): HostInfo {
  const version = versionOf(body);
  const clientVersion = clientVersionOf(body);
  const platform = platformOf(body);
  const definition = definitionOf(body);
  return {
    id: entry.host.id,
    name: entry.host.name,
    status: "ok",
    source: entry.source,
    ...(version !== undefined ? { version } : {}),
    ...(clientVersion !== undefined ? { clientVersion } : {}),
    ...(noClientOf(body) ? { noClient: true as const } : {}),
    ...(platform ? { platform } : {}),
    ...(definition ? { definition } : {}),
    ...staleness(hubTarget, version, clientVersion),
  };
}

/** The entry of a node whose call failed. */
function failedInfo(entry: HostEntry, error: unknown): HostInfo {
  const base = { id: entry.host.id, name: entry.host.name };
  if (!(error instanceof HostError))
    return { ...base, status: "error", error: "bad response", source: entry.source, stale: false };
  return {
    ...base,
    status: OFFLINE.includes(error.reason) ? "offline" : "error",
    error: error.reason,
    source: entry.source,
    stale: false,
  };
}

export interface HostListingDeps {
  cfg: Config;
  local: Hono;
  registry: { list(): HostEntry[] };
  probeTimeoutMs: number;
  /** The hub's own version. */
  hubVersion: string;
  latest?: { peek(): LatestRelease | undefined; get(): Promise<LatestRelease> };
  /** Whether a host has session files, from the hub store. Without it a host entry has no `sessions` field. */
  sessionsAvailable?: (host: string) => boolean;
}

/** The host list of the web page: the hub itself and every node of the registry, each with its version and its state. */
export class HostListing {
  constructor(private readonly deps: HostListingDeps) {}

  async list(): Promise<HostInfo[]> {
    const cachedLatest = this.refreshLatest();
    // A node can only install a release, so a local-build hub is the target through the release it is based on.
    // A test-build hub is no target: its base can be a release that is not published yet.
    const hubTarget = installableRelease(this.deps.hubVersion);
    const probed = await Promise.all(this.deps.registry.list().map((entry) => this.probe(entry, hubTarget)));
    const rest = probed.map((entry) => ({ ...entry, ...this.sessionsOf(entry.id) }));
    return [await this.localInfo(cachedLatest), ...rest];
  }

  /** The cached latest release. The host list never waits on GitHub: it refreshes a stale cache in the background. */
  private refreshLatest(): LatestRelease | undefined {
    const { latest } = this.deps;
    const cachedLatest = latest?.peek();
    if (latest && (!cachedLatest || Date.now() - Date.parse(cachedLatest.checkedAt) > LATEST_MAX_AGE_MS))
      void latest.get().catch(() => {});
    return cachedLatest;
  }

  private sessionsOf(id: string): { sessions?: boolean } {
    const { sessionsAvailable } = this.deps;
    return sessionsAvailable ? { sessions: sessionsAvailable(id) } : {};
  }

  private async probe(entry: HostEntry, hubTarget: string | undefined): Promise<HostInfo> {
    const { host: hostConfig, client, source } = entry;

    try {
      const reply = await client.call("GET", "/api/node", { timeoutMs: this.deps.probeTimeoutMs });
      if (reply.status === 200) return okInfo(entry, reply.body, hubTarget);
      return { id: hostConfig.id, name: hostConfig.name, status: "error", error: "bad response", source, stale: false };
    } catch (error) {
      return failedInfo(entry, error);
    }
  }

  private async localInfo(cachedLatest: LatestRelease | undefined): Promise<HostInfo> {
    const { cfg, hubVersion } = this.deps;
    const latestVersion = cachedLatest ? normalizeVersion(cachedLatest.version) : undefined;
    const localTarget = releaseOf(latestVersion);
    if (isHubOnly(cfg)) return this.hubOnlyInfo(localTarget);
    const localBody = await this.localNodeBody();
    const localClient = clientVersionOf(localBody);
    const localPlatform = platformOf(localBody);
    return {
      id: "local",
      name: cfg.name,
      status: "ok",
      version: hubVersion,
      ...(localClient !== undefined ? { clientVersion: localClient } : {}),
      ...(noClientOf(localBody) ? { noClient: true as const } : {}),
      ...(localPlatform ? { platform: localPlatform } : {}),
      ...staleness(localTarget, hubVersion, localClient),
      ...this.sessionsOf("local"),
    };
  }

  /** The entry of a hub that runs no sessions: its version and its update. No client works there, so none is missing. */
  private hubOnlyInfo(target: string | undefined): HostInfo {
    const { cfg, hubVersion } = this.deps;
    return {
      id: LOCAL_HOST,
      name: cfg.name,
      status: "ok",
      version: hubVersion,
      ...staleness(target, hubVersion, undefined),
      sessions: false,
      hubOnly: true,
    };
  }

  /** The `/node` body of the hub itself. The host list does not fail without it. */
  private async localNodeBody(): Promise<unknown> {
    try {
      return await (await this.deps.local.request("/node")).json();
    } catch (caught) {
      console.error(`local client version failed: ${caught instanceof Error ? caught.message : String(caught)}`);
      return undefined;
    }
  }
}
