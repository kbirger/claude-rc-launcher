import { ExitError } from "./creds";
import { sanitizeLine, table } from "./format";
import type { HubClient } from "./hub";

// The unlock slots of SSH delegation, as `GET /api/ssh/status` gives them. Adding and removing a slot is in the web UI
// only, because a passkey needs the browser.

export type UnlockMethod = "prf" | "passphrase";

/** `device` is the phone app. The CLI cannot unlock with it. */
type SlotType = UnlockMethod | "device";

const TYPE_NAME: Record<SlotType, string> = { prf: "passkey", passphrase: "passphrase", device: "phone app" };

export interface SlotView {
  id: string;
  type: SlotType;
  name: string;
  addedAt: string;
  lastUsedAt?: string;
}

/** The part of the SSH status that the CLI reads. */
export interface SshStatusView {
  setUp?: boolean;
  /** The method of a hub that keeps its keys in `keys.json`. */
  method?: UnlockMethod;
  /** 2 for a hub on the vault. */
  vaultVersion?: number;
  slots?: SlotView[];
}

/**
 * How the CLI unlocks on this hub: with a passphrase, typed here, when the hub has one, or else with a passkey on the
 * web page. Undefined when SSH access is not set up.
 */
export function cliUnlockMethod(status: SshStatusView): UnlockMethod | undefined {
  if (!status.setUp) return undefined;
  if (status.vaultVersion !== 2) return status.method;
  const slots = status.slots ?? [];
  if (slots.some((slot) => slot.type === "passphrase")) return "passphrase";
  return slots.some((slot) => slot.type === "prf") ? "prf" : undefined;
}

const day = (iso: string | undefined) => (iso ? iso.slice(0, 10) : "never");

/** The table of `claude-rc ssh slots`. */
export function slotsTable(slots: SlotView[]): string {
  return table([
    ["NAME", "TYPE", "ADDED", "LAST USED"],
    ...slots.map((slot) => [sanitizeLine(slot.name), TYPE_NAME[slot.type], day(slot.addedAt), day(slot.lastUsedAt)]),
  ]);
}

/** `claude-rc ssh slots`: prints the unlock slots of the hub. */
export async function sshSlots(hub: HubClient, out: (line: string) => void): Promise<void> {
  const status = await hub.request<SshStatusView>("GET", "/cli/api/ssh/status");
  if (!status.setUp) throw new ExitError("SSH access is not set up on the hub", 1);

  if (status.vaultVersion !== 2) {
    out(
      `the hub keeps its keys in keys.json, with one ${status.method === "prf" ? "passkey" : "passphrase"}. Move them to the vault on the SSH page of the web UI to add more unlock methods.`,
    );
    return;
  }

  out(slotsTable(status.slots ?? []));
}
