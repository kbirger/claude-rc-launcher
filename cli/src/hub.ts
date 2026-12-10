import { readSse } from "../../server/src/shared/ssereader";
import type { SseEvent } from "../../server/src/shared/ssereader";
import { ExitError, LOGIN_MESSAGE, isNetworkLogin } from "./creds";
import type { Credentials, OidcCredentials } from "./creds";
import { isObject } from "./json";

/** A non-2xx answer from the hub, keeping the status and parsed body so callers can react to it. */
export class HubError extends ExitError {
  constructor(
    message: string,
    readonly status: number,
    readonly body: unknown,
  ) {
    super(message, 1);
  }
}

export type Renew = (credentials: OidcCredentials) => Promise<OidcCredentials>;

const RENEW_WINDOW_S = 60;

interface HubClientOptions {
  creds: Credentials;
  save: (credentials: Credentials) => void;
  renew: Renew;
  fetch?: typeof fetch;
  now?: () => number;
}

/** Reads the JSON body of an answer. A body that is not JSON counts as no body. */
async function readBody(res: Response): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    return undefined; // handled by the caller
  }
}

/** Drops the body of an answer that is not read. */
const discardBody = (res: Response) => res.body?.cancel().catch(() => {});

/** Calls the hub's `/cli/api` with the ID token, renewing it before it expires and once after a 401. */
class HubConnection {
  private creds: Credentials;
  private readonly doFetch: typeof fetch;
  private readonly now: () => number;
  // Two calls near expiry share one renewal: the second one waits for the first.
  private renewing: Promise<void> | undefined;

  constructor(private readonly options: HubClientOptions) {
    this.creds = options.creds;
    this.doFetch = options.fetch ?? fetch;
    this.now = options.now ?? (() => Date.now() / 1000);
  }

  private refresh(): Promise<void> {
    return (this.renewing ??= this.renewOnce().finally(() => (this.renewing = undefined)));
  }

  private async renewOnce(): Promise<void> {
    // A trusted network login has no token to renew. A 401 means that the hub has a login now.
    const creds = this.creds;
    if (isNetworkLogin(creds)) throw new ExitError(LOGIN_MESSAGE, 2);

    try {
      this.creds = await this.options.renew(creds);
    } catch (error) {
      // `renew` reports a rejected refresh token as code 2. Any other failure (the identity provider is down, an
      // unexpected error) is not an expired login, so it keeps its own message and does not tell the user to log in.
      throw error instanceof ExitError
        ? error
        : new ExitError(`could not renew the login: ${error instanceof Error ? error.message : String(error)}`, 1);
    }

    this.options.save(this.creds);
  }

  /** Renews the login when it expires within a minute. */
  private async renewIfNearExpiry(): Promise<void> {
    if (isNetworkLogin(this.creds)) return;
    if (this.creds.expiresAt - this.now() < RENEW_WINDOW_S) await this.refresh();
  }

  /** The bearer token of an OIDC login. A trusted network login sends none: the hub checks the address. */
  private authorization(): Record<string, string> {
    return isNetworkLogin(this.creds) ? {} : { authorization: `Bearer ${this.creds.idToken}` };
  }

  private async send(method: string, path: string, body: unknown, timeoutMs?: number): Promise<Response> {
    const headers: Record<string, string> = { ...this.authorization(), accept: "application/json" };
    if (method !== "GET") headers["content-type"] = "application/json";

    try {
      return await this.doFetch(new URL(path, this.creds.hub), {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        redirect: "manual",
        ...(timeoutMs !== undefined ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
      });
    } catch (error) {
      throw new ExitError(
        `cannot reach ${this.creds.hub}: ${error instanceof Error ? error.message : String(error)}`,
        1,
      );
    }
  }

  /** Opens a GET that stays open. The signal cancels the connect and the reading. */
  private async sendStream(path: string, signal: AbortSignal | undefined): Promise<Response> {
    try {
      return await this.doFetch(new URL(path, this.creds.hub), {
        method: "GET",
        headers: { ...this.authorization(), accept: "text/event-stream" },
        redirect: "manual",
        ...(signal ? { signal } : {}),
      });
    } catch (error) {
      throw new ExitError(
        `cannot reach ${this.creds.hub}: ${error instanceof Error ? error.message : String(error)}`,
        1,
      );
    }
  }

  /** Opens the stream. One 401 renews the login once and tries again. */
  private async openStream(path: string, signal: AbortSignal | undefined): Promise<Response> {
    let res = await this.sendStream(path, signal);
    if (res.status !== 401) return res;
    await discardBody(res);
    await this.refresh();
    res = await this.sendStream(path, signal);
    if (res.status === 401) throw new ExitError(LOGIN_MESSAGE, 2);
    return res;
  }

  /**
   * Server-Sent Events from the hub. The login renews as in `request`, and one 401 renews once and retries. A
   * non-2xx answer throws. The stream ends when the hub closes it or when `opts.signal` aborts.
   */
  async *stream(path: string, opts?: { signal?: AbortSignal }): AsyncGenerator<SseEvent> {
    await this.renewIfNearExpiry();
    const signal = opts?.signal;
    const res = await this.openStream(path, signal);

    if (!res.ok || !res.body) {
      await discardBody(res);
      throw new HubError(`HTTP ${res.status}`, res.status, undefined);
    }

    try {
      yield* readSse(res.body);
    } catch (error) {
      if (signal?.aborted) return;
      throw error;
    }
  }

  /** Sends the request. One 401 renews the login once and sends it again. */
  private async sendRenewing(method: string, path: string, body: unknown, timeoutMs?: number): Promise<Response> {
    const res = await this.send(method, path, body, timeoutMs);
    if (res.status !== 401) return res;
    await this.refresh();
    const again = await this.send(method, path, body, timeoutMs);
    if (again.status === 401) throw new ExitError(LOGIN_MESSAGE, 2);
    return again;
  }

  /** `opts.timeoutMs` limits each attempt. Without it, a call has no time limit of its own. */
  async request<Value>(
    method: "GET" | "POST" | "PATCH" | "DELETE",
    path: string,
    body?: unknown,
    opts?: { timeoutMs?: number },
  ): Promise<Value> {
    await this.renewIfNearExpiry();
    const res = await this.sendRenewing(method, path, body, opts?.timeoutMs);
    if (res.status === 204) return undefined as Value;
    const parsed = await readBody(res);

    if (!res.ok) {
      const reason = isObject(parsed) ? parsed.error : undefined;
      throw new HubError(typeof reason === "string" ? reason : `HTTP ${res.status}`, res.status, parsed);
    }

    return parsed as Value;
  }
}

export function hubClient(options: HubClientOptions): HubClient {
  return new HubConnection(options);
}

export type HubClient = HubConnection;
