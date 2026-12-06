import { describe, expect, test } from "bun:test";
import type { HubTopics } from "../../src/hosts/hubTopics";
import { NodeClock } from "../../src/hosts/NodeClock";
import { PresenceBoard } from "../../src/hosts/PresenceBoard";
import { MessageBus } from "../../src/shared/MessageBus";

function made() {
  const bus = new MessageBus<HubTopics>();
  const seen: string[] = [];
  bus.all().subscribe((message) => {
    const host = "host" in message.value ? message.value.host : "";
    const status = "status" in message.value ? `:${message.value.status}` : "";
    seen.push(`${message.name} ${host}${status}`);
  });
  const board = new PresenceBoard(bus, new NodeClock({ now: () => new Date("2026-12-06T00:00:00.000Z") }));

  return { board, seen, signal: new AbortController().signal };
}

describe("PresenceBoard", () => {
  test("publishes host.presence, then host.online once when a host turns online", () => {
    const { board, seen, signal } = made();

    board.publish("nas", signal, "online", { version: "1.0.0" });
    board.publish("nas", signal, "online", { version: "1.0.1" });

    expect(seen).toEqual(["host.presence nas:online", "host.online nas", "host.presence nas:online"]);
  });

  test("publishes host.offline when an online host turns to another status", () => {
    const { board, seen, signal } = made();
    board.publish("nas", signal, "online");

    board.publish("nas", signal, "restarting");

    expect(seen.slice(2)).toEqual(["host.presence nas:restarting", "host.offline nas"]);
  });

  test("publishes nothing for the same presence twice", () => {
    const { board, seen, signal } = made();
    board.publish("nas", signal, "offline", { reason: "refused" });

    board.publish("nas", signal, "offline", { reason: "refused" });

    expect(seen).toEqual(["host.presence nas:offline"]);
  });

  test("publishes nothing after the signal aborts", () => {
    const { board, seen } = made();
    const control = new AbortController();
    control.abort();

    board.publish("nas", control.signal, "online");

    expect(seen).toEqual([]);
  });
});
