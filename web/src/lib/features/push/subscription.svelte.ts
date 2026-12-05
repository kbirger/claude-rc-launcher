import { getKey, subscribe, unsubscribe } from "./api";
import {
  currentSubscription,
  NotificationsNotAllowed,
  PushSubscriber,
  pushSupported,
  type PushApi,
} from "./pushbrowser";

export { keyBytes, pushSupported, type PushApi } from "./pushbrowser";

/**
 * The push subscription of this browser, which makes it receive a notification for each SSH request. NotifySwitch only
 * draws this. The state is on when a subscription exists and the permission is not denied. Call `sync` once on mount.
 */
export class PushSubscriptionModel {
  readonly supported = pushSupported();
  #on = $state(false);
  #busy = $state(false);
  #denied = $state(typeof Notification !== "undefined" && Notification.permission === "denied");
  #problem = $state("");
  readonly #subscriber: PushSubscriber;

  constructor(api: PushApi) {
    this.#subscriber = new PushSubscriber(api);
  }

  get on() {
    return this.#on;
  }

  get busy() {
    return this.#busy;
  }

  get denied() {
    return this.#denied;
  }

  get problem() {
    return this.#problem;
  }

  /** Reads the subscription of the browser. The hub can have lost this device, so it is registered again. */
  sync(): Promise<void> {
    if (!this.supported) return Promise.resolve();
    return currentSubscription()
      .then((item) => {
        this.#on = item !== null && !this.#denied;
        // Register it again in the background. The endpoint is the key, so this is safe to repeat.
        if (item && Notification.permission === "granted") void this.#subscriber.register(item).catch(() => {});
      })
      .catch(() => {
        this.#on = false;
      });
  }

  /** Turns the subscription on or off. Returns the state after the change: the old one when it failed. */
  async change(want: boolean): Promise<boolean> {
    this.#busy = true;
    this.#problem = "";

    try {
      await (want ? this.#subscriber.turnOn() : this.#subscriber.turnOff());
      this.#on = want;
    } catch (error) {
      this.#fail(error);
    } finally {
      this.#busy = false;
    }

    return this.#on;
  }

  #fail(error: unknown) {
    if (error instanceof NotificationsNotAllowed) this.#denied = error.denied;
    this.#problem = error instanceof Error ? error.message : "The change failed.";
  }
}

export const createPushSubscriptionModel = (api: PushApi = { getKey, subscribe, unsubscribe }) =>
  new PushSubscriptionModel(api);
