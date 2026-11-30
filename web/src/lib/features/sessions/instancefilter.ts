// The Instances filter and the collapsed groups of the Sessions list. Both are lists of `host|instance` keys, saved per
// tab in sessionStorage like the node filter. An empty filter means all instances.
import type { NodeGroup } from "./sessiongroups";

export const INSTANCE_FILTER_KEY = "claude-rc-instances";
export const GROUPS_KEY = "claude-rc-session-groups";

export const toggleKey = (selected: readonly string[], key: string): string[] =>
  selected.includes(key) ? selected.filter((text) => text !== key) : [...selected, key];

/** The keys that are options now. The rest are ignored, so that an old choice cannot empty the list. */
export const pruneKeys = (selected: readonly string[], options: readonly NodeGroup[]): string[] =>
  selected.filter((key) => options.some((node) => node.instances.some((inst) => inst.key === key)));

export const inInstances = (selected: readonly string[], key: string): boolean =>
  selected.length === 0 || selected.includes(key);

// sessionStorage can be missing or throw (private windows, blocked storage); the view must work without it.
export function readKeys(storageKey: string): string[] {
  try {
    const value: unknown = JSON.parse(sessionStorage.getItem(storageKey) ?? "[]");
    return Array.isArray(value) && value.every((entry) => typeof entry === "string") ? value : [];
  } catch {
    return [];
  }
}

export function writeKeys(storageKey: string, keys: readonly string[]): void {
  try {
    sessionStorage.setItem(storageKey, JSON.stringify(keys));
  } catch {
    // The storage can be blocked. Then the choice is not saved.
  }
}
