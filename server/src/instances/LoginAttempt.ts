import { asUser } from "../shared/asuser";
import type { Identity } from "../shared/asuser";
import { HttpError } from "../shared/HttpError";
import type { Runner, RunResult } from "../shared/runner";
import type { LoginClock, LoginProc } from "./ghlogin";

const LOGIN_TTL_MS = 10 * 60 * 1000;
const CODE_WAIT_MS = 15 * 1000;
const FORGET_MS = 10 * 60 * 1000;
const SETUP_TIMEOUT_MS = 60 * 1000;
const MAX_BUFFER = 64 * 1024;
const CODE_RE = /one-time code:\s*([A-Z0-9]{4}-[A-Z0-9]{4})\b/i;
const URL_RE = /(https?:\/\/\S+)/;
const OPEN_URL_RE = /^open this url/i;

export interface LoginInfo {
  id: string;
  code: string;
  url: string;
}

export interface LoginEntry {
  id: string;
  key: string;
  state: "pending" | "done" | "failed";
  error?: string;
  /** Only kept while the login is pending, so the code is not held after the login ends. */
  ready?: Promise<LoginInfo>;
}

/** The lists of the login manager that an attempt writes to. */
export interface LoginBook {
  /** Remembers a new attempt by its id and, while it is pending, by its key. */
  add(entry: LoginEntry): void;
  /** The attempt is not pending any more. */
  release(entry: LoginEntry): void;
  /** The attempt is not remembered by its id any more. */
  forget(id: string): void;
}

export interface LoginAttemptDeps {
  entry: LoginEntry;
  proc: LoginProc;
  identity: Identity;
  /** The command that runs the login, for the text of a missing tool. */
  command: string;
  book: LoginBook;
  clock: LoginClock;
  run: Runner;
  missingTool: (cmd: string, stderr: string, tool: string) => string;
}

const killQuietly = (proc: LoginProc) => {
  try {
    proc.kill();
  } catch {}
};

/**
 * One run of `gh auth login --web`. It reads the output of the command until it has the one-time code and the URL,
 * then waits for the command to end and sets up git. It ends in `done` or `failed`.
 */
export class LoginAttempt {
  private finished = false;
  private code = "";
  private url = "";
  private buf = "";
  private firstLine = "";
  private readonly timers: unknown[] = [];
  private resolveReady!: (info: LoginInfo) => void;
  private rejectReady!: (reason: unknown) => void;
  private readonly ready: Promise<LoginInfo>;

  constructor(private readonly deps: LoginAttemptDeps) {
    this.ready = new Promise<LoginInfo>((resolve, reject) => {
      this.resolveReady = resolve;
      this.rejectReady = reject;
    });
    this.ready.catch(() => {});
    deps.entry.ready = this.ready;
    deps.book.add(deps.entry);
  }

  /** Starts to read the output and to watch the clocks. Gives the code and the URL as soon as both are known. */
  start(): Promise<LoginInfo> {
    const { proc, clock } = this.deps;
    proc.onOutput((chunk) => {
      this.onChunk(chunk);
    });
    this.timers.push(
      clock.setTimeout(() => {
        if (!this.code || !this.url) this.abort(new HttpError(504, "GitHub did not return a login code in time"));
      }, CODE_WAIT_MS),
    );
    this.timers.push(
      clock.setTimeout(() => {
        killQuietly(proc);
        this.settle("failed", "login timed out");
      }, LOGIN_TTL_MS),
    );
    void proc.exited
      .then((exitCode) => this.onExit(exitCode))
      .catch(() => {
        this.onFail();
      });
    return this.ready;
  }

  private onChunk(chunk: string): void {
    this.buf += chunk;
    if (this.buf.length > MAX_BUFFER) this.buf = this.buf.slice(-MAX_BUFFER);
    const parts = this.buf.split(/\r?\n/);
    this.buf = parts.pop() ?? "";
    for (const part of parts) this.line(part);
  }

