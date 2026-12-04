import { describe, expect, test } from "bun:test";
import { touchedIn } from "../../src/sessions/touched";
import type { TouchedFile } from "../../src/sessions/touched";
import type { TranscriptFs } from "../../src/sessions/transcriptfs";
import { asyncItems, asyncItemsThenFail } from "../support";

const ROOT = "/work/proj";
const AT = "2026-01-01T00:00:01.000Z";

const rec = (entry: object) => JSON.stringify(entry);
/** A `tool_use` record. `at` null leaves the timestamp out. */
const use = (name: string, input: object, id: string, at: string | null = AT) =>
  rec({
    type: "assistant",
    ...(at === null ? {} : { timestamp: at }),
    message: { content: [{ type: "tool_use", id, name, input }] },
  });
const done = (id: string, extra: object = {}) =>
  rec({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: "ok", ...extra }] } });

const fsOf = (lines: Iterable<string> | (() => AsyncIterable<string>)): TranscriptFs => ({
  readdir: () => Promise.resolve([]),
  stat: () => Promise.resolve({ mtimeMs: 1 }),
  lines: () => (typeof lines === "function" ? lines() : asyncItems([...lines])),
});

const touched = (lines: Iterable<string>, extra: { dirs?: string[]; platform?: NodeJS.Platform } = {}) =>
  touchedIn({ fs: fsOf(lines), file: "/f.jsonl", root: ROOT, ...extra });

const summary = (files: TouchedFile[]) => files.map((item) => [item.path, item.tool, item.confirmed]);

describe("touchedIn reads a transcript", () => {
  test("a line that is not JSON is skipped and the pair around it still confirms", async () => {
    const out = await touched([
      use("Write", { file_path: "/work/proj/a.txt" }, "t1"),
      '{"type":"user","message":{"content":[{"type":"tool_result" this is not json',
      done("t1"),
    ]);
    expect(summary(out)).toEqual([["/work/proj/a.txt", "write", true]]);
  });

  test("a half-written last line is ignored and the use before it stays unconfirmed", async () => {
    const half = done("t1").slice(0, -12);
    const out = await touched([use("Write", { file_path: "/work/proj/a.txt" }, "t1"), half]);
    expect(summary(out)).toEqual([["/work/proj/a.txt", "write", false]]);
  });

  test("a read that fails half way keeps what was confirmed and what was only tried", async () => {
    const lines = () =>
      asyncItemsThenFail(
        [
          use("Write", { file_path: "/work/proj/a.txt" }, "t1"),
          done("t1"),
          use("Edit", { file_path: "/work/proj/b.txt" }, "t2"),
        ],
        new Error("EIO"),
      );
    const out = await touchedIn({ fs: fsOf(lines), file: "/f.jsonl", root: ROOT });
    expect(summary(out)).toEqual([
      ["/work/proj/a.txt", "write", true],
      ["/work/proj/b.txt", "edit", false],
    ]);
  });

  test("a read that fails before the first line gives an empty list", async () => {
    const out = await touchedIn({
      fs: fsOf(() => asyncItemsThenFail([], new Error("ENOENT"))),
      file: "/f.jsonl",
      root: ROOT,
    });
    expect(out).toEqual([]);
  });

  test("the order is confirmed first and newest first, then unconfirmed and newest first", async () => {
    const out = await touched([
      use("Write", { file_path: "/work/proj/c1" }, "c1", "2026-01-01T00:00:01.000Z"),
      done("c1"),
      use("Write", { file_path: "/work/proj/u1" }, "u1", "2026-01-01T00:00:02.000Z"),
      use("Write", { file_path: "/work/proj/c2" }, "c2", "2026-01-01T00:00:03.000Z"),
      done("c2"),
      use("Write", { file_path: "/work/proj/u2" }, "u2", "2026-01-01T00:00:04.000Z"),
    ]);
    expect(summary(out)).toEqual([
      ["/work/proj/c2", "write", true],
      ["/work/proj/c1", "write", true],
      ["/work/proj/u2", "write", false],
      ["/work/proj/u1", "write", false],
    ]);
  });

  test("a result that comes later moves a confirmed path to the newest place", async () => {
    const out = await touched([
      use("Write", { file_path: "/work/proj/a" }, "a1"),
      done("a1"),
      use("Write", { file_path: "/work/proj/b" }, "b1"),
      done("b1"),
      use("Edit", { file_path: "/work/proj/a" }, "a2", "2026-01-01T00:00:09.000Z"),
      done("a2"),
    ]);
    expect(out.map((item) => [item.path, item.tool, item.at])).toEqual([
      ["/work/proj/a", "edit", "2026-01-01T00:00:09.000Z"],
      ["/work/proj/b", "write", AT],
    ]);
  });
});

