import { describe, expect, spyOn, test } from "bun:test";
import type { LiveInfo } from "../../src/sessions/live";
import { newNameCache } from "../../src/sessions/names";
import type { SessionCatalog } from "../../src/sessions/SessionCatalog";
import type { TranscriptFs } from "../../src/sessions/transcriptfs";
import { asyncItems, defined } from "../support";
import { testCatalog } from "../wiring";

const HOME = "/h";
const PATH = "/work/proj";
const DIR = "/h/.claude/projects/-work-proj";
const ID1 = "11111111-1111-4111-8111-111111111111";
const ID2 = "22222222-2222-4222-8222-222222222222";
const ID3 = "33333333-3333-4333-8333-333333333333";

interface Transcript {
  mtimeMs: number;
  startedAt?: string;
  prompt?: string;
  title?: string;
  branch?: string;
  tailBranch?: string;
}

const fileOf = (id: string) => `${DIR}/${id}.jsonl`;

function linesOf(transcript: Transcript): string[] {
  const head = JSON.stringify({
    type: "user",
    cwd: PATH,
    ...(transcript.startedAt ? { timestamp: transcript.startedAt } : {}),
    ...(transcript.branch ? { gitBranch: transcript.branch } : {}),
    message: { content: transcript.prompt ?? "<command-name>/x</command-name>" },
  });
  const title = transcript.title ? [JSON.stringify({ type: "custom-title", customTitle: transcript.title })] : [];
  return [head, ...title];
}

function fakeFs(transcripts: Record<string, Transcript>): TranscriptFs {
  const files = new Map(Object.entries(transcripts).map(([id, transcript]) => [fileOf(id), transcript]));
  return {
    readdir: (dir) =>
      dir === "/h/.claude/projects"
        ? Promise.resolve(["-work-proj"])
        : Promise.resolve(Object.keys(transcripts).map((id) => `${id}.jsonl`)),
    stat(path) {
      const transcript = files.get(path);
      return transcript ? Promise.resolve({ mtimeMs: transcript.mtimeMs }) : Promise.reject(new Error("ENOENT"));
    },
    lines: (path) => asyncItems(files.has(path) ? linesOf(defined(files.get(path))) : []),
    tail(path) {
      const transcript = files.get(path);
      const branch = transcript?.tailBranch ? [JSON.stringify({ type: "user", gitBranch: transcript.tailBranch })] : [];
      return Promise.resolve([...(transcript ? linesOf(transcript) : []), ...branch]);
    },
  };
}

const catalogOf = (
  transcripts: Record<string, Transcript>,
  live: () => Promise<ReadonlyMap<string, LiveInfo>> = () => Promise.resolve(new Map()),
) => testCatalog({ fs: fakeFs(transcripts), names: newNameCache(), live });

const list = (catalog: SessionCatalog) => catalog.instance({ path: PATH, home: HOME }).list();

