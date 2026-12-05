import type { Context } from "hono";
import { parseCloneRequest, parseLoginRequest } from "../../../instances";
import { HttpError } from "../../../shared/HttpError";
import { readJson } from "../../../shared/requests";
import { parseUpdateRequest } from "../../../updates";
import { LOGIN_START_TIMEOUT_MS, REPOS_TIMEOUT_MS, UPDATE_TIMEOUT_MS } from "../constants";
import { forwarded } from "./remote";
import type { RemoteContext } from "./remote";

const LOGIN_ID_RE = /^[0-9a-f]{32}$/;

/** The 32 hexadecimal characters that name a clone or a login. */
function loginIdOf(context: Context, what: "clone" | "login"): string {
  const id = context.req.param("id") ?? "";
  if (!LOGIN_ID_RE.test(id)) throw new HttpError(400, `invalid ${what} id`);

  return id;
}

const timeout = (context: RemoteContext) => ({ timeoutMs: context.var.forwardKit.requestTimeoutMs });

export const remoteNode = forwarded((context, hostClient) => hostClient.call("GET", "/api/node", timeout(context)));

export const remoteUpdate = forwarded(async (context, hostClient) => {
  const json = parseUpdateRequest(await readJson(context));

  return hostClient.call("POST", "/api/update", { json, timeoutMs: UPDATE_TIMEOUT_MS });
});

export const remoteClone = forwarded(async (context, hostClient) => {
  const json = parseCloneRequest(await readJson(context));

  return hostClient.call("POST", "/api/clone", { json, ...timeout(context) });
});

export const remoteCloneStatus = forwarded((context, hostClient) =>
  hostClient.call("GET", `/api/clone/${loginIdOf(context, "clone")}`, timeout(context)),
);

export const remoteRepos = forwarded((context, hostClient) => {
  const user = context.req.query("user");
  if (user === "") throw new HttpError(400, "user must not be empty");

  return hostClient.call("GET", "/api/github/repos", {
    ...(user !== undefined ? { query: { user: user } } : {}),
    timeoutMs: REPOS_TIMEOUT_MS,
  });
});

export const remoteLogin = forwarded(async (context, hostClient) => {
  const json = parseLoginRequest(await readJson(context));

  return hostClient.call("POST", "/api/github/login", { json, timeoutMs: LOGIN_START_TIMEOUT_MS });
});

export const remoteLoginStatus = forwarded((context, hostClient) =>
  hostClient.call("GET", `/api/github/login/${loginIdOf(context, "login")}`, timeout(context)),
);
