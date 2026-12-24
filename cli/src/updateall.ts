import type { HostInfo } from "../../server/src/hosts/api/forward";
import { VERSION } from "../../server/src/shared/version";
import { RELEASE_TAG_RE } from "../../server/src/updates/release";
import type { ClientResult, ComponentResult, UpdateReport } from "../../server/src/updates/updater";
import type { Flags } from "./args";
import { ExitError } from "./creds";
import { sanitizeLine, table } from "./format";
import { HubError } from "./hub";
import type { HubClient } from "./hub";
import { isObject } from "./json";
import { hostSys } from "./nodesetup";
import type { Sys } from "./nodesetup";
import { selfUpdate } from "./update";
import type { HostLogLine } from "#contracts/hubEvents";

/** The hub forwards POST /update with 180 s and the server allows 190 s for update routes: wait longer than both. */
const UPDATE_TIMEOUT_MS = 200_000;
const POLL_TIMEOUT_MS = 5_000;
const POLL_EVERY_MS = 2_000;
const POLL_FOR_MS = 90_000;
const TOO_OLD = "cannot update remotely (node too old: run claude-rc node update on it once)";

export interface UpdateRow {
  machine: string;
  before: string;
  after: string;
  clients: string;
  status: string;
}

const OK = new Set(["updated", "up-to-date"]);

/** `--binary` cannot go to other machines: each one downloads its own release build. */
export function checkAllNodesFlags(flags: Flags, form = "--all-nodes"): void {
  if (flags.binary)
    throw new ExitError(
      `--binary does not apply to update ${form}: every machine downloads its build from the release. Use --release <tag>`,
      1,
    );

  if (flags.release !== undefined && !RELEASE_TAG_RE.test(flags.release)) {
    throw new ExitError(`--release must be a version tag such as v1.2.3 (got "${flags.release}")`, 1);
  }
}

/**
 * The ids of `--node a,b` in the order given. An empty list or id, a duplicate, and `--all-nodes` together with
 * `--node` are usage errors. Whether an id exists is checked later against the host list of the hub.
 */
export function parseNodeIds(flags: Flags): string[] {
  if (flags["all-nodes"]) throw new ExitError("--node and --all-nodes cannot be used together. Use one of them", 1);
  const ids = (flags.node ?? "").split(",").map((id) => id.trim());

  if (ids.some((id) => id === "")) {
    throw new ExitError("--node needs node ids separated by commas without empty parts, for example --node a,b", 1);
  }

  const repeated = ids.find((id, index) => ids.indexOf(id) !== index);
  if (repeated !== undefined) throw new ExitError(`the node id "${repeated}" is named more than once in --node`, 1);
  return ids;
}

const hostPath = (id: string) => `/cli/api/hosts/${encodeURIComponent(id)}`;

function clientText(clientResult: ClientResult): string {
  if (clientResult.status === "updated")
    return `${clientResult.path}: updated${clientResult.from || clientResult.to ? ` ${clientResult.from ?? "?"} -> ${clientResult.to ?? "?"}` : ""}`;
  if (clientResult.status === "failed") return `${clientResult.path}: failed`;
  return `${clientResult.path}: up-to-date`;
}

/** The version that the node reports now, or `undefined` when it gives none or the call fails. */
async function runningVersion(hub: HubClient, id: string): Promise<string | undefined> {
  try {
    const node = await hub.request<{ version?: string } | undefined>("GET", `${hostPath(id)}/node`, undefined, {
      timeoutMs: POLL_TIMEOUT_MS,
    });
    return typeof node?.version === "string" ? node.version : undefined;
  } catch (error) {
    if (!(error instanceof ExitError)) throw error;
    return undefined;
  }
}

