import type { LiveInfo } from "./live";
import type { Found } from "./scan";
import type { SessionChains } from "./SessionChains";

/** A `/clear` starts its transcript a moment after the old one gets its last write (0.11 to 0.23 s in the real data). */
const CLEAR_BEFORE_MS = 500;
const CLEAR_AFTER_MS = 2500;

/**
 * Pairs (older id, newer id) for transcripts that start with `/clear`. The older transcript is the only other transcript
 * of the folder whose last write is within a moment of the `/clear` command. A second candidate, or an older transcript
 * that two `/clear` transcripts want, gives no pair: a wrong join is worse than a missing one.
 */
export function matchByTime(found: readonly Found[]): [string, string][] {
  const wanted = new Map<string, string[]>();

  for (const session of found) {
    const { clearedAt } = session;
    if (clearedAt === undefined) continue;
    const founds = found.filter(
      (item) =>
        item.id !== session.id &&
        item.mtimeMs >= clearedAt - CLEAR_BEFORE_MS &&
        item.mtimeMs <= clearedAt + CLEAR_AFTER_MS,
    );
    if (founds.length === 1) wanted.set(founds[0].id, [...(wanted.get(founds[0].id) ?? []), session.id]);
  }

  return [...wanted].flatMap(([pred, succ]) => (succ.length === 1 ? [[pred, succ[0]] as [string, string]] : []));
}

/** The transcripts that show in the list, and for each of them the earlier transcripts that were folded into it. */
export interface FoldedSessions {
  visible: Found[];
  earlier: Map<string, Found[]>;
}

/** The newest transcript of a chain is the one that shows. */
function newestOf(members: readonly Found[]): Found {
  return members.reduce((member, candidate) => (candidate.mtimeMs > member.mtimeMs ? candidate : member));
}

/**
 * Folds the transcripts of one chain (sessions that `/clear` joined) into the newest one. It first remembers which
 * session ids belong together, in the chain store: the same Remote Control connection (exact), and the first session
 * of a running process (exact, Linux only). Then a `/clear` that no running file showed is matched by time.
 * A move to the background also joins two transcripts, but it is never stored: when someone uses the old session
 * again, the two split.
 */
export class SessionFolding {
  constructor(private readonly chains: Pick<SessionChains, "link" | "observe" | "chainOf" | "bridgeOf">) {}

  async fold(
    found: readonly Found[],
    live: ReadonlyMap<string, LiveInfo> | undefined,
    moves: readonly [string, string][] = [],
  ): Promise<FoldedSessions> {
    if (live) await this.rememberLiveLinks(live);
    await this.linkByTime(found);
    const byId = new Map(found.map((item) => [item.id, item]));
    const hidden = new Set<string>();
    const earlier = new Map<string, Found[]>();

    for (const item of found) {
      if (hidden.has(item.id)) continue;
      const members = await this.membersOf(item.id, byId, moves);
      if (members.length < 2) continue;
      const head = newestOf(members);
      const others = members.filter((member) => member !== head);
      for (const member of others) hidden.add(member.id);
      earlier.set(head.id, others);
    }

    return { visible: found.filter((item) => !hidden.has(item.id)), earlier };
  }

  private async rememberLiveLinks(live: ReadonlyMap<string, LiveInfo>): Promise<void> {
    await this.chains.observe(
      [...live].flatMap(([id, liveInfo]) => (liveInfo.bridgeId ? [[liveInfo.bridgeId, id] as const] : [])),
    );

    for (const [id, liveInfo] of live) {
      if (liveInfo.firstSessionId) await this.chains.link(liveInfo.firstSessionId, id);
    }
  }

  private async linkByTime(found: readonly Found[]): Promise<void> {
    for (const [pred, succ] of matchByTime(found)) await this.chains.link(pred, succ);
  }

  /** The transcripts of this folder that are joined to `id`: by its stored chain and by moves, directly or through others. */
  private async membersOf(
    id: string,
    byId: ReadonlyMap<string, Found>,
    moves: readonly [string, string][],
  ): Promise<Found[]> {
    const joined = new Set([id]);

    // A set also visits the ids that the loop adds.
    for (const next of joined) {
      const moved = moves.filter((pair) => pair.includes(next)).flat();
      for (const other of [...(await this.chains.chainOf(next)), ...moved]) joined.add(other);
    }

    return [...joined].flatMap((memberId) => byId.get(memberId) ?? []);
  }
}
