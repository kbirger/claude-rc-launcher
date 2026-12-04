import { describe, expect, test } from "bun:test";
import { PresenceBroadcaster } from "../../src/hosts/PresenceBroadcaster";
import type { Presence } from "../../src/shared/presence";

const online: Presence = { host: "nas", status: "online", at: "2026-01-01T00:00:00Z" };

describe("PresenceBroadcaster", () => {
  test("publish logs first, then tells every subscriber", () => {
    const seen: string[] = [];
    const broadcaster = new PresenceBroadcaster((item) => seen.push(`log ${item.host}`));
    broadcaster.onChange((item) => seen.push(`first ${item.status}`));
    broadcaster.onChange((item) => seen.push(`second ${item.status}`));
    broadcaster.publish(online);
    expect(seen).toEqual(["log nas", "first online", "second online"]);
  });

  test("a subscriber that throws does not stop the others", () => {
    const seen: string[] = [];
    const broadcaster = new PresenceBroadcaster(() => {});

    broadcaster.onChange(() => {
      throw new Error("broken");
    });
    broadcaster.onChange((item) => seen.push(item.host));
    broadcaster.publish(online);
    expect(seen).toEqual(["nas"]);
  });

  test("the function that onChange returns removes the subscriber", () => {
    const seen: string[] = [];
    const broadcaster = new PresenceBroadcaster(() => {});
    const off = broadcaster.onChange((item) => seen.push(item.host));
    broadcaster.publish(online);
    off();
    broadcaster.publish(online);
    expect(seen).toEqual(["nas"]);
  });

  test("a subscriber that leaves while a change is told still hears that change", () => {
    const seen: string[] = [];
    const broadcaster = new PresenceBroadcaster(() => {});
    const offs: (() => void)[] = [];

    offs.push(
      broadcaster.onChange(() => {
        offs.forEach((off) => {
          off();
        });
      }),
    );
    broadcaster.onChange((item) => seen.push(item.host));
    broadcaster.publish(online);
    broadcaster.publish(online);
    expect(seen).toEqual(["nas", "nas"]);
  });

  test("list reads the attached source, and fails before there is one", () => {
    const broadcaster = new PresenceBroadcaster(() => {});
    expect(() => broadcaster.list()).toThrow("the presence source is not attached yet");
    broadcaster.attach({ presence: () => [online] });
    expect(broadcaster.list()).toEqual([online]);
  });

  test("list and onChange work when they are passed on without the object", () => {
    const broadcaster = new PresenceBroadcaster(() => {});
    broadcaster.attach({ presence: () => [online] });
    const { list, onChange } = broadcaster;
    expect(list()).toEqual([online]);
    expect(typeof onChange(() => {})).toBe("function");
  });
});
