import { describe, expect, test } from "bun:test";
import { mappingExpression } from "../../src/authentik/roles";

/** Runs the scope mapping in Python as authentik does: as the body of a function, with a stub user and groups. */
const HARNESS = String.raw`
import json, sys
data = json.load(sys.stdin)

class Holder:
    def __init__(self, attributes):
        self.attributes = attributes

class Groups:
    def __init__(self, groups):
        self.groups = groups
    def all(self):
        return self.groups

class User(Holder):
    pass

user = User(data["user"])
user.ak_groups = Groups([Holder(attributes) for attributes in data["groups"]])

class Request:
    pass

request = Request()
request.user = user
body = "def expression(request):\n" + "".join("    " + line + "\n" for line in data["source"].splitlines())
scope = {}
exec(body, scope)
print(json.dumps(scope["expression"](request)))`;

const python = Bun.which("python3");

function runMapping(user: Record<string, unknown>, groups: Record<string, unknown>[]): Record<string, unknown> {
  const source = mappingExpression("clauderc_role", "clauderc_run_as");
  const proc = Bun.spawnSync([python ?? "python3", "-I", "-c", HARNESS], {
    stdin: Buffer.from(JSON.stringify({ source, user, groups })),
  });
  return JSON.parse(proc.stdout.toString()) as Record<string, unknown>;
}

describe.skipIf(!python)(python ? "scope mapping" : "scope mapping (skipped: python3 is not on the PATH)", () => {
  test("the roles come from the groups", () => {
    expect(runMapping({}, [{ clauderc_role: "admin" }, {}])).toEqual({ clauderc_role: ["admin"], clauderc_run_as: [] });
  });

  test("the run-as accounts of the user and of the groups are merged, sorted and without repeats", () => {
    const answer = runMapping({ clauderc_run_as: "kirill" }, [
      { clauderc_run_as: ["alice", "kirill"] },
      { clauderc_run_as: "root" },
    ]);

    expect(answer.clauderc_run_as).toEqual(["alice", "kirill", "root"]);
  });

  test("a value that is not a text is dropped", () => {
    expect(runMapping({ clauderc_run_as: [1, "", "bob"] }, []).clauderc_run_as).toEqual(["bob"]);
  });
});
