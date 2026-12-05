/*
 * The sessions of an instance folder, read from Claude Code transcripts. One SessionCatalog holds the seams and the
 * name cache. `instance()` gives the sessions of one folder, and `find()` gives one Session. This file only READS
 * TRANSCRIPTS. `Session.open()` gives a PinnedRoot (PinnedRoot.ts), and only a PinnedRoot opens a project file.
 * See docs/session-files.md.
 */
import { realpath } from "node:fs/promises";
import { HostPlatform } from "../shared/HostPlatform";
import { openDownload, previewIn } from "./files";
import { InstanceSessions } from "./InstanceSessions";
import { readJobs } from "./jobs";
import type { JobInfo } from "./jobs";
import { listSessionProcesses, readLiveSessions } from "./live";
import type { ListedProcess, LiveInfo } from "./live";
import type { NameMemory } from "./NameMemory";
import { newNameCache } from "./names";
import type { NameCache } from "./names";
import type { SessionChains } from "./SessionChains";
import { defaultTranscriptFs } from "./transcriptfs";
import type { TranscriptFs } from "./transcriptfs";

/** `live`: set only while the session runs (see live.ts). `root` is used by the node and is never shown in the web. */
export interface SessionSummary {
  id: string;
  root: string;
  name?: string;
  branch?: string;
  startedAt: string;
  lastActiveAt: string;
  live?: { status?: string; remoteControl: boolean; background?: true };
  /** How the session started. Absent when no fact tells (a transcript from a tool that is not Claude Code, say). */
  origin?: "server" | "background" | "terminal" | "script";
  /** True when the session uses Remote Control: a server session always, any other one while it runs with it. */
  remoteControl: boolean;
  /** The claude.ai address of the session, when one of the sources names its Remote Control connection. */
  claudeUrl?: string;
  /** Set when `/clear` made this session out of earlier ones (same Remote Control connection): their ids, oldest first. */
  earlier?: string[];
}

export type LiveReader = (home: string) => Promise<ReadonlyMap<string, LiveInfo>>;

export type JobsReader = (home: string) => Promise<ReadonlyMap<string, JobInfo>>;

export type ProcessLister = (home: string) => Promise<ListedProcess[]>;

export interface SessionCatalogOptions {
  fs?: TranscriptFs;
  names?: NameCache;
  live?: LiveReader;
  /** Lists the processes of the running sessions of a home folder. */
  processes?: ProcessLister;
  /** Reads the background jobs of a home folder. The default reads `<home>/.claude/jobs` (see jobs.ts). */
  jobs?: JobsReader;
  /** The chains of sessions that `/clear` joined. */
  chains: Pick<SessionChains, "link" | "observe" | "chainOf" | "bridgeOf">;
  /** The remembered session names. Its owner tells it which file system the catalog reads (`useFs`). */
  nameMemory: Pick<NameMemory, "resolve">;
  /** The node's own state folders: an `abs` there is never served. */
  refuseDirs?: readonly string[];
  platform?: NodeJS.Platform;
  openDownload?: typeof openDownload;
  previewIn?: typeof previewIn;
}

/** The readers of a home folder: what the options set, else the real ones. */
function homeReaders(options: SessionCatalogOptions): { live: LiveReader; jobs: JobsReader; processes: ProcessLister } {
  return {
    live: options.live ?? ((home) => readLiveSessions({ home })),
    jobs: options.jobs ?? ((home) => readJobs(home)),
    processes: options.processes ?? ((home) => listSessionProcesses({ home })),
  };
}

export class SessionCatalog {
  readonly fs: TranscriptFs;
  readonly names: NameCache;
  readonly chains: SessionCatalogOptions["chains"];
  readonly nameMemory: SessionCatalogOptions["nameMemory"];
  readonly platform: NodeJS.Platform;
  readonly openDownload: typeof openDownload;
  readonly previewIn: typeof previewIn;
  private readonly live: LiveReader;
  private readonly jobs: JobsReader;
  private readonly lister: ProcessLister;
  private readonly refuseDirs?: readonly string[];

  constructor(sessionCatalogOptions: SessionCatalogOptions) {
    this.fs = sessionCatalogOptions.fs ?? defaultTranscriptFs;
    this.names = sessionCatalogOptions.names ?? newNameCache();
    this.chains = sessionCatalogOptions.chains;
    this.nameMemory = sessionCatalogOptions.nameMemory;
    this.platform = sessionCatalogOptions.platform ?? HostPlatform.current().name;
    this.openDownload = sessionCatalogOptions.openDownload ?? openDownload;
    this.previewIn = sessionCatalogOptions.previewIn ?? previewIn;
    const readers = homeReaders(sessionCatalogOptions);
    this.live = readers.live;
    this.jobs = readers.jobs;
    this.lister = readers.processes;
    this.refuseDirs = sessionCatalogOptions.refuseDirs;
  }

  /** No I/O here. */
  instance(options: { path: string; home: string }): InstanceSessions {
    return new InstanceSessions(this, options.path, options.home);
  }

  /** The running sessions by session id. It rejects as the reader rejects. */
  readLive(home: string): Promise<ReadonlyMap<string, LiveInfo>> {
    return this.live(home);
  }

  /** The background jobs by session id. It rejects as the reader rejects. */
  readJobs(home: string): Promise<ReadonlyMap<string, JobInfo>> {
    return this.jobs(home);
  }

  /** The process of each running session. It rejects as the lister rejects. */
  processes(home: string): Promise<ListedProcess[]> {
    return this.lister(home);
  }

  /** The state folders, as given and as real paths (a state folder reached through a link). */
  async refusedDirs(): Promise<string[]> {
    const given = this.refuseDirs ?? [];
    const real = await Promise.all(given.map((path) => realpath(path).catch(() => undefined)));
    return [...given, ...real.filter((item): item is string => item !== undefined)];
  }
}