  private line(text: string): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    this.noteCodeOrFirstLine(trimmed);
    this.noteUrl(trimmed);
    const { entry } = this.deps;

    if (this.code && this.url && !entry.error && entry.state === "pending") {
      this.resolveReady({ id: entry.id, code: this.code, url: this.url });
    }
  }

  private noteCodeOrFirstLine(text: string): void {
    const match = CODE_RE.exec(text);
    if (match && !this.code) this.code = match[1].toUpperCase();
    else if (!match && !this.firstLine && !OPEN_URL_RE.test(text)) this.firstLine = text;
  }

  private noteUrl(text: string): void {
    if (!/open this url/i.test(text) && (this.url || !text.includes("github.com/login/device"))) return;
    const urlMatch = URL_RE.exec(text);
    if (urlMatch && !this.url) this.url = urlMatch[1];
  }

  private scrub(value: string): string {
    return this.code ? value.split(this.code).join("***") : value;
  }

  private clearTimers(): void {
    for (const timer of this.timers) this.deps.clock.clearTimeout(timer);
    this.timers.length = 0;
  }

  private settle(state: "done" | "failed", error?: string): void {
    if (this.finished) return;
    const { entry, book, clock } = this.deps;
    this.finished = true;
    entry.state = state;
    entry.ready = undefined;
    this.code = "";
    this.url = "";
    if (error !== undefined) entry.error = error;
    book.release(entry);
    this.clearTimers();
    clock.setTimeout(() => {
      this.deps.book.forget(entry.id);
    }, FORGET_MS);
  }

  private abort(httpError: HttpError): void {
    killQuietly(this.deps.proc);
    this.settle("failed", httpError.message);
    this.deps.book.forget(this.deps.entry.id);
    this.rejectReady(httpError);
  }

  private async onExit(exitCode: number): Promise<void> {
    if (this.finished) return;
    // The process ended, so neither the code wait nor the lifetime timer matters now.
    this.clearTimers();
    this.flushBuffer();

    if (!this.code || !this.url) {
      this.abortWithoutCode(exitCode);
      return;
    }

    if (exitCode !== 0) {
      this.settle("failed", `gh login failed: ${this.loginFailure(exitCode)}`);
      return;
    }

    await this.setUpGit();
  }

  private flushBuffer(): void {
    if (!this.buf) return;
    this.line(this.buf);
    this.buf = "";
  }

  private loginFailure(exitCode: number): string {
    return this.scrub(this.firstLine) || `exit ${exitCode}`;
  }

  private abortWithoutCode(exitCode: number): void {
    const missing = exitCode === 127;
    const message = missing
      ? `${this.deps.missingTool(this.deps.command, this.firstLine, "gh")} is not installed`
      : `gh login failed: ${this.loginFailure(exitCode)}`;
    this.abort(new HttpError(missing ? 500 : 502, message));
  }

  private async setUpGit(): Promise<void> {
    const { identity, run } = this.deps;
    const harness = asUser(identity, "gh", ["auth", "setup-git"]);
    let runResult: RunResult;

    try {
      runResult = await run(harness.cmd, harness.args, { env: harness.env, timeoutMs: SETUP_TIMEOUT_MS });
    } catch {
      this.settle("failed", "gh auth setup-git failed");
      return;
    }

    if (runResult.code === 0 && !runResult.timedOut) this.settle("done");
    else this.settle("failed", `gh auth setup-git failed: ${this.setupFailure(runResult)}`);
  }

  private setupFailure(runResult: RunResult): string {
    const firstErrorLine = runResult.stderr
      .split("\n")
      .map((part) => part.trim())
      .find(Boolean);
    return this.scrub(firstErrorLine ?? "") || `exit ${runResult.code}`;
  }

  private onFail(): void {
    if (this.finished) return;
    if (!this.code || !this.url) this.abort(new HttpError(502, "gh login failed"));
    else this.settle("failed", "gh login failed");
  }
}
