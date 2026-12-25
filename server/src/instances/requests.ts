import { HttpError } from "../shared/HttpError";
import { isObject } from "../shared/requests";
import type { SettingsPatch, SpawnMode } from "./settings";

// The bodies of the instance routes. The local routes (`app.ts`) and the routes that forward to a node
// (`hosts/api/forward.ts`) both parse them here, so a local host and a remote host accept the same input.

/** `undefined` when absent. Throws 400 for a value that is not a non-empty string. */
function optionalUser(body: Record<string, unknown>): string | undefined {
  if (body.user === undefined) return undefined;
  if (typeof body.user !== "string") throw new HttpError(400, "user must be a string");
  if (body.user === "") throw new HttpError(400, "user must not be empty");
  return body.user;
}

const SPAWN_MODES: readonly SpawnMode[] = ["same-dir", "worktree"];

const SETTINGS_FIELDS: ReadonlySet<string> = new Set(["createSession", "spawnMode", "sshRequests", "sudoRequests"]);

/** `undefined` when absent. Throws 400 for a value that is not a boolean. */
function optionalBoolean(body: Record<string, unknown>, field: string): boolean | undefined {
  const value = body[field];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw new HttpError(400, `${field} must be a boolean`);
  return value;
}

/** `undefined` when absent. Throws 400 for a value that is not a string. */
function optionalString(body: Record<string, unknown>, field: string): string | undefined {
  const value = body[field];
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new HttpError(400, `${field} must be a string`);
  return value;
}

function optionalSpawnMode(body: Record<string, unknown>): SpawnMode | undefined {
  if (body.spawnMode === undefined) return undefined;
  if (typeof body.spawnMode !== "string" || !SPAWN_MODES.includes(body.spawnMode as SpawnMode))
    throw new HttpError(400, "spawnMode must be same-dir or worktree");
  return body.spawnMode as SpawnMode;
}

export interface StartRequest {
  path: string;
  name?: string;
  user?: string;
  addTrust?: boolean;
  createSession?: boolean;
  spawnMode?: SpawnMode;
  sshRequests?: boolean;
  sudoRequests?: boolean;
}

/** The four settings fields of a body. A field that is absent is left out of the result. */
function parseSettingsFields(body: Record<string, unknown>): SettingsPatch {
  const createSession = optionalBoolean(body, "createSession");
  const spawnMode = optionalSpawnMode(body);
  const sshRequests = optionalBoolean(body, "sshRequests");
  const sudoRequests = optionalBoolean(body, "sudoRequests");
  return {
    ...(createSession === undefined ? {} : { createSession }),
    ...(spawnMode === undefined ? {} : { spawnMode }),
    ...(sshRequests === undefined ? {} : { sshRequests }),
    ...(sudoRequests === undefined ? {} : { sudoRequests }),
  };
}

/** The body of `PATCH /instances/:id`. At least one known field is required. An unknown field is an error. */
export function parseSettingsPatch(body: unknown): SettingsPatch {
  if (!isObject(body)) throw new HttpError(400, "body must be an object");

  for (const key of Object.keys(body)) {
    if (!SETTINGS_FIELDS.has(key)) throw new HttpError(400, `unknown field: ${key}`);
  }

  const patch = parseSettingsFields(body);

  if (Object.keys(patch).length === 0) {
    throw new HttpError(400, "at least one of createSession, spawnMode, sshRequests and sudoRequests is required");
  }

  return patch;
}

/** The body of `POST /instances`. Only the known fields are returned. */
export function parseStartRequest(body: unknown): StartRequest {
  if (!isObject(body)) throw new HttpError(400, "body must be an object");
  if (typeof body.path !== "string" || !body.path) throw new HttpError(400, "path is required");
  const name = optionalString(body, "name");
  const user = optionalUser(body);
  const addTrust = optionalBoolean(body, "addTrust");
  return {
    path: body.path,
    ...(name === undefined ? {} : { name }),
    ...(user === undefined ? {} : { user }),
    ...(addTrust === undefined ? {} : { addTrust }),
    ...parseSettingsFields(body),
  };
}

export interface RestartRequest {
  addTrust?: boolean;
}

/** The body of `POST /instances/:id/restart`. Only the known fields are returned. */
export function parseRestartRequest(body: unknown): RestartRequest {
  if (!isObject(body)) throw new HttpError(400, "body must be an object");
  const addTrust = optionalBoolean(body, "addTrust");
  return addTrust === undefined ? {} : { addTrust };
}

export interface MkdirRequest {
  parent: string;
  name: string;
  user?: string;
}

/** The body of `POST /fs/mkdir`. Only the known fields are returned. */
export function parseMkdirRequest(body: unknown): MkdirRequest {
  if (!isObject(body) || typeof body.parent !== "string" || typeof body.name !== "string") {
    throw new HttpError(400, "parent and name are required strings");
  }

  const user = optionalUser(body);
  return { parent: body.parent, name: body.name, ...(user === undefined ? {} : { user }) };
}

export interface CloneRequest {
  repo: string;
  parent: string;
  user?: string;
}

/** The body of `POST /clone`. Only the known fields are returned. */
export function parseCloneRequest(body: unknown): CloneRequest {
  if (!isObject(body)) throw new HttpError(400, "body must be an object");
  if (typeof body.repo !== "string" || typeof body.parent !== "string")
    throw new HttpError(400, "repo and parent are required strings");
  const user = optionalUser(body);
  return { repo: body.repo, parent: body.parent, ...(user === undefined ? {} : { user }) };
}

export interface LoginRequest {
  user?: string;
}

/** The body of `POST /github/login`. An empty object means no user. */
export function parseLoginRequest(body: unknown): LoginRequest {
  if (!isObject(body)) throw new HttpError(400, "body must be an object");
  const user = optionalUser(body);
  return user === undefined ? {} : { user };
}
