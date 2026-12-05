import { describe, expect, test } from "bun:test";
import { scan } from "../../src/sessions/scan";
import type { Found } from "../../src/sessions/scan";
import type { TranscriptFs } from "../../src/sessions/transcriptfs";
import { asyncItems, asyncItemsThenFail } from "../support";

const HOME = "/h";
const PATH = "/work/proj";
const BASE = "/h/.claude/projects";
const MAIN = `${BASE}/-work-proj`;
const WT = `${BASE}/-work-proj--claude-worktrees-feat`;
const WT_PATH = "/work/proj/.claude/worktrees/feat";
const ID1 = "11111111-1111-1111-1111-111111111111";
const ID2 = "22222222-2222-2222-2222-222222222222";
const CLEAR_AT = "2026-01-01T02:00:00.000Z";

const rec = (entry: object) => JSON.stringify(entry);
const first = (cwd: string, extra: object = {}) =>
  rec({ type: "user", cwd, timestamp: "2026-01-01T00:00:00.000Z", gitBranch: "main", ...extra });
const filler = (index: number) => rec({ type: "assistant", index });
const clear = (extra: object = {}) =>
  rec({
    type: "user",
    timestamp: CLEAR_AT,
    message: { content: "<command-name>/clear</command-name>\n<command-message>clear</command-message>" },
    ...extra,
  });

type Disk = Record<string, { mtimeMs?: number; size?: number; lines: string[]; failAfter?: Error }>;

interface Calls {
  readdirs: string[];
  stats: string[];
  reads: string[];
}

function fakeFs(disk: Disk, calls: Calls = { readdirs: [], stats: [], reads: [] }): TranscriptFs {
  return {
    readdir(dir) {
      calls.readdirs.push(dir);
      const prefix = `${dir}/`;
      const names = new Set<string>();
      for (const key of Object.keys(disk))
        if (key.startsWith(prefix)) names.add(key.slice(prefix.length).split("/")[0]);
      return names.size === 0 && dir !== BASE ? Promise.reject(new Error("ENOENT")) : Promise.resolve([...names]);
    },
    stat(path) {
      calls.stats.push(path);
      const file = disk[path] as Disk[string] | undefined;
      return file
        ? Promise.resolve({ mtimeMs: file.mtimeMs ?? 1000, size: file.size })
        : Promise.reject(new Error("ENOENT"));
    },
    lines(path) {
      calls.reads.push(path);
      const file = disk[path] as Disk[string] | undefined;
      const lines = file?.lines ?? [];
      return file?.failAfter ? asyncItemsThenFail(lines, file.failAfter) : asyncItems(lines);
    },
  };
}

const scanOf = (disk: Disk, extra: { only?: string; projects?: string[] } = {}, calls?: Calls) =>
  scan({ home: HOME, path: PATH, fs: fakeFs(disk, calls), ...extra });

const ids = (found: Found[]) => found.map((item) => item.id);

describe("scan reads the head of a transcript", () => {
  test("a Found has the id, file, times, root, branch, start and entrypoint of the first record with a cwd", async () => {
    const out = await scanOf({
      [`${MAIN}/${ID1}.jsonl`]: {
        mtimeMs: 5000,
        size: 77,
        lines: [first(PATH + "/src", { entrypoint: "cli" }), first("/other")],
      },
    });
    expect(out).toEqual([
      {
        id: ID1,
        file: `${MAIN}/${ID1}.jsonl`,
        mtimeMs: 5000,
        size: 77,
        root: "/work/proj/src",
        worktree: false,
        branch: "main",
        startedAt: "2026-01-01T00:00:00.000Z",
        entrypoint: "cli",
      },
    ]);
  });

  test("records before the first cwd are skipped, and an empty or non-string cwd is not a first record", async () => {
    const out = await scanOf({
      [`${MAIN}/${ID1}.jsonl`]: {
        lines: [rec({ type: "summary" }), first(""), first(5 as never), first(PATH + "/real")],
      },
    });
    expect(out.map((item) => item.root)).toEqual(["/work/proj/real"]);
  });

  test("a line that is not JSON and a half-written last line are skipped", async () => {
    const out = await scanOf({
      [`${MAIN}/${ID1}.jsonl`]: { lines: ["not json", "[1]", first(PATH), '{"type":"user","cw'] },
    });
    expect(ids(out)).toEqual([ID1]);
  });

  test("a transcript with only a half-written line is not a session", async () => {
    expect(await scanOf({ [`${MAIN}/${ID1}.jsonl`]: { lines: ['{"type":"user","cwd":"/work/pr'] } })).toEqual([]);
  });

  test("an empty transcript is not a session", async () => {
    expect(await scanOf({ [`${MAIN}/${ID1}.jsonl`]: { lines: [] } })).toEqual([]);
  });

  test("a read that fails after the first cwd keeps the session, and one that fails before it drops it", async () => {
    const out = await scanOf({
      [`${MAIN}/${ID1}.jsonl`]: { lines: [first(PATH)], failAfter: new Error("EIO") },
      [`${MAIN}/${ID2}.jsonl`]: { lines: [rec({ type: "summary" })], failAfter: new Error("EIO") },
    });
    expect(ids(out)).toEqual([ID1]);
    expect(out[0].clearedAt).toBeUndefined();
  });

  test("the branch is left out when it is empty or not a string, and the start when it is not a string", async () => {
    const out = await scanOf({
      [`${MAIN}/${ID1}.jsonl`]: { lines: [first(PATH, { gitBranch: "", timestamp: 7 })] },
      [`${MAIN}/${ID2}.jsonl`]: { lines: [first(PATH, { gitBranch: 3 })] },
    });
    expect(out.map((item) => [item.branch, item.startedAt])).toEqual([
      [undefined, undefined],
      [undefined, "2026-01-01T00:00:00.000Z"],
    ]);
  });
});

