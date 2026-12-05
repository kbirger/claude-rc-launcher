import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import type { HostConfig } from "../config";
import { writeAtomic } from "../shared/atomicwrite";
import { HOST_ID_RE } from "../shared/hostid";
import { HostPlatform } from "../shared/HostPlatform";
import { HttpError } from "../shared/HttpError";
import type { HostClient } from "./client";
import { MANAGED_HOSTS_FILE, ManagedHostsLoader } from "./ManagedHostsLoader";

export interface HostEntry {
  host: HostConfig;
  client: HostClient;
  source: "config" | "managed";
}
/** A change of the list. `renamed` keeps the id and the client: only the display name is new. */
export interface HostChange {
  type: "added" | "removed" | "renamed";
  id: string;
}

const COMMENT = "Owned by claude-rc-launcher. Do not edit by hand. Put hand-written hosts in config.toml.";

interface Stored {
  id: string;
  name: string;
  url: string;
  server_name?: string;
}
interface Store {
  dir: string;
  makeClient: (hostConfig: HostConfig) => HostClient;
}

/**
 * The hosts the hub can reach: the static ones from `config.toml` plus the managed ones that the CLI adds at run
 * time. Managed hosts live in `<stateDir>/managed-hosts.json` and `<stateDir>/pins/<id>.pem`. The hub owns those
 * files, writes them atomically and never re-reads them after startup.
 */
export class HostRegistry {
  private chain: Promise<unknown> = Promise.resolve();
  private subs = new Set<(event: HostChange) => void>();

  private constructor(
    private entries: HostEntry[],
    private store?: Store,
  ) {}

  /** No persistence: only the static hosts. */
  static memory(hosts: HostConfig[], clients: Map<string, HostClient>): HostRegistry {
    return new HostRegistry(staticEntries(hosts, clients));
  }

  static async load(options: {
    stateDir: string;
    hosts: HostConfig[];
    clients: Map<string, HostClient>;
    makeClient: (hostConfig: HostConfig) => HostClient;
  }): Promise<HostRegistry> {
    const entries = staticEntries(options.hosts, options.clients);
    const loader = new ManagedHostsLoader(options.stateDir, options.makeClient);
    entries.push(...(await loader.load(new Set(entries.map((hostEntry) => hostEntry.host.id)))));
    return new HostRegistry(entries, { dir: options.stateDir, makeClient: options.makeClient });
  }

  /** Runs `fn` after `add`, `remove` or `rename` has changed the list. A throwing listener does not break the others. Returns the unsubscribe function. */
  onChange(fn: (event: HostChange) => void): () => void {
    this.subs.add(fn);
    return () => void this.subs.delete(fn);
  }

  private notify(type: HostChange["type"], id: string): void {
    for (const fn of [...this.subs]) {
      try {
        fn({ type, id });
      } catch {
        // one bad listener must not stop the others
      }
    }
  }

  list(): HostEntry[] {
    return [...this.entries];
  }

  get(id: string): HostEntry | undefined {
    return this.entries.find((hostEntry) => hostEntry.host.id === id);
  }

  add(hostConfig: HostConfig): Promise<void> {
    return this.locked(async () => {
      if (!this.store) throw new HttpError(501, "this registry cannot store hosts");
      if (hostConfig.id === "local") throw new HttpError(409, 'host id "local" is reserved');
      if (!HOST_ID_RE.test(hostConfig.id)) throw new HttpError(400, `host id must match ${HOST_ID_RE.source}`);
      if (this.get(hostConfig.id)) throw new HttpError(409, `host ${hostConfig.id} already exists`);
      const pin = path.join(this.store.dir, "pins", `${hostConfig.id}.pem`);
      await ensureDirs(this.store.dir);
      await writeAtomic(pin, hostConfig.ca, 0o644);
      const next: HostEntry[] = [
        ...this.entries,
        { host: hostConfig, client: this.store.makeClient(hostConfig), source: "managed" },
      ];

      try {
        await this.persist(next);
      } catch (error) {
        await rm(pin, { force: true });
        throw error;
      }

      this.entries = next;
      this.notify("added", hostConfig.id);
    });
  }

  remove(id: string): Promise<void> {
    return this.locked(async () => {
      const response = this.get(id);
      if (!response) throw new HttpError(404, "unknown host");
      if (response.source === "config")
        throw new HttpError(409, `host ${id} is defined in config.toml. Edit that file to remove it`);
      if (!this.store) throw new HttpError(501, "this registry cannot store hosts");
      const next = this.entries.filter((hostEntry) => hostEntry !== response);
      await this.persist(next);
      this.entries = next;
      this.notify("removed", id);
      await rm(path.join(this.store.dir, "pins", `${id}.pem`), { force: true });
    });
  }

  /** Changes the display name of a managed host. The id, the URL and the pinned certificate stay: other records are keyed by the id. */
  rename(id: string, name: string): Promise<HostEntry> {
    return this.locked(async () => {
      const response = this.get(id);
      if (!response) throw new HttpError(404, "unknown host");
      if (response.source === "config")
        throw new HttpError(409, `host ${id} is defined in config.toml. Edit that file to rename it`);
      if (!this.store) throw new HttpError(501, "this registry cannot store hosts");
      const renamed: HostEntry = { ...response, host: { ...response.host, name } };
      const next = this.entries.map((hostEntry) => (hostEntry === response ? renamed : hostEntry));
      await this.persist(next);
      this.entries = next;
      this.notify("renamed", id);
      return renamed;
    });
  }

  private async persist(entries: HostEntry[]): Promise<void> {
    const hosts: Stored[] = entries
      .filter((hostEntry) => hostEntry.source === "managed")
      .map((hostEntry) => ({
        id: hostEntry.host.id,
        name: hostEntry.host.name,
        url: hostEntry.host.url,
        ...(hostEntry.host.serverName ? { server_name: hostEntry.host.serverName } : {}),
      }));
    const { store } = this;
    if (!store) throw new HttpError(501, "this registry cannot store hosts");
    await ensureDirs(store.dir);
    await writeAtomic(
      path.join(store.dir, MANAGED_HOSTS_FILE),
      JSON.stringify({ _comment: COMMENT, hosts }, null, 2) + "\n",
      0o600,
    );
  }

  private locked<Value>(fn: () => Promise<Value>): Promise<Value> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => {});
    return run;
  }
}

function staticEntries(hosts: HostConfig[], clients: Map<string, HostClient>): HostEntry[] {
  return hosts.flatMap((host) => {
    const client = clients.get(host.id);
    return client ? [{ host, client, source: "config" as const }] : [];
  });
}

async function ensureDirs(dir: string): Promise<void> {
  const host = HostPlatform.current();
  await host.makePrivateDir(dir);
  await mkdir(path.join(dir, "pins"), { recursive: true, mode: 0o700 });
  await host.chmod(path.join(dir, "pins"), 0o700);
}
