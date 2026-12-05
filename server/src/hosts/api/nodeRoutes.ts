import type { Context, Hono } from "hono";
import { parseCloneRequest, parseLoginRequest } from "../../instances";
import { HttpError } from "../../shared/HttpError";
import { readJson } from "../../shared/requests";
import { parseUpdateRequest } from "../../updates";
import { LOGIN_START_TIMEOUT_MS, REPOS_TIMEOUT_MS, UPDATE_TIMEOUT_MS } from "./constants";
import type { ForwardKit } from "./forwardkit";

const LOGIN_ID_RE = /^[0-9a-f]{32}$/;

/** The 32 hexadecimal characters that name a clone or a login. */
function loginIdOf(context: Context, what: "clone" | "login"): string {
  const id = context.req.param("id") ?? "";
  if (!LOGIN_ID_RE.test(id)) throw new HttpError(400, `invalid ${what} id`);
  return id;
}

/** The node itself, its update, and the clone and the GitHub login that the node runs for a user. */
export function nodeRoutes(remote: Hono, kit: ForwardKit): void {
  const { forward, requestTimeoutMs } = kit;

  remote.get(
    "/node",
    forward((_c, hostClient) => hostClient.call("GET", "/api/node", { timeoutMs: requestTimeoutMs })),
  );
  remote.post(
    "/update",
    forward(async (context, hostClient) => {
      const json = parseUpdateRequest(await readJson(context));
      return hostClient.call("POST", "/api/update", { json, timeoutMs: UPDATE_TIMEOUT_MS });
    }),
  );
  remote.post(
    "/clone",
    forward(async (context, hostClient) => {
      const json = parseCloneRequest(await readJson(context));
      return hostClient.call("POST", "/api/clone", { json, timeoutMs: requestTimeoutMs });
    }),
  );
  remote.get(
    "/clone/:id",
    forward((context, hostClient) =>
      hostClient.call("GET", `/api/clone/${loginIdOf(context, "clone")}`, { timeoutMs: requestTimeoutMs }),
    ),
  );
  remote.get(
    "/github/repos",
    forward((context, hostClient) => {
      const user = context.req.query("user");
      if (user === "") throw new HttpError(400, "user must not be empty");
      return hostClient.call("GET", "/api/github/repos", {
        ...(user !== undefined ? { query: { user: user } } : {}),
        timeoutMs: REPOS_TIMEOUT_MS,
      });
    }),
  );
  remote.post(
    "/github/login",
    forward(async (context, hostClient) => {
      const json = parseLoginRequest(await readJson(context));
      return hostClient.call("POST", "/api/github/login", { json, timeoutMs: LOGIN_START_TIMEOUT_MS });
    }),
  );
  remote.get(
    "/github/login/:id",
    forward((context, hostClient) =>
      hostClient.call("GET", `/api/github/login/${loginIdOf(context, "login")}`, { timeoutMs: requestTimeoutMs }),
    ),
  );
}
