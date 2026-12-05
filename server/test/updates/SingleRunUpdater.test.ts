import { describe, expect, test } from "bun:test";
import { UpdateRefused } from "../../src/updates";
import type { StepName, UpdateReport } from "../../src/updates";
import { SingleRunUpdater } from "../../src/updates/SingleRunUpdater";

const done: UpdateReport = { status: "up-to-date", from: "1.0.0", to: "1.0.0", clients: [] };

type Options = ConstructorParameters<typeof SingleRunUpdater>[0];

function updater(overrides: Partial<Options> = {}) {
  return new SingleRunUpdater({
    refuseUnlessInstalled: () => {},
    execute: () => Promise.resolve(done),
    ...overrides,
  });
}

async function refusal(work: Promise<unknown>): Promise<Error> {
  try {
    await work;
  } catch (error) {
    if (error instanceof Error) return error;
  }

  throw new Error("the work was not refused");
}

/** Hooks that record each step. */
function recorder() {
  const steps: { step: StepName; detail?: string }[] = [];
  return {
    steps,
    hooks: {
      onStep: ({ step, detail }: { step: StepName; detail?: string }) => {
        steps.push({ step, ...(detail === undefined ? {} : { detail }) });
      },
    },
  };
}

describe("SingleRunUpdater", () => {
  test("a bad release tag is refused with 400", async () => {
    const error = await refusal(updater().run("latest"));
    expect(error).toMatchObject({ status: 400, message: "release must be a version tag such as v1.2.3" });
  });

  test("a second run during a run is refused with 409", async () => {
    let finish = () => {};

    const held = new Promise<UpdateReport>((resolve) => {
      finish = () => {
        resolve(done);
      };
    });
    const single = updater({ execute: () => held });
    const first = single.run();
    expect(await refusal(single.run())).toMatchObject({
      status: 409,
      message: "another update is running on this machine",
    });
    finish();
    await first;
    expect(await single.run()).toEqual(done);
  });

  test("a refusing install test leaves the next run allowed", async () => {
    let installed = false;
    const single = updater({
      refuseUnlessInstalled: () => {
        if (!installed) throw new UpdateRefused(409, "not installed");
      },
    });
    expect((await refusal(single.run())).message).toBe("not installed");
    installed = true;
    expect(await single.run()).toEqual(done);
  });

  test("a report that restarts keeps the lock", async () => {
    const single = updater({ execute: () => Promise.resolve({ ...done, status: "restarting" }) });
    await single.run();
    expect(await refusal(single.run())).toMatchObject({ status: 409 });
  });

  test("a failure is reported as a failed step, thrown again and frees the lock", async () => {
    const record = recorder();
    const single = updater({ hooks: record.hooks, execute: () => Promise.reject(new Error("disk full")) });
    expect((await refusal(single.run())).message).toBe("disk full");
    expect(record.steps).toEqual([{ step: "failed", detail: "disk full" }]);
    expect((await refusal(single.run())).message).toBe("disk full");
  });

  test("a refusal from the run reports no step", async () => {
    const record = recorder();
    const single = updater({ hooks: record.hooks, execute: () => Promise.reject(new UpdateRefused(409, "no")) });
    expect((await refusal(single.run())).message).toBe("no");
    expect(record.steps).toEqual([]);
  });
});
