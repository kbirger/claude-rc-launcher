import { expect, test } from "vitest";
import { testText } from "./testmessage";

test("it counts the devices, and says what to do when one shows nothing", () => {
  expect(testText({ sent: 3, failed: 0 })).toBe(
    "Sent to 3 devices of yours. If one shows nothing within a minute, turn notifications off and on again on that device.",
  );
  expect(testText({ sent: 1, failed: 0 })).toContain("Sent to 1 device of yours.");
});

test("it names the devices that the push service refused", () => {
  expect(testText({ sent: 1, failed: 2 })).toContain("The push service refused 2 devices.");
  expect(testText({ sent: 0, failed: 1 })).toContain("refused 1 device, and no test was sent");
});

test("it says so when no device is registered", () => {
  expect(testText({ sent: 0, failed: 0 })).toContain("No device of yours is registered");
});