describe("scan finds a /clear command", () => {
  const at = async (lines: string[]) => (await scanOf({ [`${MAIN}/${ID1}.jsonl`]: { lines } }))[0].clearedAt;
  const TIME = Date.parse(CLEAR_AT);

  test("the time of the command record is clearedAt, and no command gives no clearedAt", async () => {
    expect(await at([first(PATH), clear()])).toBe(TIME);
    expect(await at([first(PATH)])).toBeUndefined();
  });

  test("the command can come before the first record with a cwd", async () => {
    expect(await at([clear(), first(PATH)])).toBe(TIME);
  });

  test("the command can be the first record with a cwd", async () => {
    expect(await at([clear({ cwd: PATH })])).toBe(TIME);
  });

  test("the text can be the first block of an array, and it can start with white space", async () => {
    const blocks = clear({ message: { content: [{ type: "text", text: "  \n<command-name>/clear</command-name>" }] } });
    expect(await at([first(PATH), blocks])).toBe(TIME);
    const padded = clear({ message: { content: "  <command-name>/clear</command-name>" } });
    expect(await at([first(PATH), padded])).toBe(TIME);
  });

  test("another command, another record type, a bad time or no timestamp is not a /clear", async () => {
    const other = clear({ message: { content: "<command-name>/compact</command-name>" } });
    const mid = clear({ message: { content: "text <command-name>/clear</command-name>" } });
    const assistant = clear({ type: "assistant" });
    const badTime = clear({ timestamp: "not a time" });
    const numTime = clear({ timestamp: 5 });
    const noTime = rec({ type: "user", message: { content: "<command-name>/clear</command-name>" } });
    const noText = clear({ message: { content: [{ type: "image" }] } });
    const empty = clear({ message: { content: [] } });

    for (const line of [other, mid, assistant, badTime, numTime, noTime, noText, empty]) {
      expect(await at([first(PATH), line])).toBeUndefined();
    }
  });

  test("the look-ahead has an end: the command at most 30 records after the first one counts, a later one does not", async () => {
    const pad = (count: number) => Array.from({ length: count }, (_item, index) => filler(index));
    expect(await at([first(PATH), ...pad(29), clear()])).toBe(TIME);
    expect(await at([first(PATH), ...pad(30), clear()])).toBeUndefined();
  });

  test("a bad line counts as a record for the look-ahead only when it was read after the first record", async () => {
    const junk = Array.from({ length: 29 }, () => "junk");
    expect(await at([first(PATH), ...junk, clear()])).toBe(TIME);
  });

  test("the first command wins over a later one", async () => {
    const later = clear({ timestamp: "2026-01-01T03:00:00.000Z" });
    expect(await at([first(PATH), clear(), later])).toBe(TIME);
  });

  test("the scan stops reading once the command is found", async () => {
    let pulled = 0;

    function* records() {
      pulled++;
      yield first(PATH);
      pulled++;
      yield clear();
      pulled++;
      yield filler(1);
    }

    const counting: TranscriptFs = {
      readdir: (dir) => (dir === BASE ? Promise.resolve(["-work-proj"]) : Promise.resolve([`${ID1}.jsonl`])),
      stat: () => Promise.resolve({ mtimeMs: 1 }),
      lines: () => asyncItems(records()),
    };
    await scan({ home: HOME, path: PATH, fs: counting });
    expect(pulled).toBe(2);
  });
});

