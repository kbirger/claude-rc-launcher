import { describe, expect, test } from "bun:test";
import type { HostClient } from "../../src/hosts/client";
import { HostRegistry } from "../../src/hosts/HostRegistry";
import { nodeProbe } from "../../src/hosts/nodeprobe";

type Answer = { status: number; body: unknown } | Error;

const registryWith = (answer: Answer, seen: unknown[] = []) => {
  const client = {
    call: (method: string, route: string, options: unknown) => {
      seen.push([method, route, options]);
      return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
    },
  } as unknown as HostClient;

  return HostRegistry.memory(
    [{ id: "nas", name: "nas", url: "https://nas.example.com", ca: "pem", auth: { type: "hub_key" } }],
    new Map([["nas", client]]),
  );
};

describe("nodeProbe", () => {
  test("asks GET /api/node with the timeout, and gives the version", async () => {
    const seen: unknown[] = [];
    const probe = nodeProbe(registryWith({ status: 200, body: { version: "1.2.3" } }, seen), 500);
    expect(await probe("nas")).toBe("1.2.3");
    expect(seen).toEqual([["GET", "/api/node", { timeoutMs: 500 }]]);
  });

  test("the timeout is 3 seconds by default", async () => {
    const seen: unknown[] = [];
    await nodeProbe(registryWith({ status: 200, body: {} }, seen), undefined)("nas");
    expect(seen).toEqual([["GET", "/api/node", { timeoutMs: 3000 }]]);
  });

  test("gives undefined for a version that is not a text, a body that is not an object and a call that fails", async () => {
    expect(await nodeProbe(registryWith({ status: 200, body: { version: 3 } }), 1)("nas")).toBeUndefined();
    expect(await nodeProbe(registryWith({ status: 200, body: ["1.0.0"] }), 1)("nas")).toBeUndefined();
    expect(await nodeProbe(registryWith(new Error("offline")), 1)("nas")).toBeUndefined();
  });

  test("gives undefined for an unknown host", async () => {
    expect(await nodeProbe(registryWith({ status: 200, body: { version: "1" } }), 1)("other")).toBeUndefined();
  });
});
