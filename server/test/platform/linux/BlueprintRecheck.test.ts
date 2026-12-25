import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { applyBlueprint, blueprintHash } from "../../../src/platform/linux/authentikupdate";
import { BlueprintRecheck, RECHECK_FILE } from "../../../src/platform/linux/BlueprintRecheck";
import type { AuthentikCheck } from "../../../src/updates";
import { fakeTimers } from "../../faketimers";
import { BLUEPRINT, enc, EXPECT, fakeAuthentik, fakeIo, REPAIR, SETTINGS, TOKEN_FILE, YAML } from "./fakeauthentik";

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
  const process = () => new BlueprintRecheck(io, SETTINGS, (result) => reports.push(result));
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
