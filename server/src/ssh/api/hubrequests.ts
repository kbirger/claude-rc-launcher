import { HOST_ID_RE } from "../../shared/hostid";
import { HttpError } from "../../shared/HttpError";
import type { KeySlot } from "../hub/SshKeyStore";
import type { NewTargetInput, TargetChange } from "../hub/SshTargetService";
import { isSystemType, keyFileProblem, MAX_NODES } from "../TargetStore";
import type { TargetState } from "../TargetStore";

// The parsers of the bodies and the queries of the hub routes. Each one checks a value, throws a `HttpError` 400 with a
// plain text, and gives a typed value. A route calls them, then calls one method of a service.

export const B64URL_RE = /^[A-Za-z0-9_-]+$/;
export const MAX_SECRET_CHARS = 4096;
/** The longest id of an unlock slot. */
export const MAX_SLOT_ID = 40;

/** The key slot of a request: `main` when absent, else `main` or `provisioner`. */
export function slotOf(value: unknown): KeySlot {
  if (value === undefined || value === "main") return "main";
  if (value === "provisioner") return "provisioner";
  throw new HttpError(400, "key must be main or provisioner");
}

export function text(body: Record<string, unknown>, name: string): string {
  const value = body[name];
  if (typeof value !== "string" || !value) throw new HttpError(400, `${name} is required`);
  return value;
}

/** A recovery code of a body, at most `MAX_SECRET_CHARS` long. */
export function recoveryCode(body: Record<string, unknown>): string {
  const code = text(body, "code");
  if (code.length > MAX_SECRET_CHARS) throw new HttpError(400, "code is too long");
  return code;
}

/** The credential id of a passkey. */
function passkeyId(value: unknown): string {
  if (typeof value !== "string" || !B64URL_RE.test(value) || value.length > MAX_SECRET_CHARS)
    throw new HttpError(400, "credentialId must be base64url text");
  return value;
}

/** The `method` and `credentialId` of a setup or a recovery. */
export function parseMethod(body: Record<string, unknown>): { method: "prf" | "passphrase"; credentialId?: string } {
  const { method, credentialId } = body;
  if (method !== "prf" && method !== "passphrase") throw new HttpError(400, "method must be prf or passphrase");

  if (method === "prf") return { method, credentialId: passkeyId(credentialId) };
  if (credentialId !== undefined) throw new HttpError(400, "credentialId is for a passkey only");
  return { method };
}

/** A list of host ids as text, with no check of the ids. */
function parseTextList(value: unknown): string[] {
  if (!Array.isArray(value) || !value.every((node) => typeof node === "string"))
    throw new HttpError(400, "nodes must be a list of host ids");
  return value;
}

/** The list of nodes of a target. Each host must exist, and a hub that runs no sessions has no host `local`. */
export function parseNodes(value: unknown, knownHosts: () => string[]): string[] {
  const nodes = parseTextList(value);
  if (nodes.length > MAX_NODES) throw new HttpError(400, `nodes can hold at most ${MAX_NODES} host ids`);
  if (!nodes.every((node) => HOST_ID_RE.test(node))) throw new HttpError(400, "a node id is not valid");
  if (new Set(nodes).size !== nodes.length) throw new HttpError(400, "nodes has a duplicate");
  const known = knownHosts();
  const unknown = nodes.find((node) => !known.includes(node));
  if (unknown !== undefined) throw new HttpError(400, `no such host: ${unknown}`);
  return [...nodes];
}

function optionalText(body: Record<string, unknown>, name: string, problem: string): string | undefined {
  const value = body[name];
  if (value !== undefined && typeof value !== "string") throw new HttpError(400, problem);
  return value;
}

function optionalNumber(body: Record<string, unknown>, name: string, problem: string): number | undefined {
  const value = body[name];
  if (value !== undefined && typeof value !== "number") throw new HttpError(400, problem);
  return value;
}

/** The managed host and the key file of a new target. The key file must fit the system type and the host. */
function parseKeyPlace(body: Record<string, unknown>, systemType: NewTargetInput["systemType"]) {
  const managedHost = optionalText(body, "managedHost", "managedHost must be a host id");
  const keyFile = optionalText(body, "keyFile", "keyFile must be text");
  const keyFileBad = keyFileProblem(keyFile, systemType, managedHost !== undefined);
  if (keyFileBad) throw new HttpError(400, keyFileBad);

  return {
    ...(managedHost !== undefined ? { managedHost } : {}),
    ...(keyFile !== undefined ? { keyFile } : {}),
  };
}

/** The address and the port of a new target. */
function parseReach(body: Record<string, unknown>) {
  const address = optionalText(body, "address", "address must be text");
  const port = optionalNumber(body, "port", "port must be a number");

  return {
    ...(address !== undefined ? { address } : {}),
    ...(port !== undefined ? { port } : {}),
  };
}

/** The body of a new target. The checks run in the order of the fields. */
export function parseNewTarget(body: Record<string, unknown>, knownHosts: () => string[]): NewTargetInput {
  const id = text(body, "id");
  const account = text(body, "account");
  const { systemType } = body;
  if (!isSystemType(systemType)) throw new HttpError(400, "systemType is not valid");
  const nodes = parseNodes(body.nodes, knownHosts);

  return { id, account, systemType, nodes, ...parseKeyPlace(body, systemType), ...parseReach(body) };
}

function parseChangeState(value: unknown): TargetState | undefined {
  if (value === undefined) return undefined;
  if (value === "disabled" || value === "draft") return value;
  throw new HttpError(400, "state must be disabled or draft");
}

function requireSomeChange(body: Record<string, unknown>): void {
  if (body.state === undefined && body.nodes === undefined) throw new HttpError(400, "give state, nodes or both");
}

function parseConfirm(value: unknown): boolean | undefined {
  if (value !== undefined && typeof value !== "boolean") throw new HttpError(400, "confirm must be true or false");
  return value;
}

/** The body of a PATCH of a target: `state`, `nodes` or both, and `confirm`. */
export function parseTargetChange(body: Record<string, unknown>, knownHosts: () => string[]): Omit<TargetChange, "by"> {
  requireSomeChange(body);
  const state = parseChangeState(body.state);
  const nodes = body.nodes !== undefined ? parseNodes(body.nodes, knownHosts) : undefined;
  const confirm = parseConfirm(body.confirm);

  return {
    ...(state !== undefined ? { state } : {}),
    ...(nodes !== undefined ? { nodes } : {}),
    ...(confirm !== undefined ? { confirm } : {}),
  };
}

/** The minutes of an approve, or undefined when the body gives none. */
export function parseMinutes(body: Record<string, unknown>): number | undefined {
  if (body.minutes !== undefined && typeof body.minutes !== "number")
    throw new HttpError(400, "minutes must be a number");
  return body.minutes;
}
