import { Hono } from "hono";
import type { Config } from "../../config";
import { listFolder, listUsers, makeFolder } from "./handlers/folders";
import type { FoldersVariables } from "./handlers/folders";

export interface FoldersApiOptions {
  cfg: Config;
  instances: FoldersVariables["folderBackend"];
  dirOwner?: FoldersVariables["folderOwner"];
  adoptDir?: FoldersVariables["folderAdopt"];
}

/** The routes of the users and the folders of one host: the users, the folder list and the new folder. */
export function foldersApi(options: FoldersApiOptions): Hono<{ Variables: FoldersVariables }> {
  const hono = new Hono<{ Variables: FoldersVariables }>();

  hono.use("*", async (context, next) => {
    context.set("folderRoots", options.cfg.roots);
    context.set("folderBackend", options.instances);
    context.set("folderOwner", options.dirOwner);
    context.set("folderAdopt", options.adoptDir);
    await next();
  });
  hono.get("/users", listUsers);
  hono.get("/fs", listFolder);
  hono.post("/fs/mkdir", makeFolder);

  return hono;
}
