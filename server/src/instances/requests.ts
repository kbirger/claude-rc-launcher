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

function optionalCreateSession(body: Record<string, unknown>): boolean | undefined {
  if (body.createSession === undefined) return undefined;
  if (typeof body.createSession !== "boolean") throw new HttpError(400, "createSession must be a boolean");
  return body.createSession;
}

function optionalSshRequests(body: Record<string, unknown>): boolean | undefined {
  if (body.sshRequests === undefined) return undefined;
  if (typeof body.sshRequests !== "boolean") throw new HttpError(400, "sshRequests must be a boolean");
  return body.sshRequests;
}

function optionalSudoRequests(body: Record<string, unknown>): boolean | undefined {
  if (body.sudoRequests === undefined) return undefined;
  if (typeof body.sudoRequests !== "boolean") throw new HttpError(400, "sudoRequests must be a boolean");
  return body.sudoRequests;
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

/** The body of `PATCH /instances/:id`. At least one known field is required. An unknown field is an error. */
export function parseSettingsPatch(body: unknown): SettingsPatch {
  if (!isObject(body)) throw new HttpError(400, "body must be an object");

  for (const key of Object.keys(body)) {
    if (key !== "createSession" && key !== "spawnMode" && key !== "sshRequests" && key !== "sudoRequests")
      throw new HttpError(400, `unknown field: ${key}`);
  }

  const createSession = optionalCreateSession(body);
  const spawnMode = optionalSpawnMode(body);
  const sshRequests = optionalSshRequests(body);
  const sudoRequests = optionalSudoRequests(body);
  if (createSession === undefined && spawnMode === undefined && sshRequests === undefined && sudoRequests === undefined)
    throw new HttpError(400, "at least one of createSession, spawnMode, sshRequests and sudoRequests is required");
  return {
    ...(createSession === undefined ? {} : { createSession }),
    ...(spawnMode === undefined ? {} : { spawnMode }),
    ...(sshRequests === undefined ? {} : { sshRequests }),
    ...(sudoRequests === undefined ? {} : { sudoRequests }),
  };
}

/** The body of `POST /instances`. Only the known fields are returned. */
export function parseStartRequest(body: unknown): StartRequest {
  if (!isObject(body)) throw new HttpError(400, "body must be an object");
  if (typeof body.path !== "string" || !body.path) throw new HttpError(400, "path is required");
  if (body.name !== undefined && typeof body.name !== "string") throw new HttpError(400, "name must be a string");
  const user = optionalUser(body);
  if (body.addTrust !== undefined && typeof body.addTrust !== "boolean")
    throw new HttpError(400, "addTrust must be a boolean");
  const createSession = optionalCreateSession(body);
  const spawnMode = optionalSpawnMode(body);
  const sshRequests = optionalSshRequests(body);
  const sudoRequests = optionalSudoRequests(body);
  return {
    path: body.path,
    ...(body.name === undefined ? {} : { name: body.name }),
    ...(user === undefined ? {} : { user }),
    ...(body.addTrust === undefined ? {} : { addTrust: body.addTrust }),
    ...(createSession === undefined ? {} : { createSession }),
    ...(spawnMode === undefined ? {} : { spawnMode }),
    ...(sshRequests === undefined ? {} : { sshRequests }),
    ...(sudoRequests === undefined ? {} : { sudoRequests }),
  };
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
