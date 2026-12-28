import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { applyBlueprint, BLUEPRINT_PREV, blueprintHash } from "../../../src/platform/linux/authentikupdate";
import { BlueprintRecheck, RECHECK_FILE } from "../../../src/platform/linux/BlueprintRecheck";
import { CURRENT_CHECK } from "../../../src/updates";
import type { AuthentikCheck } from "../../../src/updates";
import { fakeTimers } from "../../faketimers";
import {
  BLUEPRINT,
  enc,
  EXPECT,
  fakeAuthentik,
  fakeIo,
  REPAIR,
  SETTINGS,
  TARGET,
  TOKEN_FILE,
  YAML,
} from "./fakeauthentik";

const MINUTE = 60_000;
const OLD = blueprintHash(enc("old"));
const NEW = blueprintHash(YAML);
const OBJECT = EXPECT.objects.find((object) => object.key !== undefined);

/** Lets the reads of a check end. They run on microtasks and the fake disk only. */
async function settle(): Promise<void> {
  for (let round = 0; round < 50; round++) await new Promise<void>((resolve) => setImmediate(resolve));
}

/** An authentik host whose authentik still holds the old file. `applied.hash` changes what it says that it applied. */
function rig() {
  const applied = { hash: OLD };
  const authentik = fakeAuthentik(applied);
  const machine = fakeIo({ authentik });
  const timers = fakeTimers();
  // The time of the timers and of the short waits inside one read.
  const io = { ...machine.io, timers, now: () => timers.now() + machine.state.clock };
  const reports: AuthentikCheck[] = [];
  const process = (version = "1.0.0", runningBlueprint?: () => Promise<typeof BLUEPRINT>) =>
    new BlueprintRecheck({
      io,
      settings: SETTINGS,
      version,
      ...(runningBlueprint ? { runningBlueprint } : {}),
      report: (result) => reports.push(result),
    });
  const recheck = process();

  const update = () =>
    applyBlueprint(io, SETTINGS, BLUEPRINT, { log: () => {}, checkLater: (file) => recheck.begin(file) });

  const advance = async (minutes: number) => {
    for (let step = 0; step < minutes; step += 5) {
      await timers.advance(5 * MINUTE);
      await settle();
    }
  };

  return { applied, authentik, machine, timers, io, reports, process, recheck, update, advance };
}

