import { describe, expect, test, vi } from "vitest";
import type { StreamListeners } from "#contracts/stream";
import { parsedListeners } from "./parsedListeners";

type Events = { tick: { count: number } };

describe("parsedListeners", () => {
  test("calls the listener of the event with the parsed data", () => {
    const tick = vi.fn();
    parsedListeners<Events>({ tick }).tick('{"count":2}');
    expect(tick).toHaveBeenCalledTimes(1);
    expect(tick).toHaveBeenCalledWith({ count: 2 });
  });

  test("skips data that does not parse", () => {
    const tick = vi.fn();
    expect(() => parsedListeners<Events>({ tick }).tick("{not json")).not.toThrow();
    expect(tick).not.toHaveBeenCalled();
  });

  test("skips a listener that throws", () => {
    const tick = vi.fn().mockImplementationOnce(() => {
      throw new Error("broken listener");
    });
    const listeners: StreamListeners<Events> = { tick };
    const parsed = parsedListeners<Events>(listeners);
    expect(() => parsed.tick('{"count":1}')).not.toThrow();
    parsed.tick('{"count":2}');
    expect(tick).toHaveBeenCalledTimes(2);
    expect(tick).toHaveBeenLastCalledWith({ count: 2 });
  });
});
