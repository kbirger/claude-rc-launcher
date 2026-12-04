import { describe, expect, test } from "bun:test";
import type { HostClient } from "../../src/hosts/client";
import { HostRegistry } from "../../src/hosts/HostRegistry";
import { NodeInstanceLister } from "../../src/hosts/NodeInstanceLister";
import { rejection } from "../support";

interface Reply {
  status: number;
  body: unknown;
}

const registryWith = (clients: Record<string, HostClient>) =>
  HostRegistry.memory(
    Object.keys(clients).map((id) => ({
      id,
      name: id,
      url: `https://${id}.example.com`,
      ca: "pem",
      auth: { type: "hub_key" as const },
    })),
    new Map(Object.entries(clients)),
  );

const clientAnswering = (reply: Reply | Error, seen: unknown[] = []): HostClient =>
  ({
    call: (method: string, route: string, options: unknown) => {
      seen.push({ method, route, options });
      return reply instanceof Error ? Promise.reject(reply) : Promise.resolve(reply);
    },
  }) as unknown as HostClient;

const local = () => Promise.resolve([{ id: "aaaaaaaaaaaa", name: "mine" }]);

describe("NodeInstanceLister", () => {
  test("the host local answers from the process", async () => {
    const lister = new NodeInstanceLister(registryWith({}), local);
    expect(await lister.list("local")).toEqual([{ id: "aaaaaaaaaaaa", name: "mine" }]);
  });

  test("an unknown host gives undefined", () => {
    expect(new NodeInstanceLister(registryWith({}), local).list("nas")).toBeUndefined();
  });

  test("a remote host answers over its client, with a 3 second timeout", async () => {
    const seen: unknown[] = [];
    const body = [{ id: "bbbbbbbbbbbb", name: "theirs" }];
    const lister = new NodeInstanceLister(registryWith({ nas: clientAnswering({ status: 200, body }, seen) }), local);
    expect(await lister.list("nas")).toEqual(body);
    expect(seen).toEqual([{ method: "GET", route: "/api/instances", options: { timeoutMs: 3000 } }]);
  });

  test("a status outside 200 to 299, or a body that is not a list, gives an empty list", async () => {
    const answer = (reply: Reply) =>
      new NodeInstanceLister(registryWith({ nas: clientAnswering(reply) }), local).list("nas");
    expect(await answer({ status: 500, body: [{ id: "a", name: "b" }] })).toEqual([]);
    expect(await answer({ status: 199, body: [] })).toEqual([]);
    expect(await answer({ status: 200, body: { id: "a" } })).toEqual([]);
    expect(await answer({ status: 299, body: [{ id: "a", name: "b" }] })).toEqual([{ id: "a", name: "b" }]);
  });

  test("a call that fails fails the promise", async () => {
    const lister = new NodeInstanceLister(registryWith({ nas: clientAnswering(new Error("offline")) }), local);
    const failure = await rejection(defined(lister.list("nas")));
    expect(failure.message).toBe("offline");
  });
});

function defined<Value>(value: Value | undefined): Value {
  if (value === undefined) throw new Error("expected a value");
  return value;
}
