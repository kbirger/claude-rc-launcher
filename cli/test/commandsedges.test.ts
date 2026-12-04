import { describe, expect, test } from "bun:test";
import type { Flags } from "../src/args";
import { runCommand } from "../src/commands";
import type { CommandName } from "../src/commands";
import { ExitError } from "../src/creds";
import { hubClient } from "../src/hub";

const HUB = "https://hub.example";
const BASE = "/cli/api/hosts/local";
const ID = "0123456789ab";

type Answer = Response | (() => Response);

/** Runs one command against a hub that answers from `routes`. A route that is missing answers 404. */
async function run(name: CommandName, args: string[], flags: Flags, routes: Partial<Record<string, Answer>> = {}) {
  const out: string[] = [];
  const seen: string[] = [];

  const answer = (input: URL | RequestInfo, init?: RequestInit): Promise<Response> => {
    const target = input instanceof URL ? input : new URL(input instanceof Request ? input.url : input);
    const key = `${init?.method ?? "GET"} ${target.pathname}${target.search}`;
    seen.push(key);
    const route = routes[key];
    if (route === undefined) return Promise.resolve(Response.json({ error: `no route ${key}` }, { status: 404 }));
    return Promise.resolve(typeof route === "function" ? route() : route);
  };

  const hub = hubClient({
    creds: {
      hub: HUB,
      issuer: "i",
      clientId: "c",
      tokenEndpoint: "t",
      idToken: "tok",
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    },
    save: () => {},
    renew: (credentials) => Promise.resolve(credentials),
    fetch: Object.assign(answer, { preconnect: () => {} }),
  });
  const failure = await runCommand(name, {
    args,
    flags,
    hub,
    out: (line) => out.push(line),
    sleep: () => Promise.resolve(),
    readLine: () => Promise.resolve("y"),
  }).then(
    () => undefined,
    (error: unknown) => (error instanceof Error ? error : new Error(String(error))),
  );
  return { out, seen, failure };
}

const instance = (settings = { createSession: true, spawnMode: "same-dir" }) => ({
  id: ID,
  path: "/p",
  name: "n",
  state: "active",
  startedAt: null,
  settings,
});

const failed = (status: number, body: unknown = {}) => Response.json(body, { status });

describe("runCommand: errors that pass through", () => {
  test("a hub error other than 404 on the --user check is not turned into the update text", async () => {
    const result = await run("mkdir", ["/a", "b"], { user: "u" }, { [`GET ${BASE}/users`]: failed(500) });
    expect(result.failure?.message).toBe("HTTP 500");
    expect(result.seen).toEqual([`GET ${BASE}/users`]);
  });

  test("a hub error other than 404 on the settings check is not turned into the update text", async () => {
    const result = await run(
      "start",
      ["/a"],
      { spawn: "worktree" },
      { [`GET ${BASE}/instance-settings`]: failed(500) },
    );
    expect(result.failure?.message).toBe("HTTP 500");
    expect(result.seen).toEqual([`GET ${BASE}/instance-settings`]);
  });

  test("repos with a 409 that is not the login case keeps the hub text", async () => {
    const result = await run("repos", [], {}, { [`GET ${BASE}/github/repos`]: failed(409, { error: "busy" }) });
    expect(result.failure?.message).toBe("busy");
  });

  test("repos with another error keeps it, and the login 409 names gh-login", async () => {
    const other = await run("repos", [], {}, { [`GET ${BASE}/github/repos`]: failed(500) });
    expect(other.failure?.message).toBe("HTTP 500");
    const login = await run(
      "repos",
      [],
      {},
      { [`GET ${BASE}/github/repos`]: failed(409, { code: "github-login-required" }) },
    );
    expect(login.failure?.message).toBe('GitHub login required. Run "claude-rc gh-login"');
  });

  test("gh-login with an error other than 404 keeps it", async () => {
    const result = await run("gh-login", [], {}, { [`POST ${BASE}/github/login`]: failed(500) });
    expect(result.failure?.message).toBe("HTTP 500");
  });

  test("clone with an error other than 404 on the first call keeps it", async () => {
    const result = await run("clone", ["r", "/p"], {}, { [`POST ${BASE}/clone`]: failed(500) });
    expect(result.failure?.message).toBe("HTTP 500");
  });
});

