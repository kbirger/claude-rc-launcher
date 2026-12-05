import type { Hono } from "hono";
import type { Config, HostConfig } from "../config/parse";
import { hostAdminApi } from "../hosts/api/admin";
import { hostsApi } from "../hosts/api/forward";
import { createForwardKit } from "../hosts/api/forwardkit";
import type { peekCertificate } from "../hosts/certpeek";
import type { HostClient } from "../hosts/client";
import { DownloadRelay } from "../hosts/DownloadRelay";
import { HostAuditLog } from "../hosts/HostAuditLog";
import { HostEnrollment } from "../hosts/HostEnrollment";
import { HostListing } from "../hosts/HostListing";
import type { HostRegistry } from "../hosts/HostRegistry";
import { UpdateRecorder } from "../hosts/UpdateRecorder";
import { VERSION } from "../shared/version";
import type { LatestRelease, UpdateRecord, UpdateTracker } from "../updates";

export interface ForwardingDeps {
  cfg: Config;
  local: Hono;
  registry: HostRegistry;
  probeTimeoutMs?: number;
  requestTimeoutMs?: number;
  latest?: { peek(): LatestRelease | undefined; get(): Promise<LatestRelease> };
  /** The hub's own version; only tests set it. */
  version?: string;
  /** Records each update: the record, its tracker and the call that reads the version of a node. */
  updates?: { record: UpdateRecord; tracker: UpdateTracker; probe(host: string): Promise<string | undefined> };
  /** Whether a host has session files, from the hub store. Without it a host entry has no `sessions` field. */
  sessionsAvailable?: (host: string) => boolean;
}

function updateRecorderFor({ updates }: ForwardingDeps, hubVersion: string): UpdateRecorder | undefined {
  return updates && new UpdateRecorder({ tracker: updates.tracker, probe: (host) => updates.probe(host), hubVersion });
}

/** The host routes of a hub. The browser API and the CLI API mount the same router. */
export function forwardingRouter(deps: ForwardingDeps) {
  const hubVersion = deps.version ?? VERSION;
  const { registry, local } = deps;
  const listing = new HostListing({
    cfg: deps.cfg,
    local,
    registry,
    probeTimeoutMs: deps.probeTimeoutMs ?? 3_000,
    hubVersion,
    ...(deps.latest ? { latest: deps.latest } : {}),
    ...(deps.sessionsAvailable ? { sessionsAvailable: deps.sessionsAvailable } : {}),
  });

  return hostsApi({
    local,
    registry,
    listing,
    audit: new HostAuditLog(),
    kit: createForwardKit({ registry, requestTimeoutMs: deps.requestTimeoutMs ?? 10_000 }),
    relay: new DownloadRelay(),
    recorder: updateRecorderFor(deps, hubVersion),
  });
}

/** The host management routes of the CLI. */
export function hostAdminRouter(deps: {
  registry: HostRegistry;
  makeClient: (hostConfig: HostConfig) => HostClient;
  peek?: typeof peekCertificate;
}) {
  return hostAdminApi({ registry: deps.registry, enrollment: new HostEnrollment(deps) });
}
