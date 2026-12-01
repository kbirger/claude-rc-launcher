import { Hono } from "hono";
import { expect, test } from "bun:test";
import { closeStreams, sseResponse, stopServer, trackStreams } from "../../src/shared/sse";
import { defined } from "../support";

test("stopServer ends an open stream with a proper end of body", async () => {
  const app = new Hono();
  trackStreams(app);
  app.get("/s", (context) =>
    sseResponse(context, async (stream) => {
      await stream.writeSSE({ event: "hello", data: "1" });
      await new Promise(() => {}); // open until the server ends it
    }),
  );
  const server = Bun.serve({ port: 0, fetch: app.fetch });
  const res = await fetch(`http://127.0.0.1:${server.port}/s`);
  const reader = defined(res.body).getReader();
  const first = new TextDecoder().decode((await reader.read()).value);
  expect(first).toContain("event: hello");
  stopServer(server, app);
  // A cut stream makes `read` throw; a clean end gives `done`.
  let done = false;
  while (!done) done = (await reader.read()).done;
  expect(done).toBe(true);
  await server.stop(true);
});

test("stopServer on one app leaves the streams of another app open", async () => {
  const mk = () => {
    const app = new Hono();
    trackStreams(app);
    app.get("/s", (context) =>
      sseResponse(context, async (stream) => {
        await stream.writeSSE({ data: "1" });
        await new Promise(() => {});
      }),
    );
    return { app, server: Bun.serve({ port: 0, fetch: app.fetch }) };
  };

  const harness = mk();
  const fixture = mk();
  const rb = defined((await fetch(`http://127.0.0.1:${fixture.server.port}/s`)).body).getReader();
  await rb.read();
  closeStreams(harness.app);
  const result = await Promise.race([rb.read().then(() => "ended"), Bun.sleep(200).then(() => "open")]);
  expect(result).toBe("open");
  await harness.server.stop(true);
  await fixture.server.stop(true);
});
