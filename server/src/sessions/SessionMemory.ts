// The memory of the process tree of each running session. A live session file can be forged: the reader checks each
// claimed pid against the user (Linux) or the start time (Windows) of the claim.
import type { ProcessReader, ProcessRow, SessionRoot } from "./processes";
import type { SessionCatalog } from "./SessionCatalog";

/** Where the live files of an instance are, and the user that its processes must run as. */
export interface SessionHome {
  home: string;
  uid?: number;
}

/**
 * The one rule for the SessionHome of an instance, from what `claudeHome(id)` gave. With no uid in the identity, the
 * instance runs as the service itself, so the uid of the service is used. A root service is the exception: an identity
 * without a uid there means the user lookup failed, and uid 0 would let a forged live file claim any root process. The
 * home then has no uid, and the Linux reader gives no entry. An instance that really runs as root has uid 0 in its
 * identity. Windows has no uid at all.
 */
export function sessionHomeOf(
  target: { home: string; identity?: { uid?: number } },
  ownUid: () => number | undefined = () => process.getuid?.(),
): SessionHome {
  const own = ownUid();
  const uid = target.identity?.uid ?? (own === 0 ? undefined : own);
  return uid === undefined ? { home: target.home } : { home: target.home, uid };
}

const TIMEOUT_MS = 3000;

interface Claim {
  key: string;
  root: SessionRoot;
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
   * rejects. Undefined means no sample: the read failed or took too long, or an earlier read still runs (then no new
   * read starts).
   */
  async totals(homes: Map<string, SessionHome>): Promise<Map<string, number> | undefined> {
    if (this.reading) return undefined;
    this.reading = true;
    const sample = this.sample(homes)
      .catch(() => undefined)
      .finally(() => {
        this.reading = false;
      });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<undefined>((resolve) => {
      // Raw timer: a one-shot time limit of this call, cleared when the call ends. No poll, so no stop().
      timer = setTimeout(() => {
        resolve(undefined);
      }, this.timeoutMs);
    });

    try {
      return await Promise.race([sample, late]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async sample(homes: Map<string, SessionHome>): Promise<Map<string, number>> {
    const claims = await this.claims(homes);
    const trees = await this.reader.read(
      claims.map((claim) => claim.root),
      { targets: false },
    );
    const totals = new Map<string, number>();

    for (const { key, root } of claims) {
      const rows = trees.get(root);
      if (rows) totals.set(key, sumOf(rows));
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