describe("scan finds the folders and files", () => {
  test("the main folder comes before the work tree folders, and the folder order is kept", async () => {
    const out = await scanOf({
      [`${WT}/${ID2}.jsonl`]: { lines: [first(WT_PATH)] },
      [`${MAIN}/${ID1}.jsonl`]: { lines: [first(PATH)] },
    });
    expect(out.map((item) => [item.id, item.worktree])).toEqual([
      [ID1, false],
      [ID2, true],
    ]);
  });

  test("a work tree session needs a cwd inside the work trees folder", async () => {
    const out = await scanOf({
      [`${WT}/${ID1}.jsonl`]: { lines: [first(PATH + "/src")] },
      [`${WT}/${ID2}.jsonl`]: { lines: [first(WT_PATH + "/deep")] },
    });
    expect(out.map((item) => [item.id, item.root])).toEqual([[ID2, "/work/proj/.claude/worktrees/feat/deep"]]);
  });

  test("a main folder session needs a cwd inside the path, and a relative cwd is dropped", async () => {
    const out = await scanOf({
      [`${MAIN}/${ID1}.jsonl`]: { lines: [first("/work/proj2")] },
      [`${MAIN}/${ID2}.jsonl`]: { lines: [first("work/proj")] },
    });
    expect(out).toEqual([]);
  });

  test("a file that cannot be read with stat is skipped and its neighbours are kept", async () => {
    const calls: Calls = { readdirs: [], stats: [], reads: [] };
    const base = fakeFs(
      { [`${MAIN}/${ID1}.jsonl`]: { lines: [first(PATH)] }, [`${MAIN}/${ID2}.jsonl`]: { lines: [first(PATH)] } },
      calls,
    );
    const fs: TranscriptFs = {
      ...base,
      stat: (path) => (path.includes(ID1) ? Promise.reject(new Error("EACCES")) : base.stat(path)),
    };
    expect(ids(await scan({ home: HOME, path: PATH, fs }))).toEqual([ID2]);
  });

  test("a folder that cannot be listed is skipped, and a missing projects folder gives the main folder only", async () => {
    const base = fakeFs({ [`${MAIN}/${ID1}.jsonl`]: { lines: [first(PATH)] } });
    const noBase: TranscriptFs = {
      ...base,
      readdir: (dir) => (dir === BASE ? Promise.reject(new Error("ENOENT")) : base.readdir(dir)),
    };
    expect(ids(await scan({ home: HOME, path: PATH, fs: noBase }))).toEqual([ID1]);
    const noMain: TranscriptFs = {
      ...base,
      readdir: (dir) => (dir === MAIN ? Promise.reject(new Error("EACCES")) : base.readdir(dir)),
    };
    expect(await scan({ home: HOME, path: PATH, fs: noMain })).toEqual([]);
  });

  test("names that are not a session id followed by .jsonl are not opened", async () => {
    const calls: Calls = { readdirs: [], stats: [], reads: [] };
    await scanOf(
      {
        [`${MAIN}/${ID1}.jsonl`]: { lines: [first(PATH)] },
        [`${MAIN}/notes.jsonl`]: { lines: [first(PATH)] },
        [`${MAIN}/${ID2}.json`]: { lines: [first(PATH)] },
        [`${MAIN}/${ID2}.jsonl.bak`]: { lines: [first(PATH)] },
      },
      {},
      calls,
    );
    expect(calls.stats).toEqual([`${MAIN}/${ID1}.jsonl`]);
  });

  test("with `only` a single file is looked at, the folder is not listed and another id is not found", async () => {
    const calls: Calls = { readdirs: [], stats: [], reads: [] };
    const disk = {
      [`${MAIN}/${ID1}.jsonl`]: { lines: [first(PATH)] },
      [`${MAIN}/${ID2}.jsonl`]: { lines: [first(PATH)] },
    };
    expect(ids(await scanOf(disk, { only: ID2 }, calls))).toEqual([ID2]);
    expect(calls.readdirs).not.toContain(MAIN);
    expect(calls.stats).toEqual([`${MAIN}/${ID2}.jsonl`]);
    expect(await scanOf(disk, { only: "33333333-3333-3333-3333-333333333333" })).toEqual([]);
    expect(await scanOf(disk, { only: "../x" })).toEqual([]);
  });

  test("`projects` replaces the listing of the projects folder", async () => {
    const calls: Calls = { readdirs: [], stats: [], reads: [] };
    const disk = { [`${WT}/${ID2}.jsonl`]: { lines: [first(WT_PATH)] } };
    expect(ids(await scanOf(disk, { projects: ["-work-proj--claude-worktrees-feat"] }, calls))).toEqual([ID2]);
    expect(calls.readdirs).not.toContain(BASE);
    expect(await scanOf(disk, { projects: [] })).toEqual([]);
  });

  test("a session id in two folders is listed once, from the newest file, and the first folder wins a tie", async () => {
    const newer = await scanOf({
      [`${MAIN}/${ID1}.jsonl`]: { mtimeMs: 1000, lines: [first(PATH)] },
      [`${WT}/${ID1}.jsonl`]: { mtimeMs: 2000, lines: [first(WT_PATH)] },
    });
    expect(newer.map((item) => [item.worktree, item.mtimeMs])).toEqual([[true, 2000]]);
    const tie = await scanOf({
      [`${MAIN}/${ID1}.jsonl`]: { mtimeMs: 1000, lines: [first(PATH)] },
      [`${WT}/${ID1}.jsonl`]: { mtimeMs: 1000, lines: [first(WT_PATH)] },
    });
    expect(tie.map((item) => item.worktree)).toEqual([false]);
  });
});
