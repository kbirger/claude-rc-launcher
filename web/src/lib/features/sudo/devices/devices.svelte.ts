import type { DeviceChange, DeviceOverview, EnrolledDevice, MissingDevice, NodeChangeState, PinnedDevice } from "./api";

/** The warning of a change that adds a device. It is the whole consequence, so the owner reads it before approving. */
export const ADD_WARNING = "This lets the device approve every sudo command on these nodes";
/** The note of a removal: the hub carries the removal, so a changed hub could hold it back from a node. */
export const REMOVE_NOTE =
  "If the hub may be compromised, also remove a lost phone on each node by hand: a changed hub can hold a removal back from a node.";

/** The four groups of four hex characters that the phone shows. */
export const shortOf = (full: string) => (full.slice(0, 16).match(/.{1,4}/g) ?? []).join(" ");

/**
 * Whether authentik can approve [change]: one of its nodes reported authentik. The hub then has authentik too, and its
 * page `/sudo/open/:id` sends the browser to the approval.
 */
export const authentikApproves = (change: DeviceChange, nodes: DeviceOverview["nodes"] | undefined): boolean =>
  Object.keys(change.hosts).some((host) => nodes?.[host]?.authentik === true);

/** The pending add of device [kid], if there is one. */
export const pendingAddOf = (
  overview: DeviceOverview | undefined,
  kid: string | undefined,
): DeviceChange | undefined =>
  kid === undefined
    ? undefined
    : pendingChanges(overview).find((change) => change.op === "device-add" && change.device.kid === kid);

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

/** The nodes that miss enrolled device [kid]; none from a hub without the list. */
export const missingOf = (overview: DeviceOverview | undefined, kid: string | undefined): MissingDevice => {
  const found = Array.isArray(overview?.missing) ? overview.missing.find((entry) => entry.kid === kid) : undefined;

  return found ?? { kid: kid ?? "", hosts: [], unapprovable: [] };
};

/** The devices pinned on nodes that the hub has not enrolled; none from a hub without the list. */
export const pinnedDevices = (overview: DeviceOverview | undefined): PinnedDevice[] =>
  Array.isArray(overview?.pinned) ? overview.pinned : [];

/** The names of the nodes that report a pinned device. */
export const pinnedNodeNames = (device: PinnedDevice, hostName: (id: string) => string) =>
  device.hosts.map((host) => ({ host, name: hostName(host) }));

/**
 * The nodes of a change by the display names of their hosts, which the owner can change on the hub. A change from a
 * host that the list does not name, or a change from a hub without the host map, shows the node name of the request.
 */
export function changeNodeNames(change: DeviceChange, hostName: (id: string) => string | undefined): string[] {
  const entries = Object.entries(change.hosts ?? {});
  return entries.length > 0 ? entries.map(([hostId, node]) => hostName(hostId) || node) : change.nodes;
}

/** The changes that wait for the approval of the owner. */
export const pendingChanges = (overview: DeviceOverview | undefined): DeviceChange[] =>
  Array.isArray(overview?.changes) ? overview.changes.filter((change) => change.state === "pending") : [];

/** The ids of the pending changes, or undefined while the overview loads. */
export const pendingChangeIds = (overview: DeviceOverview | undefined): string[] | undefined =>
  overview === undefined ? undefined : pendingChanges(overview).map((change) => change.id);

/** The changes that are approved but not yet delivered to every node: the page refetches while there is one. */
export const hasOpenChange = (overview: DeviceOverview | undefined) =>
  Array.isArray(overview?.changes) &&
  overview.changes.some(
    (change) =>
      change.state === "pending" ||
      (change.state === "approved" && Object.values(change.perNode).some((state) => state === "waiting")),
  );
