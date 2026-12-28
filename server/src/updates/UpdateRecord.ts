import { readFile } from "node:fs/promises";
import path from "node:path";
import type { HubBus } from "../hosts";
import { writeAtomic } from "../shared/atomicwrite";
import { HostPlatform } from "../shared/HostPlatform";
import { isObject } from "../shared/requests";
import { CURRENT_CHECK } from "./updater";
import type { AuthentikCheck } from "./updater";
import type { UpdateEntry } from "#contracts/hubEvents";

export type { UpdateEntry } from "#contracts/hubEvents";

const FILE = "updates.json";
const STATUSES: readonly string[] = ["running", "updated", "up-to-date", "failed", "rolled back", "unknown"];

/**
 * The last update of each machine, kept in `<stateDir>/updates.json`. The hub owns the file and writes it
 * atomically. A missing or corrupt file loads as an empty list, and the next `set` replaces it.
 */
export class UpdateRecord {
  private chain: Promise<unknown> = Promise.resolve();

  private constructor(
    private entries: UpdateEntry[],
    private dir: string,
    private now: () => Date,
    private readonly bus?: Pick<HubBus, "publish">,
  ) {}

  /** `bus` gets `update.entry` after each change. Without it, the changes go nowhere. */
  static async load(options: {
    stateDir: string;
    now?: () => Date;
    bus?: Pick<HubBus, "publish">;
  }): Promise<UpdateRecord> {
    const file = path.join(options.stateDir, FILE);
    let text: string | undefined;

    try {
      text = await readFile(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        throw new Error(`cannot read ${file}: ${(error as Error).message}`);
    }

    const entries = text === undefined ? [] : entriesOf(text);
    return new UpdateRecord(entries, options.stateDir, options.now ?? (() => new Date()), options.bus);
  }

  list(): UpdateEntry[] {
    return this.entries.map((updateEntry) => ({ ...updateEntry }));
  }

  set(updateEntry: UpdateEntry): Promise<void> {
    return this.locked(() => this.apply(updateEntry));
  }

  /** Writes `e` only when `allow(current entry of that host)` says so; the check and the write cannot be split by another `set`. */
  setIf(updateEntry: UpdateEntry, allow: (current: UpdateEntry | undefined) => boolean): Promise<boolean> {
    return this.locked(async () => {
      const cur = this.entries.find((existing) => existing.host === updateEntry.host);
      if (!allow(cur ? { ...cur } : undefined)) return false;
      await this.apply(updateEntry);
      return true;
    });
  }

  /** After a hub restart: a `running` entry of a node can no longer be followed. Writes only what changes. */
  markStaleRunning(reason = "the hub restarted while the update ran"): Promise<void> {
    return this.locked(async () => {
      for (const updateEntry of this.entries.filter(
        (response) => response.host !== "local" && response.status === "running",
      )) {
        await this.apply({ ...updateEntry, status: "unknown", error: reason, finishedAt: this.now().toISOString() });
      }
    });
  }

  /** After a hub restart: settle a `running` entry of the hub itself. Writes only when it changes an entry. */
  reconcileHub(currentVersion: string): Promise<void> {
    return this.locked(async () => {
      const updateEntry = this.entries.find((updateEntry) => updateEntry.host === "local");
      if (updateEntry?.status !== "running") return;
      const finishedAt = this.now().toISOString();
      await this.apply(
        currentVersion !== updateEntry.from
          ? { ...updateEntry, status: "updated", to: currentVersion, finishedAt }
          : { ...updateEntry, status: "rolled back", finishedAt },
      );
    });
  }

  /**
   * The end of the later authentik checks of a host: the warning goes away, or the error replaces it. A result of other
   * checks than those of the entry changes nothing, so an update that came after them keeps its own warning. The
   * error of a `CURRENT_CHECK` also comes on an entry without a warning.
   */
  finishAuthentikCheck(host: string, result: AuthentikCheck): Promise<void> {
    return this.locked(async () => {
      const cur = this.entries.find((existing) => existing.host === host);
      if (!cur || !settles(result, cur)) return;
      const { warning: _warning, authentikCheck: _check, ...rest } = cur;
      await this.apply(result.error === undefined ? rest : { ...rest, warning: `authentik: ${result.error}` });
    });
  }

  private async apply(updateEntry: UpdateEntry): Promise<void> {
    updateEntry = clean(updateEntry);
    const next = [...this.entries.filter((existing) => existing.host !== updateEntry.host), updateEntry];
    await HostPlatform.current().makePrivateDir(this.dir);
    await writeAtomic(path.join(this.dir, FILE), JSON.stringify({ updates: next }, null, 2) + "\n", 0o600);
    this.entries = next;
    // A copy: a subscriber that changes it does not change the record.
    this.bus?.publish("update.entry", { ...updateEntry });
  }

  private locked<Value>(fn: () => Promise<Value>): Promise<Value> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => {});
    return run;
  }
}

/** Whether a result of authentik checks is about the warning of the entry. */
function settles(result: AuthentikCheck, { authentikCheck, status, warning }: UpdateEntry): boolean {
  if (result.id !== CURRENT_CHECK) return authentikCheck === result.id;
  if (status === "running") return false;
  return warning === undefined ? result.error !== undefined : warning.startsWith("authentik: ");
}

const REQUIRED_TEXTS = ["host", "startedAt", "startedBy", "from"] as const;
const OPTIONAL_TEXTS = ["finishedAt", "to", "error", "step", "stepDetail", "warning", "authentikCheck"] as const;

function valid(value: unknown): value is UpdateEntry {
  return (
    isObject(value) &&
    REQUIRED_TEXTS.every((field) => typeof value[field] === "string") &&
    typeof value.status === "string" &&
    STATUSES.includes(value.status) &&
    OPTIONAL_TEXTS.every((field) => value[field] === undefined || typeof value[field] === "string")
  );
}

/** The valid entries of the file text. A corrupt file gives none, and the next set replaces it. */
function entriesOf(text: string): UpdateEntry[] {
  try {
    const parsed: unknown = JSON.parse(text);
    if (!isObject(parsed) || !Array.isArray(parsed.updates)) return [];
    const candidates: unknown[] = parsed.updates;
    return candidates.filter(valid).map(clean);
  } catch {
    return [];
  }
}

/** The step fields of an entry. Only a running entry keeps them. */
function stepFields({ status, step, stepDetail }: UpdateEntry): Pick<UpdateEntry, "step" | "stepDetail"> {
  if (status !== "running") return {};
  return {
    ...(step !== undefined ? { step } : {}),
    ...(stepDetail !== undefined ? { stepDetail } : {}),
  };
}

/** Keep only the known fields. A final status drops `step` and `stepDetail`. */
function clean(updateEntry: UpdateEntry): UpdateEntry {
  const { host, startedAt, finishedAt, startedBy, from, to, status, error, warning, authentikCheck } = updateEntry;
  return {
    host,
    startedAt,
    ...(finishedAt !== undefined ? { finishedAt } : {}),
    startedBy,
    from,
    ...(to !== undefined ? { to } : {}),
    status,
    ...(error !== undefined ? { error } : {}),
    ...(warning !== undefined ? { warning } : {}),
    ...(authentikCheck !== undefined ? { authentikCheck } : {}),
    ...stepFields(updateEntry),
  };
}
