import { Hono } from "hono";
import type { Config } from "../../config";
import { HttpError } from "../../shared/HttpError";
import { readJson } from "../../shared/requests";
import { listDirs, makeDir } from "../folders";
import type { DirOwner } from "../folders";
import type { AdoptDir } from "../ownedir";
import { parseMkdirRequest } from "../requests";
import type { Instances } from "../types";

export interface FoldersApiOptions {
  cfg: Config;
  instances: Instances;
  dirOwner?: DirOwner | undefined;
  /** Replaces the owner change of a new folder (tests). */
  adoptDir?: AdoptDir | undefined;
}

/** The routes of the users and the folders of one host: the users, the folder list and the new folder. */
export function foldersApi(options: FoldersApiOptions): Hono {
  const { cfg, instances, dirOwner, adoptDir } = options;
  const hono = new Hono();

  hono.get("/users", async (context) => context.json(await instances.users()));
  hono.get("/fs", async (context) => {
    const user = context.req.query("user");
    if (user === "") throw new HttpError(400, "user must not be empty");
    const trusted = await instances.trustFilter(user);
    return context.json(await listDirs(context.req.query("path"), cfg.roots, false, { trusted }));
  });
  hono.post("/fs/mkdir", async (context) => {
    const body = parseMkdirRequest(await readJson(context));
    // The owner is resolved first, so an unknown user makes no folder.
    const owner = body.user === undefined ? dirOwner : ((await instances.dirOwnerFor(body.user)) ?? dirOwner);
    return context.json(await makeDir(body.parent, body.name, cfg.roots, { owner, adoptDir }), 201);
  });
  return hono;
}
