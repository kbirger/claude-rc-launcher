import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { config } from "rxjs";
import { MessageBus } from "../../src/shared/MessageBus";
import { installRxErrorLog } from "../../src/shared/rxErrors";

/** RxJS reports a subscriber error from a `setTimeout`. A timer queued after it runs after the report. */
const afterRxTimers = () =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, 1);
  });

describe("installRxErrorLog", () => {
  let saved: typeof config.onUnhandledError;

  beforeEach(() => {
    saved = config.onUnhandledError;
  });

  afterEach(() => {
    config.onUnhandledError = saved;
  });

  test("a subscriber that throws: the others get the value and the log gets one line", async () => {
    const lines: string[] = [];
    installRxErrorLog((line) => lines.push(line));
    const bus = new MessageBus<{ alpha: number }>();
    const seen: number[] = [];
    bus.subscribe("alpha", () => {
      throw new Error("bad listener");
    });
    bus.subscribe("alpha", (value) => seen.push(value));

    bus.publish("alpha", 1);
    await afterRxTimers();

    expect(seen).toEqual([1]);
    expect(lines).toEqual(["rx subscriber failed: bad listener"]);
  });

  test("a thrown value that is not an Error is logged as text", async () => {
    const lines: string[] = [];
    installRxErrorLog((line) => lines.push(line));
    const bus = new MessageBus<{ alpha: number }>();
    bus.subscribe("alpha", () => {
      // eslint-disable-next-line @typescript-eslint/only-throw-error -- the hook must handle any thrown value
      throw "plain text";
    });

    bus.publish("alpha", 1);
    await afterRxTimers();

    expect(lines).toEqual(["rx subscriber failed: plain text"]);
  });
});
