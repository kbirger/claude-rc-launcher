// The bridge of the Android app shell (spec 2026-12-16-app-shell-design, decision 5). Inside the app, the web view
// gives pages of the hub's own origin a JavaScript object named `ClaudeRcApp` (androidx.webkit addWebMessageListener).
// The web UI looks for that object, never at the user agent: with no object it behaves exactly as in a browser.
//
// Wire format, both ways a JSON string:
// - page to app: `{"id": 1, "type": "approve", "kind": "ssh", "requestId": "..."}`
// - app to page: `{"id": 1, "ok": true, "value": ...}` or `{"id": 1, "ok": false, "error": "text"}`
// The app never sends a secret or a signature to the page.

/** The name of the object that the app puts on the page. */
export const BRIDGE_NAME = "ClaudeRcApp";

/** The version of the messages that this web UI sends. Version 2 added `sshTest`. */
export const BRIDGE_VERSION = 2;
/** The first version of the app that answers `sshTest`. */
const SSH_TEST_VERSION = 2;

/** The part of the app's object that the page uses. */
export interface BridgePort {
  postMessage(message: string): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
}

export type ApprovalKind = "ssh" | "sudo" | "device-change";
/** How an approval ended: signed and sent, the owner said no at the prompt, or an error. */
export type ApproveResult = "done" | "denied" | "failed";
/** How a step in a browser tab, a join or a leave ended. */
export type StepResult = "done" | "failed" | "cancelled";

/** What the app says about itself. */
export interface Hello {
  version: number;
  /** The phone has its Keystore key. */
  key: boolean;
  push: boolean;
  android: number;
}

/** The phone's state, for the This phone page. */
export interface PhoneStatus {
  /** The phone has a vault slot: it can approve SSH requests. */
  joined: boolean;
  push: boolean;
  /** Where the key lives. */
  keyStore: "strongbox" | "tee" | "software" | "none";
  /** The phone signs sudo tickets (phase 3): the hub has it as an enrolled sudo device. */
  sudoSigner: boolean;
  /** An add of this phone as a sudo device waits for approval. Missing when the hub has no sudo devices. */
  sudoPending?: boolean;
  /** The device id of the phone's key. Missing before the phone has keys. */
  kid?: string;
}

/** The add of this phone as a sudo device: the change to approve, and the short fingerprint to compare. */
export interface SudoEnrolled {
  changeId: string;
  fingerprint: string;
}

/** How the test of an SSH target with the phone's key ended. `denied`: the owner closed the prompt, so nothing ran. */
export type SshTestResult = { result: "passed" } | { result: "denied" } | { result: "failed"; error?: string };

type Reply = { id: number; ok: true; value?: unknown } | { id: number; ok: false; error: string };

