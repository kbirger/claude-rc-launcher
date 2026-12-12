// The choice of the person on this device: notifications on or off. Only the switch writes it. The app uses it to
// register the device again when the hub or the browser lost the subscription, and never turns notifications on by itself.

export type PushChoice = "on" | "off";

const CHOICE_KEY = "claude-rc:push";

/** The saved choice, or `undefined` when the person never used the switch on this device (or storage is blocked). */
export function readChoice(): PushChoice | undefined {
  try {
    const value = localStorage.getItem(CHOICE_KEY);
    return value === "on" || value === "off" ? value : undefined;
  } catch {
    return undefined;
  }
}

export function writeChoice(choice: PushChoice): void {
  try {
    localStorage.setItem(CHOICE_KEY, choice);
  } catch {
    // Storage can be blocked. Then the choice comes from the subscription of the browser, as before.
  }
}
