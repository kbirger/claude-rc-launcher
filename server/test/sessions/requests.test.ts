import { describe, expect, test } from "bun:test";
import { parseRestart, parseRuleEdit } from "../../src/sessions/requests";
import type { LayerScope } from "../../src/sessions/SettingsFile";
import { HttpError } from "../../src/shared/HttpError";

const SCOPES: readonly LayerScope[] = ["user", "project"];
const good = { scope: "user", list: "allow", rule: "Read", expectedHash: null };

/** The status and message of the refusal, or the word "ok". */
function refusal(body: unknown, options?: Parameters<typeof parseRuleEdit>[2]): [number | string, string] {
  try {
    parseRuleEdit(body, SCOPES, options);
    return ["ok", ""];
  } catch (error) {
    if (error instanceof HttpError) return [error.status, error.message];
    throw error;
  }
}

describe("parseRuleEdit", () => {
  test("a good body gives the edit, with nudge false when it is missing", () => {
    expect(parseRuleEdit(good, SCOPES)).toEqual({
      scope: "user",
      list: "allow",
      rule: "Read",
      expectedHash: null,
      nudge: false,
    });
    expect(parseRuleEdit({ ...good, scope: "project", list: "deny", expectedHash: "abc" }, SCOPES)).toMatchObject({
      scope: "project",
      list: "deny",
      expectedHash: "abc",
    });
  });

  test("a body that is not an object is 400", () => {
    for (const body of [null, undefined, [1], "text", 5]) {
      expect(refusal(body)).toEqual([400, "body must be an object"]);
    }
  });

  test("a scope outside the accepted set is 400 and names the set", () => {
    const message = "scope must be one of user, project";
    expect(refusal({ ...good, scope: "managed" })).toEqual([400, message]);
    expect(refusal({ ...good, scope: 5 })).toEqual([400, message]);
    expect(refusal({ ...good, scope: undefined })).toEqual([400, message]);
    expect(refusal({ ...good, scope: "toString" })).toEqual([400, message]);
  });

  test("a list that is not a string, a rule that is not a string and a bad hash are 400", () => {
    expect(refusal({ ...good, list: 1 })).toEqual([400, "list must be allow, ask or deny"]);
    expect(refusal({ ...good, rule: 1 })).toEqual([400, "rule must be a string"]);
    expect(refusal({ ...good, expectedHash: 1 })).toEqual([400, "expectedHash must be a string or null"]);
    const noHash = { scope: "user", list: "allow", rule: "Read" };
    expect(refusal(noHash)).toEqual([400, "expectedHash must be a string or null"]);
  });

  test("nudge must be true or false", () => {
    expect(refusal({ ...good, nudge: "yes" }, { allowNudge: true })).toEqual([400, "nudge must be true or false"]);
    expect(refusal({ ...good, nudge: null }, { allowNudge: true })).toEqual([400, "nudge must be true or false"]);
    expect(refusal({ ...good, nudge: false })[0]).toBe("ok");
  });

  test("nudge needs a session, the allow list and no remove", () => {
    expect(refusal({ ...good, nudge: true })).toEqual([400, "nudge needs a session"]);
    expect(refusal({ ...good, nudge: true }, { allowNudge: true, remove: true })).toEqual([
      400,
      "nudge is not for a remove",
    ]);
    expect(refusal({ ...good, nudge: true, list: "deny" }, { allowNudge: true })).toEqual([
      400,
      "nudge needs the allow list",
    ]);
    expect(parseRuleEdit({ ...good, nudge: true }, SCOPES, { allowNudge: true }).nudge).toBe(true);
  });

  test("a bad rule or list is 400 with the message of the rule check", () => {
    expect(refusal({ ...good, list: "nope" })).toEqual([400, "the list must be allow, ask or deny"]);
    expect(refusal({ ...good, rule: "" })).toEqual([400, "the rule is empty"]);
    expect(refusal({ ...good, rule: "A".repeat(2001) })).toEqual([400, "the rule is longer than 2000 characters"]);
    expect(refusal({ ...good, rule: "Ba\u0000sh" })).toEqual([400, "the rule has a control character"]);
    expect(refusal({ ...good, rule: "Bash(ls" })).toEqual([400, "the rule is malformed: use Tool or Tool(specifier)"]);
    expect(refusal({ ...good, rule: "A".repeat(2000) })[0]).toBe("ok");
  });

  test("the checks run in order: body, scope, list, rule, hash, nudge, then the rule text", () => {
    expect(refusal({ scope: "x", list: 1, rule: 1, expectedHash: 1, nudge: 1 })[1]).toBe(
      "scope must be one of user, project",
    );
    expect(refusal({ scope: "user", list: 1, rule: 1, expectedHash: 1, nudge: 1 })[1]).toBe(
      "list must be allow, ask or deny",
    );
    expect(refusal({ scope: "user", list: "allow", rule: 1, expectedHash: 1, nudge: 1 })[1]).toBe(
      "rule must be a string",
    );
    expect(refusal({ scope: "user", list: "allow", rule: "Read", expectedHash: 1, nudge: 1 })[1]).toBe(
      "expectedHash must be a string or null",
    );
    expect(refusal({ ...good, nudge: 1, rule: "(" })[1]).toBe("nudge must be true or false");
    expect(refusal({ ...good, nudge: true, list: "nope", rule: "(" })[1]).toBe("nudge needs a session");
    expect(refusal({ ...good, list: "nope", rule: "(" })[1]).toBe("the list must be allow, ask or deny");
  });
});

describe("parseRestart", () => {
  const restartOf = (text: string): boolean | [number, string] => {
    try {
      return parseRestart(text);
    } catch (error) {
      if (error instanceof HttpError) return [error.status, error.message];
      throw error;
    }
  };

  const REFUSED: [number, string] = [400, "restart must be true or false"];

  test("an empty body, or one with white space only, means no restart", () => {
    expect(restartOf("")).toBe(false);
    expect(restartOf(" \n\t ")).toBe(false);
  });

  test("an object gives its restart flag, and a missing flag means no restart", () => {
    expect(restartOf('{"restart":true}')).toBe(true);
    expect(restartOf(' {"restart": false} ')).toBe(false);
    expect(restartOf("{}")).toBe(false);
    expect(restartOf('{"other":1}')).toBe(false);
  });

  test("a restart that is not a boolean is 400", () => {
    for (const text of ['{"restart":"true"}', '{"restart":1}', '{"restart":null}', '{"restart":[true]}']) {
      expect(restartOf(text)).toEqual(REFUSED);
    }
  });

  test("a body that is not a JSON object is 400", () => {
    for (const text of ["not json", "[true]", "null", "true", '"text"', "7", '{"restart":true']) {
      expect(restartOf(text)).toEqual(REFUSED);
    }
  });
});
