import { describe, expect, test } from "bun:test";
import { RunAsPolicy, runAsPolicyFor, withDefaultCeiling } from "../../src/instances";
import type { RunAsActor, RunAsCeiling } from "../../src/instances";
import { HttpError } from "../../src/shared/HttpError";

const policy = (ceiling: RunAsCeiling, actor?: RunAsActor) =>
  new RunAsPolicy({ ceiling, serviceUser: "kirill" }, () => actor);

/** The status and message that `check` throws, or "ok". */
function checked(subject: RunAsPolicy, account: string): string {
  try {
    subject.check(account);
    return "ok";
  } catch (error) {
    if (!(error instanceof HttpError)) throw error;
    return `${error.status} ${error.message}`;
  }
}

describe("the node ceiling", () => {
  test("a list allows only its accounts, also for a caller with no person", () => {
    const subject = policy(["kirill", "alice"]);

    expect([subject.allows("kirill"), subject.allows("alice"), subject.allows("root")]).toEqual([true, true, false]);
    expect(checked(subject, "root")).toBe("403 run-as not allowed on this node");
  });

  test("any allows every account", () => {
    expect(policy("any").allows("root")).toBe(true);
  });

  test("the ceiling also holds for the service user", () => {
    expect(checked(policy(["alice"]), "kirill")).toBe("403 run-as not allowed on this node");
  });

  test("with no ceiling at all, the policy allows only the service user", () => {
    const subject = runAsPolicyFor({ serviceUser: "kirill" }, () => undefined);

    expect([subject.allows("kirill"), subject.allows("root")]).toEqual([true, false]);
  });
});

describe("withDefaultCeiling", () => {
  interface NodeSettings {
    serviceUser: string;
    allowedRunAs?: RunAsCeiling;
  }
  const unset: NodeSettings = { serviceUser: "kirill" };

  test("a node without allowed_run_as gets the fallback of its entry point", () => {
    expect(withDefaultCeiling(unset, "any").allowedRunAs).toBe("any");
    expect(withDefaultCeiling(unset, ["kirill"]).allowedRunAs).toEqual(["kirill"]);
  });

  test("a list in the file always wins", () => {
    const fromFile: NodeSettings = { serviceUser: "root", allowedRunAs: ["kirill"] };
    expect(withDefaultCeiling(fromFile, "any").allowedRunAs).toEqual(["kirill"]);
  });
});

describe("the list of the person", () => {
  test("the node allows only accounts on both lists", () => {
    const subject = policy("any", { runAs: ["alice"] });

    expect([subject.allows("alice"), subject.allows("root")]).toEqual([true, false]);
    expect(checked(subject, "root")).toBe("403 run-as not allowed for this person");
  });

  test("the ceiling wins over the person's list", () => {
    expect(checked(policy(["kirill"], { runAs: ["root"] }), "root")).toBe("403 run-as not allowed on this node");
  });

  test("the service user is on every person's list", () => {
    expect(policy("any", { runAs: [] }).allows("kirill")).toBe(true);
  });

  test("no list from the hub means no limit beyond the ceiling", () => {
    expect(policy("any", {}).allows("root")).toBe(true);
  });
});