describe("runCommand: usage and flags", () => {
  test("a command with too few words prints its usage", async () => {
    const cases: [CommandName, string[], string][] = [
      ["stop", [], "usage: claude-rc stop <id>"],
      ["logs", [], "usage: claude-rc logs <id> [--lines <n>]"],
      ["mkdir", ["a"], "usage: claude-rc mkdir <parent> <name> [--user <u>]"],
    ];

    for (const [name, args, usage] of cases) {
      const result = await run(name, args, {});
      expect(result.failure?.message).toBe(usage);
      expect(result.seen).toEqual([]);
    }
  });

  test("start, settings and clone print their usage with the settings flags", async () => {
    const start = await run("start", [], {});
    expect(start.failure?.message).toBe(
      "usage: claude-rc start <path> [--name <n>] [--user <u>] [--force] [--create-session|--no-create-session] [--spawn <same-dir|worktree>]",
    );
    const settings = await run("settings", [], {});
    expect(settings.failure?.message).toBe(
      "usage: claude-rc settings <id> [--create-session|--no-create-session] [--spawn <same-dir|worktree>] [--yes]",
    );
    const clone = await run("clone", ["r"], {});
    expect(clone.failure?.message).toBe(
      "usage: claude-rc clone <repo> <parent> [--user <u>] [--name <n>] [--force] [--create-session|--no-create-session] [--spawn <same-dir|worktree>]",
    );
  });

  test("both session flags are refused before any call", async () => {
    const result = await run("start", ["/a"], { "create-session": true, "no-create-session": true });
    expect(result.failure?.message).toBe("use either --create-session or --no-create-session, not both");
    expect(result.seen).toEqual([]);
  });

  test("a spawn value that is not known is refused with the cleaned text", async () => {
    const result = await run("start", ["/a"], { spawn: "bad\u001b[31m" });
    expect(result.failure?.message).toBe('--spawn must be same-dir or worktree, not "bad?[31m"');
  });

  test("an empty --user is refused before any call", async () => {
    const result = await run("hosts", [], { user: "" });
    expect(result.failure?.message).toBe("--user must not be empty");
    expect(result.seen).toEqual([]);
  });

  test("logs refuses a --lines that is not an integer and accepts a negative one", async () => {
    const bad = await run("logs", [ID], { lines: "1.5" });
    expect(bad.failure?.message).toBe("--lines must be an integer");
    const negative = await run(
      "logs",
      [ID],
      { lines: "-5" },
      { [`GET ${BASE}/instances/${ID}/logs?lines=-5`]: Response.json({ log: "text" }) },
    );
    expect(negative.out).toEqual(["text"]);
  });

  test("stop prints the id, and --json prints nothing", async () => {
    const routes = { [`DELETE ${BASE}/instances/${ID}`]: new Response(null, { status: 204 }) };
    const plain = await run("stop", [ID], {}, routes);
    expect(plain.out).toEqual([`stopped ${ID}`]);
    const quiet = await run(
      "stop",
      [ID],
      { json: true },
      { [`DELETE ${BASE}/instances/${ID}`]: new Response(null, { status: 204 }) },
    );
    expect(quiet.out).toEqual([]);
  });
});

