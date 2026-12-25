import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { writeAtomic } from "../../shared/atomicwrite";
import { HostPlatform } from "../../shared/HostPlatform";
import type { AddedDevice, ChangeOp, DeviceKey, RemovedDevice } from "./change";
import type { SignerSummary } from "./SignerCache";

/** A device that the hub knows as enrolled. Only public values: the key is the public key. */
export interface EnrolledDevice {
  kid: string;
  name: string;
  approver: string;
  key: DeviceKey;
  /** The full lowercase hex fingerprint of the key. */
  fingerprint: string;
  /** When the first node took it, in milliseconds. */
  addedAt: number;
}

/** What one node did with a change. `waiting`: not delivered yet. A refusal is not retried by itself. */
export type NodeChangeState = "waiting" | "applied" | "already" | "expired" | { refused: string };

export type ChangeState = "pending" | "approved" | "denied" | "expired";

/**
 * A device change and its delivery. `nodes` holds the node names of the request, `hosts` maps each host id to its
 * node name, and `perNode` holds the state of each host id. The ticket is a signed public value: whoever holds it can only
 * deliver this same change, which each node applies once. The store holds no secret.
 */
export interface ChangeRecord {
  id: string;
  op: ChangeOp;
  device: AddedDevice | RemovedDevice;
  nodes: string[];
  hosts: Record<string, string>;
  /** The canonical request in base64url: the nonce of the approval. */
  nonce: string;
  /** The end of the change, in seconds. */
  exp: number;
  /** In milliseconds. */
  createdAt: number;
  /** The admin who began the change. */
  by: string;
  state: ChangeState;
  /** Why a change ended without its approval, for example a failed sign-in. */
  reason?: string;
  ticket?: string;
  perNode: Record<string, NodeChangeState>;
}

interface StoreFile {
  devices: EnrolledDevice[];
  changes: ChangeRecord[];
  /** The last signers that each host with sudo reported, so that a node offline at a restart still gets changes. */
  signers: Record<string, SignerSummary>;
  /** For each device id, the host ids where the owner turned down an add that the hub began by itself (catch-up). */
  declined: Record<string, string[]>;
}

const FILE_NAME = "devices.json";
/** A finished change stays in the list for a week after its end, so that the page can show what happened. */
const KEEP_SECONDS = 7 * 86_400;

const copy = <Value>(value: Value): Value => structuredClone(value);

function parseFile(text: string, file: string): StoreFile {
  try {
    const parsed = JSON.parse(text) as Partial<StoreFile>;
    if (!Array.isArray(parsed.devices) || !Array.isArray(parsed.changes)) throw new Error("devices or changes missing");

    const { devices, changes } = parsed;

    return { devices, changes, signers: parsed.signers ?? {}, declined: parsed.declined ?? {} };
  } catch (error) {
    throw new Error(`cannot read ${file}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

/**
 * The enrolled sudo devices of the hub and its device changes, in `<state_dir>/sudo/devices.json`. The folder has mode
 * 700 and the file mode 600. Each change of the lists writes the whole file at once (temp file, then rename), one write
 * after the other. After a failed load the store writes nothing, so that it never replaces a file it could not read.
 */
export class SudoDeviceStore {
  private data: StoreFile = { devices: [], changes: [], signers: {}, declined: {} };
  private loaded = false;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly dir: string,
    private readonly now: () => number = Date.now,
  ) {}

  private get file(): string {
    return path.join(this.dir, FILE_NAME);
  }

  /** Reads the file. A missing file is an empty store. A broken file rejects, and the store stays read-only. */
  async load(): Promise<void> {
    let text: string;

    try {
      text = await readFile(this.file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      this.loaded = true;
      return;
    }

    this.data = parseFile(text, this.file);
    this.loaded = true;
  }

  devices(): EnrolledDevice[] {
    return copy(this.data.devices);
  }

  changes(): ChangeRecord[] {
    return copy(this.data.changes);
  }

  change(id: string): ChangeRecord | undefined {
    const found = this.data.changes.find((record) => record.id === id);

    return found && copy(found);
  }

  /** Adds or replaces a change by its id. */
  saveChange(record: ChangeRecord): Promise<void> {
    const others = this.data.changes.filter((entry) => entry.id !== record.id);
    const oldest = this.now() / 1000 - KEEP_SECONDS;
    this.data.changes = [...others, copy(record)].filter((entry) => entry.exp > oldest);

    return this.persist();
  }

  /** Adds a device, or replaces the device with the same kid. */
  saveDevice(device: EnrolledDevice): Promise<void> {
    this.data.devices = [...this.data.devices.filter((entry) => entry.kid !== device.kid), copy(device)];

    return this.persist();
  }

  /** The last signers of each host with sudo. */
  signers(): Record<string, SignerSummary> {
    return copy(this.data.signers);
  }

  /** Replaces the last signers of the hosts with sudo. */
  saveSigners(signers: Record<string, SignerSummary>): Promise<void> {
    this.data.signers = copy(signers);

    return this.persist();
  }

  /** For each device id, the host ids where the owner turned down a catch-up add of the hub. */
  declined(): Record<string, string[]> {
    return copy(this.data.declined);
  }

  /** Adds host ids to the turned-down catch-up adds of a device. */
  saveDeclined(kid: string, hostIds: string[]): Promise<void> {
    const known = this.data.declined[kid] ?? [];
    this.data.declined[kid] = [...new Set([...known, ...hostIds])];

    return this.persist();
  }

  /** Removes a device, and forgets the catch-up adds of it that the owner turned down. */
  removeDevice(kid: string): Promise<void> {
    this.data.devices = this.data.devices.filter((entry) => entry.kid !== kid);
    this.data.declined = Object.fromEntries(Object.entries(this.data.declined).filter(([key]) => key !== kid));

    return this.persist();
  }

  /** Writes the lists as they are now. The writes run one after the other. */
  private persist(): Promise<void> {
    if (!this.loaded) return Promise.reject(new Error(`${FILE_NAME} was not read, so it is not written`));
    const text = `${JSON.stringify(this.data, null, 2)}\n`;
    const write = this.chain.then(() => this.write(text));
    this.chain = write.catch(() => {});

    return write;
  }

  private async write(text: string): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    await HostPlatform.current().chmod(this.dir, 0o700);
    await writeAtomic(this.file, text, 0o600);
  }
}
