import type { StoreStreamEvents } from "./stream";

/** How the session started: a Remote Control server (`server`), the launcher in the background, a terminal, or a script. A node older than this field sends none. */
export type SessionOrigin = "server" | "background" | "terminal" | "script";

/**
 * A session as a node sends it. `live`: set only while the session runs. `background`: the launcher started it in the
 * background. `status` is "busy" or "idle", or absent for a status the node does not know. `root` is used by the node and
 * is never shown in the web.
 */
export interface Session {
  id: string;
  root: string;
  name?: string;
  branch?: string;
  startedAt: string;
  lastActiveAt: string;
  /** Bytes of memory of the process tree. Only on a running session, and set only while somebody watches; missing on an old node. */
  memory?: number;
  live?: { status?: string; remoteControl: boolean; background?: true };
  /** How the session started. Absent when no fact tells (a transcript from a tool that is not Claude Code, say). */
  origin?: SessionOrigin;
  /**
   * The session uses Remote Control: a server session always, any other one while it runs with it. It can be reached
   * through Remote Control also while it is not running. An older node does not send it.
   */
  remoteControl?: boolean;
  /** The claude.ai address of the session, when one of the sources names its Remote Control connection. */
  claudeUrl?: string;
  /** Set when `/clear` made this session out of earlier ones (same Remote Control connection): their ids, oldest first. */
  earlier?: string[];
}

/** A session of one instance: the instance it belongs to comes with it. */
export type SessionRow = Session & {
  instance: { id: string; name: string; path: string; state: string };
};

/** A session of the hub list: the node it belongs to comes with it. */
export type GlobalSession = SessionRow & { host: { id: string; name: string } };

/**
 * What the hub knows about one node's part of the list. `unavailable`: the node cannot list sessions. `loading`: no list yet.
 * `truncated` is true when the node sent only its newest rows (see MAX_SESSIONS_BYTES). It is absent when the list is
 * whole. The UI does not show it.
 */
export interface HostSessions {
  id: string;
  name: string;
  status: "ok" | "offline" | "error" | "unavailable" | "loading";
  error?: string;
  scannedAt?: string;
  truncated?: boolean;
}

/** One host's part of the list: the `host` event of the sessions stream. */
export interface HostPart {
  host: HostSessions;
  rows: GlobalSession[];
}

/** The sessions of every node and instance, from the hub. */
export interface AllSessions {
  sessions: GlobalSession[];
  hosts: HostSessions[];
}

/** `GET /api/sessions/events`. */
export type SessionsStreamEvents = StoreStreamEvents<AllSessions, HostPart>;
