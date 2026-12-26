import { expect, test } from "vitest";
import type { HostInfo } from "./api";
import { selectionAfter, sessionHosts } from "./selection";

const hosts = (status: HostInfo["status"]): HostInfo[] => [
  { id: "local", name: "local", status: "ok" },
  { id: "nas", name: "nas", status },
];

test("the selected host stays for every status", () => {
  for (const status of ["ok", "restarting", "offline", "error"] as const)
    expect(selectionAfter(hosts(status), "nas")).toBe("nas");
});

test("a hub without sessions is no host to work on, and the first node takes its place", () => {
  const list: HostInfo[] = [{ id: "local", name: "hub", status: "ok", hubOnly: true }, ...hosts("ok").slice(1)];
  expect(sessionHosts(list).map((host) => host.id)).toEqual(["nas"]);
  expect(selectionAfter(list, "local")).toBe("nas");
  expect(selectionAfter(list, "gone")).toBe("nas");
  expect(selectionAfter(list.slice(0, 1), "local")).toBe("local");
});

test("a selected host that is gone from the list falls back to local", () => {
  expect(selectionAfter(hosts("ok"), "pi")).toBe("local");
  expect(selectionAfter([], "nas")).toBe("local");
  expect(selectionAfter(hosts("ok"), "local")).toBe("local");
});
