import { isServerSessionId } from "./background/stop";
import { claudeUrlOf } from "./claudeurl";
import type { JobInfo } from "./jobs";
import type { LiveInfo } from "./live";
import { chooseName, nameInfoOf, tidy, transcriptBranch, transcriptBridgeId } from "./names";
import type { NameInfo, NameSource } from "./names";
import type { Found } from "./scan";
import type { SessionCatalog, SessionSummary } from "./SessionCatalog";

/** A version 4 uuid: the id that Claude Code gives a session it starts itself. */
const V4_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4/;

/** The `live` field of a session summary, copied field by field: nothing else from the running-session file reaches the answer. */
export function liveOf(info: LiveInfo): { status?: string; remoteControl: boolean; background?: true } {
  const live: { status?: string; remoteControl: boolean; background?: true } = { remoteControl: info.remoteControl };
  if (info.status !== undefined) live.status = info.status;
  if (info.background === true) live.background = true;
  return live;
}

/**
 * The first fact that applies decides the origin. A server session always uses Remote Control. A live v5 session counts
 * as a server session only with the live entrypoint "sdk-cli", the fact that the stop checks (background/stop.ts): a
 * terminal that ran `claude --resume <v5 id>` has the same id.
 */
function originOf(item: Found, liveInfo: LiveInfo | undefined, job: JobInfo | undefined): SessionSummary["origin"] {
  if (isServerSessionId(item.id)) return serverIdOrigin(liveInfo);
  if (liveInfo?.background === true || job) return "background";
  return entrypointOrigin(item);
}

/** The origin of a session with a server id: a live one with another entrypoint is a terminal. */
function serverIdOrigin(liveInfo: LiveInfo | undefined): SessionSummary["origin"] {
  return liveInfo && liveInfo.entrypoint !== "sdk-cli" ? "terminal" : "server";
}

/** The origin that the entrypoint of the transcript tells, or undefined when it tells none. */
function entrypointOrigin(item: Found): SessionSummary["origin"] {
  if (item.entrypoint === "cli") return "terminal";
  return item.entrypoint === "sdk-cli" && V4_ID.test(item.id) ? "script" : undefined;
}

/** A server session always uses Remote Control. Any other one uses it while it runs with it. */
function usesRemoteControl(origin: SessionSummary["origin"], liveInfo: LiveInfo | undefined): boolean {
  return origin === "server" || liveInfo?.remoteControl === true;
}

/** The fields that every summary has. `first` is the earliest transcript of the chain, which gives the start. */
function baseOf(item: Found, first: Found | undefined): SessionSummary {
  const lastActiveAt = new Date(item.mtimeMs).toISOString();
  return {
    id: item.id,
    root: item.root,
    startedAt: first?.startedAt ?? item.startedAt ?? lastActiveAt,
    lastActiveAt,
    remoteControl: false,
  };
}

/** The names that one session can have, with where each one came from. */
interface NameSources {
  live?: string;
  liveIsDefault?: boolean;
  chain?: NameInfo;
  own?: NameInfo;
}

/** The source of the name that `chooseName` picked. */
function sourceOf(picked: string, sources: NameSources): NameSource {
  if (!sources.liveIsDefault && picked === sources.live) return "live";
  if (picked === sources.chain?.name) return sources.chain.source;
  if (picked === sources.own?.name) return sources.own.source;
  return "default";
}

/** The name that the name memory gets to judge, in the order of `chooseName` (names.ts), or undefined with no name. */
function candidateOf(sources: NameSources): NameInfo | undefined {
  const picked = chooseName({
    live: sources.live,
    liveIsDefault: sources.liveIsDefault,
    chain: sources.chain?.name,
    transcript: sources.own?.name,
  });
  return picked === undefined ? undefined : { name: picked, source: sourceOf(picked, sources) };
}

/** The transcript that started first, or undefined when there is none. */
function startOf(chain: readonly Found[] | undefined): Found | undefined {
  if (!chain?.length) return undefined;
  return chain.reduce((total, entry) => ((entry.startedAt ?? "") < (total.startedAt ?? "") ? entry : total));
}

