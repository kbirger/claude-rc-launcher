import type { getKey, subscribe, unsubscribe } from "./api";

/** The routes of the hub that the subscription uses. A test can pass its own. */
export type PushApi = {
  getKey: typeof getKey;
  subscribe: typeof subscribe;
  unsubscribe: typeof unsubscribe;
};

/** True when this browser can receive push notifications. */
export const pushSupported = () =>
  typeof navigator !== "undefined" &&
  "serviceWorker" in navigator &&
  typeof globalThis.PushManager !== "undefined" &&
  typeof globalThis.Notification !== "undefined";

/** The key of the hub is base64url text. The browser wants the bytes. */
export function keyBytes(key: string): Uint8Array<ArrayBuffer> {
  const text = atob(key.replaceAll("-", "+").replaceAll("_", "/"));
  return Uint8Array.from(text, (char) => char.charCodeAt(0));
}

/** The person said no to notifications. `denied` is true when the browser now blocks them for good. */
export class NotificationsNotAllowed extends Error {
  constructor(readonly denied: boolean) {
    super("Notifications are not allowed for this site.");
    this.name = "NotificationsNotAllowed";
  }
}

/** How long the app waits for its service worker. `ready` never settles when the worker did not start. */
export const READY_TIMEOUT_MS = 10_000;

/** The service worker of the app did not start, so the browser cannot subscribe. */
export class WorkerNotReady extends Error {
  constructor() {
    super("The background worker of the app did not start. Close the app completely, open it again, and try again.");
    this.name = "WorkerNotReady";
  }
}

/** The registration of the service worker. Rejects with `WorkerNotReady` when it does not come in time. */
function registration(): Promise<ServiceWorkerRegistration> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new WorkerNotReady());
    }, READY_TIMEOUT_MS);
  });
  return Promise.race([navigator.serviceWorker.ready, timeout]).finally(() => clearTimeout(timer));
}

/** The subscription of the browser, or null. */
export async function currentSubscription(): Promise<PushSubscription | null> {
  const item = await registration();
  return item.pushManager.getSubscription();
}

async function askPermission() {
  if (Notification.permission === "granted") return;
  const answer = await Notification.requestPermission();
  if (answer !== "granted") throw new NotificationsNotAllowed(answer === "denied");
}

/** The calls to the browser and to the hub that turn the push subscription of this browser on and off. */
export class PushSubscriber {
  readonly #api: PushApi;

  constructor(api: PushApi) {
    this.#api = api;
  }

  /** The hub can have lost this device (device cap, a move to another user, a deleted file, a new key). Register it again. */
  register(subscription: PushSubscription): Promise<unknown> {
    return this.#api.subscribe(subscription.toJSON());
  }

  /**
   * Registers the subscription of the browser (from `currentSubscription`) with the hub, and makes a new one when the browser has none. The caller
   * checks first that the person chose notifications and the permission is granted: this never asks for it.
   */
  async repair(existing: PushSubscription | null): Promise<void> {
    await (existing ? this.register(existing) : this.#subscribeAndRegister());
  }

  async turnOn() {
    await askPermission();
    await this.#subscribeAndRegister();
  }

  async #subscribeAndRegister() {
    const { key } = await this.#api.getKey();
    const item = await registration();
    const subscription = await item.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: keyBytes(key),
    });

    try {
      await this.register(subscription);
    } catch (error) {
      // The hub does not know this subscription, so the browser must not keep it.
      await subscription.unsubscribe().catch(() => false);
      throw error;
    }
  }

  async turnOff() {
    const subscription = await currentSubscription();
    if (!subscription) return;
    const { endpoint } = subscription;
    // The hub first: when it fails, the browser keeps its subscription and the switch stays on.
    await this.#api.unsubscribe(endpoint).catch((error: unknown) => {
      // The hub has no record of it: that is the wanted end state.
      if (!(error instanceof Error && "status" in error && error.status === 404)) throw error;
    });
    await subscription.unsubscribe();
  }
}
