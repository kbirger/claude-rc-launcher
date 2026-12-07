import type { LiveProcess } from "../live";
import { withSessionLock } from "./lock";
import type { ClaudeRun, StopResult } from "./types";

/** A session id that a server created is a v5 uuid. Claude Code made the others. */
export const isServerSessionId = (id: string): boolean => /^[0-9a-f]{8}-[0-9a-f]{4}-5/.test(id);

export const shortId = (sessionId: string): string => sessionId.slice(0, 8);

export type StopOutcome = "stopped" | "changed" | "stuck" | "stop-failed";

export interface StopLiveDeps {
  sessionId: string;
  cwd: string;
  run: ClaudeRun;
  findProcess: () => Promise<LiveProcess | undefined>;
  stopPid: (p: LiveProcess) => Promise<StopResult>;
  sleep: (ms: number) => Promise<void>;
}

const COMMAND_TIMEOUT_MS = 10_000;
const STOP_WAIT_MS = 15_000;
const STOP_STEP_MS = 250;

/** Stop a live process. A background session gets `claude stop`. Any other kind gets the checked signal stop. */
export async function stopLive(live: LiveProcess, deps: StopLiveDeps): Promise<StopOutcome> {
  if (live.kind === "bg") {
    const result = await deps.run(["stop", shortId(deps.sessionId)], { cwd: deps.cwd, timeoutMs: COMMAND_TIMEOUT_MS });
    if (result.code !== 0 || result.timedOut === true) return "stop-failed";
    let waited = 0;

    while ((await deps.findProcess()) !== undefined) {
      if (waited >= STOP_WAIT_MS) return "stuck";
      await deps.sleep(STOP_STEP_MS);
      waited += STOP_STEP_MS;
    }

    return "stopped";
  }

  if (live.procStart === undefined) return "changed";
  return deps.stopPid(live);
}

export interface StopSessionDeps {
  sessionId: string;
  cwd: string;
  run: ClaudeRun;
  findProcess: () => Promise<LiveProcess | undefined>;
  stopPid: (p: LiveProcess) => Promise<StopResult>;
  lockKey: string;
  sleep?: (ms: number) => Promise<void>;
}

export type StopSessionResult = { ok: true } | { ok: false; status: 409 | 500 | 502; error: string };

/** The status and text of each failed outcome. */
export const STOP_FAILURES: Record<Exclude<StopOutcome, "stopped">, { status: 409 | 500 | 502; error: string }> = {
  changed: { status: 409, error: "The session's process changed. Try again." },
  "stop-failed": { status: 502, error: "Claude Code could not stop the background session." },
  stuck: { status: 500, error: "The session did not stop." },
};

const fail = (status: 409 | 500 | 502, error: string): StopSessionResult => ({ ok: false, status, error });

/**
 * A child of a Remote Control server: a v5 id, the entrypoint "sdk-cli" and a Remote Control connection. The id alone
 * is not enough: a terminal that ran `claude --resume <v5 id>` has the same id, with the entrypoint "cli".
 */
const isServerChild = (sessionId: string, live: LiveProcess): boolean =>
  isServerSessionId(sessionId) && live.entrypoint === "sdk-cli" && live.remoteControl;

/** Stop one live background session or one live server session. */
export function stopSession(deps: StopSessionDeps): Promise<StopSessionResult> {
  return withSessionLock(deps.lockKey, fail(409, "Another action for this session is already running."), async () => {
    const live = await deps.findProcess();
    if (!live) return fail(409, "This session is not running.");

    if (live.kind !== "bg" && !isServerChild(deps.sessionId, live)) {
      return fail(409, "This session cannot be stopped from here.");
    }

    // Raw timer: the default one-shot sleep between two tries. Tests give their own.
    const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    const outcome = await stopLive(live, { ...deps, sleep });
    return outcome === "stopped" ? { ok: true } : { ok: false, ...STOP_FAILURES[outcome] };
  });
}
