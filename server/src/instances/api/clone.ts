import { Hono } from "hono";
import { cloneStatus, githubRepos, loginStatus, startClone, startLogin } from "./handlers/clone";
import type { CloneVariables } from "./handlers/clone";

/** The routes of a host that can clone repositories: clone, its status, the repository list and the GitHub login. */
export function cloneApi(cloner: CloneVariables["cloner"]): Hono<{ Variables: CloneVariables }> {
  const hono = new Hono<{ Variables: CloneVariables }>();

  hono.use("*", async (context, next) => {
    context.set("cloner", cloner);
    await next();
  });
  hono.post("/clone", startClone);
  hono.get("/clone/:id", cloneStatus);
  hono.get("/github/repos", githubRepos);
  hono.post("/github/login", startLogin);
  hono.get("/github/login/:id", loginStatus);

  return hono;
}
