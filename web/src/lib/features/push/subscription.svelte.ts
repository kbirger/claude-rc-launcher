import { getKey, subscribe, unsubscribe } from "./api";
import { readChoice, writeChoice, type PushChoice } from "./choice";
import {
  currentSubscription,
  NotificationsNotAllowed,
  PushSubscriber,
  pushSupported,
  type PushApi,
} from "./pushbrowser";

export { keyBytes, pushSupported, type PushApi } from "./pushbrowser";

const permissionNow = (): NotificationPermission =>
  typeof Notification === "undefined" ? "default" : Notification.permission;

/**
 * The choice of this device. A device that never used the switch since the choice was saved takes it from the
 * subscription of the browser, and saves it, so that the app can repair it from now on.
 */
function choiceOfDevice(subscription: PushSubscription | null): PushChoice {
  const saved = readChoice();
  if (saved) return saved;
  const derived: PushChoice = subscription && permissionNow() === "granted" ? "on" : "off";
  if (derived === "on") writeChoice(derived);
  return derived;
}

/**
 * The push subscription of this browser, which makes it receive a notification for each request. NotifySwitch only
 * draws this. The switch shows the choice of the person on this device. When the choice is on, the subscription is
 * repaired: registered with the hub again, and made again when the browser lost it. Call `sync` once on mount.
 */
export class PushSubscriptionModel {
  readonly supported = pushSupported();
  #on = $state(false);
  #busy = $state(false);
  #permission = $state(permissionNow());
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
    return this.#permission === "denied";
  }

  /** The person chose notifications, but the browser does not allow them. Nothing arrives until they are allowed. */
  get blocked() {
    return this.#on && this.#permission !== "granted";
  }

  get problem() {
    return this.#problem;
  }

  /** Reads the choice of this device. When it is on and allowed, the subscription is repaired in the background. */
  async sync(): Promise<void> {
    if (!this.supported) return;

    let subscription: PushSubscription | null;

    try {
      subscription = await currentSubscription();
    } catch (error) {
      this.#on = readChoice() === "on";
      this.#fail(error);
      return;
    }

    this.#on = choiceOfDevice(subscription) === "on";
    // The endpoint is the key on the hub, so this is safe to repeat. A failure here shows nothing: the switch is right.
    if (this.#on && this.#permission === "granted") void this.#subscriber.repair(subscription).catch(() => {});
  }

  /** Turns the subscription on or off, and saves the choice. Returns the state after the change: the old one when it failed. */
  async change(want: boolean): Promise<boolean> {
    this.#busy = true;
    this.#problem = "";

    try {
      await (want ? this.#subscriber.turnOn() : this.#subscriber.turnOff());
      this.#on = want;
      writeChoice(want ? "on" : "off");
    } catch (error) {
      this.#fail(error);
    } finally {
      this.#busy = false;
      this.#permission = permissionNow();
    }

    return this.#on;
  }

  #fail(error: unknown) {
    if (error instanceof NotificationsNotAllowed) this.#permission = permissionNow();
    this.#problem = error instanceof Error ? error.message : "The change failed.";
  }
}

export const createPushSubscriptionModel = (api: PushApi = { getKey, subscribe, unsubscribe }) =>
  new PushSubscriptionModel(api);

/** What the repair at app start found: `blocked` means the person chose notifications and the browser blocks them. */
export type PushRepair = "off" | "repaired" | "blocked" | "failed";

/**
 * Runs once when the app starts, for a signed-in user. When the choice of this device is on, it registers the subscription
 * with the hub again, or makes a new one. It never asks for permission and never turns notifications on by itself.
 */
export async function repairPush(api: PushApi = { getKey, subscribe, unsubscribe }): Promise<PushRepair> {
  if (!pushSupported()) return "off";

  try {
    const subscription = await currentSubscription();
    if (choiceOfDevice(subscription) === "off") return "off";
    if (permissionNow() !== "granted") return "blocked";
    await new PushSubscriber(api).repair(subscription);
    return "repaired";
  } catch {
    return "failed";
  }
}
