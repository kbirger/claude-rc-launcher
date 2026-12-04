import { describe, expect, test } from "bun:test";
import { readJobs } from "../../src/sessions/jobs";
import type { JobsFs } from "../../src/sessions/jobs";
import { asyncItems, asyncItemsThenFail } from "../support";

const FIRST = "11111111-1111-1111-1111-111111111111";
const SECOND = "22222222-2222-2222-2222-222222222222";
const LIMIT = 64 * 1024;

const state = (extra: object = {}) => JSON.stringify({ sessionId: FIRST, ...extra });

function fsOf(files: Record<string, string>, overrides: Partial<JobsFs> = {}): JobsFs {
  return {
    entries: () => asyncItems(Object.keys(files).map((name) => ({ name, folder: true }))),
    readHead: (path, max) => {
      const text = files[path.split("/").at(-2) ?? ""] as string | undefined;
      if (text === undefined) return Promise.reject(new Error("ENOENT"));
      return Promise.resolve(Buffer.from(text).subarray(0, max));
    },
    realpath: (path) => Promise.resolve(path),
    ...overrides,
  };
}

describe("readJobs edge cases", () => {
  test("a bridge id is kept only when it has 1 to 256 characters", async () => {
    const at = async (bridgeSessionId: unknown) =>
      (await readJobs("/h", fsOf({ one: state({ bridgeSessionId }) }))).get(FIRST);
    expect(await at("b".repeat(256))).toEqual({ bridgeId: "b".repeat(256) });
    expect(await at("b".repeat(257))).toEqual({});
    expect(await at("")).toEqual({});
    expect(await at(5)).toEqual({});
    expect(await at(undefined)).toEqual({});
  });

  test("a state file of exactly 64 KB is read, and one byte more is skipped", async () => {
    const sized = (size: number) => {
      const base = state({ pad: "" });
      return state({ pad: "x".repeat(size - base.length) });
    };

    expect(sized(LIMIT).length).toBe(LIMIT);
    expect((await readJobs("/h", fsOf({ one: sized(LIMIT) }))).size).toBe(1);
    expect((await readJobs("/h", fsOf({ one: sized(LIMIT + 1) }))).size).toBe(0);
  });

  test("a session id that is not a string, or JSON that is not an object, is skipped", async () => {
    const jobs = await readJobs(
      "/h",
      fsOf({
        one: state({ sessionId: 5 }),
        two: "null",
        three: "7",
        four: '"text"',
        five: "[1]",
        six: state({ sessionId: SECOND }),
      }),
    );
    expect([...jobs.keys()]).toEqual([SECOND]);
  });

  test("two jobs with one session id give one entry, from the later folder", async () => {
    const jobs = await readJobs(
      "/h",
      fsOf({ one: state({ bridgeSessionId: "first_1" }), two: state({ bridgeSessionId: "second_2" }) }),
    );
    expect([...jobs]).toEqual([[FIRST, { bridgeId: "second_2" }]]);
  });

  test("the jobs come in folder order", async () => {
    const jobs = await readJobs("/h", fsOf({ beta: state({ sessionId: SECOND }), alpha: state() }));
    expect([...jobs.keys()]).toEqual([SECOND, FIRST]);
  });

  test("a state file that cannot be read is skipped and the others are kept", async () => {
    const base = fsOf({ one: state(), two: state({ sessionId: SECOND }) });
    const failing = fsOf(
      {},
      {
        entries: (dir) => base.entries(dir),
        readHead: (path, max) => (path.includes("/one/") ? Promise.reject(new Error("EIO")) : base.readHead(path, max)),
      },
    );
    expect([...(await readJobs("/h", failing)).keys()]).toEqual([SECOND]);
  });

  test("a listing that fails half way gives an empty map", async () => {
    const broken = fsOf(
      { one: state() },
      { entries: () => asyncItemsThenFail([{ name: "one", folder: true }], new Error("EIO")) },
    );
    expect((await readJobs("/h", broken)).size).toBe(0);
  });

  test("a home that cannot be resolved, or a jobs folder outside the home, gives an empty map", async () => {
    const noHome = fsOf({ one: state() }, { realpath: () => Promise.reject(new Error("ENOENT")) });
    expect((await readJobs("/h", noHome)).size).toBe(0);
    const outside = fsOf(
      { one: state() },
      { realpath: (path) => Promise.resolve(path === "/h" ? "/h" : "/elsewhere/jobs") },
    );
    expect((await readJobs("/h", outside)).size).toBe(0);
  });

  test("names that are not real folders are never opened", async () => {
    const asked: string[] = [];
    const jobs = fsOf(
      {},
      {
        entries: () =>
          asyncItems([
            { name: "link", folder: false },
            { name: "real", folder: true },
          ]),
        readHead: (path) => (asked.push(path), Promise.reject(new Error("ENOENT"))),
      },
    );
    await readJobs("/h", jobs);
    expect(asked).toEqual(["/h/.claude/jobs/real/state.json"]);
  });
});
