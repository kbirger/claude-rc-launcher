import { expect, test } from "bun:test";
import type { Instance, Instances } from "../../src/instances/types";
import { BackgroundSessions } from "../../src/sessions/BackgroundSessions";

const row = (id: string): Instance => ({ id, path: `/p/${id}`, name: id, state: "active", startedAt: null });

test("only an instance with a readable home is looked up", async () => {
  const asked: unknown[] = [];
  const instances = {
    claudeHome: (id: string) =>
      id === "a" ? Promise.resolve({ path: "/p/a", home: "/h" }) : Promise.reject(new Error("gone")),
  } as unknown as Instances;
  const found = new Map([["a", [{ pid: 1 }]]]);
  const sessions = new BackgroundSessions(instances, (targets) => (asked.push(targets), Promise.resolve(found)));
  expect(await sessions.find([row("a"), row("b")])).toBe(found);
  expect(asked).toEqual([[{ id: "a", path: "/p/a", home: "/h" }]]);
});
