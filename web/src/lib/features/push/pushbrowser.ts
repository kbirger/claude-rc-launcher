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

const registration = () => navigator.serviceWorker.ready;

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

  async turnOn() {
    await askPermission();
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
