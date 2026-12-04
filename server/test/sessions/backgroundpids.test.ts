import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backgroundPids } from "../../src/sessions/backgroundpids";
import type { ProcReads } from "../../src/sessions/live";
import { encodeProjectDir } from "../../src/sessions/transcript";
import { defaultTranscriptFs } from "../../src/sessions/transcriptfs";
import type { TranscriptFs } from "../../src/sessions/transcriptfs";

const FIRST = "11111111-1111-4111-8111-111111111111";
const SECOND = "22222222-2222-4222-8222-222222222222";
const PROJ = "/work/proj";
let home: string;

const proc: ProcReads = {
  startTime: (pid) => Promise.resolve(pid === 999 ? "gone" : "100"),
  machineId: () => Promise.resolve(undefined),
  pidNamespace: () => Promise.resolve(undefined),
  firstSession: () => Promise.resolve(undefined),
};

async function live(pid: number, sessionId: string, extra: Record<string, unknown> = { kind: "bg" }) {
  await mkdir(join(home, ".claude", "sessions"), { recursive: true });
  await writeFile(
    join(home, ".claude", "sessions", `${pid}.json`),
    JSON.stringify({ pid, sessionId, procStart: "100", ...extra }),
  );
}

async function transcript(folder: string, cwd: string, sessionId: string) {
  const dir = join(home, ".claude", "projects", encodeProjectDir(folder));
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, `${sessionId}.jsonl`), JSON.stringify({ type: "user", cwd }) + "\n");
}

const run = (targets: { id: string; path: string; home?: string }[]) =>
  backgroundPids(
    targets.map((item) => ({ home, ...item })),
    { proc },
  );

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "bgpids-"));
});
afterEach(() => rm(home, { recursive: true, force: true }));

test("a bg session goes to the instance that holds its transcript", async () => {
  await live(10, FIRST);
  await transcript(PROJ, PROJ, FIRST);
  const found = await run([
    { id: "i1", path: PROJ },
    { id: "i2", path: "/work/other" },
  ]);
  expect([...found]).toEqual([["i1", [{ pid: 10, procStart: "100" }]]]);
});

test("a worktree transcript counts for the parent instance", async () => {
  await live(10, FIRST);
  const tree = `${PROJ}/.claude/worktrees/w1`;
  await transcript(tree, tree, FIRST);
  expect([...(await run([{ id: "i1", path: PROJ }]))]).toEqual([["i1", [{ pid: 10, procStart: "100" }]]]);
});

test("an interactive entry is ignored", async () => {
  await live(10, FIRST, { kind: "interactive" });
  await transcript(PROJ, PROJ, FIRST);
  expect((await run([{ id: "i1", path: PROJ }])).size).toBe(0);
});

test("a dead or reused pid is ignored", async () => {
  await live(999, FIRST);
  await live(11, SECOND, { kind: "bg", procStart: "1" });
  await transcript(PROJ, PROJ, FIRST);
  await transcript(PROJ, PROJ, SECOND);
  expect((await run([{ id: "i1", path: PROJ }])).size).toBe(0);
});

test("two instances with the same transcript count it once, first by id", async () => {
  await live(10, FIRST);
  await transcript(PROJ, PROJ, FIRST);
  const found = await run([
    { id: "b", path: PROJ },
    { id: "a", path: PROJ },
  ]);
  expect([...found]).toEqual([["a", [{ pid: 10, procStart: "100" }]]]);
});

test("a home that cannot be read gives no entry and no throw", async () => {
  expect((await run([{ id: "i1", path: PROJ, home: "/nonexistent-home" }])).size).toBe(0);
});

/** The real file system, with a record of the folders that it lists. */
function countingFs() {
  const listed: string[] = [];
  const fs: TranscriptFs = {
    ...defaultTranscriptFs,
    readdir: (path) => {
      listed.push(path);
      return defaultTranscriptFs.readdir(path);
    },
  };
  return { fs, listed };
}

test("the lookup of one session lists no transcript folder", async () => {
  await live(10, FIRST);
  await transcript(PROJ, PROJ, FIRST);
  const counted = countingFs();
  const found = await backgroundPids([{ id: "i1", path: PROJ, home }], { proc, fs: counted.fs });
  expect(found.get("i1")).toHaveLength(1);
  expect(counted.listed.filter((path) => path !== join(home, ".claude", "projects"))).toEqual([]);
});

test("the projects folder is listed once for each home, not once for each instance and session", async () => {
  await live(10, FIRST);
  await live(11, SECOND);
  await transcript("/work/c", "/work/c", FIRST);
  const counted = countingFs();
  const targets = ["a", "b", "c"].map((id) => ({ id, path: `/work/${id}`, home }));
  const found = await backgroundPids(targets, { proc, fs: counted.fs });
  expect(found.get("c")).toHaveLength(1);
  expect(counted.listed).toEqual([join(home, ".claude", "projects")]);
});

test("the lookup does not search the open files of a process for its first session", async () => {
  await live(10, FIRST);
  await transcript(PROJ, PROJ, FIRST);
  const asked: number[] = [];
  const watched: ProcReads = { ...proc, firstSession: (pid) => (asked.push(pid), Promise.resolve(undefined)) };
  const found = await backgroundPids([{ id: "i1", path: PROJ, home }], { proc: watched });
  expect(found.get("i1")).toHaveLength(1);
  expect(asked).toEqual([]);
});
