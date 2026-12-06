import { hostUrl, request } from "../../shared/http";

/** How the session started: a Remote Control server (`server`), the launcher in the background, a terminal, or a script. A node older than this field sends none. */
export type SessionOrigin = "server" | "background" | "terminal" | "script";

/** `live`: set only while the session runs. `background`: the launcher started it in the background. `status` is "busy" or "idle", or absent for a status the node does not know. `remoteControl`: attached to Remote Control. */
export type Session = {
  id: string;
  root: string;
  name?: string;
  branch?: string;
  startedAt: string;
  lastActiveAt: string;
  /** Bytes of memory of the process tree. Only on a running session; missing on an old node. */
  memory?: number;
  live?: { status?: string; remoteControl: boolean; background?: true };
  origin?: SessionOrigin;
  /** The session can be reached through Remote Control (also while it is not running). */
  remoteControl?: boolean;
  /** The address of the session on claude.ai. */
  claudeUrl?: string;
  earlier?: string[];
};
/** The session whose process tree a stream carries. */
export type TreeKey = { host: string; instance: string; session: string };
/** One process. `bytes`: its own memory. `total`: with all its children. */
export type ProcessNode = { pid: number; ppid: number; name: string; target?: string; bytes: number; total: number };
/** The `tree` event of the process tree stream: the whole state each time. */
export type TreeUpdate = {
  status: "loading" | "ok" | "ended" | "error" | "offline" | "unsupported" | "busy";
  scannedAt?: string;
  processes?: ProcessNode[];
  truncated?: true;
};
/** `confirmed`: the write succeeded. A denied, failed or unanswered call is false. A node older than this field sends none. */
export type TouchedFile = { path: string; inside: boolean; tool: "write" | "edit"; at: string; confirmed?: boolean };
export type Entry = { name: string; kind: "dir" | "file" | "other"; size?: number; mtime: string };
export type Listing = { path: string; parent: string | null; entries: Entry[] };
export type Preview = { name: string; size: number; kind: "text" | "binary"; text?: string; truncated?: boolean };

const base = (host: string, instance: string) => `${hostUrl(host)}/instances/${encodeURIComponent(instance)}/sessions`;
const sessionBase = (host: string, instance: string, session: string) =>
  `${base(host, instance)}/${encodeURIComponent(session)}`;

/** A session of the hub list: the node and the instance it belongs to come with it. */
export type GlobalSession = Session & {
  instance: { id: string; name: string; path: string; state: string };
  host: { id: string; name: string };
};
/**
 * What the hub knows about one node's part of the list. `unavailable`: the node cannot list sessions. `loading`: no list yet.
 * `truncated`: the node sent only its newest rows. The UI does not show it.
 */
export type HostSessions = {
  id: string;
  name: string;
  status: "ok" | "offline" | "error" | "unavailable" | "loading";
  error?: string;
  scannedAt?: string;
  truncated?: boolean;
};
export type AllSessions = { sessions: GlobalSession[]; hosts: HostSessions[] };
/** One host's part of the list: the `host` event of the sessions stream. */
export type HostPart = { host: HostSessions; rows: GlobalSession[] };

/** The sessions of every node and instance, from the hub (each node answers from its own cached list). */
export const listAllSessions = () => request<AllSessions>("GET", "/api/sessions");

/** Stops the live process of the session. */
export const stopSession = (host: string, instance: string, session: string) =>
  request<{ stopped: true }>("POST", `${sessionBase(host, instance, session)}/stop`);

/** Starts the session in the background with Remote Control. `restart`: the launcher stops the live process first. */
export const startBackground = (host: string, instance: string, session: string, restart: boolean) =>
  request<{ short: string }>("POST", `${sessionBase(host, instance, session)}/background`, { restart });

export const getTouched = (host: string, instance: string, session: string) =>
  request<TouchedFile[]>("GET", `${sessionBase(host, instance, session)}/touched`);

/** A file that git shows as changed in the session folder since the session started (the node sends it from /changed). */
export type ChangedFile = TouchedFile & { state: "uncommitted" | "committed" | "deleted" };

export const getChanged = (host: string, instance: string, session: string) =>
  request<ChangedFile[]>("GET", `${sessionBase(host, instance, session)}/changed`);

/** One session of one instance on one host: the three names that every call to a session needs. */
export type SessionRef = { host: string; instance: string; session: string };
const sessionUrl = (ref: SessionRef) => sessionBase(ref.host, ref.instance, ref.session);

export const listFiles = (ref: SessionRef, path: string, hidden: boolean) => {
  const params = new URLSearchParams();
  if (path) params.set("path", path);
  if (hidden) params.set("hidden", "1");
  const qs = params.toString();
  return request<Listing>("GET", `${sessionUrl(ref)}/files${qs ? `?${qs}` : ""}`);
};

/** `abs: true`: `path` is the absolute path of a touched file (it may be outside the session folder). */
export type FileOpts = { abs?: boolean };
const fileKey = (options: FileOpts) => (options.abs ? "abs" : "path");

export const getPreview = (ref: SessionRef, path: string, options: FileOpts = {}) =>
  request<Preview>("GET", `${sessionUrl(ref)}/file?${new URLSearchParams({ [fileKey(options)]: path })}`);

/** A plain link: the browser sends its login cookie with it. */
export const downloadUrl = (ref: SessionRef, path: string, options: FileOpts = {}) =>
  `${sessionUrl(ref)}/download?${fileKey(options)}=${encodeURIComponent(path)}`;
