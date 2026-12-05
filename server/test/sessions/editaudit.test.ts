import { describe, expect, test } from "bun:test";
import { auditLine } from "../../src/sessions/editaudit";

const base = {
  caller: "alice",
  instance: "0123456789ab",
  body: { scope: "user", list: "allow", rule: "Bash(ls *)" },
  action: "add" as const,
  status: 200,
  nudge: "off",
};

describe("auditLine", () => {
  test("a good edit gives one line with every field", () => {
    expect(auditLine(base)).toBe(
      'audit caller=alice instance=0123456789ab scope=user action=add list=allow rule="Bash(ls *)" status=200 nudge=off',
    );
  });

  test("a caller with other than plain name characters is JSON-quoted", () => {
    expect(auditLine({ ...base, caller: "a@b.c:d-e_f" })).toContain("caller=a@b.c:d-e_f ");
    expect(auditLine({ ...base, caller: "a b\nc" })).toContain('caller="a b\\nc" ');
    expect(auditLine({ ...base, caller: "" })).toContain('caller="" ');
  });

  test("an instance that is not 12 hex characters is a question mark", () => {
    for (const instance of ["", "0123456789AB", "0123456789a", "0123456789abc", "xx"]) {
      expect(auditLine({ ...base, instance })).toContain("instance=? ");
    }
  });

  test("a scope or list outside the known set, or a rule that is not a string, is a question mark", () => {
    const line = auditLine({ ...base, body: { scope: "root", list: "everything", rule: 5 } });
    expect(line).toContain("scope=? ");
    expect(line).toContain("list=? ");
    expect(line).toContain('rule="?" ');
  });

  test("every scope that the node reads is printed as it is", () => {
    for (const scope of ["user", "project", "local", "legacy-local", "managed"]) {
      expect(auditLine({ ...base, body: { ...base.body, scope } })).toContain(`scope=${scope} `);
    }
  });

  test("a body that is not an object gives question marks and keeps the rest", () => {
    for (const body of [null, undefined, "text", [1]]) {
      expect(auditLine({ ...base, body, action: "remove", status: 400, nudge: "sent" })).toBe(
        'audit caller=alice instance=0123456789ab scope=? action=remove list=? rule="?" status=400 nudge=sent',
      );
    }
  });

  test("a rule with a line break stays on one line", () => {
    const line = auditLine({ ...base, body: { ...base.body, rule: "Bash(a\nb)" } });
    expect(line).not.toContain("\n");
    expect(line).toContain('rule="Bash(a\\nb)"');
  });
});
