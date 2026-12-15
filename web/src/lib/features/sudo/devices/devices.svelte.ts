import { createMutation, type QueryClient } from "@tanstack/svelte-query";
import type { DeviceChange, DeviceKey, DeviceOverview, EnrolledDevice, NodeChangeState, PinnedDevice } from "./api";
import { addDeviceMutation } from "./queries";

/** The warning of a change that adds a device. It is the whole consequence, so the owner reads it before approving. */
export const ADD_WARNING = "This lets the device approve every sudo command on these nodes";
/** The note of a removal: the hub carries the removal, so a changed hub could hold it back from a node. */
export const REMOVE_NOTE =
  "If the hub may be compromised, also remove a lost phone on each node by hand: a changed hub can hold a removal back from a node.";

const hex = (bytes: ArrayBuffer) =>
  [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");

/** The four groups of four hex characters that the phone shows. */
export const shortOf = (full: string) => (full.slice(0, 16).match(/.{1,4}/g) ?? []).join(" ");

/**
 * The lowercase hex SHA-256 of `{"crv","kty","x","y"}` in that order. The hub and the helper compute the same, so the
 * owner compares one value with the phone before anything is sent.
 */
export async function fingerprintOf(key: DeviceKey): Promise<string> {
  return hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(publicMembers(key)))));
}

/** The text when the browser cannot make the fingerprint. */
export const NO_FINGERPRINT =
  "This browser cannot compute the fingerprint (it needs a secure page, https). Open the hub over https to add a device.";

export type ParsedKey = { key: DeviceKey } | { error: string };

/** The four public members, in the canonical order. Any other member (a private `d`, a `kid`) is dropped. */
const MEMBERS = ["crv", "kty", "x", "y"] as const;
const publicMembers = (source: Record<string, unknown>) =>
  Object.fromEntries(MEMBERS.map((name) => [name, source[name]]));

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** What is wrong with the members of a JWK, or "" when it is a public P-256 key. */
function memberProblem(record: Record<string, unknown>): string {
  if (record.kty !== "EC" || record.crv !== "P-256") return 'The key must be an EC key of curve "P-256".';
  const missing = MEMBERS.filter((name) => typeof record[name] !== "string" || record[name] === "");

  return missing.length > 0 ? `The key needs the members ${missing.map((name) => `"${name}"`).join(", ")}.` : "";
}

/** Reads the pasted text as the public JWK of a P-256 key. Private members and other members are dropped. */
export function parseDeviceKey(text: string): ParsedKey {
  let parsed: unknown;

  try {
    parsed = JSON.parse(text);
  } catch {
    return { error: "The key is not JSON." };
  }

  if (!isRecord(parsed)) return { error: "The key is not a JWK." };
  const problem = memberProblem(parsed);

  return problem === "" ? { key: publicMembers(parsed) as DeviceKey } : { error: problem };
}

export type NodeRow = { host: string; name: string; text: string };

const changeText = (state: NodeChangeState) => {
  if (typeof state === "object") return `refused: ${state.refused}`;

  return state === "already" ? "applied" : state;
};

const isUnfinished = (change: NodeChangeState | undefined): change is NodeChangeState =>
  change !== undefined && change !== "applied" && change !== "already";

/**
 * What one node has of a device. The node's own list of device ids is the truth when it is known: a kid in it is
 * `applied`. A change of the device that is not done on the node (waiting, expired, refused) tells why. Without a list
 * a finished change still says `applied`; with no change either, the state is `unknown`, and with a list that lacks
 * the kid it is `missing`.
 */
function nodeText(kids: string[] | undefined, kid: string, change: NodeChangeState | undefined): string {
  if (kids?.includes(kid)) return "applied";
  if (isUnfinished(change)) return changeText(change);
  if (kids) return "missing";

  return change === undefined ? "unknown" : "applied";
}

/**
 * One row for each node with sudo. The change state comes from the newest add of the device that names the node,
 * by host id, which is also how `overview.nodes` is keyed.
 */
