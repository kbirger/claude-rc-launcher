import { hostUrl, request } from "../../shared/http";
import type { AllSessions } from "#contracts/sessions";

export type { AllSessions, GlobalSession, HostPart, HostSessions, Session, SessionOrigin } from "#contracts/sessions";
/** The session whose process tree a stream carries. */
export type TreeKey = { host: string; instance: string; session: string };
export type { ProcessNode, TreeUpdate } from "#contracts/processTrees";
/** `confirmed`: the write succeeded. A denied, failed or unanswered call is false. A node older than this field sends none. */
export type TouchedFile = { path: string; inside: boolean; tool: "write" | "edit"; at: string; confirmed?: boolean };
export type Entry = { name: string; kind: "dir" | "file" | "other"; size?: number; mtime: string };
export type Listing = { path: string; parent: string | null; entries: Entry[] };
export type Preview = { name: string; size: number; kind: "text" | "binary"; text?: string; truncated?: boolean };

const base = (host: string, instance: string) => `${hostUrl(host)}/instances/${encodeURIComponent(instance)}/sessions`;
const sessionBase = (host: string, instance: string, session: string) =>
  `${base(host, instance)}/${encodeURIComponent(session)}`;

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
