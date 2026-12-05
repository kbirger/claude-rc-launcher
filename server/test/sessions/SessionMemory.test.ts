import { describe, expect, test } from "bun:test";
import type { ProcessReader, ProcessRow, SessionRoot } from "../../src/sessions/processes";
import type { SessionCatalog } from "../../src/sessions/SessionCatalog";
import { SessionMemory, sessionHomeOf } from "../../src/sessions/SessionMemory";

interface Listed {
  sessionId: string;
  pid: number;
  procStart?: string;
}

const row = (pid: number, bytes: number): ProcessRow => ({ pid, ppid: 1, name: "node", bytes });

const catalogOf = (homes: Record<string, Listed[]>) =>
  ({
    processes: (home: string) =>
      home in homes ? Promise.resolve(homes[home]) : Promise.reject(new Error("no such home")),
  }) as unknown as SessionCatalog;

/** A reader over fixed trees. A root whose uid is not the owner of the tree is refused. */
function readerOf(trees: Partial<Record<number, { uid: number; rows: ProcessRow[] }>>) {
  const calls: SessionRoot[][] = [];
  const reader: ProcessReader = {
    read: (roots) => {
      calls.push(roots);
      const out = new Map<SessionRoot, ProcessRow[]>();

      for (const root of roots) {
        const tree = trees[root.pid];
        if (tree !== undefined && tree.uid === root.uid) out.set(root, tree.rows);
      }

      return Promise.resolve(out);
    },
  };

  return { reader, calls };
}

const key = (instance: string, session: string) => `${instance}\u0000${session}`;

describe("sessionHomeOf", () => {
  test("takes the uid of the identity, else the uid of the service", () => {
    expect(sessionHomeOf({ home: "/h", identity: { uid: 7 } }, () => 3)).toEqual({ home: "/h", uid: 7 });
    expect(sessionHomeOf({ home: "/h" }, () => 3)).toEqual({ home: "/h", uid: 3 });
    expect(sessionHomeOf({ home: "/h" }, () => undefined)).toEqual({ home: "/h" });
  });

  test("a root service with no identity uid gives no uid, so a forged live file passes no check", () => {
    expect(sessionHomeOf({ home: "/h" }, () => 0)).toEqual({ home: "/h" });
    expect(sessionHomeOf({ home: "/h", identity: {} }, () => 0)).toEqual({ home: "/h" });
  });

  test("an instance that really runs as root keeps uid 0 from its identity", () => {
    expect(sessionHomeOf({ home: "/root", identity: { uid: 0 } }, () => 0)).toEqual({ home: "/root", uid: 0 });
    expect(sessionHomeOf({ home: "/root", identity: { uid: 0 } }, () => 1000)).toEqual({ home: "/root", uid: 0 });
  });
});

describe("SessionMemory", () => {
  test("roots are by session id, with the uid of the home", async () => {
    const memory = new SessionMemory({
      catalog: catalogOf({ "/a": [{ sessionId: "s1", pid: 10, procStart: "5" }] }),
      reader: readerOf({}).reader,
    });
    expect(await memory.roots({ home: "/a", uid: 3 })).toEqual(new Map([["s1", { pid: 10, procStart: "5", uid: 3 }]]));
  });

  test("sums a tree, with one read for all homes", async () => {
    const { reader, calls } = readerOf({
      10: { uid: 1, rows: [row(10, 100), row(11, 50)] },
      20: { uid: 2, rows: [row(20, 7)] },
    });
    const catalog = catalogOf({ "/a": [{ sessionId: "s1", pid: 10 }], "/b": [{ sessionId: "s2", pid: 20 }] });
    const totals = await new SessionMemory({ catalog, reader }).totals(
      new Map([
        ["a", { home: "/a", uid: 1 }],
        ["b", { home: "/b", uid: 2 }],
        ["c", { home: "/unreadable", uid: 1 }],
      ]),
    );
    expect(totals).toEqual(
      new Map([
        [key("a", "s1"), 150],
        [key("b", "s2"), 7],
      ]),
    );
    expect(calls.length).toBe(1);
  });

  test("a refused root has no entry", async () => {
    const { reader } = readerOf({ 10: { uid: 1, rows: [row(10, 100)] } });
    const catalog = catalogOf({ "/a": [{ sessionId: "s1", pid: 10 }] });
    const totals = await new SessionMemory({ catalog, reader }).totals(new Map([["a", { home: "/a", uid: 2 }]]));
    expect(totals?.size).toBe(0);
  });

  for (const order of [
    ["a", "b"],
    ["b", "a"],
  ]) {
    test(`a claim of the pid of another user gets nothing, in the order ${order.join(", ")}`, async () => {
      const { reader, calls } = readerOf({ 10: { uid: 1, rows: [row(10, 100)] } });
      const catalog = catalogOf({ "/a": [{ sessionId: "s1", pid: 10 }], "/b": [{ sessionId: "forged", pid: 10 }] });
      const uids: Record<string, number> = Object.fromEntries([
        ["a", 1],
        ["b", 2],
      ]);
      const homes = new Map(order.map((id) => [id, { home: `/${id}`, uid: uids[id] }]));
      const totals = await new SessionMemory({ catalog, reader }).totals(homes);
      expect(totals).toEqual(new Map([[key("a", "s1"), 100]]));
      expect(calls.length).toBe(1);
    });
  }

  test("a read over timeoutMs gives no sample, and a hung read starts no new read", async () => {
    let reads = 0;
    let finish!: (trees: Map<SessionRoot, ProcessRow[]>) => void;
    const reader: ProcessReader = {
      read: () => {
        reads++;
        return new Promise((resolve) => (finish = resolve));
      },
    };
    const catalog = catalogOf({ "/a": [{ sessionId: "s1", pid: 10 }] });
    const memory = new SessionMemory({ catalog, reader, timeoutMs: 5 });
    const homes = new Map([["a", { home: "/a", uid: 1 }]]);
    expect(await memory.totals(homes)).toBeUndefined();
    expect(await memory.totals(homes)).toBeUndefined();
    expect(reads).toBe(1);
    finish(new Map());
    await new Promise((resolve) => setImmediate(resolve));
    await memory.totals(homes);
    expect(reads).toBe(2);
  });

  test("a failed read gives no sample", async () => {
    const reader: ProcessReader = { read: () => Promise.reject(new Error("no /proc")) };
    const catalog = catalogOf({ "/a": [{ sessionId: "s1", pid: 10 }] });
    const totals = await new SessionMemory({ catalog, reader }).totals(new Map([["a", { home: "/a", uid: 1 }]]));
    expect(totals).toBeUndefined();
  });
});
