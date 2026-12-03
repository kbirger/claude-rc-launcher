import { afterEach, expect, spyOn, test } from "bun:test";
import { exitWith } from "../../src/shared/exit";

class Exited extends Error {
  constructor(readonly code: string | number | null | undefined) {
    super(`exit ${String(code)}`);
  }
}

const exitSpy = spyOn(process, "exit");

afterEach(() => {
  exitSpy.mockReset();
});

test("exitWith ends the process with the exit code that it is given", () => {
  exitSpy.mockImplementation((code) => {
    throw new Exited(code);
  });

  expect(() => exitWith(0)).toThrow(new Exited(0));
  expect(() => exitWith(1)).toThrow(new Exited(1));
  expect(() => exitWith(75)).toThrow(new Exited(75));
  expect(exitSpy.mock.calls.map((call) => call[0])).toEqual([0, 1, 75]);
});
