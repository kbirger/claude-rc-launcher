import type { Context, Handler } from "hono";
import { HttpError } from "../../../shared/HttpError";
import { readJson } from "../../../shared/requests";
import type { Cloner } from "../../cloner";
import { parseCloneRequest, parseLoginRequest } from "../../requests";

/** What the router puts on the context for these handlers. */
export interface CloneVariables {
  cloner: Cloner;
}

type Route = Handler<{ Variables: CloneVariables }>;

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

export const startClone: Route = async (context) =>
  context.json(await context.var.cloner.cloneStart(parseCloneRequest(await readJson(context))), 202);

export const cloneStatus: Route = async (context) =>
  context.json(await context.var.cloner.cloneStatus(idOf(context, "clone")));

export const githubRepos: Route = async (context) => context.json(await context.var.cloner.repos(userOf(context)));

export const startLogin: Route = async (context) =>
  context.json(await context.var.cloner.loginStart(parseLoginRequest(await readJson(context)).user), 202);

export const loginStatus: Route = async (context) =>
  context.json(await context.var.cloner.loginStatus(idOf(context, "login")));
