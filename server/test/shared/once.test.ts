import { expect, mock, test } from "bun:test";
import { once } from "../../src/shared/once";

test("makes the value one time, and refuses a second call", () => {
  const make = mock(() => ({}));
  const instances = once("instances", make);

  expect(() => instances.current()).toThrow("instances is not created yet");
  const first = instances.create();
  expect(() => instances.create()).toThrow("instances was already created");
  expect(instances.current()).toBe(first);
  expect(make).toHaveBeenCalledTimes(1);
});
