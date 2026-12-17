import { appShell } from "../shared/appshell";

type Timer = ReturnType<typeof setTimeout>;

/** The login of the app shell: a closed stream asks it for a fresh session, and each fresh session reopens the stream. */
export type ShellSession = { renew(): Promise<void>; onRenewed(fn: () => void): () => void };

/** The session of the app shell, or undefined in a browser. */
function shellSession(): ShellSession | undefined {
  const shell = appShell();
  return shell && { renew: () => shell.renewSession(), onRenewed: (fn) => shell.onSessionRenewed(fn) };
}

/** Whether the tab is hidden, and a way to hear when that changes. */
export type Visibility = { hidden(): boolean; onChange(fn: () => void): () => void };

/** The visibility of the page's document. Never hidden if there is no document (a test or a server). */
export const documentVisibility: Visibility = {
  hidden: () => typeof document !== "undefined" && document.visibilityState === "hidden",
  onChange(fn) {
    if (typeof document === "undefined") return () => {};

    document.addEventListener("visibilitychange", fn);
    return () => document.removeEventListener("visibilitychange", fn);
  },
};

/** How long a tab stays hidden before its streams close. A quick switch between tabs keeps them open. */
export const HIDDEN_CLOSE_MS = 30_000;

type StreamOptions = {
  url: string;
  /** The name in the console lines, for example "event stream". */
  name: string;
  /** The handlers of the named events. Each call resets the retries. */
  listeners: Record<string, (data: string) => void>;
  /** Called at each open, with the count of opens so far (1 for the first). */
  onOpen?(opens: number): void;
  open?: (url: string) => EventSource;
  delays?: number[];
  setTimeout?: (f: () => void, ms: number) => Timer;
  clearTimeout?: (t: Timer) => void;
  visibility?: Visibility;
  hiddenMs?: number;
  log?: { info(...args: unknown[]): void; warn(...args: unknown[]): void };
  /** Defaults to the app shell's session; null for none. */
  session?: ShellSession | null;
};

// readyState of an EventSource that the browser gave up on (a 502 from a proxy while the hub restarts, a 401, a 501).
// 0 is CONNECTING: the browser retries itself.
const CLOSED = 2;

/** The session of the options: the app shell's by default, none for null. */
const sessionOf = (options: StreamOptions): ShellSession | undefined =>
  options.session === undefined ? shellSession() : (options.session ?? undefined);

/** The timer calls of the options, or those of the platform. */
const timersOf = (options: StreamOptions) => ({
  set: options.setTimeout ?? ((run: () => void, ms: number) => setTimeout(run, ms)),
  clear: options.clearTimeout ?? ((timer: Timer) => clearTimeout(timer)),
});

/** The state of one open event stream, and the rules for closing it and opening it again. */
class StreamKeeper {
  readonly #options: StreamOptions;
  readonly #log: NonNullable<StreamOptions["log"]>;
  readonly #open: (url: string) => EventSource;
  readonly #delays: number[];
  readonly #setTimer: (f: () => void, ms: number) => Timer;
  readonly #clearTimer: (t: Timer) => void;
  readonly #visibility: Visibility;
  readonly #hiddenMs: number;
  readonly #session: ShellSession | undefined;
  #source: EventSource | undefined;
  #stopped = false;
  #waiting = false;
  // True while the stream is closed because of the hidden state. The next visible state opens it.
  #parked = false;
  #retries = 0;
  #timer: Timer | undefined;
  #hideTimer: Timer | undefined;
  #opens = 0;

  constructor(options: StreamOptions) {
    this.#options = options;
    this.#log = options.log ?? console;
    this.#open = options.open ?? ((url: string) => new EventSource(url));
    this.#delays = options.delays ?? [5000, 15000, 45000];
    const timers = timersOf(options);
    this.#setTimer = timers.set;
    this.#clearTimer = timers.clear;
    this.#visibility = options.visibility ?? documentVisibility;
    this.#hiddenMs = options.hiddenMs ?? HIDDEN_CLOSE_MS;
    this.#session = sessionOf(options);
  }

  /** Opens the stream and starts to watch the tab. Returns the stop function. */
  start(): () => void {
    const offVisibility = this.#visibility.onChange(this.#onVisibility);
    const offRenewed = this.#session?.onRenewed(this.#onRenewed) ?? (() => {});
    this.#connect();

    return () => {
      this.#stopped = true;
      offVisibility();
      offRenewed();
      this.#clearReconnect();
      this.#clearHide();
      globalThis.removeEventListener("focus", this.#onFocus);
      this.#closeSource();
    };
  }

  #clearReconnect() {
    if (this.#timer !== undefined) this.#clearTimer(this.#timer);
    this.#timer = undefined;
  }

  #clearHide() {
    if (this.#hideTimer !== undefined) this.#clearTimer(this.#hideTimer);
    this.#hideTimer = undefined;
  }

  #closeSource() {
    this.#source?.close();
    this.#source = undefined;
  }

