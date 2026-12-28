import type { InstancesPayload } from "../instances";
import type { ProcessesPayload, ProcessNode, SessionsPayload, TreeState } from "../sessions";
import { isObject } from "../shared/requests";
import type { StepName } from "../updates";
import type { SignBinding } from "./NodeStreamState";
import type { NodeTopicName, NodeTopics } from "./nodeTopics";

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

type Label = Pick<ProcessNode, "name" | "target">;
type Sizes = Pick<ProcessNode, "pid" | "ppid" | "bytes" | "total">;

function asLabel({ name, target }: Record<string, unknown>): Label | undefined {
  if (!isText(name, MAX_LABEL)) return undefined;
  if (target === undefined) return { name };

  return isText(target, MAX_LABEL) ? { name, target } : undefined;
}

function asSizes({ pid, ppid, bytes, total }: Record<string, unknown>): Sizes | undefined {
  if (!isCount(pid) || !isCount(ppid)) return undefined;

  return isCount(bytes) && isCount(total) ? { pid, ppid, bytes, total } : undefined;
}

/** One row of a process tree, with the known fields only. */
function asProcessNode(value: unknown): ProcessNode | undefined {
  if (!isObject(value)) return undefined;
  const label = asLabel(value);
  const sizes = asSizes(value);

  return label && sizes ? { ...sizes, ...label } : undefined;
}

function asProcessNodes(value: unknown): ProcessNode[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_PROCESSES) return undefined;
  const nodes = value.map(asProcessNode).filter((node) => node !== undefined);

  return nodes.length === value.length ? nodes : undefined;
}

type TreeHead = Pick<ProcessesPayload, "instance" | "session" | "scannedAt" | "state">;

/** The fields that say which tree a payload holds, and its state. */
function asTreeHead({ instance, session, scannedAt, state }: Record<string, unknown>): TreeHead | undefined {
  if (!isText(instance, MAX_ID) || !isText(session, MAX_ID)) return undefined;

  return isText(scannedAt, MAX_ID) && isTreeState(state) ? { instance, session, scannedAt, state } : undefined;
}

/** A process tree as a node sent it, checked and copied: the data of a node is not trusted. */
export function asProcesses(value: unknown): ProcessesPayload | undefined {
  if (!isObject(value)) return undefined;
  const { truncated } = value;
  const head = asTreeHead(value);
  const processes = asProcessNodes(value.processes);
  if (!head || !processes || (truncated !== undefined && truncated !== true)) return undefined;

  return { ...head, processes, ...(truncated ? { truncated } : {}) };
}

/** The longest base64 text of one part of a sign request. */
export const MAX_BLOB_CHARS = 100_000;

/** The host binding of a sign request, checked and copied with its three texts only. */
export function asSignBinding(value: unknown): SignBinding | undefined {
  if (!isObject(value)) return undefined;
  const { hostKey, sessionId, signature } = value;
  if (!isText(hostKey, MAX_BLOB_CHARS) || !isText(sessionId, MAX_BLOB_CHARS)) return undefined;

  return isText(signature, MAX_BLOB_CHARS) ? { hostKey, sessionId, signature } : undefined;
}

type FieldKind = "text" | "number" | "text?" | "number?" | "connect?" | "binding?";

const FIELD_CHECKS: Record<FieldKind, (value: unknown) => boolean> = {
  "connect?": (value) => value === undefined || value === "connect",
  "binding?": (value) => value === undefined || asSignBinding(value) !== undefined,
  text: isStr,
  number: (value) => typeof value === "number" && Number.isFinite(value),
  "text?": (value) => value === undefined || isStr(value),
  "number?": (value) => value === undefined || (typeof value === "number" && Number.isFinite(value)),
};

/** The `ssh.`, `sudo.` and `authentik.` events that a hub takes from a node, with the fields of each. A `?` marks an optional field. */
const HOST_EVENT_FIELDS = {
  "ssh.request": {
    requestId: "text",
    instanceId: "text",
    targetId: "text",
    minutes: "number?",
    reason: "text?",
    trigger: "connect?",
  },
  "ssh.sign": {
    signId: "text",
    grantId: "text",
    keyBlob: "text",
    data: "text",
    flags: "number",
    binding: "binding?",
  },
  "ssh.instance-off": { instanceId: "text" },
  "sudo.request": { requestId: "text", instanceId: "text", nonce: "text", reason: "text?" },
  "sudo.instance-off": { instanceId: "text" },
  "sudo.cancel": { requestId: "text" },
  "authentik.check": { id: "text", error: "text?" },
} as const satisfies Partial<Record<NodeTopicName, Record<string, FieldKind>>>;

type HostEventName = keyof typeof HOST_EVENT_FIELDS;

/** One checked `ssh.`, `sudo.` or `authentik.` event of a node: its name and a copy of its known fields. */
export type HostEventMessage = { [Name in HostEventName]: { name: Name; value: NodeTopics[Name] } }[HostEventName];

const isHostEventName = (name: string): name is HostEventName =>
  Object.prototype.hasOwnProperty.call(HOST_EVENT_FIELDS, name);

/**
 * An `ssh.`, `sudo.` or `authentik.` event of a node, checked and copied: the data of a node is not trusted. An unknown name, a
 * missing field or a field of the wrong type gives `undefined`.
 */
export function asHostEvent(name: string, record: Record<string, unknown>): HostEventMessage | undefined {
  if (!isHostEventName(name)) return undefined;
  const fields: Record<string, FieldKind> = HOST_EVENT_FIELDS[name];
  const entries = Object.entries(fields);
  if (!entries.every(([key, kind]) => FIELD_CHECKS[kind](record[key]))) return undefined;
  const value = Object.fromEntries(
    entries
      .filter(([key]) => record[key] !== undefined)
      .map(([key, kind]) => [key, kind === "binding?" ? asSignBinding(record[key]) : record[key]]),
  );

  return { name, value } as HostEventMessage;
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
