import type { InstancesPayload } from "../instances";
import type { SessionsPayload } from "../sessions";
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

/** The JSON object in the data of an event, or `undefined` when the data is not JSON or not an object. */
export function parse(data: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(data);
    return isObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}
