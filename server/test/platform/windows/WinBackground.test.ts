import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onError } from "../../../src/app";
import type { Instances } from "../../../src/instances/InstanceService";
import { WinBackground } from "../../../src/platform/windows/WinBackground";
import { sessionApi } from "../../../src/sessions/api/session";
import { statStartTime } from "../../../src/sessions/live";
import type { TranscriptFs } from "../../../src/sessions/transcriptfs";
import type { Runner } from "../../../src/shared/runner";

const ID = "0123456789ab";
const SID = "11111111-2222-3333-4444-555555555555";

let dir: string;
let root: string;

function transcripts(): TranscriptFs {
  const line = JSON.stringify({ type: "user", cwd: root, timestamp: "2026-11-11T10:00:00Z", sessionId: "x" });
  return {
    readdir: () => Promise.resolve([`${SID}.jsonl`]),
    stat: () => Promise.resolve({ mtimeMs: 1, size: 1, isFile: true }),
    lines: async function* () {
      await Promise.resolve();
      yield line;
    },
  };
}

/** A session API of a Windows node. `runner` and `owner` are what WinInstances gives the WinBackground. */
function build(opts: {
  background?: Parameters<typeof sessionApi>[0]["background"];
  runner?: () => (...args: never[]) => Promise<unknown>;
  owner?: string;
  homeDir?: string;
  claudeBin?: string;
  run?: Runner;
}) {
  const instances = {
    claudeHome: () =>
      Promise.resolve({ path: root, home: opts.homeDir ?? "/home/x", claudeBin: opts.claudeBin ?? "/usr/bin/claude" }),
    trustInstanceFolder: () => Promise.resolve(),
  } as unknown as Instances;
  const platform = new WinBackground({
    runner: (opts.runner ?? (() => () => Promise.resolve({ code: 0, stdout: "", stderr: "" }))) as never,
    owner: () => opts.owner,
  });
  const app = new Hono();
  app.route(
    "/instances/:id/sessions",
    sessionApi({
      instances,
      fs: transcripts(),
      ...(opts.background ? { background: opts.background } : {}),
      ...(opts.run ? { run: opts.run } : {}),
      backgroundPlatform: platform,
      log: () => {},
      platform: "win32",
    }),
  );
  app.onError(onError);
  return app;
}

const post = (app: Hono, body?: string) =>
  app.request(`/instances/${ID}/sessions/${SID}/background`, {
    method: "POST",
    ...(body === undefined ? {} : { body }),
  });

beforeEach(async () => {
  // The real path: on a Windows runner tmpdir() can be a short 8.3 name (RUNNER~1), and the session lookup refuses an
  // instance folder that is not its own real path.
  dir = await realpath(await mkdtemp(join(tmpdir(), "winbg-")));
  root = join(dir, "work");
  await mkdir(root);
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("WinBackground", () => {
  test("the Windows pieces need no daemon step", async () => {
    let seen: { ensureDaemon?: unknown; ownDaemonFails?: boolean } = {};

    const background = (deps: typeof seen) => {
      seen = deps;
      return Promise.resolve({ ok: true as const, short: "11111111" });
    };

    expect((await post(build({ background }))).status).toBe(200);
    expect(seen.ensureDaemon).toBeUndefined();
    expect(seen.ownDaemonFails).toBe(false);
  });

  test("a runner that throws gives 501", async () => {
    const runner = () => {
      throw new Error("this node cannot start a restricted process");
    };

    const response = await post(build({ runner }));
    expect(response.status).toBe(501);
    expect(await response.json()).toEqual({ error: "Background sessions are not available on this host." });
  });

  describe.skipIf(process.platform !== "linux")("a forged live file", () => {
    // The instance user writes the live file. Here it names a real process that is not Claude Code of the service.
    async function forge() {
      const child = Bun.spawn(["sleep", "30"], { stdout: "ignore", stderr: "ignore" });
      const home = join(dir, "home");
      await mkdir(join(home, ".claude", "sessions"), { recursive: true });
      const procStart = statStartTime(await readFile(`/proc/${child.pid}/stat`, "utf8"));
      const file = { pid: child.pid, sessionId: SID, procStart, kind: "interactive", updatedAt: 1 };
      await writeFile(join(home, ".claude", "sessions", `${child.pid}.json`), JSON.stringify(file));
      const versions = join(dir, "versions");
      await mkdir(versions);
      await writeFile(join(versions, "2.1.5"), "");
      return { child, home, claudeBin: join(versions, "2.1.5") };
    }

    for (const [name, path, owner] of [
      ["a program that is not claude.exe", "C:\\Program Files\\nodejs\\node.exe", "HOST\\svc"],
      ["a process of another owner", "C:\\Users\\svc\\.local\\bin\\claude.exe", "HOST\\other"],
    ] as const) {
      test(`on Windows, ${name} gives 409 and no kill`, async () => {
        const { child, home, claudeBin } = await forge();

        try {
          const procStart = statStartTime(await readFile(`/proc/${child.pid}/stat`, "utf8"));
          const commands: string[] = [];

          const run: Runner = (cmd) => {
            commands.push(cmd);
            return Promise.resolve({ code: 0, stdout: JSON.stringify({ start: procStart, path, owner }), stderr: "" });
          };

          const app = build({ owner: "svc", homeDir: home, claudeBin, run });
          const response = await post(app, '{"restart":true}');
          expect(response.status).toBe(409);
          expect(await response.json()).toEqual({ error: "The session's process changed. Try again." });
          expect(commands).toEqual(["powershell.exe"]);
          expect(child.exitCode).toBeNull();
          expect(child.signalCode).toBeNull();
        } finally {
          child.kill();
          await child.exited;
        }
      });
    }
  });
});
