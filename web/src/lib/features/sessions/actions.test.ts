import { expect, test } from "vitest";
import { ApiError } from "../../shared/http";
import { actionError, restartAsk, stopSuccess } from "./actions";

test.each([
  ["start", "This node cannot start background sessions yet. Update the node first."],
  ["stop", "This node cannot stop sessions yet. Update the node first."],
] as const)("actionError gives the update text for a catch-all 404: %s", (kind, text) => {
  expect(actionError(new ApiError(404, "not found", { error: "not found" }), kind)).toBe(text);
  expect(actionError(new ApiError(404, "Not Found"), kind)).toBe(text);
});

test("actionError keeps other texts", () => {
  expect(actionError(new ApiError(404, "session not found", { error: "session not found" }), "stop")).toBe(
    "session not found",
  );
  expect(actionError(new ApiError(500, "boom", { error: "boom" }), "start")).toBe("boom");
  expect(actionError(new Error("plain"), "stop")).toBe("plain");
  expect(actionError("odd", "stop")).toBe("The request failed.");
});

test("stopSuccess has the two texts", () => {
  expect(stopSuccess("background")).toBe("The session is stopped.");
  expect(stopSuccess("server")).toBe("The session is stopped. It starts again when someone opens it.");
});

test("restartAsk has the dialog copy and the busy addition", () => {
  const idle = restartAsk(false);
  expect(idle.title).toBe("Restart this session in the background?");
  expect(idle.label).toBe("Stop and restart");
  expect(idle.body).toContain("The conversation itself is kept.");
  expect(idle.body).not.toContain("busy");
  expect(restartAsk(true).body).toBe(idle.body + " The session is busy now.");
});