describe("touchedIn picks the tool calls", () => {
  test("each file tool reads its own path field, and only Write gives the write tool", async () => {
    const out = await touched([
      use("Write", { file_path: "/work/proj/w" }, "1"),
      use("Edit", { file_path: "/work/proj/e" }, "2"),
      use("MultiEdit", { file_path: "/work/proj/m" }, "3"),
      use("NotebookEdit", { notebook_path: "/work/proj/n.ipynb" }, "4"),
    ]);
    expect(summary(out).sort()).toEqual([
      ["/work/proj/e", "edit", false],
      ["/work/proj/m", "edit", false],
      ["/work/proj/n.ipynb", "edit", false],
      ["/work/proj/w", "write", false],
    ]);
  });

  test("a tool that is not a file tool, or the wrong path field for the tool, leaves nothing", async () => {
    const out = await touched([
      use("Read", { file_path: "/work/proj/r" }, "1"),
      use("Bash", { file_path: "/work/proj/b" }, "2"),
      use("NotebookEdit", { file_path: "/work/proj/n" }, "3"),
      use("Write", { notebook_path: "/work/proj/w" }, "4"),
    ]);
    expect(out).toEqual([]);
  });

  test("a path that is empty or not a string leaves nothing", async () => {
    const out = await touched([
      use("Write", { file_path: "" }, "1"),
      use("Write", { file_path: 5 }, "2"),
      use("Write", { file_path: null }, "3"),
      use("Write", {}, "4"),
    ]);
    expect(out).toEqual([]);
  });

  test("a block with no input object, or a name that is not a string, leaves nothing", async () => {
    const odd = rec({
      type: "assistant",
      message: {
        content: [
          { type: "tool_use", id: "1", name: "Write", input: "x" },
          { type: "tool_use", id: "2", name: "Write", input: [1] },
          { type: "tool_use", id: "3", name: 7, input: { file_path: "/work/proj/a" } },
          { type: "tool_use", id: "4", name: "Write" },
          "tool_use",
          null,
        ],
      },
    });
    expect(await touched([odd])).toEqual([]);
  });

  test("several blocks of one record are all read, in order", async () => {
    const both = rec({
      type: "assistant",
      timestamp: AT,
      message: {
        content: [
          { type: "tool_use", id: "1", name: "Write", input: { file_path: "/work/proj/a" } },
          { type: "text", text: "tool_use" },
          { type: "tool_use", id: "2", name: "Edit", input: { file_path: "/work/proj/b" } },
        ],
      },
    });
    const answers = rec({
      type: "user",
      message: {
        content: [
          { type: "tool_result", tool_use_id: "1" },
          { type: "tool_result", tool_use_id: "2", is_error: true },
        ],
      },
    });
    expect(summary(await touched([both, answers]))).toEqual([
      ["/work/proj/a", "write", true],
      ["/work/proj/b", "edit", false],
    ]);
  });

  test("a record whose content is not an array is ignored", async () => {
    const text = rec({ type: "assistant", message: { content: 'a "tool_use" in plain text' } });
    const none = rec({ type: "user", message: { role: "tool_result" } });
    expect(await touched([text, none, "[]", '"tool_use"'])).toEqual([]);
  });

  test("a line with neither tool word is not parsed, and one that hides the word is skipped", async () => {
    const hidden = use("Write", { file_path: "/work/proj/a" }, "1").replace('"tool_use"', '"tool\\u005fuse"');
    expect(await touched([hidden, done("1")])).toEqual([]);
  });

  test("a result block with a missing or non-string id, or that is not a tool_result, is ignored", async () => {
    const out = await touched([
      use("Write", { file_path: "/work/proj/a" }, "1"),
      rec({ type: "user", message: { content: [{ type: "tool_result" }, { type: "text", tool_use_id: "1" }, 3] } }),
    ]);
    expect(summary(out)).toEqual([["/work/proj/a", "write", false]]);
  });

  test("a use with no timestamp has an empty time", async () => {
    const out = await touched([use("Write", { file_path: "/work/proj/a" }, "1", null), done("1")]);
    expect(out.map((item) => item.at)).toEqual([""]);
  });
});

