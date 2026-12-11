import { describe, expect, test } from "bun:test";
import { ELEVATE_SERVICE_MISSING, WinElevateStatus } from "../../../src/platform/windows/WinElevateStatus";
import type { RunResult } from "../../../src/shared/runner";

/** A runner that answers every command with `result` and records the commands. */
function fakeRun(result: RunResult | Error) {
  const calls: string[][] = [];

  const run = (cmd: string, args: string[]) => {
    calls.push([cmd, ...args]);
    return result instanceof Error ? Promise.reject(result) : Promise.resolve(result);
  };

  return { calls, run };
}

const query = (state: string) =>
  [
    "",
    "SERVICE_NAME: claude-rc-elevate",
    "        TYPE               : 10  WIN32_OWN_PROCESS",
    `        STATE              : ${state}`,
    "                                (STOPPABLE, NOT_PAUSABLE, ACCEPTS_SHUTDOWN)",
    "        WIN32_EXIT_CODE    : 0  (0x0)",
    "",
  ].join("\r\n");

describe("WinElevateStatus", () => {
  test("a running service gives no refusal", async () => {
    const fake = fakeRun({ code: 0, stdout: query("4  RUNNING"), stderr: "" });
    expect(await new WinElevateStatus(fake.run).refusal()).toBeUndefined();
    expect(fake.calls).toEqual([["sc.exe", "query", "claude-rc-elevate"]]);
  });

  test("a running service gives no refusal when the label of the line is not English", async () => {
    const fake = fakeRun({ code: 0, stdout: query("4  RUNNING").replace("STATE", "ÉTAT"), stderr: "" });
    expect(await new WinElevateStatus(fake.run).refusal()).toBeUndefined();
  });

  test("a stopped service is refused", async () => {
    const fake = fakeRun({ code: 0, stdout: query("1  STOPPED"), stderr: "" });
    expect(await new WinElevateStatus(fake.run).refusal()).toBe(ELEVATE_SERVICE_MISSING);
  });

  test("a missing service (exit 1060) is refused", async () => {
    const stdout = "[SC] EnumQueryServicesStatus:OpenService FAILED 1060:\r\n\r\nThe specified service does not exist.";
    const fake = fakeRun({ code: 1060, stdout, stderr: "" });
    expect(await new WinElevateStatus(fake.run).refusal()).toBe(ELEVATE_SERVICE_MISSING);
  });

  test("a runner that fails is a refusal, not an error", async () => {
    const fake = fakeRun(new Error("spawn failed"));
    expect(await new WinElevateStatus(fake.run).refusal()).toBe(ELEVATE_SERVICE_MISSING);
  });

  test("the refusal names the service and the install step", () => {
    expect(ELEVATE_SERVICE_MISSING).toBe(
      "sudo requests need the claude-rc-elevate service; install it with install.ps1 -Sudo",
    );
  });
});
