import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WinInstances } from "../../../src/platform/windows/WinInstances";
import type { WinDeps } from "../../../src/platform/windows/WinInstances";
import { allTrusted } from "../linux/alltrusted";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "win-background-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("WinInstances.backgroundRunner", () => {
  function make(admin: boolean) {
    const used: string[] = [];

    const fake =
      (name: string): WinDeps["spawn"] =>
      (_c, _a, options) => {
        used.push(name);
        appendFileSync(options.logFile, name);
        return { pid: 1, exited: Promise.resolve(0) };
      };

    const instances = new WinInstances(
      {
        roots: [dir],
        serviceUser: "svc",
        serviceHome: dir,
        claudeBin: "claude.exe",
        claudeRcArgs: [],
        namePrefix: "",
        instanceDir: dir,
        serviceIsAdmin: admin,
      },
      {
        spawn: fake("plain"),
        spawnRestricted: fake("restricted"),
        killTree: async () => {},
        snapshot: () => Promise.resolve([]),
        trust: allTrusted,
      },
    );
    return { instances, used };
  }

  test("an admin service always uses the restricted spawn", async () => {
    const { instances, used } = make(true);
    const result = await instances.backgroundRunner()([], { cwd: dir, timeoutMs: 1000 });
    expect(used).toEqual(["restricted"]);
    expect(result.stdout).toBe("restricted");
  });

  test("backgroundOwner names the service account", () => {
    expect(make(false).instances.backgroundOwner()).toBe("svc");
  });

  test("a service that is not an admin uses the plain spawn", async () => {
    const { instances, used } = make(false);
    await instances.backgroundRunner()([], { cwd: dir, timeoutMs: 1000 });
    expect(used).toEqual(["plain"]);
  });
});
