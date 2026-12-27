import * as webpush from "web-push";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { atLeast, isRole, logToken } from "../roles";
import type { Role } from "../roles";

// Web Push for the people of the hub. The hub holds one VAPID key pair (`<dir>/vapid.json`) and the device
// subscriptions of its users (`<dir>/subscriptions.json`). Both files have mode 600 in a folder with mode 700. A write
// goes through a temporary file that is created with O_EXCL, and then a rename. All writes run in one promise chain, so
// two calls cannot lose an entry. `send` never rejects: a push is a hint, and the request is still in the app.
//
// Any signed-in user can register a device, so every message names its audience. The role of a user comes from the
// login and cannot be looked up later: each entry holds the role that its user had when the device was registered. The
// app registers the device again at each start, which brings the role up to date.

export interface PushSubscriptionJson {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

/** The user who registers a device, with the role of the login that does it. */
export interface PushOwner {
  id: string;
  role: Role;
}

/** Who gets a message: the devices whose user has at least this role. */
export interface PushAudience {
  role: Role;
}

interface StoredSubscription extends PushSubscriptionJson {
  role: Role;
}

export interface PushMessage {
  title: string;
  body: string;
  url: string;
  tag: string;
  grantId?: string;
  sudoRequestId?: string;
  /** A pending sudo device change, so that a phone that already approves sudo can approve it. */
  changeId?: string;
  close?: boolean;
}

/** What became of a test notification: how many devices the push services accepted it for, and how many not. */
export interface PushTestResult {
  sent: number;
  failed: number;
}

export type PushTransport = (
  sub: PushSubscriptionJson,
  payload: string,
  vapid: { publicKey: string; privateKey: string; subject: string },
  options: { urgency: "high" | "normal" },
) => Promise<{ status: number }>;

const MAX_PER_USER = 20;
const MAX_BYTES = 1024 * 1024;
const VAPID_VERSION = 1;
/** Version 2 holds the role in each entry. A hub that knows only version 1 ignores the file, so it cannot send admin messages to everyone. */
const SUBSCRIPTIONS_VERSION = 2;
const TTL_SECONDS = 600;
const TIMEOUT_MS = 10_000;
const TEST_MESSAGE: Omit<PushMessage, "tag"> = {
  title: "Test notification",
  body: "Notifications from the hub reach this device.",
  url: "/settings/notifications",
};

/** The push service does not know this device any more. */
const isGone = (status: number): boolean => status === 404 || status === 410;

interface Vapid {
  publicKey: string;
  privateKey: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSubscription(value: unknown): value is PushSubscriptionJson {
  return (
    isRecord(value) &&
    typeof value.endpoint === "string" &&
    isRecord(value.keys) &&
    typeof value.keys.p256dh === "string" &&
    typeof value.keys.auth === "string"
  );
}

const isStored = (value: unknown): value is StoredSubscription =>
  isSubscription(value) && isRole((value as Partial<StoredSubscription>).role);

/** The entries of one user in a file of version 1. Only an admin could register a device then. */
const storedFromV1 = (list: unknown[]): StoredSubscription[] =>
  list.filter(isSubscription).map((item) => ({ ...item, role: "admin" }));

/** How to read the entries of one user, for each version of the file. */
const READERS = new Map<unknown, (list: unknown[]) => StoredSubscription[]>([
  [1, storedFromV1],
  [SUBSCRIPTIONS_VERSION, (list) => list.filter(isStored)],
]);

/** Reads the subscriptions file. Text that is too big or has the wrong shape gives no subscriptions. Throws on invalid JSON. */
function subscriptionsFromText(text: string): Map<string, StoredSubscription[]> {
  const subs = new Map<string, StoredSubscription[]>();
  const parsed: unknown = text.length > MAX_BYTES ? undefined : JSON.parse(text);
  if (!isRecord(parsed) || !isRecord(parsed.subscriptions)) return subs;
  const read = READERS.get(parsed.version);
  if (!read) return subs;

  for (const [user, list] of Object.entries(parsed.subscriptions)) {
    if (Array.isArray(list)) subs.set(user, read(list).slice(-MAX_PER_USER));
  }

  return subs;
}

/** The default transport: `web-push` encrypts the payload (aes128gcm) and signs the VAPID header. */
const webPushTransport: PushTransport = async (sub, payload, vapid, options) => {
  try {
    const result = await webpush.sendNotification(sub, payload, {
      TTL: TTL_SECONDS,
      urgency: options.urgency,
      timeout: TIMEOUT_MS,
      vapidDetails: { subject: vapid.subject, publicKey: vapid.publicKey, privateKey: vapid.privateKey },
    });
    return { status: result.statusCode };
  } catch (error) {
    if (error instanceof webpush.WebPushError) return { status: error.statusCode };
    throw error;
  }
};

/** A subscription that the hub refuses because of its content. The API answers 400 for it and 500 for any other error. */
export class PushValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PushValidationError";
  }
}