type Pending = { resolve(value: unknown): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function replyOf(data: unknown): Reply | undefined {
  if (typeof data !== "string") return undefined;

  try {
    const parsed: unknown = JSON.parse(data);
    if (!isRecord(parsed) || typeof parsed.id !== "number") return undefined;
    if (parsed.ok === true) return { id: parsed.id, ok: true, value: parsed.value };
    return { id: parsed.id, ok: false, error: typeof parsed.error === "string" ? parsed.error : "the app failed" };
  } catch {
    return undefined;
  }
}

/** How long each kind of call may take. A call that waits for the owner (a prompt, a browser tab) gets long. */
export const BRIDGE_TIMEOUTS = { quick: 5_000, session: 30_000, owner: 10 * 60_000 } as const;

const APPROVE_RESULTS: readonly ApproveResult[] = ["done", "denied", "failed"];
const DENY_RESULTS: readonly ("done" | "failed")[] = ["done", "failed"];
const STEP_RESULTS: readonly StepResult[] = ["done", "cancelled", "failed"];

/** The app's answer when it is one of `allowed`, else the last of them (a failure). */
function resultOf<Result extends string>(value: unknown, allowed: readonly Result[]): Result {
  return allowed.includes(value as Result) ? (value as Result) : (allowed.at(-1) as Result);
}

/** The app's answer to `sshTest`. An answer that the page does not know is a failure. */
function sshTestResultOf(value: unknown): SshTestResult {
  if (!isRecord(value)) return { result: "failed" };
  if (value.result === "passed" || value.result === "denied") return { result: value.result };
  return { result: "failed", ...(typeof value.error === "string" ? { error: value.error } : {}) };
}

/** A client of the app's bridge: typed calls with time limits. */
export class AppShell {
  #next = 1;
  readonly #pending = new Map<number, Pending>();
  readonly #renewed = new Set<() => void>();
  #renewal: Promise<void> | undefined;

  constructor(private readonly port: BridgePort) {
    port.addEventListener("message", (event) => this.#onMessage(event.data));
  }

  #onMessage(data: unknown) {
    const reply = replyOf(data);
    const pending = reply && this.#pending.get(reply.id);
    if (!reply || !pending) return;
    this.#pending.delete(reply.id);
    clearTimeout(pending.timer);
    if (reply.ok) pending.resolve(reply.value);
    else pending.reject(new Error(reply.error));
  }

  /** Sends one message and waits for its answer. */
  call(type: string, args: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
    const id = this.#next++;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`the app did not answer "${type}"`));
      }, timeoutMs);
      this.#pending.set(id, { resolve, reject, timer });
      this.port.postMessage(JSON.stringify({ ...args, id, type }));
    });
  }

  async hello(): Promise<Hello> {
    const value = await this.call("hello", { version: BRIDGE_VERSION }, BRIDGE_TIMEOUTS.quick);
    if (!isRecord(value)) throw new Error("the app sent no hello");
    return value as unknown as Hello;
  }

  async phone(): Promise<PhoneStatus> {
    const value = await this.call("phone", {}, BRIDGE_TIMEOUTS.quick);
    if (!isRecord(value)) throw new Error("the app sent no phone status");
    return value as unknown as PhoneStatus;
  }

  /** The app loads the request itself, shows its own prompt over what it decoded, and signs after the screen lock. */
  async approve(kind: ApprovalKind, requestId: string): Promise<ApproveResult> {
    const value = await this.call("approve", { kind, requestId }, BRIDGE_TIMEOUTS.owner);
    return resultOf(value, APPROVE_RESULTS);
  }

  async deny(kind: ApprovalKind, requestId: string): Promise<"done" | "failed"> {
    return resultOf(await this.call("deny", { kind, requestId }, BRIDGE_TIMEOUTS.session), DENY_RESULTS);
  }

  /** Whether this phone can test an SSH target with its own key: it joined the vault, and the app is new enough. */
  async canTestSsh(): Promise<boolean> {
    const [hello, phone] = await Promise.all([this.hello(), this.phone()]);
    return hello.version >= SSH_TEST_VERSION && phone.joined;
  }

  /** Tests SSH target `targetId` from `node`. The app reads the target itself, shows its own prompt and unlocks. */
  async sshTest(targetId: string, node: string): Promise<SshTestResult> {
    return sshTestResultOf(await this.call("sshTest", { targetId, node }, BRIDGE_TIMEOUTS.owner));
  }

  /** Asks the hub to add this phone's key as a sudo device. The app checks the hub's fingerprint of the key. */
  async sudoEnroll(name?: string): Promise<SudoEnrolled> {
    const value = await this.call("sudoEnroll", name ? { name } : {}, BRIDGE_TIMEOUTS.session);
    if (!isRecord(value) || typeof value.changeId !== "string" || typeof value.fingerprint !== "string")
      throw new Error("the app sent no device change");
    return { changeId: value.changeId, fingerprint: value.fingerprint };
  }

  async join(): Promise<StepResult> {
    return resultOf(await this.call("join", {}, BRIDGE_TIMEOUTS.owner), STEP_RESULTS);
  }

  async leave(): Promise<StepResult> {
    return resultOf(await this.call("leave", {}, BRIDGE_TIMEOUTS.owner), STEP_RESULTS);
  }

  /** Turns the phone's notifications on or off. Answers the state after the change. */
  async push(on: boolean): Promise<boolean> {
    return (await this.call("push", { on }, BRIDGE_TIMEOUTS.session)) === true;
  }

  /** Opens a hub page in a browser tab, logged in for the step, and waits until the tab comes back to the app. */
  async browserStep(path: string): Promise<StepResult> {
    const value = await this.call("browserStep", { path }, BRIDGE_TIMEOUTS.owner);
    return resultOf(value, STEP_RESULTS);
  }

  /** Drops the app's login. The app then shows its own first screen. */
  async logout(): Promise<void> {
    await this.call("logout", {}, BRIDGE_TIMEOUTS.session);
  }

  /**
   * Asks the app for a fresh hub session in the web view's cookie. Calls that come during a renewal share it. Rejects
   * when the app cannot renew; the app then shows its own "log in again" screen.
   */
  renewSession(): Promise<void> {
    this.#renewal ??= this.call("webSession", {}, BRIDGE_TIMEOUTS.session)
      .then(() => this.#renewed.forEach((listener) => listener()))
      .finally(() => (this.#renewal = undefined));
    return this.#renewal;
  }

  /** Calls the listener after each renewal of the session. Returns the function that stops it. */
  onSessionRenewed(listener: () => void): () => void {
    this.#renewed.add(listener);
    return () => this.#renewed.delete(listener);
  }
}

let cached: { port: BridgePort; shell: AppShell } | undefined;

function isPort(value: unknown): value is BridgePort {
  return isRecord(value) && typeof value.postMessage === "function" && typeof value.addEventListener === "function";
}

/** The app shell's bridge, or undefined in a browser. */
export function appShell(): AppShell | undefined {
  const port: unknown = Reflect.get(globalThis, BRIDGE_NAME);
  if (!isPort(port)) return undefined;
  if (cached?.port !== port) cached = { port, shell: new AppShell(port) };
  return cached.shell;
}

/** Whether the page runs inside the app shell. */
export const inAppShell = (): boolean => appShell() !== undefined;

// A tab that the app opened for a step (decision 6) carries this cookie with the step's id. The hub sets it.
const APP_STEP_COOKIE = "app_step";
const APP_STEP_LINK = "io.github.kbirger.clauderc:/step";

/** The id of the app's step that this browser tab runs, or undefined in a normal tab. */
export function appStepId(cookies: string = globalThis.document?.cookie ?? ""): string | undefined {
  for (const part of cookies.split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name === APP_STEP_COOKIE && rest.length > 0) return decodeURIComponent(rest.join("="));
  }

  return undefined;
}

/** The app link that ends a step tab with its result. Nothing secret is on it. */
export const appStepReturn = (id: string, result: StepResult): string =>
  `${APP_STEP_LINK}?id=${encodeURIComponent(id)}&result=${result}`;