describe("runCommand: settings", () => {
  const listRoute = (settings?: { createSession: boolean; spawnMode: string }) => ({
    [`GET ${BASE}/instances`]: Response.json([settings ? instance(settings) : instance()]),
  });

  test("an id that is not in the list is an error", async () => {
    const result = await run("settings", ["other"], {}, listRoute());
    expect(result.failure?.message).toBe("no instance other");
  });

  test("a node without settings says to update it", async () => {
    const noSettings = { [`GET ${BASE}/instances`]: Response.json([{ ...instance(), settings: undefined }]) };
    const result = await run("settings", [ID], {}, noSettings);
    expect(result.failure?.message).toBe("this node does not support instance settings. Update the node.");
  });

  test("the question names a change of spawn, and a change of nothing says so", async () => {
    const routes = {
      ...listRoute(),
      [`PATCH ${BASE}/instances/${ID}`]: Response.json({ instance: instance() }),
    };
    const spawn = await run("settings", [ID], { spawn: "worktree" }, routes);
    expect(spawn.out.slice(0, 2)).toEqual([
      "spawn: same-dir to worktree",
      "If the instance runs, a change restarts the server. If it is paused, the change is only saved.",
    ]);
    const same = await run("settings", [ID], { spawn: "same-dir" }, { ...routes, ...listRoute() });
    expect(same.out[0]).toBe("nothing changes");
  });

  test("a change that changes both values lists both", async () => {
    const routes = {
      ...listRoute(),
      [`PATCH ${BASE}/instances/${ID}`]: Response.json({ instance: instance() }),
    };
    const result = await run("settings", [ID], { "no-create-session": true, spawn: "worktree" }, routes);
    expect(result.out[0]).toBe("create-session: on to off\nspawn: same-dir to worktree");
  });

  test("a hub error that is neither 409 nor a lost answer keeps its text", async () => {
    const routes = { ...listRoute(), [`PATCH ${BASE}/instances/${ID}`]: failed(500, { error: "boom" }) };
    const result = await run("settings", [ID], { "no-create-session": true, yes: true }, routes);
    expect(result.failure).toBeInstanceOf(ExitError);
    expect(result.failure?.message).toBe("boom");
  });
});

describe("runCommand: output", () => {
  test("whoami falls back to the subject without a username", async () => {
    const result = await run("whoami", [], {}, { "GET /cli/api/me": Response.json({ name: "Ann", sub: "s1" }) });
    expect(result.out).toEqual(["Ann (s1)"]);
  });

  test("hosts shows the error text after the status", async () => {
    const hosts = [
      { id: "local", name: "Local", status: "online" },
      { id: "b", name: "B", status: "offline", error: "down" },
    ];
    const result = await run("hosts", [], {}, { "GET /cli/api/hosts": Response.json(hosts) });
    expect(result.out[0]).toContain("offline: down");
  });

  test("repos says so when there is none, and lists private repos", async () => {
    const none = await run("repos", [], {}, { [`GET ${BASE}/github/repos`]: Response.json({ groups: [] }) });
    expect(none.out).toEqual(["no repos"]);
    const groups = { groups: [{ owner: "me", repos: [{ name: "a", private: true }, { name: "b" }] }] };
    const some = await run("repos", [], {}, { [`GET ${BASE}/github/repos`]: Response.json(groups) });
    expect(some.out).toEqual(["me\n  a (private)\n  b"]);
  });

  test("a failed clone keeps its text and a clone without text says clone failed", async () => {
    const routes = () => ({
      [`POST ${BASE}/clone`]: Response.json({ id: "j1", path: "/p/r" }),
    });
    const failure = await run(
      "clone",
      ["r", "/p"],
      {},
      { ...routes(), [`GET ${BASE}/clone/j1`]: Response.json({ state: "failed" }) },
    );
    expect(failure.failure?.message).toBe("clone failed");
    expect(failure.out).toEqual(["cloning r..."]);
    const json = await run(
      "clone",
      ["r", "/p"],
      { json: true },
      { ...routes(), [`GET ${BASE}/clone/j1`]: Response.json({ state: "failed", error: "no disk" }) },
    );
    expect(json.failure?.message).toBe("no disk");
    expect(json.out).toEqual([]);
  });

  test("gh-login that ends in a state other than done fails", async () => {
    const routes = {
      [`POST ${BASE}/github/login`]: Response.json({ id: "l1", code: "AB-12", url: "https://x.example/d" }),
      [`GET ${BASE}/github/login/l1`]: Response.json({ state: "failed" }),
    };
    const result = await run("gh-login", [], {}, routes);
    expect(result.failure?.message).toBe("GitHub login failed");
    expect(result.out).toEqual(["Open https://x.example/d and enter the code AB-12"]);
  });
});