/** Polls GET .../node until the version differs from `from`, or 90 seconds pass. Errors are expected while it restarts. */
async function waitForNewVersion(
  hub: HubClient,
  sys: Sys,
  id: string,
  from: string,
): Promise<{ status: "updated" | "rolled back" | "no answer"; version?: string }> {
  const deadline = sys.now() + POLL_FOR_MS;
  let last: string | undefined;

  while (sys.now() < deadline) {
    await sys.sleep(POLL_EVERY_MS);

    last = await runningVersion(hub, id);
    if (last !== undefined && last !== from) return { status: "updated", version: last };
  }

  // The node runs again, with the old version: the watchdog put the previous binary back.
  return last === from ? { status: "rolled back", version: from } : { status: "no answer" };
}

/** What a node of any age answers to an update. An older node can leave out `from` and `clients`. */
type HubReport = Omit<UpdateReport, "from" | "clients"> & { from?: string; clients?: ClientResult[] };

/** The answer of a node to an update: its report, or the status text of a row when the call failed. */
type UpdateAnswer = { report: HubReport } | { failure: string };

/**
 * The status of a row when some client binaries or the sudo helper on the node failed to update. Both stay as they
 * were, and the rest of the node can still be updated.
 */
function clientFailureOf(clients: ClientResult[], helper?: ComponentResult): string | undefined {
  const failed = clients
    .filter((clientResult) => clientResult.status === "failed")
    .map((clientResult) => `${clientResult.path}: ${clientResult.error ?? "unknown error"}`);
  if (helper?.status === "failed") failed.push(`sudo helper: ${helper.error ?? "unknown error"}`);
  return failed.length === 0 ? undefined : `failed (${failed.join("; ")})`;
}

/**
 * The line that says the node left its sudo helper as it was, such as a single-user node, which cannot write the
 * root helper. The row stays `updated`, so this line is the only place that shows it.
 */
function skippedHelperLine(id: string, helper?: ComponentResult): string | undefined {
  if (helper?.status !== "skipped" || !helper.detail) return undefined;
  return `${id}: sudo helper not updated: ${helper.detail}`;
}

/** Updates one node through the hub and turns its answer into a row of the result table. */
class NodeUpdater {
  constructor(
    private readonly hub: HubClient,
    private readonly sys: Sys,
    private readonly release: string | undefined,
    private readonly out: (value: string) => void,
  ) {}

  async update(hostInfo: HostInfo): Promise<UpdateRow> {
    const row: UpdateRow = {
      machine: hostInfo.id,
      before: hostInfo.version ?? "?",
      after: "",
      clients: "",
      status: "",
    };
    if (hostInfo.status !== "ok")
      return { ...row, status: `skipped (${hostInfo.status}${hostInfo.error ? `: ${hostInfo.error}` : ""})` };
    this.out(`updating ${hostInfo.id} ...`);
    const answer = await this.requestUpdate(hostInfo.id);
    if ("failure" in answer) return { ...row, status: answer.failure };
    const { report } = answer;
    row.before = report.from ?? row.before;
    row.after = row.before;
    row.clients = (report.clients ?? []).map(clientText).join(", ");
    this.noteSkippedHelper(hostInfo.id, report.helper);
    return this.rowOfReport(hostInfo.id, report, row);
  }

  /** Prints the line of a skipped sudo helper, when the node skipped it. */
  private noteSkippedHelper(id: string, helper?: ComponentResult): void {
    const line = skippedHelperLine(id, helper);
    if (line) this.out(line);
  }

  /** Posts the update. A node that is too old or a failed call is a row status, not an error. */
  private async requestUpdate(id: string): Promise<UpdateAnswer> {
    try {
      const report = await this.hub.request<HubReport>(
        "POST",
        `${hostPath(id)}/update`,
        this.release !== undefined ? { release: this.release } : {},
        { timeoutMs: UPDATE_TIMEOUT_MS },
      );
      return { report };
    } catch (error) {
      if (error instanceof HubError && error.status === 404) return { failure: TOO_OLD };
      if (error instanceof ExitError) return { failure: `failed (${error.message})` };
      throw error;
    }
  }

