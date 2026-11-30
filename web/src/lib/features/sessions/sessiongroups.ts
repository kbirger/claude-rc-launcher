import type { GlobalSession } from "./api";
import { sessionState } from "./format";

/** The sessions of one instance. `key` is `host|instance`. `running` counts the live rows. */
export type InstanceGroup = { key: string; id: string; name: string; rows: GlobalSession[]; running: number };
/** The instance groups of one node. */
export type NodeGroup = { id: string; name: string; instances: InstanceGroup[] };

/** The same instance id can exist on two nodes, so the key has both. */
export const groupKey = (host: string, instance: string): string => `${host}|${instance}`;

/**
 * Groups the rows by node, then by instance. Nodes follow `hostOrder` (the order of the Nodes menu). A node that is not
 * in it goes last, by name. Instances sort by name, then id. The rows of a group keep their input order.
 */
export function groupSessions(rows: readonly GlobalSession[], hostOrder: readonly string[]): NodeGroup[] {
  const nodes = new Map<string, { id: string; name: string; instances: Map<string, InstanceGroup> }>();

  for (const row of rows) {
    let node = nodes.get(row.host.id);

    if (!node) {
      node = { id: row.host.id, name: row.host.name, instances: new Map() };
      nodes.set(row.host.id, node);
    }

    let inst = node.instances.get(row.instance.id);

    if (!inst) {
      inst = {
        key: groupKey(row.host.id, row.instance.id),
        id: row.instance.id,
        name: row.instance.name,
        rows: [],
        running: 0,
      };
      node.instances.set(row.instance.id, inst);
    }

    inst.rows.push(row);
    if (sessionState(row).live) inst.running++;
  }

  const rank = (id: string) => {
    const index = hostOrder.indexOf(id);
    return index === -1 ? hostOrder.length : index;
  };

  return [...nodes.values()]
    .sort((left, right) => rank(left.id) - rank(right.id) || left.name.localeCompare(right.name))
    .map((node) => ({
      id: node.id,
      name: node.name,
      instances: [...node.instances.values()].sort(
        (left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id),
      ),
    }));
}
