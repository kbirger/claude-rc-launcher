import { describe, expect, test } from "bun:test";
import { MessageBus } from "../../src/shared/MessageBus";

interface Topics {
  alpha: number;
  beta: string;
}

describe("MessageBus", () => {
  test("delivers a value to every subscriber of its topic, in subscription order", () => {
    const bus = new MessageBus<Topics>();
    const seen: string[] = [];
    bus.subscribe("alpha", (value) => seen.push(`first:${value}`));
    bus.subscribe("alpha", (value) => seen.push(`second:${value}`));

    bus.publish("alpha", 1);

    expect(seen).toEqual(["first:1", "second:1"]);
  });

  test("does not deliver to the subscribers of another topic", () => {
    const bus = new MessageBus<Topics>();
    const betaSeen: string[] = [];
    bus.subscribe("beta", (value) => betaSeen.push(value));

    bus.publish("alpha", 1);

    expect(betaSeen).toEqual([]);
  });

  test("all() gets every message with its name, in publish order", () => {
    const bus = new MessageBus<Topics>();
    const messages: unknown[] = [];
    bus.all().subscribe((message) => messages.push(message));

    bus.publish("alpha", 1);
    bus.publish("beta", "two");

    expect(messages).toEqual([
      { name: "alpha", value: 1 },
      { name: "beta", value: "two" },
    ]);
  });

  test("on() and all() subscribers share one subscription order", () => {
    const bus = new MessageBus<Topics>();
    const order: string[] = [];
    bus.all().subscribe((message) => order.push(`all:${message.name}`));
    bus.on("alpha").subscribe(() => order.push("topic:alpha"));

    bus.publish("alpha", 1);

    expect(order).toEqual(["all:alpha", "topic:alpha"]);
  });

  test("a subscriber that publishes during a delivery: the nested message comes first", () => {
    const bus = new MessageBus<Topics>();
    const order: string[] = [];
    bus.subscribe("alpha", () => {
      order.push("A:alpha");
      bus.publish("beta", "nested");
    });
    bus.subscribe("beta", (value) => order.push(`beta:${value}`));
    bus.subscribe("alpha", () => order.push("B:alpha"));

    bus.publish("alpha", 1);

    expect(order).toEqual(["A:alpha", "beta:nested", "B:alpha"]);
  });

  test("a nested publish: an all() subscriber after A sees beta before alpha, as today", () => {
    const bus = new MessageBus<Topics>();
    const names: string[] = [];
    bus.subscribe("alpha", () => {
      bus.publish("beta", "nested");
    });
    bus.all().subscribe((message) => names.push(message.name));

    bus.publish("alpha", 1);

    expect(names).toEqual(["beta", "alpha"]);
  });

  test("the function that subscribe returns stops the delivery", () => {
    const bus = new MessageBus<Topics>();
    const seen: number[] = [];
    const unsubscribe = bus.subscribe("alpha", (value) => seen.push(value));

    bus.publish("alpha", 1);
    unsubscribe();
    bus.publish("alpha", 2);

    expect(seen).toEqual([1]);
  });

  test("close() completes the topics and ignores a later publish", () => {
    const bus = new MessageBus<Topics>();
    const seen: number[] = [];
    let completed = false;
    bus.on("alpha").subscribe({
      next: (value) => seen.push(value),
      complete: () => {
        completed = true;
      },
    });

    bus.close();
    bus.publish("alpha", 1);

    expect(completed).toBe(true);
    expect(seen).toEqual([]);
  });

  test("the topic names and values are typed", () => {
    const bus = new MessageBus<Topics>();
    // @ts-expect-error an unknown topic
    bus.publish("gamma", 1);
    // @ts-expect-error a value of the wrong type
    bus.publish("alpha", "one");
    expect(true).toBe(true);
  });
});