/** The ids of the transcripts, oldest start first. */
function idsOldestFirst(chain: readonly Found[]): string[] {
  return [...chain]
    .sort((left, right) => ((left.startedAt ?? "") < (right.startedAt ?? "") ? -1 : 1))
    .map((session) => session.id);
}

/** What the running-session files and the background jobs say, read once for a whole list. */
export interface SummarySources {
  live?: ReadonlyMap<string, LiveInfo>;
  jobs: ReadonlyMap<string, JobInfo>;
}

/** Builds the summary of one session of the list from its transcript, its earlier transcripts and the live and job facts. */
export class SessionSummaryBuilder {
  constructor(
    private readonly catalog: SessionCatalog,
    private readonly sources: SummarySources,
  ) {}

  /** `earlier` holds the transcripts that `/clear` folded into this one. */
  async build(item: Found, earlier: readonly Found[] | undefined): Promise<SessionSummary> {
    const first = startOf(earlier);
    const liveInfo = this.sources.live?.get(item.id);
    const summary = baseOf(item, first);
    const name = await this.nameOf(item, earlier, first, liveInfo);
    if (name) summary.name = name;
    await this.addConnection(summary, item, liveInfo);
    // The branch it is on now (the tail of the transcript). A session that never wrote one there keeps the branch it started on.
    const branch = (await transcriptBranch(this.catalog.fs, item, this.catalog.names)) ?? item.branch;
    if (branch) summary.branch = branch;
    if (earlier?.length) summary.earlier = idsOldestFirst(earlier);
    return summary;
  }

  /** The running state, the origin and the Remote Control facts. */
  private async addConnection(summary: SessionSummary, item: Found, liveInfo: LiveInfo | undefined): Promise<void> {
    const job = this.sources.jobs.get(item.id);
    // Field by field: nothing else from the running-session file reaches the answer.
    if (liveInfo) summary.live = liveOf(liveInfo);
    const origin = originOf(item, liveInfo, job);
    if (origin) summary.origin = origin;
    summary.remoteControl = usesRemoteControl(origin, liveInfo);
    const claudeUrl = await this.claudeUrlOf(item, liveInfo, job);
    if (claudeUrl) summary.claudeUrl = claudeUrl;
  }

  /**
   * The name of the session. The order of the sources is chooseName (names.ts). The name memory then decides: a name
   * that the launcher learned from a better source stays, also after `/compact`.
   */
  private async nameOf(
    item: Found,
    earlier: readonly Found[] | undefined,
    first: Found | undefined,
    liveInfo: LiveInfo | undefined,
  ): Promise<string | undefined> {
    const { fs, names } = this.catalog;
    const chainInfo = first ? await nameInfoOf(fs, first, names) : undefined;
    const ownInfo = await nameInfoOf(fs, item, names);
    const candidate = candidateOf({
      live: tidy(liveInfo?.name),
      liveIsDefault: liveInfo?.nameIsDefault,
      chain: chainInfo,
      own: ownInfo,
    });
    const chain = [item.id, ...(earlier ?? []).map((entry) => entry.id)];
    return (await this.catalog.nameMemory.resolve({ id: item.id, chain, candidate, file: item.file }))?.name;
  }

  /**
   * The first source whose bridge id gives an address wins: the running file, the chain store, the job, the
   * transcript. A bad id in one source does not hide a good one in the next. The transcript is read only when needed.
   */
  private async claudeUrlOf(
    item: Found,
    liveInfo: LiveInfo | undefined,
    job: JobInfo | undefined,
  ): Promise<string | undefined> {
    return (
      claudeUrlOf(liveInfo?.bridgeId) ??
      claudeUrlOf(await this.catalog.chains.bridgeOf(item.id)) ??
      claudeUrlOf(job?.bridgeId) ??
      claudeUrlOf(await transcriptBridgeId(this.catalog.fs, item, this.catalog.names))
    );
  }
}
