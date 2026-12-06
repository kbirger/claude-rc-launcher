import { describe, expect, test } from "bun:test";
import { hostScoped } from "../../src/hosts/hubTopics";
import type { HostValue, HubTopics } from "../../src/hosts/hubTopics";
import type { SessionsPayload } from "../../src/sessions";
import { MessageBus } from "../../src/shared/MessageBus";

const payload: SessionsPayload = { scannedAt: "2026-12-06T00:00:00.000Z", available: true, sessions: [] };

describe("hostScoped", () => {
  test("publishes a node topic with the node. prefix and the host", () => {
    const bus = new MessageBus<HubTopics>();
    const seen: HostValue<SessionsPayload>[] = [];
    bus.subscribe("node.sessions", (value) => seen.push(value));

    hostScoped(bus, "local").publish("sessions", payload);

    expect(seen).toEqual([{ host: "local", value: payload }]);
  });

  test("keeps the value of an ssh.request unchanged", () => {
    const bus = new MessageBus<HubTopics>();
    const seen: unknown[] = [];
    bus.subscribe("node.ssh.request", (value) => seen.push(value));

    hostScoped(bus, "node-a").publish("ssh.request", { requestId: "r1", instanceId: "i1", targetId: "t1" });

    expect(seen).toEqual([{ host: "node-a", value: { requestId: "r1", instanceId: "i1", targetId: "t1" } }]);
  });

  test("the node topics are typed", () => {
    const bus = new MessageBus<HubTopics>();
    // @ts-expect-error a value of the wrong shape
    hostScoped(bus, "local").publish("sessions", { wrong: true });
    // @ts-expect-error an unknown node topic
    hostScoped(bus, "local").publish("sessions.unknown", payload);
    expect(true).toBe(true);
  });
});
