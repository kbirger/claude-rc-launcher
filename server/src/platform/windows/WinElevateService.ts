import type { Runner } from "../../shared/runner";
import { ELEVATE_SERVICE } from "./WinElevateStatus";
import type { ElevateServiceControl } from "./WinElevateUpdate";

/** The exit codes of sc.exe that the update reads. Each is a Windows error number. */
const ACCESS_DENIED = 5;
const ALREADY_RUNNING = 1056;
const NOT_INSTALLED = 1060;
const NOT_RUNNING = 1062;

/** The state numbers of `sc.exe query` (`STATE : 1  STOPPED`). The numbers are the same in every language. */
const STOPPED = 1;
const RUNNING = 4;

const POLL_MS = 500;
const STOP_TIMEOUT_MS = 30_000;
const START_TIMEOUT_MS = 15_000;
const VERSION_TIMEOUT_MS = 10_000;

/** The first quoted program of `sc.exe qc`. The label of the line depends on the language, the quotes do not. */
const QUOTED_PROGRAM = /"([^"]+\.exe)"/i;

/** The elevate service on this machine, through sc.exe. All waits are polls, so the event loop keeps running. */
export class WinElevateService implements ElevateServiceControl {
  constructor(
    private readonly run: Runner,
    private readonly sleep: (ms: number) => Promise<void>,
  ) {}

  async helperPath(): Promise<string | undefined> {
    const result = await this.run("sc.exe", ["qc", ELEVATE_SERVICE]);
    if (result.code === NOT_INSTALLED) return undefined;
    if (result.code !== 0) throw new Error(`sc.exe qc ${ELEVATE_SERVICE} failed (exit ${result.code})`);
    const program = QUOTED_PROGRAM.exec(result.stdout)?.[1];
    if (program === undefined) throw new Error(`sc.exe qc ${ELEVATE_SERVICE} names no quoted program`);
    return program;
  }

  async stop(): Promise<void> {
    await this.control("stop", NOT_RUNNING);
    await this.waitFor(STOPPED, STOP_TIMEOUT_MS);
  }

  async start(): Promise<void> {
    await this.control("start", ALREADY_RUNNING);
    await this.waitFor(RUNNING, START_TIMEOUT_MS);
  }

  async version(path: string): Promise<string | undefined> {
    try {
      const result = await this.run(path, ["version"], { timeoutMs: VERSION_TIMEOUT_MS });
      const line = result.stdout.trim().split("\n")[0]?.trim() ?? "";
      return result.code === 0 && line !== "" ? line : undefined;
    } catch {
      return undefined;
    }
  }

  /** Runs `sc.exe <verb>`. `alreadyDone` is the exit code that means the service is in that state already. */
  private async control(verb: "stop" | "start", alreadyDone: number): Promise<void> {
    const result = await this.run("sc.exe", [verb, ELEVATE_SERVICE]);
    if (result.code === 0 || result.code === alreadyDone) return;
    if (result.code === ACCESS_DENIED) throw new Error(`sc.exe ${verb} ${ELEVATE_SERVICE}: access is denied`);
    throw new Error(`sc.exe ${verb} ${ELEVATE_SERVICE} failed (exit ${result.code})`);
  }

  private async waitFor(state: number, timeoutMs: number): Promise<void> {
    const pattern = new RegExp(`^\\s*STATE\\s*:\\s*${state}\\b`, "m");

    for (let waited = 0; waited <= timeoutMs; waited += POLL_MS) {
      const result = await this.run("sc.exe", ["query", ELEVATE_SERVICE]);
      if (result.code === 0 && pattern.test(result.stdout)) return;
      await this.sleep(POLL_MS);
    }

    throw new Error(`${ELEVATE_SERVICE} did not reach state ${state} in ${timeoutMs / 1000} seconds`);
  }
}