  private async rowOfReport(id: string, report: HubReport, row: UpdateRow): Promise<UpdateRow> {
    const { status } = report;
    const clientFailure = clientFailureOf(report.clients ?? [], report.helper);

    switch (status) {
      case "failed":
        return { ...row, status: `failed (${report.error ?? "unknown error"})` };
      case "up-to-date":
        return { ...row, status: clientFailure ?? "up-to-date" };
      case "clients-only":
        return { ...row, status: clientFailure ?? "updated" };
      case "restarting":
        return this.rowAfterRestart(id, report.from ?? row.before, row, clientFailure);
      default:
        return { ...row, status: `failed (unexpected answer: ${String(status)})` };
    }
  }

  /** The node restarts into the new version. The row says what the node runs when it answers again. */
  private async rowAfterRestart(
    id: string,
    from: string,
    row: UpdateRow,
    clientFailure: string | undefined,
  ): Promise<UpdateRow> {
    const forNewVersion = await waitForNewVersion(this.hub, this.sys, id, from);
    const after = forNewVersion.version ?? "?";
    if (forNewVersion.status === "updated") return { ...row, after, status: clientFailure ?? "updated" };
    return { ...row, after, status: forNewVersion.status };
  }
}

/** Updates this client binary through `claude-rc update` and turns its last message into a row. */
async function updateClient(flags: Flags, sys: Sys): Promise<UpdateRow> {
  const lines: string[] = [];
  const exe = sys.execPath ?? process.execPath;
  const row: UpdateRow = { machine: "client", before: VERSION, after: VERSION, clients: exe, status: "" };

  try {
    await selfUpdate({
      flags: { ...(flags.release !== undefined ? { release: flags.release } : {}) },
      out: (line) => lines.push(line),
      sys,
    });
  } catch (error) {
    if (error instanceof ExitError) return { ...row, status: `failed (${error.message})` };
    throw error;
  }

  const last = lines.at(-1) ?? "";
  const match = / from \S+ to (\S+) /.exec(last);
  if (match) return { ...row, after: match[1], status: "updated" };
  return { ...row, status: "up-to-date" };
}

const STREAM_WAIT_MS = 2_000;
const STREAM_READY_MS = 3_000;

export interface LogWatchOptions {
  hub: HubClient;
  sys: Sys;
  /** The machine that is being updated now, or `undefined` between machines. */
  current: () => string | undefined;
  print: (value: string) => void;
  signal: AbortSignal;
  /** Runs on the first event and when the open fails. */
  ready: () => void;
}

/** The text of a `log` event for the machine that is updated now, or `undefined` for any other event. */
function logLineOf(ev: { event?: string; data: string }, current: string | undefined): string | undefined {
  if (ev.event !== "log") return undefined;

  try {
    const parsed: unknown = JSON.parse(ev.data);
    if (!isObject(parsed)) return undefined;
    const { host, line }: { [Key in keyof HostLogLine]?: unknown } = parsed;
    if (typeof host === "string" && typeof line === "string" && host === current)
      return `[${host}] ${sanitizeLine(line)}`;
  } catch {
    /* a bad event is skipped */
  }

  return undefined;
}

/** The watcher of the hub log: one open stream at a time, reopened while the hub restarts. */
class LogWatcher {
  private downSince: number | undefined;
  private everOpened = false;

  constructor(private readonly options: LogWatchOptions) {}

  // TypeScript narrows `signal.aborted` to false inside the loop, but an abort can come during any await.
  private aborted(): boolean {
    return this.options.signal.aborted;
  }

  /** Reads one stream until it ends. Returns `false` when the run ended while it was open. */
  private async readStream(): Promise<boolean> {
    const { hub, signal, ready, current, print } = this.options;

    try {
      for await (const ev of hub.stream("/cli/api/events", { signal })) {
        if (this.aborted()) return false;
        this.everOpened = true;
        this.downSince = undefined;
        ready();
        const line = logLineOf(ev, current());
        if (line !== undefined) print(line);
      }
    } catch {
      /* handled by the caller */
    }

    return true;
  }

