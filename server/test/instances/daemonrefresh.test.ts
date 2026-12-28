import { describe, expect, test } from "bun:test";
import { refreshDaemonUnits } from "../../src/instances/daemonrefresh";
import type { Instances } from "../../src/instances/types";

/** Instances that have only the given refresh. */
const withRefresh = (refresh?: Instances["refreshDaemonUnits"]) =>
  (refresh ? { refreshDaemonUnits: refresh } : {}) as unknown as Instances;

describe("refreshDaemonUnits at the start of a node or a hub", () => {
  test("it calls the refresh of the instances once, with the log", async () => {
    const lines: string[] = [];
    let calls = 0;

    await refreshDaemonUnits(
      withRefresh((log) => {
        calls++;
        log("refreshed");
        return Promise.resolve();
      }),
      (line) => void lines.push(line),
    );

    expect(calls).toBe(1);
    expect(lines).toEqual(["refreshed"]);
  });

  test("a refresh that rejects gives one log line, and the promise resolves", async () => {
    const lines: string[] = [];
    await refreshDaemonUnits(
      withRefresh(() => Promise.reject(new Error("units broke"))),
      (line) => void lines.push(line),
    );
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("units broke");
  });

  test("a refresh that throws at once gives one log line, and the promise resolves", async () => {
    const lines: string[] = [];

    await refreshDaemonUnits(
      withRefresh(() => {
        throw new Error("sync broke");
      }),
      (line) => void lines.push(line),
    );

    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("sync broke");
  });

  test("it does not call the refresh before the caller goes on, so a slow refresh never delays the start", async () => {
    let called = false;

    const done = refreshDaemonUnits(
      withRefresh(() => {
        called = true;
        return Promise.resolve();
      }),
      () => {},
    );

    expect(called).toBe(false);
    await done;
    expect(called).toBe(true);
  });

  test("instances without a refresh, as on Windows, do nothing", async () => {
    const lines: string[] = [];
    await refreshDaemonUnits(withRefresh(), (line) => void lines.push(line));
    expect(lines).toEqual([]);
  });

  test("the units of the instances come after the daemon units, also when those fail", async () => {
    const seen: string[] = [];
    const instances = {
      refreshDaemonUnits: () => {
        seen.push("daemon");
        return Promise.reject(new Error("units broke"));
      },
      refreshInstanceUnits: () => {
        seen.push("instances");
        return Promise.reject(new Error("instances broke"));
      },
    } as unknown as Instances;
    const lines: string[] = [];
    await refreshDaemonUnits(instances, (line) => void lines.push(line));
    expect(seen).toEqual(["daemon", "instances"]);
    expect(lines).toEqual([
      "daemon units: cannot refresh: units broke",
      "instance units: cannot refresh: instances broke",
    ]);
  });
});
