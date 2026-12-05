import { describe, expect, test } from "bun:test";
import type { LoginClock, LoginSpawner } from "../../src/instances/ghlogin";
import { GhLogins } from "../../src/instances/GhLogins";
import { rejection } from "../support";

const OUTPUT = "! First copy your one-time code: AB12-CD34\nOpen this URL: https://github.com/login/device\n";

const clock: LoginClock = { setTimeout: () => 0, clearTimeout: () => {} };

function logins(spawn: LoginSpawner) {
  return new GhLogins({
    run: () => Promise.resolve({ code: 0, stdout: "", stderr: "" }),
    identityFor: () => Promise.resolve({ home: "/home/alice", path: "/usr/bin" }),
    spawn,
    clock,
    missingTool: (cmd) => cmd,
  });
}

describe("GhLogins", () => {
  test("two starts for one account spawn one command", async () => {
    let spawns = 0;
    const manager = logins(() => {
      spawns++;
      return {
        onOutput: (callback) => {
          queueMicrotask(() => {
            callback(OUTPUT);
          });
        },
        exited: new Promise<number>(() => {}),
        kill: () => {},
      };
    });
    const [first, second] = await Promise.all([manager.start(), manager.start()]);
    expect(spawns).toBe(1);
    expect(first.code).toBe("AB12-CD34");
    expect(second).toEqual(first);
    expect(await manager.status(first.id)).toEqual({ state: "pending" });
  });

  test("the status of an unknown login is a 404", async () => {
    const manager = logins(() => {
      throw new Error("no spawn");
    });
    expect(await rejection(manager.status("nope"))).toMatchObject({ status: 404, message: "unknown login" });
  });

  test("a command that cannot start is a 500", async () => {
    const manager = logins(() => {
      throw new Error("not found");
    });
    expect(await rejection(manager.start())).toMatchObject({ status: 500, message: "gh is not installed" });
  });
});
