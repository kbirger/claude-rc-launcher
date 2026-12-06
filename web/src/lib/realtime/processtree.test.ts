import { expect, test } from "vitest";
import { connectProcessTree } from "./processtree";

class FakeES {
  static all: FakeES[] = [];
  readyState = 1;
  closed = false;
  listeners: Record<string, ((value: object) => void)[]> = {};
  constructor(public url: string) {
    FakeES.all.push(this);
  }
  addEventListener(item: string, value: (value: object) => void) {
    (this.listeners[item] ??= []).push(value);
  }
  close() {
    this.closed = true;
    this.readyState = 2;
  }
  emit(item: string, value: object = {}) {
    for (const helper of this.listeners[item] ?? []) helper(value);
  }
}

const open = (path: string) => new FakeES(path) as unknown as EventSource;

test("connectProcessTree opens the stream of the key, passes tree events on and closes", () => {
  const got: unknown[] = [];
  const stop = connectProcessTree({ host: "local", instance: "i 1", session: "s&1" }, (update) => got.push(update), {
    open,
    log: { info() {}, warn() {} },
  });
  const source = FakeES.all[0]!;
  expect(source.url).toBe("/api/process-trees/events?host=local&instance=i+1&session=s%261");
  source.emit("tree", { data: "not json" });
  source.emit("tree", { data: "{}" });
  source.emit("tree", { data: JSON.stringify({ status: "ended" }) });
  expect(got).toEqual([{ status: "ended" }]);
  stop();
  expect(source.closed).toBe(true);
});
