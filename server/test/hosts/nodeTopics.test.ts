import { describe, expect, test } from "bun:test";
import { NODE_LOCAL_TOPICS, isWireMessage } from "../../src/hosts/nodeTopics";

describe("nodeTopics", () => {
  test("isWireMessage is false for each name of NODE_LOCAL_TOPICS", () => {
    for (const name of NODE_LOCAL_TOPICS) expect(isWireMessage({ name, value: {} })).toBe(false);
    expect(isWireMessage({ name: "step", value: { step: "downloading" } })).toBe(true);
  });
});
