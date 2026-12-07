import { Hono } from "hono";
import { Observable, Subject } from "rxjs";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type { Mock } from "bun:test";
import { trackStreams } from "../../src/shared/sse";
import { SseEdge } from "../../src/shared/SseEdge";
import type { SseEdgeOptions, SseMessage } from "../../src/shared/SseEdge";
import { TimersScheduler } from "../../src/shared/TimersScheduler";
import { fakeTimers } from "../faketimers";
import { defined } from "../support";

const spies: Mock<(...parts: unknown[]) => void>[] = [];

afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
});

/** The lines that console.log and console.error write while the test runs. */
const captureLog = () => {
  const lines: string[] = [];
  const keep = (...parts: unknown[]) => void lines.push(parts.join(" "));
  spies.push(spyOn(console, "log").mockImplementation(keep), spyOn(console, "error").mockImplementation(keep));
  return lines;
};

const tick = async (count = 5) => {
  for (let step = 0; step < count; step++) await new Promise<void>((resolve) => setImmediate(resolve));
};

const readUntil = async (reader: ReadableStreamDefaultReader<Uint8Array>, pattern: RegExp) => {
  const decoder = new TextDecoder();
  let text = "";

  while (!pattern.test(text)) {
    const { value, done } = await reader.read();
    if (done) break;
    text += decoder.decode(value);
  }

  return text;
};

/** A source that counts its subscriptions and its teardowns. Each value or error of `subject` reaches every subscriber. */
function countedSource() {
  const subject = new Subject<SseMessage>();
  const counts = { subscribed: 0, tornDown: 0 };

  const source = new Observable<SseMessage>((subscriber) => {
    counts.subscribed++;
    const subscription = subject.subscribe(subscriber);

    return () => {
      counts.tornDown++;
      subscription.unsubscribe();
    };
  });

  return { source, counts, subject };
}

function setup(options: Partial<SseEdgeOptions> = {}) {
  const timers = fakeTimers();
  const edge = new SseEdge({ keepaliveMs: 1_000, scheduler: new TimersScheduler(timers), ...options });
  const { source, counts, subject } = countedSource();
  const app = new Hono();
  trackStreams(app);
  app.get("/a", (context) => edge.respond(context, source));
  app.get("/b", (context) => edge.respond(context, source));
  const open = async (path = "/a") => defined((await app.request(path)).body).getReader();
  return { app, edge, timers, counts, subject, open };
}

describe("SseEdge", () => {
  test("writes each message as one event, in order", async () => {
    const harness = setup();
    const reader = await harness.open();
    harness.subject.next({ event: "one", data: { value: 1 } });
    harness.subject.next({ event: "two", data: "text" });
    expect(await readUntil(reader, /event: two\n.*\n\n/)).toBe(
      'event: one\ndata: {"value":1}\n\nevent: two\ndata: "text"\n\n',
    );
    await reader.cancel();
  });

  test("sends a keepalive comment every keepaliveMs", async () => {
    const harness = setup();
    const reader = await harness.open();
    await tick();
    await harness.timers.advance(1_000);
    expect(await readUntil(reader, /\n\n/)).toBe(": keepalive\n\n");
    await harness.timers.advance(1_000);
    expect(await readUntil(reader, /\n\n/)).toBe(": keepalive\n\n");
    await reader.cancel();
  });

  test("an abort closes once, unsubscribes and leaves no timer", async () => {
    const lines = captureLog();
    const harness = setup({ name: "test" });
    const reader = await harness.open();
    harness.subject.next({ event: "one", data: 1 });
    await readUntil(reader, /\n\n/);
    expect(harness.edge.open()).toBe(1);
    await reader.cancel();
    await tick();
    expect(harness.counts).toEqual({ subscribed: 1, tornDown: 1 });
    expect(harness.timers.pending()).toBe(0);
    expect(harness.edge.open()).toBe(0);
    expect(lines.filter((line) => line.includes("closed"))).toHaveLength(1);
  });

  test("an abort before the first write still closes once", async () => {
    const lines = captureLog();
    const harness = setup({ name: "test" });
    const reader = await harness.open();
    await reader.cancel();
    await tick();
    expect(harness.counts).toEqual({ subscribed: 1, tornDown: 1 });
    expect(harness.timers.pending()).toBe(0);
    expect(harness.edge.open()).toBe(0);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe("[test] stream opened (1 open)");
    expect(lines[1]).toMatch(/^\[test\] stream closed after \d+s \(0 open\)$/);
  });

  test("a source error logs one line and ends the stream, and the open count drops", async () => {
    const lines = captureLog();
    const harness = setup({ name: "test" });
    const reader = await harness.open();
    await tick();
    expect(harness.edge.open()).toBe(1);
    harness.subject.error(new Error("boom"));
    const { done } = await reader.read();
    expect(done).toBe(true);
    expect(lines.filter((line) => line.includes("failed"))).toEqual(["[test] stream failed: boom"]);
    expect(lines.filter((line) => line.includes("closed"))).toHaveLength(1);
    expect(harness.edge.open()).toBe(0);
    expect(harness.timers.pending()).toBe(0);
  });

  test("the stream over maxOpen is 429", async () => {
    const harness = setup({ maxOpen: 1 });
    const first = await harness.open();
    expect(harness.edge.open()).toBe(1);
    const second = await harness.app.request("/a");
    expect(second.status).toBe(429);
    expect(await second.json()).toEqual({ error: "too many event connections" });
    expect(harness.edge.open()).toBe(1);
    await first.cancel();
  });

  test("the open count covers every route of one edge", async () => {
    const lines = captureLog();
    const harness = setup({ name: "test" });
    const first = await harness.open("/a");
    const second = await harness.open("/b");
    expect(harness.edge.open()).toBe(2);
    expect(lines).toEqual(["[test] stream opened (1 open)", "[test] stream opened (2 open)"]);
    await first.cancel();
    await second.cancel();
    await tick();
    expect(harness.edge.open()).toBe(0);
  });

  test("without a name the edge writes only the failure line, as sse", async () => {
    const lines = captureLog();
    const harness = setup();
    const reader = await harness.open();
    harness.subject.error(new Error("boom"));
    await reader.read();
    expect(lines).toEqual(["[sse] stream failed: boom"]);
  });
});
