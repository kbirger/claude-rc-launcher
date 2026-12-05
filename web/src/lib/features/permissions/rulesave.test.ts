import { expect, test, vi } from "vitest";
import { ApiError } from "../../shared/http";
import type { NudgeResult, RuleEdit } from "./api";
import { saveErrorText, saveRule } from "./rulesave";

const edit: RuleEdit = { scope: "user", list: "allow", rule: "Bash(ls *)", expectedHash: null };

function calls(nudge?: NudgeResult) {
  const add = vi.fn(async (_ruleEdit: RuleEdit) => (nudge ? { nudge } : {}));
  const remove = vi.fn(async () => undefined);
  return { add, remove };
}

test("a remove calls remove and lets the sheet close", async () => {
  const fake = calls();
  expect(await saveRule("remove", edit, false, fake)).toBeNull();
  expect(fake.remove).toHaveBeenCalledWith(edit);
  expect(fake.add).not.toHaveBeenCalled();
});

test("an add that did not ask for a nudge sends the edit as it is and lets the sheet close", async () => {
  const fake = calls();
  expect(await saveRule("add", edit, false, fake)).toBeNull();
  expect(fake.add).toHaveBeenCalledWith(edit);
});

test("an add that asked for a nudge sends the flag and gives the result", async () => {
  const fake = calls({ sent: true });
  expect(await saveRule("add", edit, true, fake)).toEqual({ sent: true });
  expect(fake.add).toHaveBeenCalledWith({ ...edit, nudge: true });
});

test("an older node that answers without a nudge gives unsupported when one was asked", async () => {
  expect(await saveRule("add", edit, true, calls())).toEqual({ sent: false, reason: "unsupported" });
});

test("a nudge result that the node gave without being asked is shown", async () => {
  const fake = calls({ sent: false, reason: "not_live" });
  expect(await saveRule("add", edit, false, fake)).toEqual({ sent: false, reason: "not_live" });
});

test("a failed call passes its error on", async () => {
  const fake = calls();
  fake.add.mockRejectedValueOnce(new Error("boom"));
  await expect(saveRule("add", edit, false, fake)).rejects.toThrow("boom");
});

test("a 409 asks for a reload", () => {
  expect(saveErrorText(new ApiError(409, "changed"))).toBe("The file changed. Reload.");
});

test("any other error shows its message, and a thing that is not an error gets a fixed text", () => {
  expect(saveErrorText(new ApiError(500, "server broke"))).toBe("server broke");
  expect(saveErrorText(new Error("offline"))).toBe("offline");
  expect(saveErrorText("odd")).toBe("The change failed.");
});