describe("touchedIn resolves paths", () => {
  test("a relative path resolves against the root, and inside tells whether it stays in the root", async () => {
    const out = await touched([
      use("Write", { file_path: "sub/a.txt" }, "1"),
      use("Write", { file_path: "../up.txt" }, "2"),
      use("Write", { file_path: "/work/proj" }, "3"),
      use("Write", { file_path: "/work/project/x" }, "4"),
    ]);
    expect(Object.fromEntries(out.map((item) => [item.path, item.inside]))).toEqual({
      "/work/proj/sub/a.txt": true,
      "/work/up.txt": false,
      "/work/proj": true,
      "/work/project/x": false,
    });
  });

  test("a root with a dot segment or a trailing slash is resolved first", async () => {
    const out = await touchedIn({
      fs: fsOf([use("Write", { file_path: "a.txt" }, "1")]),
      file: "/f.jsonl",
      root: "/work/./proj/sub/../",
    });
    expect(out.map((item) => [item.path, item.inside])).toEqual([["/work/proj/a.txt", true]]);
  });

  test("a path that the abs gate refuses is left out, also for its result", async () => {
    const out = await touched(
      [
        use("Write", { file_path: "/proc/self/x" }, "1"),
        use("Write", { file_path: "/state/secret" }, "2"),
        use("Write", { file_path: "/work/proj/ok" }, "3"),
        done("1"),
        done("2"),
        done("3"),
      ],
      { dirs: ["/state"] },
    );
    expect(summary(out)).toEqual([["/work/proj/ok", "write", true]]);
  });

  test("on Windows the path rules of Windows apply", async () => {
    const out = await touchedIn({
      fs: fsOf([
        use("Write", { file_path: "C:\\work\\proj\\a.txt" }, "1"),
        use("Write", { file_path: "sub\\b.txt" }, "2"),
      ]),
      file: "C:\\f.jsonl",
      root: "C:\\work\\proj",
      platform: "win32",
    });
    expect(out.map((item) => item.path).sort()).toEqual(["C:\\work\\proj\\a.txt", "C:\\work\\proj\\sub\\b.txt"]);
  });
});

describe("touchedIn tracks the calls", () => {
  test("a repeat of the same call is ignored, and the first use keeps its time", async () => {
    const out = await touched([
      use("Write", { file_path: "/work/proj/a" }, "1", "2026-01-01T00:00:01.000Z"),
      use("Write", { file_path: "/work/proj/a" }, "1", "2026-01-01T00:00:05.000Z"),
      done("1"),
    ]);
    expect(out.map((item) => [item.path, item.at, item.confirmed])).toEqual([
      ["/work/proj/a", "2026-01-01T00:00:01.000Z", true],
    ]);
  });

  test("a repeat with another path poisons the id, and both paths stay unconfirmed", async () => {
    const out = await touched([
      use("Write", { file_path: "/work/proj/a" }, "1"),
      use("Write", { file_path: "/work/proj/b" }, "1"),
      done("1"),
    ]);
    expect(summary(out).sort()).toEqual([
      ["/work/proj/a", "write", false],
      ["/work/proj/b", "write", false],
    ]);
  });

  test("a use of an id whose result was read is not tracked again", async () => {
    const out = await touched([
      use("Write", { file_path: "/work/proj/a" }, "1"),
      done("1"),
      use("Write", { file_path: "/work/proj/b" }, "1"),
      done("1"),
    ]);
    expect(summary(out)).toEqual([
      ["/work/proj/a", "write", true],
      ["/work/proj/b", "write", false],
    ]);
  });

  test("a path that was confirmed stays confirmed when a later call to it fails", async () => {
    const out = await touched([
      use("Write", { file_path: "/work/proj/a" }, "1"),
      done("1"),
      use("Edit", { file_path: "/work/proj/a" }, "2", "2026-01-01T00:00:09.000Z"),
      done("2", { is_error: true }),
    ]);
    expect(out.map((item) => [item.tool, item.at, item.confirmed])).toEqual([["write", AT, true]]);
  });

  test("a call that is tried and then confirmed is listed once, as confirmed", async () => {
    const out = await touched([
      use("Write", { file_path: "/work/proj/a" }, "1"),
      done("1", { is_error: true }),
      use("Write", { file_path: "/work/proj/a" }, "2"),
      done("2"),
    ]);
    expect(summary(out)).toEqual([["/work/proj/a", "write", true]]);
  });
});
