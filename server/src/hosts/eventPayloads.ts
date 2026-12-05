import type { InstancesPayload } from "../instances";
import type { ProcessesPayload, ProcessNode, SessionsPayload, TreeState } from "../sessions";
import { isObject } from "../shared/requests";
import type { StepName } from "../updates";

const STEPS: Record<StepName, true> = {
  downloading: true,
  verifying: true,
  "installing-client": true,
  installing: true,
  "installing-helper": true,
  "applying-authentik": true,
  restarting: true,
  failed: true,
  "up-to-date": true,
};

export const isStr = (value: unknown): value is string => typeof value === "string";

export const isStep = (value: unknown): value is StepName =>
  isStr(value) && Object.prototype.hasOwnProperty.call(STEPS, value);

const isOptionalBoolean = (value: unknown): boolean => value === undefined || typeof value === "boolean";

export function asSessions(value: unknown): SessionsPayload | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  const flag = isOptionalBoolean(record.truncated);
  return isStr(record.scannedAt) && typeof record.available === "boolean" && Array.isArray(record.sessions) && flag
    ? (record as unknown as SessionsPayload)
    : undefined;
}

export function asInstances(value: unknown): InstancesPayload | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  return isStr(record.scannedAt) && Array.isArray(record.instances)
    ? (record as unknown as InstancesPayload)
    : undefined;
}

const TREE_STATES: Record<TreeState, true> = { ok: true, ended: true, error: true };
const MAX_PROCESSES = 200;
const MAX_ID = 64;
const MAX_LABEL = 256;

const isText = (value: unknown, max: number): value is string => isStr(value) && value.length <= max;
const isCount = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
const isTreeState = (value: unknown): value is TreeState =>
  isStr(value) && Object.prototype.hasOwnProperty.call(TREE_STATES, value);

/** One row of a process tree, with the known fields only. */
function asProcessNode(value: unknown): ProcessNode | undefined {
  if (!isObject(value)) return undefined;
  const { pid, ppid, name, target, bytes, total } = value;
  if (!isCount(pid) || !isCount(ppid) || !isCount(bytes) || !isCount(total)) return undefined;
  if (!isText(name, MAX_LABEL) || (target !== undefined && !isText(target, MAX_LABEL))) return undefined;

  return { pid, ppid, name, ...(target === undefined ? {} : { target }), bytes, total };
}

function asProcessNodes(value: unknown): ProcessNode[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_PROCESSES) return undefined;
  const nodes = value.map(asProcessNode).filter((node) => node !== undefined);

  return nodes.length === value.length ? nodes : undefined;
}

/** A process tree as a node sent it, checked and copied: the data of a node is not trusted. */
export function asProcesses(value: unknown): ProcessesPayload | undefined {
  if (!isObject(value)) return undefined;
  const { instance, session, scannedAt, state, truncated } = value;
  const processes = asProcessNodes(value.processes);
  if (!processes || !isText(instance, MAX_ID) || !isText(session, MAX_ID)) return undefined;
  if (!isText(scannedAt, MAX_ID) || !isTreeState(state) || (truncated !== undefined && truncated !== true))
    return undefined;

  return { instance, session, scannedAt, state, processes, ...(truncated ? { truncated } : {}) };
}

/** The JSON object in the data of an event, or `undefined` when the data is not JSON or not an object. */
export function parse(data: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(data);
    return isObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}
