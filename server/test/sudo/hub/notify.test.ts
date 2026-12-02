import { describe, expect, test } from "bun:test";
import { sudoCloseMessage, sudoRequestMessage } from "../../../src/sudo/hub/notify";
import type { PendingSudo } from "../../../src/sudo/hub/SudoPending";

const pending = (extra: Partial<PendingSudo> = {}): PendingSudo => ({
  id: "p1",
  nodeId: "n1",
  requestId: "r1",
  instanceId: "i1",
  createdAt: 1,
  expiresAt: 2,
  link: "https://auth.example.com/authorize?x=1",
  ...extra,
});

describe("sudoRequestMessage", () => {
  test("names the node, the instance and the reason", () => {
    expect(sudoRequestMessage(pending({ reason: "install" }), "nas", "work")).toEqual({
      title: "Sudo approval requested",
      body: "nas on work: install",
      url: "https://auth.example.com/authorize?x=1",
      tag: "sudo-p1",
      sudoRequestId: "p1",
    });
  });

  test("has no reason part without a reason", () => {
    expect(sudoRequestMessage(pending(), "nas", "work").body).toBe("nas on work");
  });

  test("cleans and cuts the reason to 120 characters", () => {
    const { body } = sudoRequestMessage(pending({ reason: `a\nb${"x".repeat(500)}` }), "nas", "work");
    expect(body).toBe(`nas on work: a b${"x".repeat(117)}`);
  });
});

describe("sudoCloseMessage", () => {
  test("closes the notification with the same tag and no body", () => {
    expect(sudoCloseMessage(pending())).toEqual({
      title: "Sudo request answered",
      body: "",
      url: "/",
      tag: "sudo-p1",
      sudoRequestId: "p1",
      close: true,
    });
  });
});
