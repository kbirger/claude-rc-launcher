import { asUser } from "../shared/asuser";
import type { Identity, IdentityFor } from "../shared/asuser";
import { HttpError } from "../shared/HttpError";
import type { Runner } from "../shared/runner";
import type { LoginClock, LoginManager, LoginProc, LoginSpawner, LoginStatus } from "./ghlogin";
import { LoginAttempt } from "./LoginAttempt";
import type { LoginBook, LoginEntry, LoginInfo } from "./LoginAttempt";

export interface GhLoginsDeps {
  run: Runner;
  identityFor: IdentityFor;
  spawn: LoginSpawner;
  clock: LoginClock;
  /** Tells whether a failed command means the tool is missing (shared with the cloner). */
  missingTool: (cmd: string, stderr: string, tool: string) => string;
}

const LOGIN_ARGS = ["auth", "login", "--web", "--hostname", "github.com", "--git-protocol", "https"];

/** The command that logs `identity` in, as the user of the identity. */
function loginCommand(identity: Identity): { cmd: string; args: string[]; env: Record<string, string> } {
  const user = asUser(identity, "gh", LOGIN_ARGS);
  // gh prints the code and waits for Enter only when prompts are allowed; a no-op BROWSER stops it from opening one.
  const env = { ...user.env, BROWSER: "true" };
  delete (env as Record<string, string | undefined>).GH_PROMPT_DISABLED;
  return { cmd: user.cmd, args: user.args, env };
}

/** The GitHub logins of a node: one pending `gh auth login` for each OS account. */
export class GhLogins implements LoginManager {
  private readonly byId = new Map<string, LoginEntry>();
  private readonly pendingByKey = new Map<string, LoginEntry>();
  private readonly startingByKey = new Map<string, Promise<LoginInfo>>();
  /** The lists as an attempt sees them: all by id, and the pending ones by key. */
  private readonly book: LoginBook = {
    add: (entry) => {
      this.byId.set(entry.id, entry);
      this.pendingByKey.set(entry.key, entry);
    },
    release: (entry) => {
      if (this.pendingByKey.get(entry.key) === entry) this.pendingByKey.delete(entry.key);
    },
    forget: (id) => {
      this.byId.delete(id);
    },
  };

  constructor(private readonly deps: GhLoginsDeps) {}

  async start(user?: string): Promise<LoginInfo> {
    const identity = await this.deps.identityFor(user);
    // One key per OS account: "no user" and the service user's name resolve to the same identity.
    const key = `${identity.uid ?? "service"}|${identity.home}`;
    const existing = this.pendingByKey.get(key);
    if (existing?.ready) return existing.ready;
    const starting = this.startingByKey.get(key);
    if (starting) return starting;
    const promise = this.begin(key, identity).finally(() => {
      this.startingByKey.delete(key);
    });
    this.startingByKey.set(key, promise);
    return promise;
  }

  status(id: string): Promise<LoginStatus> {
    const response = this.byId.get(id);
    if (!response) return Promise.reject(new HttpError(404, "unknown login"));
    return Promise.resolve(
      response.error === undefined ? { state: response.state } : { state: response.state, error: response.error },
    );
  }

  private async begin(key: string, identity: Identity): Promise<LoginInfo> {
    const { spawn, clock, run, missingTool } = this.deps;
    const command = loginCommand(identity);
    const id = crypto.randomUUID().replaceAll("-", "");
    let proc: LoginProc;

    try {
      proc = spawn(command.cmd, command.args, { env: command.env, stdin: "\n" });
    } catch (error) {
      const stderr = error instanceof Error ? error.message : String(error);
      throw new HttpError(500, `${missingTool(command.cmd, stderr, "gh")} is not installed`);
    }

    const entry: LoginEntry = { id, key, state: "pending" };
    const attempt = new LoginAttempt({
      entry,
      proc,
      identity,
      command: command.cmd,
      book: this.book,
      clock,
      run,
      missingTool,
    });
    return attempt.start();
  }
}