export function nodeRows(device: EnrolledDevice, overview: DeviceOverview, hostName: (id: string) => string) {
  const latest = overview.changes
    .filter((change) => change.op === "device-add" && change.device.kid === device.kid)
    .toSorted((first, second) => second.createdAt - first.createdAt)[0];

  return Object.entries(overview.nodes).flatMap(([host, signers]): NodeRow[] => {
    if (signers === null) return [];

    return [{ host, name: hostName(host), text: nodeText(signers.kids, device.kid, latest?.perNode[host]) }];
  });
}

/** The devices pinned on nodes that the hub has not enrolled; none from a hub without the list. */
export const pinnedDevices = (overview: DeviceOverview | undefined): PinnedDevice[] =>
  Array.isArray(overview?.pinned) ? overview.pinned : [];

/** The names of the nodes that report a pinned device. */
export const pinnedNodeNames = (device: PinnedDevice, hostName: (id: string) => string) =>
  device.hosts.map((host) => ({ host, name: hostName(host) }));

/** The changes that wait for the approval of the owner. */
export const pendingChanges = (overview: DeviceOverview | undefined): DeviceChange[] =>
  Array.isArray(overview?.changes) ? overview.changes.filter((change) => change.state === "pending") : [];

/** The changes that are approved but not yet delivered to every node: the page refetches while there is one. */
export const hasOpenChange = (overview: DeviceOverview | undefined) =>
  Array.isArray(overview?.changes) &&
  overview.changes.some(
    (change) =>
      change.state === "pending" ||
      (change.state === "approved" && Object.values(change.perNode).some((state) => state === "waiting")),
  );

/** The fingerprint that follows a key, or "" while there is none. A newer key drops the answer of an older one. */
function followFingerprint(getKey: () => DeviceKey | undefined) {
  let fingerprint = $state("");
  let failure = $state("");

  $effect(() => {
    const current = getKey();
    let stale = false;
    fingerprint = "";
    failure = "";

    if (current) {
      fingerprintOf(current)
        .then((full) => {
          if (!stale) fingerprint = full;
        })
        .catch(() => {
          // A page on plain HTTP has no `crypto.subtle`: without the fingerprint the owner cannot compare, so no send.
          if (!stale) failure = NO_FINGERPRINT;
        });
    }

    return () => {
      stale = true;
    };
  });

  return {
    get full() {
      return fingerprint;
    },
    get failure() {
      return failure;
    },
  };
}

/** The state of the Add device sheet: the name, the pasted key, its fingerprint, and the send. */
export function createAddDeviceModel(options: { client: QueryClient; onadded: () => void }) {
  const add = createMutation(() => addDeviceMutation(options.client));
  let name = $state("");
  let keyText = $state("");
  let problem = $state("");

  const parsed = $derived(keyText.trim() === "" ? undefined : parseDeviceKey(keyText));
  const key = $derived(parsed && "key" in parsed ? parsed.key : undefined);
  const fingerprintOfKey = followFingerprint(() => key);

  async function send() {
    if (!key || name.trim() === "" || add.isPending) return;
    problem = "";

    try {
      await add.mutateAsync({ name: name.trim(), key });
      options.onadded();
    } catch (error) {
      problem = error instanceof Error ? error.message : "The change failed.";
    }
  }

  return {
    get name() {
      return name;
    },
    set name(value: string) {
      name = value;
    },
    get keyText() {
      return keyText;
    },
    set keyText(value: string) {
      keyText = value;
    },
    get keyError() {
      return parsed && "error" in parsed ? parsed.error : fingerprintOfKey.failure;
    },
    get shortFingerprint() {
      const full = fingerprintOfKey.full;

      return full === "" ? "" : shortOf(full);
    },
    get ready() {
      return key !== undefined && fingerprintOfKey.full !== "" && name.trim() !== "";
    },
    get busy() {
      return add.isPending;
    },
    get problem() {
      return problem;
    },
    send,
  };
}