  /** Waits before the next try. The run may end during the wait: stop at once, so a sleeping watcher cannot keep the process open. */
  private pause(): Promise<void> {
    const { signal, sys } = this.options;

    return new Promise<void>((resolve) => {
      const done = () => {
        signal.removeEventListener("abort", done);
        resolve();
      };

      signal.addEventListener("abort", done, { once: true });
      void sys.sleep(STREAM_WAIT_MS).then(done, done);
    });
  }

  async run(): Promise<void> {
    const { sys, ready } = this.options;

    try {
      while (!this.options.signal.aborted) {
        if (!(await this.readStream())) return;
        ready();
        if (this.aborted() || !this.everOpened) return;
        this.downSince ??= sys.now();
        if (sys.now() - this.downSince > POLL_FOR_MS) return;
        await this.pause();
      }
    } finally {
      ready();
    }
  }
}

/**
 * Prints the `log` events of the hub for the machine that `current()` names, from the moment the stream opens (the
 * snapshot holds older lines and is ignored). A line of another machine, or one that arrives between two machines,
 * is dropped: it may be a replay after a hub restart or an update started from the web page. If the stream cannot be
 * opened (no route, an error), the watcher ends silently. A stream that opened and then ended, as when the hub
 * restarts, is reopened until it has been down for as long as the hub poll waits. `ready` runs on the first event
 * and when the open fails. Errors never escape.
 */
export function watchLogs(options: LogWatchOptions): Promise<void> {
  return new LogWatcher(options).run();
}

interface UpdateOptions {
  flags: Flags;
  hub: HubClient;
  out: (line: string) => void;
  err?: (line: string) => void;
  sys?: Sys;
}

/**
 * `claude-rc update --all-nodes`: updates every remote host the hub knows, then the hub itself (`local`, which
 * restarts and drops the connection), then this client. One failed machine does not stop the others.
 */
export async function updateAll(options: UpdateOptions): Promise<void> {
  checkAllNodesFlags(options.flags);
  await runUpdates(options, undefined);
}

/**
 * `claude-rc update --node a,b`: updates only the named remote nodes, in the order given. The hub and this client are
 * not touched. Every id is checked against the host list before the first update starts.
 */
export async function updateNodes(options: UpdateOptions): Promise<void> {
  const ids = parseNodeIds(options.flags);
  checkAllNodesFlags(options.flags, "--node");
  await runUpdates(options, ids);
}

/** The hosts that `--node` names, in the order given. Every id must be a known remote node. */
function selectNodes(hosts: HostInfo[], nodeIds: string[]): HostInfo[] {
  if (nodeIds.includes("local")) {
    throw new ExitError(
      "the hub (local) cannot be named in --node: the hub updates itself only through update --all-nodes",
      1,
    );
  }

  const unknown = nodeIds.filter((id) => !hosts.some((hostInfo) => hostInfo.id === id));

  if (unknown.length > 0) {
    const known = hosts.filter((hostInfo) => hostInfo.id !== "local").map((hostInfo) => hostInfo.id);
    throw new ExitError(
      `unknown node id${unknown.length > 1 ? "s" : ""}: ${unknown.join(", ")}. Known nodes: ${known.join(", ") || "none"}`,
      1,
    );
  }

  return nodeIds.flatMap((id) => hosts.filter((hostInfo) => hostInfo.id === id));
}

/** The hub itself. A hub that does not list itself is assumed to be fine. */
function hubHost(hosts: HostInfo[]): HostInfo {
  return (
    hosts.find((hostInfo) => hostInfo.id === "local") ?? {
      id: "local",
      name: "local",
      status: "ok" as const,
      stale: false,
    }
  );
}

