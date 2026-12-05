import { Hono } from "hono";
import type { Context } from "hono";
import { HttpError } from "../../shared/HttpError";
import { readJson } from "../../shared/requests";
import type { Cloner } from "../cloner";
import { parseCloneRequest, parseLoginRequest } from "../requests";

const LOGIN_ID_RE = /^[0-9a-f]{32}$/;

/** The id of a clone or of a GitHub login in the path. */
function idOf(context: Context, what: "clone" | "login"): string {
  const id = context.req.param("id") ?? "";
  if (!LOGIN_ID_RE.test(id)) throw new HttpError(400, `invalid ${what} id`);
  return id;
}

/** `user` of the query: the empty text is a mistake, no value means the service user. */
function userOf(context: Context): string | undefined {
  const user = context.req.query("user");
  if (user === "") throw new HttpError(400, "user must not be empty");
  return user;
}

/** The routes of a host that can clone repositories: clone, its status, the repository list and the GitHub login. */
export function cloneApi(cloner: Cloner): Hono {
  const hono = new Hono();

  hono.post("/clone", async (context) =>
    context.json(await cloner.cloneStart(parseCloneRequest(await readJson(context))), 202),
  );
  hono.get("/clone/:id", async (context) => context.json(await cloner.cloneStatus(idOf(context, "clone"))));
  hono.get("/github/repos", async (context) => context.json(await cloner.repos(userOf(context))));
  hono.post("/github/login", async (context) =>
    context.json(await cloner.loginStart(parseLoginRequest(await readJson(context)).user), 202),
  );
  hono.get("/github/login/:id", async (context) => context.json(await cloner.loginStatus(idOf(context, "login"))));
  return hono;
}
