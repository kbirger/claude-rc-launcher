import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readJobs } from "../../src/sessions/jobs";
import type { JobsFs } from "../../src/sessions/jobs";

const S1 = "4500768a-bbd3-46fe-9121-5998c15a77f2";
const S2 = "22222222-2222-2222-2222-222222222222";
const state = (extra: object = {}) =>
  JSON.stringify({
    state: "done",
    name: "job",
    sessionId: S1,
    bridgeSessionId: "cse_01Tgv7v2RxEiHyrzsZwP3NqQ",
    ...extra,
  });

function inMemory(files: Record<string, string>, listed = { count: 0 }, others: string[] = []): JobsFs {
  return {
    entries: () =>
      (function* () {
        for (const name of others) {
          listed.count++;
          yield { name, folder: false };
        }

        for (const name of Object.keys(files)) {
          listed.count++;
          yield { name, folder: true };
        }
      })() as unknown as AsyncIterable<{ name: string; folder: boolean }>,
    readHead: (path, max) => {
      const text = files[path.split("/").at(-2) ?? ""] as string | undefined;
      if (text === undefined) return Promise.reject(new Error("ENOENT"));
      return Promise.resolve(Buffer.from(text).subarray(0, max));
    },
    realpath: (path) => Promise.resolve(path),
  };
}

describe("readJobs", () => {
  test("readJobs maps a session id to its bridge id", async () => {
    const jobs = await readJobs(
      "/h",
      inMemory({ first: state(), second: state({ sessionId: S2, bridgeSessionId: undefined }) }),
    );
    expect(jobs.get(S1)).toEqual({ bridgeId: "cse_01Tgv7v2RxEiHyrzsZwP3NqQ" });
    expect(jobs.get(S2)).toEqual({});
  });

  test("readJobs ignores a state file without a valid session id and bad JSON", async () => {
    const jobs = await readJobs("/h", inMemory({ one: state({ sessionId: "../x" }), two: "{nope", three: "[]" }));
    expect(jobs.size).toBe(0);
  });

  test("readJobs ignores a state file over 64 KB", async () => {
    const jobs = await readJobs("/h", inMemory({ one: state({ name: "x".repeat(70 * 1024) }) }));
    expect(jobs.size).toBe(0);
  });

  test("readJobs reads at most 500 folders", async () => {
    const files: Record<string, string> = {};
    for (let index = 0; index < 600; index++) files[`f${index}`] = state();
    const listed = { count: 0 };
    await readJobs("/h", inMemory(files, listed));
    expect(listed.count).toBe(500);
  });

  test("readJobs takes at most 5000 names of any kind from the folder", async () => {
    const others = Array.from({ length: 6000 }, (_unused, index) => `file${index}`);
    const listed = { count: 0 };
    const jobs = await readJobs("/h", inMemory({ late: state() }, listed, others));
    expect(listed.count).toBe(5000);
    expect(jobs.size).toBe(0);
  });

  test("readJobs gives an empty map without the folder", async () => {
    const dir = await mkdtemp(join(tmpdir(), "jobs-"));

    try {
      expect((await readJobs(dir)).size).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("readJobs skips a link and a non-file", async () => {
    const home = await mkdtemp(join(tmpdir(), "jobs-"));

    try {
      const jobs = join(home, ".claude", "jobs");
      await mkdir(join(jobs, "good"), { recursive: true });
      await writeFile(join(jobs, "good", "state.json"), state());
      await mkdir(join(jobs, "dir", "state.json"), { recursive: true });
      await mkdir(join(jobs, "link"), { recursive: true });
      await writeFile(join(home, "secret.json"), state({ sessionId: S2 }));
      await symlink(join(home, "secret.json"), join(jobs, "link", "state.json"));
      expect([...(await readJobs(home)).keys()]).toEqual([S1]);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("readJobs gives nothing when the jobs folder is a link out of home", async () => {
    const root = await mkdtemp(join(tmpdir(), "jobs-"));

    try {
      const home = join(root, "home");
      const outside = join(root, "outside");
      await mkdir(join(home, ".claude"), { recursive: true });
      await mkdir(join(outside, "x"), { recursive: true });
      await writeFile(join(outside, "x", "state.json"), state());
      await symlink(outside, join(home, ".claude", "jobs"));
      expect((await readJobs(home)).size).toBe(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  test("readJobs skips a job folder that is a link out of home", async () => {
    const root = await mkdtemp(join(tmpdir(), "jobs-"));

    try {
      const home = join(root, "home");
      const outside = join(root, "outside");
      const jobs = join(home, ".claude", "jobs");
      await mkdir(join(jobs, "good"), { recursive: true });
      await writeFile(join(jobs, "good", "state.json"), state());
      await mkdir(outside, { recursive: true });
      await writeFile(join(outside, "state.json"), state({ sessionId: S2 }));
      await symlink(outside, join(jobs, "linked"));
      expect([...(await readJobs(home)).keys()]).toEqual([S1]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("readJobs skips a FIFO named state.json without a hang", async () => {
    const home = await mkdtemp(join(tmpdir(), "jobs-"));

    try {
      const jobs = join(home, ".claude", "jobs");
      await mkdir(join(jobs, "good"), { recursive: true });
      await writeFile(join(jobs, "good", "state.json"), state());
      await mkdir(join(jobs, "fifo"), { recursive: true });
      execFileSync("mkfifo", [join(jobs, "fifo", "state.json")]);
      expect([...(await readJobs(home)).keys()]).toEqual([S1]);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