describe("InstanceSessions.list", () => {
  test("a live reader that rejects leaves the list working, with no live field", async () => {
    const catalog = catalogOf({ [ID1]: { mtimeMs: 1000, prompt: "hello" } }, () => Promise.reject(new Error("EACCES")));
    const out = await list(catalog);
    expect(out.map((item) => [item.id, item.name, item.live])).toEqual([[ID1, "hello", undefined]]);
    expect("live" in defined(out[0])).toBe(false);
  });

  test("the times: lastActiveAt comes from the file, startedAt from the first record or else lastActiveAt", async () => {
    const out = await list(
      catalogOf({
        [ID1]: { mtimeMs: Date.parse("2026-02-02T00:00:00.000Z"), startedAt: "2026-01-01T00:00:00.000Z", prompt: "a" },
        [ID2]: { mtimeMs: Date.parse("2026-03-03T00:00:00.000Z"), prompt: "b" },
      }),
    );
    expect(out.map((item) => [item.id, item.startedAt, item.lastActiveAt])).toEqual([
      [ID2, "2026-03-03T00:00:00.000Z", "2026-03-03T00:00:00.000Z"],
      [ID1, "2026-01-01T00:00:00.000Z", "2026-02-02T00:00:00.000Z"],
    ]);
  });

  test("the list is sorted newest first, and the root comes from the first cwd", async () => {
    const out = await list(
      catalogOf({
        [ID1]: { mtimeMs: 1000, prompt: "a" },
        [ID2]: { mtimeMs: 3000, prompt: "b" },
        [ID3]: { mtimeMs: 2000, prompt: "c" },
      }),
    );
    expect(out.map((item) => item.id)).toEqual([ID2, ID3, ID1]);
    expect(out.every((item) => item.root === PATH)).toBe(true);
  });

  test("the branch is the one in the tail, or else the one the session started on", async () => {
    const out = await list(
      catalogOf({
        [ID1]: { mtimeMs: 2000, prompt: "a", branch: "start", tailBranch: "now" },
        [ID2]: { mtimeMs: 1000, prompt: "b", branch: "start" },
      }),
    );
    expect(out.map((item) => [item.id, item.branch])).toEqual([
      [ID1, "now"],
      [ID2, "start"],
    ]);
  });

  test("a chain of three shows as its newest transcript, with the earlier ids oldest first and the first start and name", async () => {
    const catalog = catalogOf({
      [ID1]: { mtimeMs: 1000, startedAt: "2026-01-01T02:00:00.000Z", prompt: "second" },
      [ID2]: { mtimeMs: 2000, startedAt: "2026-01-01T00:00:00.000Z", prompt: "first" },
      [ID3]: { mtimeMs: 3000, startedAt: "2026-01-01T01:00:00.000Z", prompt: "third" },
    });
    await catalog.chains.observe([
      ["cse_1", ID1],
      ["cse_1", ID2],
      ["cse_1", ID3],
    ]);
    const out = await list(catalog);
    expect(out.length).toBe(1);
    expect(out[0].id).toBe(ID3);
    expect(out[0].earlier).toEqual([ID2, ID1]);
    expect(out[0].startedAt).toBe("2026-01-01T00:00:00.000Z");
    expect(out[0].name).toBe("first");
    expect(out[0].lastActiveAt).toBe(new Date(3000).toISOString());
  });

  test("a chain member that is not in this folder is not listed and does not count as earlier", async () => {
    const catalog = catalogOf({ [ID2]: { mtimeMs: 2000, prompt: "only" } });
    await catalog.chains.observe([
      ["cse_1", ID1],
      ["cse_1", ID2],
    ]);
    const out = await list(catalog);
    expect(out.map((item) => [item.id, item.earlier])).toEqual([[ID2, undefined]]);
    expect("earlier" in defined(out[0])).toBe(false);
  });

  test("the live file links its bridge id and its first session before the sessions are folded", async () => {
    const live = () =>
      Promise.resolve(
        new Map<string, LiveInfo>([[ID2, { remoteControl: true, bridgeId: "cse_abcdefghij123", firstSessionId: ID1 }]]),
      );
    const catalog = catalogOf(
      { [ID1]: { mtimeMs: 1000, prompt: "old" }, [ID2]: { mtimeMs: 2000, prompt: "new" } },
      live,
    );
    const out = await list(catalog);
    expect(out.map((item) => [item.id, item.earlier])).toEqual([[ID2, [ID1]]]);
    expect(await catalog.chains.bridgeOf(ID2)).toBe("cse_abcdefghij123");
  });

  describe("the candidate that goes to the name memory", () => {
    const candidateOf = async (
      transcripts: Record<string, Transcript>,
      live?: LiveInfo,
      chain?: [string, string][],
    ) => {
      const catalog = catalogOf(transcripts, () => Promise.resolve(live ? new Map([[ID2, live]]) : new Map()));
      if (chain) await catalog.chains.observe(chain);
      const resolve = spyOn(catalog.nameMemory, "resolve");
      await list(catalog);
      const call = defined(resolve.mock.calls.find(([options]) => options.id === ID2))[0];
      return { id: call.id, chain: call.chain, candidate: call.candidate, file: call.file };
    };

    test("a live name that someone set has the source live", async () => {
      const out = await candidateOf({ [ID2]: { mtimeMs: 1, prompt: "hello" } }, { remoteControl: true, name: "app" });
      expect(out).toEqual({ id: ID2, chain: [ID2], candidate: { name: "app", source: "live" }, file: fileOf(ID2) });
    });

    test("a live name that Claude Code made up loses to the transcript name and its source", async () => {
      const live = { remoteControl: true, name: "proj-1", nameIsDefault: true };
      expect((await candidateOf({ [ID2]: { mtimeMs: 1, prompt: "hello" } }, live)).candidate).toEqual({
        name: "hello",
        source: "prompt",
      });
      expect((await candidateOf({ [ID2]: { mtimeMs: 1, prompt: "hello", title: "Custom" } }, live)).candidate).toEqual({
        name: "Custom",
        source: "custom",
      });
    });

    test("a live name that Claude Code made up, with no transcript name, has the source default", async () => {
      const live = { remoteControl: true, name: "proj-1", nameIsDefault: true };
      const out = await candidateOf({ [ID2]: { mtimeMs: 1 } }, live);
      expect(out.candidate).toEqual({ name: "proj-1", source: "default" });
    });

    test("with no name at all there is no candidate", async () => {
      expect((await candidateOf({ [ID2]: { mtimeMs: 1 } })).candidate).toBeUndefined();
    });

    test("a chain gives the name and source of its first transcript, and the ids newest first", async () => {
      const out = await candidateOf(
        {
          [ID1]: { mtimeMs: 1, startedAt: "2026-01-01T00:00:00.000Z", prompt: "older", title: "Old title" },
          [ID2]: { mtimeMs: 2, startedAt: "2026-01-01T01:00:00.000Z", prompt: "newer" },
        },
        undefined,
        [
          ["cse_1", ID1],
          ["cse_1", ID2],
        ],
      );
      expect(out.candidate).toEqual({ name: "Old title", source: "custom" });
      expect(out.chain).toEqual([ID2, ID1]);
    });
  });

  test("the name that the memory returns is the name of the session, and none gives no name field", async () => {
    const catalog = catalogOf({ [ID1]: { mtimeMs: 1000, prompt: "hello" } });
    const resolve = spyOn(catalog.nameMemory, "resolve");
    resolve.mockResolvedValueOnce({ name: "remembered", source: "ai" });
    expect(defined((await list(catalog))[0]).name).toBe("remembered");
    resolve.mockResolvedValueOnce(undefined);
    expect("name" in defined((await list(catalog))[0])).toBe(false);
  });

  test("Remote Control is on for a running session with it, and off for one without", async () => {
    const live = () =>
      Promise.resolve(
        new Map<string, LiveInfo>([
          [ID1, { remoteControl: true }],
          [ID2, { remoteControl: false }],
        ]),
      );
    const out = await list(catalogOf({ [ID1]: { mtimeMs: 2, prompt: "a" }, [ID2]: { mtimeMs: 1, prompt: "b" } }, live));
    expect(out.map((item) => [item.id, item.remoteControl])).toEqual([
      [ID1, true],
      [ID2, false],
    ]);
  });
});

