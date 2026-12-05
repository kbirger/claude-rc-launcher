import type { Handler } from "hono";
import { HttpError } from "../../../shared/HttpError";
import { readJson } from "../../../shared/requests";
import { listDirs, makeDir } from "../../folders";
import type { DirOwner } from "../../folders";
import type { AdoptDir } from "../../ownedir";
import { parseMkdirRequest } from "../../requests";
import type { Instances } from "../../types";

/** What the router puts on the context for these handlers. */
export interface FoldersVariables {
  folderRoots: string[];
  folderBackend: Instances;
  folderOwner: DirOwner | undefined;
  /** Replaces the owner change of a new folder (tests). */
  folderAdopt: AdoptDir | undefined;
}

type Route = Handler<{ Variables: FoldersVariables }>;

export const listUsers: Route = async (context) => context.json(await context.var.folderBackend.users());

export const listFolder: Route = async (context) => {
  const user = context.req.query("user");
  if (user === "") throw new HttpError(400, "user must not be empty");
  const trusted = await context.var.folderBackend.trustFilter(user);

  return context.json(await listDirs(context.req.query("path"), context.var.folderRoots, false, { trusted }));
};

export const makeFolder: Route = async (context) => {
  const { folderBackend, folderRoots, folderOwner, folderAdopt } = context.var;
  const body = parseMkdirRequest(await readJson(context));
  // The owner is resolved first, so an unknown user makes no folder.
  const owner = body.user === undefined ? folderOwner : ((await folderBackend.dirOwnerFor(body.user)) ?? folderOwner);

  return context.json(await makeDir(body.parent, body.name, folderRoots, { owner, adoptDir: folderAdopt }), 201);
};