  #onFocus = () => {
    globalThis.removeEventListener("focus", this.#onFocus);
    this.#waiting = false;
    this.#retries = 0;
    if (!this.#stopped) this.#connect();
  };

  // The app shell has a fresh session: a stream that waits for a retry or a focus opens now.
  #onRenewed = () => {
    if (this.#stopped || this.#parked || this.#source?.readyState === 1) return;
    globalThis.removeEventListener("focus", this.#onFocus);
    this.#waiting = false;
    this.#retries = 0;
    this.#connect();
  };

  // Closes the stream and drops the retries and the focus wait. The next visible state opens it again.
  #park() {
    this.#parked = true;
    this.#waiting = false;
    this.#clearReconnect();
    globalThis.removeEventListener("focus", this.#onFocus);
    this.#closeSource();
  }

  #connect() {
    this.#clearReconnect();
    this.#closeSource();

    if (this.#visibility.hidden()) {
      this.#park();
      return;
    }

    const source = this.#open(this.#options.url);
    this.#source = source;
    this.#listenForOpen(source);
    this.#listenForEvents(source);
    source.addEventListener("error", () => this.#onError(source));
  }

  #listenForOpen(source: EventSource) {
    source.addEventListener("open", () => {
      this.#retries = 0;
      this.#opens++;
      this.#log.info(`[claude-rc] ${this.#options.name} open (open ${this.#opens})`);
      this.#options.onOpen?.(this.#opens);
    });
  }

  #listenForEvents(source: EventSource) {
    for (const [type, fn] of Object.entries(this.#options.listeners)) {
      source.addEventListener(type, (event) => {
        this.#retries = 0;
        fn(String((event as MessageEvent).data));
      });
    }
  }

  // A close that needs no action: the stream is stopped or closed on purpose, a reconnect is planned, or the source is old.
  #ignoresClose(source: EventSource) {
    return this.#stopped || this.#waiting || this.#parked || this.#timer !== undefined || this.#source !== source;
  }

  #onError(source: EventSource) {
    const { name } = this.#options;

    if (source.readyState !== CLOSED) {
      this.#log.info(`[claude-rc] ${name} error (ready state ${source.readyState}), the browser retries`);
      return;
    }

    if (this.#ignoresClose(source)) return;
    this.#log.warn(`[claude-rc] ${name} closed`);
    // The close can be a 401 from an ended session. In the app shell, a renewal reopens the stream (#onRenewed).
    this.#session?.renew().catch(() => {});

    if (this.#visibility.hidden()) {
      this.#log.info(`[claude-rc] ${name} will reconnect when the tab is visible`);
      this.#park();
      return;
    }

    if (this.#retries < this.#delays.length) this.#reconnectLater();
    else this.#waitForFocus();
  }

  #reconnectLater() {
    const { name } = this.#options;
    this.#log.info(`[claude-rc] ${name} reconnect in ${this.#delays[this.#retries]! / 1000}s`);
    this.#timer = this.#setTimer(() => {
      this.#timer = undefined;
      if (!this.#stopped) this.#connect();
    }, this.#delays[this.#retries++]!);
  }

  // The retries are used up (for example a real 401). Try once more on the next focus.
  #waitForFocus() {
    this.#waiting = true;
    this.#log.warn(`[claude-rc] ${this.#options.name} retries used up, will reconnect on the next focus`);
    globalThis.addEventListener("focus", this.#onFocus);
  }

  #onVisibility = () => {
    if (this.#stopped) return;

    if (this.#visibility.hidden()) {
      if (this.#hideTimer === undefined && !this.#parked) this.#parkAfterDelay();
      return;
    }

    this.#clearHide();

    if (this.#parked) {
      this.#parked = false;
      this.#retries = 0;
      this.#connect();
    }
  };

  // The tab stays hidden for a while before the stream closes: a quick switch between tabs keeps it open.
  #parkAfterDelay() {
    this.#hideTimer = this.#setTimer(() => {
      this.#hideTimer = undefined;
      if (this.#stopped || !this.#visibility.hidden()) return;
      this.#log.info(`[claude-rc] ${this.#options.name} closed, the tab is hidden`);
      this.#park();
    }, this.#hiddenMs);
  }
}

/**
 * Keeps one event stream open. When the browser gives up on it (readyState CLOSED), the stream is reopened after each
 * of `delays` in turn, and then on the next window focus. Any received message resets the retries.
 *
 * After `hiddenMs` in the hidden state, the stream closes and its retries stop. The next visible state opens it again
 * (`onOpen` then gets an `opens` above 1). A stream that closes while the tab is hidden waits for the visible state.
 * Returns the stop function.
 */
export const keepStream = (options: StreamOptions): (() => void) => new StreamKeeper(options).start();