/** One run of `update --all-nodes` or `update --node`: the machines one after the other, with the hub log shown. */
class UpdateRun {
  private readonly flags: Flags;
  private readonly sys: Sys;
  private readonly progress: (line: string) => void;
  private readonly updater: NodeUpdater;
  private readonly stop = new AbortController();
  private current: string | undefined;

  constructor(
    private readonly options: UpdateOptions,
    private readonly hosts: HostInfo[],
  ) {
    this.flags = options.flags;
    this.sys = options.sys ?? hostSys;
    this.progress = options.flags.json ? () => {} : options.out;
    this.updater = new NodeUpdater(options.hub, this.sys, options.flags.release, this.progress);
  }

  /** Starts the log watcher. It never rejects and never changes a result. It is not awaited: it may sleep between two attempts. */
  private startWatcher(): Promise<void> {
    const err =
      this.options.err ??
      ((line: string) => {
        console.error(line);
      });
    let ready!: () => void;
    const opened = new Promise<void>((res) => (ready = res));
    void watchLogs({
      hub: this.options.hub,
      sys: this.sys,
      current: () => this.current,
      print: this.flags.json ? err : this.options.out,
      signal: this.stop.signal,
      ready,
    }).catch(() => {});
    return opened;
  }

  /** Only lines of the machine being updated now are printed. `current` is unset between machines and for the client. */
  private async updateMachine(hostInfo: HostInfo): Promise<UpdateRow> {
    this.current = hostInfo.status === "ok" ? hostInfo.id : undefined;

    try {
      return await this.updater.update(hostInfo);
    } finally {
      this.current = undefined;
    }
  }

  /** Updates the machines in order. The hub and this client follow when no node was named. */
  async execute(selected: HostInfo[] | undefined): Promise<UpdateRow[]> {
    const rows: UpdateRow[] = [];
    const opened = this.startWatcher();

    try {
      // The GET is sent but not answered at once: wait for the first event so the first lines are not lost.
      await Promise.race([opened, this.sys.sleep(STREAM_READY_MS)]);
      for (const hostInfo of selected ?? this.hosts.filter((host) => host.id !== "local"))
        rows.push(await this.updateMachine(hostInfo));

      if (!selected) {
        rows.push(await this.updateMachine(hubHost(this.hosts)));
        this.progress("updating this client ...");
        rows.push(await updateClient(this.flags, this.sys));
      }
    } finally {
      this.stop.abort();
    }

    return rows;
  }
}

/** Prints the rows as JSON, or as a table with a hint for the machines that rolled back or did not answer. */
function printRows(rows: UpdateRow[], json: boolean, out: (line: string) => void): void {
  if (json) {
    out(JSON.stringify(rows, null, 2));
    return;
  }

  out(
    table([
      ["MACHINE", "BEFORE", "AFTER", "CLIENTS", "STATUS"],
      ...rows.map((updateRow) => [
        updateRow.machine,
        updateRow.before,
        updateRow.after,
        updateRow.clients,
        updateRow.status,
      ]),
    ]),
  );

  if (rows.some((updateRow) => updateRow.status === "rolled back" || updateRow.status === "no answer")) {
    out(
      "For a machine that rolled back or did not answer, read the service log on it: journalctl -u claude-rc-launcher " +
        "(on a single-user node, journalctl --user -u claude-rc-launcher as its account)",
    );
  }
}

async function runUpdates(options: UpdateOptions, nodeIds: string[] | undefined): Promise<void> {
  const hosts = await options.hub.request<HostInfo[]>("GET", "/cli/api/hosts");
  const selected = nodeIds ? selectNodes(hosts, nodeIds) : undefined;
  const rows = await new UpdateRun(options, hosts).execute(selected);
  printRows(rows, !!options.flags.json, options.out);
  const bad = rows.filter((updateRow) => !OK.has(updateRow.status)).length;
  if (bad > 0) throw new ExitError(`${bad} of ${rows.length} machines were not updated`, 1);
}
