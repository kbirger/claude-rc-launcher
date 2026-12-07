import { Hono } from "hono";
import { Observable } from "rxjs";
import { describe, expect, test } from "bun:test";
import { processTreeRoute } from "../../../src/sessions/api/handlers/processtree";
import type { TreeKey, TreeUpdate } from "../../../src/sessions/ProcessTreeHub";
import { trackStreams } from "../../../src/shared/sse";
import { fakeTimers } from "../../faketimers";
import { defined } from "../../support";

const INSTANCE = "0123456789ab";
const SESSION = "11111111-2222-3333-4444-555555555555";

const url = (host: string, instance = INSTANCE, session = SESSION) =>
  `/s?host=${host}&instance=${instance}&session=${session}`;

const readUntil = async (reader: ReadableStreamDefaultReader<Uint8Array>, pattern: RegExp) => {
  const dec = new TextDecoder();
  let text = "";

  while (!pattern.test(text)) {
    const { value, done } = await reader.read();
    if (done) break;
    text += dec.decode(value);
  }

  return text;
};

function setup() {
  const watched: TreeKey[] = [];
  const counts = { released: 0 };

  let send: (update: TreeUpdate) => void = () => {};

  const timers = fakeTimers();
  const app = new Hono();
  trackStreams(app);
  app.get(
    "/s",
    processTreeRoute({
      trees: {
        watch: (key) =>
          new Observable<TreeUpdate>((subscriber) => {
            watched.push(key);

            send = (update) => {
              subscriber.next(update);
            };

            subscriber.next({ status: "loading" });

            return () => {
              counts.released++;
            };
          }),
      },
      hosts: { get: (id) => (id === "nas" ? {} : undefined) },
      keepaliveMs: 1_000,
      timers,
    }),
  );

  return {
    app,
    watched,
    counts,
    timers,
    send: (update: TreeUpdate) => {
      send(update);
    },
  };
}

describe("processTreeRoute", () => {
  test("a bad id is 400, an unknown host 404, and neither watches", async () => {
    const { app, watched } = setup();

    for (const path of ["/s", url("NAS"), url("nas", "abc"), url("nas", INSTANCE, "abc")])
      expect([path, (await app.request(path)).status]).toEqual([path, 400]);
    expect((await app.request(url("other"))).status).toBe(404);
    expect(watched).toEqual([]);
  });

  test("local is a known host", async () => {
    const { app, watched } = setup();
    const response = await app.request(url("local"));
    expect(response.status).toBe(200);
    await defined(response.body).cancel();
    expect(watched[0].host).toBe("local");
  });

  test("each update is a tree event, with a keepalive comment between", async () => {
    const harness = setup();
    const reader = defined((await harness.app.request(url("nas"))).body).getReader();
    expect(await readUntil(reader, /\n\n/)).toBe('event: tree\ndata: {"status":"loading"}\n\n');
    expect(harness.watched).toEqual([{ host: "nas", instance: INSTANCE, session: SESSION }]);
    harness.send({ status: "busy" });
    expect(await readUntil(reader, /\n\n/)).toBe('event: tree\ndata: {"status":"busy"}\n\n');
    await harness.timers.advance(1_000);
    expect(await readUntil(reader, /\n\n/)).toBe(": keepalive\n\n");
    await reader.cancel();
  });

  test("an abort releases once and leaves no timer", async () => {
    const harness = setup();
    const reader = defined((await harness.app.request(url("nas"))).body).getReader();
    await readUntil(reader, /\n\n/);
    await reader.cancel();
    await Bun.sleep(5);
    expect(harness.counts.released).toBe(1);
    expect(harness.timers.pending()).toBe(0);
  });
});
