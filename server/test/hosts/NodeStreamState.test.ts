import { describe, expect, test } from "bun:test";
import { NodeStreamState } from "../../src/hosts/NodeStreamState";
import type { NodeEvent } from "../../src/hosts/NodeStreamState";
import { NODE_LOCAL_TOPICS } from "../../src/hosts/nodeTopics";
import type { InstancesPayload } from "../../src/instances";
import type { SessionsPayload } from "../../src/sessions";
import { VERSION } from "../../src/shared/version";
import { newNodeBus, onNodeEvent, publishNodeEvent } from "../nodebus";

const fixed = () => new Date("2026-11-10T10:00:00.000Z");

function made(options: { maxLines?: number } = {}) {
  const bus = newNodeBus();
  return { bus, ev: new NodeStreamState(bus, { now: fixed, ...options }) };
}

describe("NodeStreamState", () => {
  test("the hooks publish on the bus, and every subscriber gets them in order", () => {
    const { bus, ev } = made();
    const nodeEvents: NodeEvent[] = [];
    const item: NodeEvent[] = [];
    onNodeEvent(bus, (nodeEvent) => nodeEvents.push(nodeEvent));
    onNodeEvent(bus, (nodeEvent) => item.push(nodeEvent));
    const required = ev.hooks();
    required.onStep({ step: "downloading", to: "1.2.3" });
    required.onLog("hello");
    required.onStep({ step: "verifying" });
    const want: NodeEvent[] = [
      { type: "step", step: "downloading", to: "1.2.3" },
      { type: "log", line: "hello", at: "2026-11-10T10:00:00.000Z" },
      { type: "step", step: "verifying" },
    ];
    expect(nodeEvents).toEqual(want);
    expect(item).toEqual(want);
  });

  test("lines keeps only the last maxLines", () => {
    const { ev } = made({ maxLines: 3 });
    for (const item of ["1", "2", "3", "4"]) ev.hooks().onLog(item);
    expect(ev.lines().map((line) => line.line)).toEqual(["2", "3", "4"]);
  });

  test("lines defaults to 200", () => {
    const { ev } = made();
    for (let index = 0; index < 250; index++) ev.hooks().onLog(String(index));
    expect(ev.lines()).toHaveLength(200);
    expect(ev.lines()[0].line).toBe("50");
  });

  test("snapshotUpdate lifecycle", () => {
    const { ev } = made();
    expect(ev.snapshotUpdate()).toBeNull();
    ev.hooks().onStep({ step: "downloading", to: "1.2.3" });
    expect(ev.snapshotUpdate()).toEqual({ step: "downloading", to: "1.2.3", startedAt: "2026-11-10T10:00:00.000Z" });
    ev.hooks().onStep({ step: "verifying" });
    expect(ev.snapshotUpdate()).toEqual({ step: "verifying", to: "1.2.3", startedAt: "2026-11-10T10:00:00.000Z" });
    ev.hooks().onStep({ step: "up-to-date" });
    expect(ev.snapshotUpdate()).toBeNull();
    ev.hooks().onStep({ step: "downloading", to: "1.2.4" });
    ev.hooks().onStep({ step: "failed", detail: "boom" });
    expect(ev.snapshotUpdate()).toBeNull();
  });

  test("restarting stays in the snapshot", () => {
    const { ev } = made();
    ev.hooks().onStep({ step: "downloading", to: "1.2.3" });
    ev.hooks().onStep({ step: "restarting" });
    expect(ev.snapshotUpdate()?.step).toBe("restarting");
  });

  test("downloading clears the lines of the previous update", () => {
    const { ev } = made();
    ev.hooks().onStep({ step: "downloading", to: "1" });
    ev.hooks().onLog("old");
    ev.hooks().onStep({ step: "failed" });
    expect(ev.lines()).toHaveLength(1);
    ev.hooks().onStep({ step: "downloading", to: "2" });
    expect(ev.lines()).toEqual([]);
    ev.hooks().onLog("new");
    expect(ev.lines().map((line) => line.line)).toEqual(["new"]);
  });

  test("a throwing subscriber does not stop the state or the other subscribers", () => {
    const { bus, ev } = made();
    const got: NodeEvent[] = [];
    bus.subscribe("log", () => {
      throw new Error("bad");
    });
    onNodeEvent(bus, (nodeEvent) => got.push(nodeEvent));
    expect(() => {
      ev.hooks().onLog("a");
    }).not.toThrow();
    expect(got).toHaveLength(1);
    expect(ev.lines()).toHaveLength(1);
  });

  const payload: SessionsPayload = { scannedAt: "t", available: true, sessions: [] };

  test("a sessions message on the bus is kept as the latest", () => {
    const { bus, ev } = made();
    bus.publish("sessions", payload);
    expect(ev.latestSessions()).toEqual(payload);
  });

  test("the state is current before a later subscriber of the bus gets the message", () => {
    const { bus, ev } = made();
    const readInside: (SessionsPayload | null)[] = [];
    bus.subscribe("sessions", () => {
      readInside.push(ev.latestSessions());
    });
    bus.publish("sessions", payload);
    expect(readInside).toEqual([payload]);
  });

  test("latestSessions is null before the first sessions message", () => {
    expect(made().ev.latestSessions()).toBeNull();
  });

  test("a sessions message does not touch the update step or the lines", () => {
    const { bus, ev } = made();
    publishNodeEvent(bus, { type: "step", step: "downloading", to: "1.0.0" });
    publishNodeEvent(bus, { type: "log", line: "a", at: "t" });
    const step = ev.snapshotUpdate();
    bus.publish("sessions", payload);
    expect(ev.snapshotUpdate()).toEqual(step);
    expect(ev.lines()).toEqual([{ line: "a", at: "t" }]);
  });

  test("after stop the state no longer follows the bus", () => {
    const { bus, ev } = made();
    ev.stop();
    bus.publish("sessions", payload);
    expect(ev.latestSessions()).toBeNull();
  });

  test("snapshot() holds the version, the update and the last lists", () => {
    const { bus, ev } = made();
    expect(ev.snapshot()).toEqual({ version: VERSION, update: null, sessions: null, instances: null });
    const instances: InstancesPayload = { scannedAt: "t", instances: [] };
    publishNodeEvent(bus, { type: "step", step: "downloading", to: "1.2.3" });
    bus.publish("sessions", payload);
    bus.publish("instances", instances);
    expect(ev.snapshot()).toEqual({
      version: VERSION,
      update: { step: "downloading", to: "1.2.3", startedAt: "2026-11-10T10:00:00.000Z" },
      sessions: payload,
      instances,
    });
  });

  test("a local topic changes no kept state", () => {
    const { bus, ev } = made();
    publishNodeEvent(bus, { type: "step", step: "downloading", to: "1.2.3" });
    publishNodeEvent(bus, { type: "log", line: "a", at: "t" });
    const before = { snapshot: ev.snapshot(), lines: ev.lines() };
    for (const name of NODE_LOCAL_TOPICS) bus.publish(name, {});
    expect({ snapshot: ev.snapshot(), lines: ev.lines() }).toEqual(before);
  });
});
