import { readFile } from "node:fs/promises";
import path from "node:path";
import type { HostConfig } from "../config";
import { HOST_ID_RE } from "../shared/hostid";
import { isObject } from "../shared/requests";
import type { HostClient } from "./client";
import type { HostEntry } from "./HostRegistry";

export const MANAGED_HOSTS_FILE = "managed-hosts.json";

interface StoredHost {
  id: string;
  name: string;
  url: string;
  server_name?: unknown;
}

function isStoredHost(value: unknown): value is StoredHost {
  return (
    isObject(value) &&
    typeof value.id === "string" &&
    HOST_ID_RE.test(value.id) &&
    value.id !== "local" &&
    typeof value.url === "string" &&
    typeof value.name === "string"
  );
}

const messageOf = (error: unknown) => (error as Error).message;

/**
 * Reads the managed hosts of the hub from `<stateDir>/managed-hosts.json` and their pinned certificates from
 * `<stateDir>/pins/<id>.pem`. A file that is not valid stops the start of the hub with a message that says what to do.
 */
export class ManagedHostsLoader {
  private readonly file: string;

  constructor(
    private readonly stateDir: string,
    private readonly makeClient: (hostConfig: HostConfig) => HostClient,
  ) {
    this.file = path.join(stateDir, MANAGED_HOSTS_FILE);
  }

  /** The entries of the file, or none when the file does not exist. `takenIds` holds the ids of the static hosts. */
  async load(takenIds: ReadonlySet<string>): Promise<HostEntry[]> {
    const text = await this.readText();
    if (text === undefined) return [];
    const seen = new Set(takenIds);
    const entries: HostEntry[] = [];

    for (const stored of this.parseHosts(text)) {
      const entry = await this.entryOf(stored, seen);
      seen.add(entry.host.id);
      entries.push(entry);
    }

    return entries;
  }

  private async readText(): Promise<string | undefined> {
    try {
      return await readFile(this.file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw new Error(`cannot read ${this.file}: ${messageOf(error)}`);
    }
  }

  private parseHosts(text: string): unknown[] {
    let parsed: unknown;

    try {
      parsed = JSON.parse(text);
    } catch (error) {
      throw new Error(
        `${this.file} is not valid JSON (${messageOf(error)}). The hub owns this file. Restore it or delete it and add the hosts again.`,
      );
    }

    if (!isObject(parsed) || !Array.isArray(parsed.hosts)) throw new Error(`${this.file} has no "hosts" array`);
    const storedHosts: unknown[] = parsed.hosts;
    return storedHosts;
  }

  private async entryOf(stored: unknown, seen: ReadonlySet<string>): Promise<HostEntry> {
    if (!isStoredHost(stored)) throw new Error(`${this.file} has an invalid host entry: ${JSON.stringify(stored)}`);

    if (seen.has(stored.id))
      throw new Error(`${this.file}: host id ${stored.id} is also defined in config.toml or twice in this file`);
    const pinFile = path.join(this.stateDir, "pins", `${stored.id}.pem`);
    const host: HostConfig = {
      id: stored.id,
      name: stored.name,
      url: stored.url,
      ca: await this.readPin(pinFile, stored.id),
      ...(typeof stored.server_name === "string" && stored.server_name ? { serverName: stored.server_name } : {}),
      auth: { type: "hub_key" },
    };
    return { host, client: this.clientFor(host, pinFile), source: "managed" };
  }

  private async readPin(pinFile: string, id: string): Promise<string> {
    try {
      return await readFile(pinFile, "utf8");
    } catch (error) {
      throw new Error(`cannot read ${pinFile} for managed host ${id}: ${messageOf(error)}`);
    }
  }

  private clientFor(host: HostConfig, pinFile: string): HostClient {
    try {
      return this.makeClient(host); // reads the fingerprint of the pinned certificate
    } catch (error) {
      throw new Error(`cannot use ${pinFile} for managed host ${host.id}: ${messageOf(error)}`);
    }
  }
}