describe("InstanceSessions.find", () => {
  test("a bad id gives undefined without a scan, and an unknown id gives undefined", async () => {
    const catalog = catalogOf({ [ID1]: { mtimeMs: 1, prompt: "a" } });
    const instance = catalog.instance({ path: PATH, home: HOME });
    expect(await instance.find("../x")).toBeUndefined();
    expect(await instance.find(ID2)).toBeUndefined();
    expect((await instance.find(ID1))?.file).toBe(fileOf(ID1));
  });
});

describe("InstanceSessions.chainStartedAt", () => {
  const instanceOf = (catalog: SessionCatalog) => catalog.instance({ path: PATH, home: HOME });

  test("a session in no chain gives its own start", async () => {
    const catalog = catalogOf({ [ID1]: { mtimeMs: 1, startedAt: "2026-01-01T05:00:00.000Z", prompt: "a" } });
    expect(await instanceOf(catalog).chainStartedAt(ID1)).toBe("2026-01-01T05:00:00.000Z");
  });

  test("a chain gives the earliest start of its members, whichever member is asked", async () => {
    const catalog = catalogOf({
      [ID1]: { mtimeMs: 1, startedAt: "2026-01-01T05:00:00.000Z", prompt: "a" },
      [ID2]: { mtimeMs: 2, startedAt: "2026-01-01T01:00:00.000Z", prompt: "b" },
      [ID3]: { mtimeMs: 3, startedAt: "2026-01-01T03:00:00.000Z", prompt: "c" },
    });
    await catalog.chains.observe([
      ["cse_1", ID1],
      ["cse_1", ID2],
      ["cse_1", ID3],
    ]);

    for (const id of [ID1, ID2, ID3]) {
      expect(await instanceOf(catalog).chainStartedAt(id)).toBe("2026-01-01T01:00:00.000Z");
    }
  });

  test("a member with no transcript in the folder is left out", async () => {
    const catalog = catalogOf({ [ID2]: { mtimeMs: 1, startedAt: "2026-01-01T03:00:00.000Z", prompt: "b" } });
    await catalog.chains.observe([
      ["cse_1", ID1],
      ["cse_1", ID2],
    ]);
    expect(await instanceOf(catalog).chainStartedAt(ID2)).toBe("2026-01-01T03:00:00.000Z");
  });

  test("an id with no transcript, or a transcript with no start time, gives the epoch", async () => {
    const catalog = catalogOf({ [ID2]: { mtimeMs: 1, prompt: "b" } });
    expect(await instanceOf(catalog).chainStartedAt(ID1)).toBe(new Date(0).toISOString());
    expect(await instanceOf(catalog).chainStartedAt("../x")).toBe(new Date(0).toISOString());
  });
});
