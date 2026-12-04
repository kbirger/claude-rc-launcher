import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { changedIn, gitIdentity } from "../../src/sessions/gitchanges";
import type { RunResult, Runner } from "../../src/shared/runner";

const identity = { home: "/tmp", path: "/usr/bin" };
const SINCE = "2026-01-01T12:00:00.000Z";
const START = Date.parse(SINCE);

let dir: string;
beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "chg-fake-")));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

interface Answers {
  prefix?: string | RunResult;
  status?: string | RunResult;
  log?: string | RunResult;
}

const result = (stdout: string): RunResult => ({ code: 0, stdout, stderr: "" });
const asResult = (answer: string | RunResult | undefined, fallback = ""): RunResult =>
  typeof answer === "string" ? result(answer) : (answer ?? result(fallback));

/** A runner that answers the three git calls of changedIn and records the arguments of each one. */
function fakeRunner(answers: Answers, calls: string[][] = []): Runner {
  return (_cmd, args) => {
    calls.push(args);
    if (args.includes("rev-parse")) return Promise.resolve(asResult(answers.prefix));
    if (args.includes("status")) return Promise.resolve(asResult(answers.status));
    return Promise.resolve(asResult(answers.log));
  };
}

const changed = (answers: Answers, since = SINCE, calls?: string[][]) =>
  changedIn({ run: fakeRunner(answers, calls), identity, real: dir, label: "/label", since });

const entry = (state: string, path: string) => `${state} ${path}\0`;
const commit = (at: string, ...files: [string, string][]) =>
  `\x01${at}\0${files.map(([letter, path]) => `${letter}\0${path}\0`).join("")}`;

async function touch(name: string, mtimeMs: number): Promise<void> {
  await mkdir(join(dir, name, ".."), { recursive: true });
  await writeFile(join(dir, name), "x");
  await utimes(join(dir, name), mtimeMs / 1000, mtimeMs / 1000);
}