describe("BlueprintRecheck", () => {
  const spies: { mockRestore(): void }[] = [];
  beforeEach(() => {
    for (const method of ["log", "error"] as const) spies.push(spyOn(console, method).mockImplementation(() => {}));
  });
  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
  });

  test("the old hash at the end of the read-back is a pending result, and a later match reports it", async () => {
    const { applied, reports, update, advance, timers } = rig();
    const result = await update();
    expect(result.status).toBe("failed");
    expect(result.error).toStartWith("waiting for authentik to apply the blueprint");
    expect(result.check).toBeString();

    await advance(10);
    expect(reports).toEqual([]);
    applied.hash = NEW;
    await advance(5);
    expect(reports).toEqual([{ id: String(result.check) }]);
    expect(timers.pending()).toBe(0);
  });

  test("a wrong value or a failed instance is a failure at once, with no later checks", async () => {
    const wrong = rig();
    wrong.applied.hash = NEW;
    const [field] = Object.keys(OBJECT?.fields ?? {});
    for (const row of wrong.authentik.table(OBJECT?.path ?? "")) row[field] = "changed by hand";
    const failed = fakeIo({ authentik: fakeAuthentik({ hash: OLD, appliedAfterReads: 10_000 }) });
    const checkLater = () => "never";

    for (const result of [
      await wrong.update(),
      await applyBlueprint(failed.io, SETTINGS, BLUEPRINT, { log: () => {}, checkLater }),
    ]) {
      expect(result.error).toContain("after 90 seconds");
      expect(result.error).toContain(REPAIR);
      expect(result.check).toBeUndefined();
    }

    expect(wrong.timers.pending()).toBe(0);
  });

  test("a wrong value after the late apply reports the error", async () => {
    const { applied, authentik, reports, update, advance } = rig();
    const { check } = await update();
    applied.hash = NEW;
    const [field] = Object.keys(OBJECT?.fields ?? {});
    for (const row of authentik.table(OBJECT?.path ?? "")) row[field] = "changed by hand";
    await advance(5);
    expect(reports).toHaveLength(1);
    expect(reports[0].id).toBe(String(check));
    expect(reports[0].error).toContain("changed by hand");
    expect(reports[0].error).toEndWith(REPAIR);
  });

  test("after 2 hours it gives up, with the advice to restart the worker", async () => {
    const { reports, update, advance, timers } = rig();
    await update();
    await advance(110);
    expect(reports).toEqual([]);
    await advance(15);
    expect(reports).toHaveLength(1);
    expect(reports[0].error).toContain("within 2 hours");
    expect(reports[0].error).toContain("Restart the authentik worker");
    expect(timers.pending()).toBe(0);
  });

  test("the next process goes on with the checks, and reports the result again after its own restart", async () => {
    const { applied, reports, process, recheck, update, advance } = rig();
    const { check } = await update();
    recheck.stop();
    const next = process();
    next.start();
    applied.hash = NEW;
    await advance(5);
    expect(reports).toEqual([{ id: String(check) }]);

    process().start();
    expect(reports).toEqual([{ id: String(check) }, { id: String(check) }]);
  });

  test("a process that starts after the window reads once and ends", async () => {
    const { reports, process, recheck, update, timers } = rig();
    await update();
    recheck.stop();
    await timers.advance(180 * MINUTE);
    process().start();
    await timers.advance(0);
    await settle();
    expect(reports).toHaveLength(1);
    expect(reports[0].error).toContain("within 2 hours");
  });

  test("a cancel ends the checks for good, also one that is reading", async () => {
    const { applied, machine, reports, process, recheck, update, timers } = rig();
    await update();
    applied.hash = NEW;
    const due = timers.advance(5 * MINUTE);
    recheck.cancel();
    await due;
    await settle();
    process().start();
    expect(reports).toEqual([]);
    expect(timers.pending()).toBe(0);
    expect(machine.files.has(RECHECK_FILE)).toBe(false);
  });

  test("an authentik that does not answer is asked again, and an unusable token ends the checks", async () => {
    const { io, machine, reports, update, advance } = rig();
    await update();
    io.fetch = (() => Promise.reject(new Error("connect ECONNREFUSED"))) as unknown as typeof fetch;
    await advance(5);
    expect(reports).toEqual([]);
    machine.files.delete(TOKEN_FILE);
    await advance(5);
    expect(reports[0].error).toContain(TOKEN_FILE);
  });

  test("checks that cannot be kept over a restart are not started: the update keeps its warning", async () => {
    const { io, update, timers } = rig();
    const writeFile = io.writeFile.bind(io);

    io.writeFile = (file, data, mode) => {
      if (file.startsWith(RECHECK_FILE)) throw new Error("ENOSPC");
      writeFile(file, data, mode);
    };

    const result = await update();
    expect(result.check).toBeUndefined();
    expect(result.error).toContain("after 90 seconds");
    expect(timers.pending()).toBe(0);
  });

  describe("after a start with another version", () => {
    const release = () => Promise.resolve(BLUEPRINT);

    test("authentik is read once, and a second start with that version only reports the result again", async () => {
      const { applied, authentik, machine, reports, process, advance } = rig();
      applied.hash = NEW;
      machine.files.set(TARGET, YAML);
      process("2.0.0", release).start();
      expect(reports).toEqual([]);
      await advance(5);
      expect(reports).toEqual([{ id: CURRENT_CHECK }]);

      const reads = authentik.calls.length;
      process("2.0.0", release).start();
      await advance(10);
      expect(reports).toEqual([{ id: CURRENT_CHECK }, { id: CURRENT_CHECK }]);
      expect(authentik.calls).toHaveLength(reads);
      process("3.0.0", release).start();
      await advance(5);
      expect(authentik.calls.length).toBeGreaterThan(reads);
    });

    test("a file that authentik did not apply yet gets the 2 hours too", async () => {
      const { applied, machine, reports, process, advance } = rig();
      machine.files.set(TARGET, YAML);
      process("2.0.0", release).start();
      await advance(20);
      expect(reports).toEqual([]);
      applied.hash = NEW;
      await advance(5);
      expect(reports).toEqual([{ id: CURRENT_CHECK }]);
    });

    test("a file of another release is replaced, after the time in which the update can roll back", async () => {
      const { applied, machine, timers, reports, process } = rig();
      machine.files.set(TARGET, enc("old"));
      applied.hash = NEW;
      process("2.0.0", release).start();
      await timers.advance(MINUTE);
      await settle();
      expect(machine.text(TARGET)).toBe("old");
      await timers.advance(MINUTE);
      await settle();
      expect(machine.text(TARGET)).toBe("blueprint v2");
      expect(machine.text(BLUEPRINT_PREV)).toBe("old");
      expect(reports).toEqual([{ id: CURRENT_CHECK }]);
    });

    test("a file that cannot be written is an error, and the next start tries again", async () => {
      const { applied, io, machine, reports, process, advance, timers } = rig();
      applied.hash = NEW;

      io.assertRootOnlyFolder = () => {
        throw new Error("writable by group");
      };

      process("2.0.0", release).start();
      await advance(5);
      expect(reports).toHaveLength(1);
      expect(reports[0].error).toContain("writable by group");
      expect(reports[0].error).toEndWith(REPAIR);
      expect(timers.pending()).toBe(0);
      expect(machine.files.has(TARGET)).toBe(false);

      io.assertRootOnlyFolder = () => {};

      process("2.0.0", release).start();
      await advance(5);
      expect(reports.at(-1)).toEqual({ id: CURRENT_CHECK });
    });

    test("a newer blueprint takes over the checks that wait, with their id", async () => {
      const { applied, machine, reports, process, recheck, update, advance } = rig();
      const { check } = await update();
      recheck.stop();
      const newer = { ...BLUEPRINT, yaml: enc("blueprint v3") };
      process("3.0.0", () => Promise.resolve(newer)).start();
      applied.hash = blueprintHash(newer.yaml);
      await advance(5);
      expect(machine.text(TARGET)).toBe("blueprint v3");
      expect(reports).toEqual([{ id: String(check) }]);
    });

    test("checks that wait go on when the release cannot be downloaded", async () => {
      const { applied, reports, process, recheck, update, advance } = rig();
      const { check } = await update();
      recheck.stop();
      process("2.0.0", () => Promise.reject(new Error("404"))).start();
      applied.hash = NEW;
      await advance(10);
      expect(reports).toEqual([{ id: String(check) }]);
    });

    test("no release, or a failed download, reports nothing, and the next start tries again", async () => {
      const { applied, machine, reports, process, advance } = rig();
      applied.hash = NEW;
      machine.files.set(TARGET, YAML);
      process("dev").start();
      await advance(5);
      process("2.0.0", () => Promise.reject(new Error("404"))).start();
      await advance(5);
      expect(reports).toEqual([]);
      process("2.0.0", release).start();
      await advance(5);
      expect(reports).toEqual([{ id: CURRENT_CHECK }]);
    });

    test("an update during the download drops the check", async () => {
      const { machine, reports, process, advance } = rig();
      machine.files.set(TARGET, YAML);
      const download = Promise.withResolvers<typeof BLUEPRINT>();
      const recheck = process("2.0.0", () => download.promise);
      recheck.start();
      await advance(5);
      recheck.cancel();
      download.resolve(BLUEPRINT);
      await settle();
      expect(reports).toEqual([]);
    });
  });

  test("a broken file is ignored", () => {
    for (const text of ["{", "[]", '{"pending":1}']) {
      const { machine, reports, process, timers } = rig();
      machine.files.set(RECHECK_FILE, enc(text));
      process().start();
      expect(reports).toEqual([]);
      expect(timers.pending()).toBe(0);
    }
  });
});
