export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    public body: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "ApiError";
  }
}

// A request with a body, or any request that is not a GET, says that it sends JSON.
function requestInit(method: string, body: unknown): RequestInit {
  if (body !== undefined)
    return { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
  return { method, headers: method === "GET" ? {} : { "Content-Type": "application/json" } };
}

import { appShell } from "./appshell";

// "/" starts login in oidc mode (redirect to /auth/login) and hands over to the proxy in proxy-jwt mode,
// where /auth/login does not exist.
// Inside the app shell the app owns the login: it shows its own "log in again" screen when it cannot renew.
function signInAgain() {
  if (appShell()) return;
  const loc: Location | undefined = globalThis.location;
  if (loc) loc.href = "/";
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The JSON object of an error answer. An answer that is not a JSON object gives an empty one. */
async function errorBody(res: Response): Promise<Record<string, unknown>> {
  try {
    const json: unknown = await res.json();
    return isRecord(json) ? json : {};
  } catch {
    return {};
  }
}

async function apiErrorOf(res: Response): Promise<ApiError> {
  const parsed = await errorBody(res);
  const fallback = res.statusText || `HTTP ${res.status}`;
  return new ApiError(res.status, typeof parsed.error === "string" ? parsed.error : fallback, parsed);
}

/** The answer of one call. Inside the app shell, a 401 asks the app for a fresh session and the call runs once more. */
async function answerOf(url: string, init: RequestInit): Promise<Response> {
  const res = await fetch(url, init);
  const shell = res.status === 401 ? appShell() : undefined;
  if (!shell) return res;

  try {
    await shell.renewSession();
  } catch {
    return res;
  }

  return fetch(url, init);
}

export async function request<Value>(
  method: string,
  url: string,
  body?: unknown,
  onResponse?: (res: Response) => void,
): Promise<Value> {
  const res = await answerOf(url, requestInit(method, body));
  if (res.status === 401) signInAgain();
  if (!res.ok) throw await apiErrorOf(res);
  onResponse?.(res);
  if (res.status === 204) return undefined as Value;
  return (await res.json()) as Value;
}

export const hostUrl = (host: string) => `/api/hosts/${encodeURIComponent(host)}`;