describe("changedIn with a fake git", () => {
  test("a since that is not a time gives an empty list and runs no git", async () => {
    const calls: string[][] = [];
    expect(await changed({}, "not a time", calls)).toEqual([]);
    expect(calls).toEqual([]);
  });

  test("a folder git does not know, a failed call and a call that timed out give an empty list", async () => {
    expect(await changed({ prefix: { code: 128, stdout: "", stderr: "fatal" } })).toEqual([]);
    expect(await changed({ prefix: { code: 0, stdout: "", stderr: "", timedOut: true } })).toEqual([]);
  });

  test("the three calls run in the real folder in order, and a failed status or log leaves the other list", async () => {
    await touch("a.txt", START + 1000);
    const calls: string[][] = [];
    const out = await changed(
      { status: { code: 1, stdout: "", stderr: "" }, log: commit("2026-01-02T00:00:00Z", ["M", "b.txt"]) },
      SINCE,
      calls,
    );
    expect(out.map((item) => item.path)).toEqual([join("/label", "b.txt")]);
    expect(calls.map((args) => args.find((arg) => ["rev-parse", "status", "log"].includes(arg)))).toEqual([
      "rev-parse",
      "status",
      "log",
    ]);
    expect(calls[2]).toContain(`--since=${SINCE}`);
    const noLog = await changed({ status: entry("??", "a.txt"), log: { code: 1, stdout: "", stderr: "" } });
    expect(noLog.map((item) => [item.path, item.state])).toEqual([[join("/label", "a.txt"), "uncommitted"]]);
  });

  test("an uncommitted file is listed with the time of its last write, as an edit that is confirmed", async () => {
    await touch("a.txt", START + 5000);
    const out = await changed({ status: entry(" M", "a.txt") });
    expect(out).toEqual([
      {
        path: join("/label", "a.txt"),
        inside: true,
        tool: "edit",
        at: new Date(START + 5000).toISOString(),
        confirmed: true,
        state: "uncommitted",
      },
    ]);
  });

  test("a file changed before the start is not listed, and 2 seconds of slack count as the session", async () => {
    await touch("old.txt", START - 2500);
    await touch("slack.txt", START - 1999);
    await touch("edge.txt", START - 2000);
    const status = entry("??", "old.txt") + entry("??", "slack.txt") + entry("??", "edge.txt");
    const names = (await changed({ status })).map((item) => item.path.slice("/label/".length)).sort();
    expect(names).toEqual(["edge.txt", "slack.txt"]);
  });

  test("a deleted file, a missing file and a folder in the status are not listed", async () => {
    await touch("keep.txt", START + 1000);
    await mkdir(join(dir, "folder"));
    const status =
      entry(" D", "gone.txt") +
      entry("D ", "gone2.txt") +
      entry("??", "missing.txt") +
      entry("??", "folder") +
      entry("??", "keep.txt");
    expect((await changed({ status })).map((item) => item.path)).toEqual([join("/label", "keep.txt")]);
  });

  test("the paths below a folder of the repository are cut at its prefix, and other paths are dropped", async () => {
    await touch("in.txt", START + 1000);
    const status = entry("??", "sub/in.txt") + entry("??", "other/out.txt");
    const log = commit("2026-01-02T00:00:00Z", ["M", "sub/c.txt"], ["M", "other/d.txt"]);
    const out = await changed({ prefix: "sub/\n", status, log });
    expect(out.map((item) => item.path).sort()).toEqual([join("/label", "c.txt"), join("/label", "in.txt")]);
  });

  test("committed and deleted files take the time of their commit, and the state of the change", async () => {
    const log = commit("2026-01-03T00:00:00Z", ["M", "new.txt"], ["D", "removed.txt"]);
    const out = await changed({ log });
    expect(out.map((item) => [item.path.slice("/label/".length), item.state, item.tool, item.at])).toEqual([
      ["new.txt", "committed", "write", "2026-01-03T00:00:00Z"],
      ["removed.txt", "deleted", "write", "2026-01-03T00:00:00Z"],
    ]);
  });

  test("a file that is uncommitted and committed is listed once, as uncommitted", async () => {
    await touch("a.txt", START + 1000);
    const out = await changed({ status: entry(" M", "a.txt"), log: commit("2026-01-03T00:00:00Z", ["M", "a.txt"]) });
    expect(out.map((item) => item.state)).toEqual(["uncommitted"]);
  });

  test("the list is newest first", async () => {
    await touch("mid.txt", START + 60_000);
    const log =
      commit("2026-02-01T00:00:00Z", ["M", "newest.txt"]) + commit("2025-12-31T00:00:00Z", ["M", "oldest.txt"]);
    const out = await changed({ status: entry("??", "mid.txt"), log });
    expect(out.map((item) => item.path.slice("/label/".length))).toEqual(["newest.txt", "mid.txt", "oldest.txt"]);
  });

  test("a path that would leave the label is dropped", async () => {
    const out = await changed({ log: commit("2026-01-03T00:00:00Z", ["M", "../escape.txt"], ["M", "ok.txt"]) });
    expect(out.map((item) => item.path)).toEqual([join("/label", "ok.txt")]);
  });

  test("the list stops at 2000 files", async () => {
    const files: [string, string][] = Array.from({ length: 2100 }, (_item, index) => ["M", `f${index}.txt`]);
    expect(await changed({ log: commit("2026-01-03T00:00:00Z", ...files) })).toHaveLength(2000);
  });
});

describe("gitIdentity", () => {
  test("the identity of the instance is used as it is", () => {
    const own = { home: "/home/u", path: "/bin", uid: 5, gid: 6 };
    expect(gitIdentity({ identity: own, home: "/other" })).toBe(own);
  });

  test("an instance with no identity runs as this process, with its home and PATH", () => {
    expect(gitIdentity({ home: "/home/u" })).toEqual({ home: "/home/u", path: process.env.PATH ?? "/usr/bin:/bin" });
  });
});
