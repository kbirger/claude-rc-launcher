import { describe, expect, test } from "bun:test";
import { OperationGuard } from "../../src/instances/OperationGuard";

const BUSY = { status: 409, message: "operation in progress" };
const CHANGING = { status: 409, message: "change in progress" };

function thrown(work: () => unknown): unknown {
  try {
    work();
  } catch (error) {
    return error;
  }

  throw new Error("nothing was thrown");
}

describe("OperationGuard", () => {
  test("an id with an operation is busy until the release", () => {
    const guard = new OperationGuard();
    guard.requireIdle("a1");
    const release = guard.begin("a1");
    expect(guard.isBusy("a1")).toBe(true);
    expect(guard.isBusy("b2")).toBe(false);
    expect(
      thrown(() => {
        guard.requireIdle("a1");
      }),
    ).toMatchObject(BUSY);
    release();
    expect(guard.isBusy("a1")).toBe(false);
  });

  test("info gives the value of the operation", () => {
    const guard = new OperationGuard<string>();
    const release = guard.begin("a1", "alice");
    expect(guard.info("a1")).toBe("alice");
    release();
    expect(guard.info("a1")).toBeUndefined();
  });

  test("a change refuses a second change and every operation", () => {
    const guard = new OperationGuard();
    const release = guard.beginChange("a1");
    expect(thrown(() => guard.beginChange("a1"))).toMatchObject(CHANGING);
    expect(
      thrown(() => {
        guard.requireIdle("a1");
      }),
    ).toMatchObject(BUSY);
    release();
    expect(guard.isBusy("a1")).toBe(false);
    guard.beginChange("a1")();
  });

  test("a change on a busy id is refused and leaves the change lock free", () => {
    const guard = new OperationGuard();
    const release = guard.begin("a1");
    expect(thrown(() => guard.beginChange("a1"))).toMatchObject(BUSY);
    release();
    guard.beginChange("a1")();
  });
});
