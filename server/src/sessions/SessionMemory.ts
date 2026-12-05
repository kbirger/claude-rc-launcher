// The memory of the process tree of each running session. A live session file can be forged: the reader checks each
// claimed pid against the user (Linux) or the start time (Windows) of the claim.
import type { ProcessReader, ProcessRow, SessionRoot } from "./processes";
import type { SessionCatalog } from "./SessionCatalog";

/** Where the live files of an instance are, and the user that its processes must run as. */
export interface SessionHome {
  home: string;
  uid?: number;
}

/** The one rule for the SessionHome of an instance, from what `claudeHome(id)` gave. */
export function sessionHomeOf(
  target: { home: string; identity?: { uid?: number } },
  ownUid: () => number | undefined = () => process.getuid?.(),
): SessionHome {
  const uid = target.identity?.uid ?? ownUid();
  return uid === undefined ? { home: target.home } : { home: target.home, uid };
}

const TIMEOUT_MS = 5000;
/** The most reads of one sample. More than one is needed only when two live files claim one pid differently. */
const MAX_READS = 4;

interface Claim {
  key: string;
  root: SessionRoot;
}

/**
 * Puts the claims into groups in which each pid has one claim only. The reader answers by pid, so a claim that it
 * refuses must not get the rows of another claim of the same pid.
 */
function groupsOf(claims: Claim[]): Claim[][] {
  const groups: { claims: Claim[]; byPid: Map<number, string> }[] = [];

  for (const claim of claims) {
    const { pid, uid, procStart } = claim.root;
    const text = `${uid ?? ""}/${procStart ?? ""}`;
    let group = groups.find((item) => (item.byPid.get(pid) ?? text) === text);

    if (!group) {
      if (groups.length === MAX_READS) continue;
      group = { claims: [], byPid: new Map() };
      groups.push(group);
    }

    group.byPid.set(pid, text);
    group.claims.push(claim);
  }

  return groups.map((group) => group.claims);
}

const sumOf = (rows: ProcessRow[]) => rows.reduce((sum, row) => sum + row.bytes, 0);

export class SessionMemory {
  private readonly catalog: Pick<SessionCatalog, "processes">;
  private readonly reader: ProcessReader;
  private readonly timeoutMs: number;
  private reading = false;

  constructor(options: { catalog: Pick<SessionCatalog, "processes">; reader: ProcessReader; timeoutMs?: number }) {
    this.catalog = options.catalog;
    this.reader = options.reader;
    this.timeoutMs = options.timeoutMs ?? TIMEOUT_MS;
  }

  /** The root of each running session, by session id, from its newest live file. */
  async roots(home: SessionHome): Promise<Map<string, SessionRoot>> {
    const listed = await this.catalog.processes(home.home);
    return new Map(
      listed.map(({ sessionId, ...found }) => [
        sessionId,
        { ...found, ...(home.uid === undefined ? {} : { uid: home.uid }) },
      ]),
    );
  }

  /**
   * The bytes of the tree of each running session, by `instanceId\u0000sessionId`. `homes` is by instance id. It never
   * rejects. A read that fails or takes too long gives an empty map, and no new read starts while one still runs.
   */
  async totals(homes: Map<string, SessionHome>): Promise<Map<string, number>> {
    if (this.reading) return new Map();
    this.reading = true;
    const sample = this.sample(homes)
      .catch(() => new Map<string, number>())
      .finally(() => {
        this.reading = false;
      });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<Map<string, number>>((resolve) => {
      timer = setTimeout(() => {
        resolve(new Map());
      }, this.timeoutMs);
    });

    try {
      return await Promise.race([sample, late]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async sample(homes: Map<string, SessionHome>): Promise<Map<string, number>> {
    const totals = new Map<string, number>();

    for (const claims of groupsOf(await this.claims(homes))) {
      const trees = await this.reader.read(
        claims.map((claim) => claim.root),
        { targets: false },
      );

      for (const { key, root } of claims) {
        const rows = trees.get(root.pid);
        if (rows) totals.set(key, sumOf(rows));
      }
    }

    return totals;
  }

  /** An instance whose live files cannot be read has no claims. */
  private async claims(homes: Map<string, SessionHome>): Promise<Claim[]> {
    const found = await Promise.all(
      [...homes].map(async ([instanceId, home]) => {
        const roots = await this.roots(home).catch(() => new Map<string, SessionRoot>());
        return [...roots].map(([sessionId, root]) => ({ key: `${instanceId}\u0000${sessionId}`, root }));
      }),
    );
    return found.flat();
  }
}