/** The error name, and the error code when there is one. It holds no key and no message text. */
function errorToken(error: unknown): string {
  if (!(error instanceof Error)) return "error";
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" || typeof code === "number"
    ? `${error.name} code=${logToken(String(code))}`
    : error.name;
}

function hostOf(endpoint: string): string {
  try {
    return new URL(endpoint).host;
  } catch {
    return "unknown";
  }
}

export class PushService {
  private readonly dir: string;
  private readonly subject: string;
  private readonly transport: PushTransport;
  private readonly audit: (line: string) => void;
  private vapid?: Promise<Vapid>;
  private subs?: Map<string, StoredSubscription[]>;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(options: { dir: string; subject: string; transport?: PushTransport; audit?: (line: string) => void }) {
    this.dir = options.dir;
    this.subject = options.subject;
    this.transport = options.transport ?? webPushTransport;
    this.audit = options.audit ?? (() => {});
  }

  /** The VAPID public key (base64url) that the browser needs to subscribe. */
  async publicKey(): Promise<string> {
    return (await this.loadVapid()).publicKey;
  }

  /** Stores a device subscription of a user, with the role of now. The same endpoint replaces the old entry. At most 20 for each user. */
  async subscribe(owner: PushOwner, sub: PushSubscriptionJson): Promise<void> {
    let url: URL;

    try {
      url = new URL(sub.endpoint);
    } catch {
      throw new PushValidationError("the push endpoint is not a valid URL");
    }

    if (url.protocol !== "https:") throw new PushValidationError("the push endpoint must use https");
    if (!isSubscription(sub)) throw new PushValidationError("the push subscription needs keys");
    const entry: StoredSubscription = {
      endpoint: sub.endpoint,
      keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth },
      role: owner.role,
    };
    await this.exclusive(async () => {
      const subs = this.loadSubs();

      for (const [user, list] of subs) {
        const rest = list.filter((item) => item.endpoint !== entry.endpoint);
        if (rest.length !== list.length) subs.set(user, rest);
      }

      const list = [...(subs.get(owner.id) ?? []), entry];
      subs.set(owner.id, list.slice(-MAX_PER_USER));
      await this.saveSubs(subs);
    });
    this.audit(`audit push subscribe user=${logToken(owner.id)} role=${owner.role} host=${logToken(url.host)}`);
  }

  /** Removes an entry of this user. False when the user has no such entry. */
  async unsubscribe(userId: string, endpoint: string): Promise<boolean> {
    const removed = await this.exclusive(async () => {
      const subs = this.loadSubs();
      const list = subs.get(userId) ?? [];
      const rest = list.filter((item) => item.endpoint !== endpoint);
      if (rest.length === list.length) return false;
      subs.set(userId, rest);
      await this.saveSubs(subs);
      return true;
    });
    if (removed) this.audit(`audit push unsubscribe user=${logToken(userId)} host=${logToken(hostOf(endpoint))}`);
    return removed;
  }

  /** Sends the message to the stored subscriptions of the audience. A dead entry (404, 410) is deleted. Never rejects. */
  async send(message: PushMessage, audience: PushAudience): Promise<void> {
    try {
      const all = await this.exclusive(() => Promise.resolve([...this.loadSubs().values()].flat()));
      await this.deliver(
        message,
        all.filter((sub) => atLeast(sub.role, audience.role)),
      );
    } catch (error) {
      this.audit(`audit push send failed=${logToken(errorToken(error))}`);
    }
  }

  /**
   * Sends a test notification to the devices of this user only, and counts the answers of the push services. Each test
   * has its own tag, so that a second one makes a sound again. Unlike `send`, it rejects when the hub cannot send.
   */
  async sendTest(userId: string): Promise<PushTestResult> {
    const own = await this.exclusive(() => Promise.resolve([...(this.loadSubs().get(userId) ?? [])]));
    const accepted = await this.deliver({ ...TEST_MESSAGE, tag: `test-${randomBytes(6).toString("hex")}` }, own);
    return { sent: accepted, failed: own.length - accepted };
  }

  /** Sends the message to these devices and deletes the dead entries. Returns how many the push services accepted. */
  private async deliver(message: PushMessage, receivers: PushSubscriptionJson[]): Promise<number> {
    const vapid = { ...(await this.loadVapid()), subject: this.subject };
    const payload = JSON.stringify(message);
    const urgency = message.close === true ? "normal" : "high";
    const statuses = await Promise.all(
      receivers.map(async ({ endpoint, keys }) => {
        const host = logToken(hostOf(endpoint));

        try {
          const { status } = await this.transport({ endpoint, keys }, payload, vapid, { urgency });
          this.audit(`audit push send host=${host} status=${status}`);
          return { endpoint, status };
        } catch (error) {
          this.audit(`audit push send host=${host} failed=${logToken(errorToken(error))}`);
          return { endpoint, status: 0 };
        }
      }),
    );
    await this.forget(new Set(statuses.filter(({ status }) => isGone(status)).map(({ endpoint }) => endpoint)));
    return statuses.filter(({ status }) => status >= 200 && status < 300).length;
  }

  /** Deletes the entries of dead endpoints. */
  private async forget(dead: Set<string>): Promise<void> {
    if (dead.size === 0) return;
    await this.exclusive(async () => {
      const subs = this.loadSubs();
      for (const [user, list] of subs)
        subs.set(
          user,
          list.filter((item) => !dead.has(item.endpoint)),
        );
      await this.saveSubs(subs);
    });
  }

  private exclusive<T>(task: () => Promise<T>): Promise<T> {
    const run = this.chain.then(task, task);
    this.chain = run.catch(() => {});
    return run;
  }

  private loadVapid(): Promise<Vapid> {
    this.vapid ??= this.exclusive(async () => {
      try {
        const parsed: unknown = JSON.parse(readFileSync(join(this.dir, "vapid.json"), "utf8"));

        if (isRecord(parsed) && typeof parsed.publicKey === "string" && typeof parsed.privateKey === "string") {
          return { publicKey: parsed.publicKey, privateKey: parsed.privateKey };
        }

        throw new Error("vapid.json is not valid");
      } catch (error) {
        // Only a missing file makes a new pair. An unreadable or corrupt file must not be overwritten.
        if ((error as { code?: unknown }).code !== "ENOENT") throw error;
      }

      const keys = webpush.generateVAPIDKeys();
      const vapid = { publicKey: keys.publicKey, privateKey: keys.privateKey };
      await this.writeFile("vapid.json", JSON.stringify({ version: VAPID_VERSION, ...vapid }));
      return vapid;
    });
    this.vapid.catch(() => (this.vapid = undefined));
    return this.vapid;
  }

  /** The subscriptions in memory. The first call reads the file. A file that is missing, too big or not valid is empty. */
  private loadSubs(): Map<string, StoredSubscription[]> {
    if (this.subs) return this.subs;
    this.subs = this.readSubs();
    return this.subs;
  }

  private readSubs(): Map<string, StoredSubscription[]> {
    try {
      const text = readFileSync(join(this.dir, "subscriptions.json"), "utf8");
      return subscriptionsFromText(text);
    } catch {
      return new Map(); // missing or not valid: empty
    }
  }

  private async saveSubs(subs: Map<string, StoredSubscription[]>): Promise<void> {
    const subscriptions = Object.fromEntries([...subs].filter(([, list]) => list.length > 0));
    await this.writeFile("subscriptions.json", JSON.stringify({ version: SUBSCRIPTIONS_VERSION, subscriptions }));
  }

  private async writeFile(name: string, text: string): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const file = join(this.dir, name);
    const tmp = `${file}.${randomBytes(6).toString("hex")}.tmp`;

    try {
      await writeFile(tmp, text, { mode: 0o600, flag: "wx" });
      await rename(tmp, file);
    } catch (error) {
      await rm(tmp, { force: true });
      throw error;
    }
  }
}
