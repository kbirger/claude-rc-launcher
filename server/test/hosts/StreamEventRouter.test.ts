import { describe, expect, test } from "bun:test";
import { asProcesses } from "../../src/hosts/eventPayloads";
import { NodeCallbacks } from "../../src/hosts/NodeCallbacks";
import { StreamEventRouter } from "../../src/hosts/StreamEventRouter";
import type { ProcessesPayload } from "../../src/sessions";

const node = { pid: 2, ppid: 1, name: "bun", target: "test", bytes: 5, total: 7 };
const valid = {
  instance: "0123456789ab",
  session: "s1",
  scannedAt: "2026-01-01T00:00:00.000Z",
  state: "ok",
  processes: [node],
};
const withNode = (change: object) => ({ ...valid, processes: [{ ...node, ...change }] });

describe("asProcesses", () => {
  test("copies only the known fields", () => {
    const sent = { ...withNode({ argv: ["secret"] }), type: "processes", extra: 1 };
    expect(asProcesses(sent)).toEqual(valid as ProcessesPayload);
    expect(asProcesses({ ...valid, truncated: true })?.truncated).toBe(true);
    const plain = asProcesses(withNode({ target: undefined }));
    expect(Object.keys(plain?.processes[0] ?? {})).not.toContain("target");
  });

  test("refuses a wrong type or a value out of bounds", () => {
    const bad: unknown[] = [
      null,
      "x",
      { ...valid, instance: 1 },
      { ...valid, session: "s".repeat(65) },
      { ...valid, scannedAt: undefined },
      { ...valid, state: "loading" },
      { ...valid, truncated: false },
      { ...valid, processes: {} },
      { ...valid, processes: [null] },
      { ...valid, processes: Array.from({ length: 201 }, () => node) },
      withNode({ pid: -1 }),
      withNode({ ppid: "1" }),
      withNode({ bytes: Number.POSITIVE_INFINITY }),
      withNode({ total: undefined }),
      withNode({ name: "n".repeat(257) }),
      withNode({ target: "t".repeat(257) }),
    ];
    for (const [index, value] of bad.entries()) expect([index, asProcesses(value)]).toEqual([index, undefined]);
    expect(asProcesses({ ...valid, processes: Array.from({ length: 200 }, () => node) })).toBeDefined();
  });
});

describe("StreamEventRouter", () => {
  test("passes a valid processes event on and drops a bad one", () => {
    const got: [string, ProcessesPayload][] = [];
    const callbacks = new NodeCallbacks({
      onPresence: () => {},
      onStep: () => {},
      onProcesses: (host, sent) => void got.push([host, sent]),
    });
    const router = new StreamEventRouter({ host: "nas", callbacks } as never);

    for (const data of ["nonsense", JSON.stringify({ ...valid, state: "x" }), JSON.stringify(valid)])
      router.handle({ event: "processes", data });
    expect(got).toEqual([["nas", valid as ProcessesPayload]]);
  });
});
