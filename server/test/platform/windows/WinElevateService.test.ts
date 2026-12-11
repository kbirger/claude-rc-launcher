import { beforeEach, describe, expect, test } from "bun:test";
import { WinElevateService } from "../../../src/platform/windows/WinElevateService";
import type { RunResult } from "../../../src/shared/runner";
import { rejection } from "../../support";

const QC = `[SC] QueryServiceConfig SUCCESS

SERVICE_NAME: claude-rc-elevate
        TYPE               : 10  WIN32_OWN_PROCESS
        START_TYPE         : 2   AUTO_START
        BINARY_PATH_NAME   : "C:\\Program Files\\claude-rc\\bin\\claude-rc-elevate.exe" serve
        SERVICE_START_NAME : LocalSystem
`;
const state = (number: number, name: string) =>
  `SERVICE_NAME: claude-rc-elevate\n        TYPE               : 10  WIN32_OWN_PROCESS\n        STATE              : ${number}  ${name}\n`;

let calls: string[];
let answers: RunResult[];
let sleeps: number;

const service = () =>
  new WinElevateService(
    (cmd, args) => {
      calls.push([cmd, ...args].join(" "));
      return Promise.resolve(answers.shift() ?? { code: 0, stdout: state(4, "RUNNING"), stderr: "" });
    },
    () => {
      sleeps++;
      return Promise.resolve();
    },
  );

const answer = (code: number, stdout = "") => ({ code, stdout, stderr: "" });

beforeEach(() => {
  calls = [];
  answers = [];
  sleeps = 0;
});

describe("WinElevateService", () => {
  test("the helper path is the quoted program of sc.exe qc", async () => {
    answers = [answer(0, QC)];
    expect(await service().helperPath()).toBe("C:\\Program Files\\claude-rc\\bin\\claude-rc-elevate.exe");
    expect(calls).toEqual(["sc.exe qc claude-rc-elevate"]);
  });

  test("a service that is not installed has no helper path", async () => {
    answers = [answer(1060)];
    expect(await service().helperPath()).toBeUndefined();
  });

  test("another failure of sc.exe qc is an error, not a missing service", async () => {
    answers = [answer(5)];
    expect((await rejection(service().helperPath())).message).toBe("sc.exe qc claude-rc-elevate failed (exit 5)");
  });

  test("stop waits until the state is STOPPED", async () => {
    answers = [answer(0), answer(0, state(3, "STOP_PENDING")), answer(0, state(1, "STOPPED"))];
    await service().stop();
    expect(calls).toEqual([
      "sc.exe stop claude-rc-elevate",
      "sc.exe query claude-rc-elevate",
      "sc.exe query claude-rc-elevate",
    ]);
    expect(sleeps).toBe(1);
  });

  test("the wait reads the state number when the label of the line is not English", async () => {
    answers = [answer(0), answer(0, state(1, "STOPPED").replace("STATE", "ÉTAT"))];
    await service().stop();
    expect(sleeps).toBe(0);
  });

  test("a service that is stopped already is fine for a stop", async () => {
    answers = [answer(1062), answer(0, state(1, "STOPPED"))];
    await service().stop();
  });

  test("a refused stop says access is denied", async () => {
    answers = [answer(5)];
    expect((await rejection(service().stop())).message).toBe("sc.exe stop claude-rc-elevate: access is denied");
  });

  test("a start that never reaches RUNNING fails after the time limit", async () => {
    answers = [answer(0), ...Array.from({ length: 40 }, () => answer(0, state(2, "START_PENDING")))];
    expect((await rejection(service().start())).message).toBe("claude-rc-elevate did not reach state 4 in 15 seconds");
  });

  test("the version is the first line of `<helper> version`, and no answer is undefined", async () => {
    answers = [answer(0, "0.5.1\n")];
    expect(await service().version("C:\\x\\claude-rc-elevate.exe.new")).toBe("0.5.1");
    expect(calls).toEqual(["C:\\x\\claude-rc-elevate.exe.new version"]);
    answers = [answer(1, "")];
    expect(await service().version("C:\\x\\claude-rc-elevate.exe.new")).toBeUndefined();
  });
});
