import { expect, test } from "vitest";
import { sudoLinkOf, sudoLinkPending } from "./link";

test("a sudo-request link is a sudo request, a change link a device change, else none", () => {
  expect(sudoLinkOf(new URLSearchParams("sudo-request=s1"))).toEqual({ kind: "sudo", id: "s1" });
  expect(sudoLinkOf(new URLSearchParams("change=c1"))).toEqual({ kind: "device-change", id: "c1" });
  expect(sudoLinkOf(new URLSearchParams("grant=g1"))).toBeUndefined();
});

test("a sudo link waits while the list loads, then is pending only when the list has it", () => {
  const link = { kind: "sudo" as const, id: "s1" };
  expect(sudoLinkPending(link, undefined)).toBeUndefined();
  expect(sudoLinkPending(link, ["s1"])).toBe(true);
  expect(sudoLinkPending(link, ["s2"])).toBe(false);
});
