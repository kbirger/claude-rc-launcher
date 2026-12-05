import type { Handler } from "hono";
import { HttpError } from "../../../shared/HttpError";
import { LatestError } from "../../latest";
import type { createLatestRelease } from "../../latest";
import type { createReleaseList } from "../../releaselist";
import type { UpdateHistory } from "../../UpdateHistory";
import type { UpdateRecord } from "../../UpdateRecord";

/** What the router puts on the context for these handlers. A missing part makes its route answer 501. */
export interface UpdatesVariables {
  updatesLatest: ReturnType<typeof createLatestRelease> | undefined;
  updatesReleases: ReturnType<typeof createReleaseList> | undefined;
  updatesHistory: Pick<UpdateHistory, "list"> | undefined;
  updatesRecord: Pick<UpdateRecord, "list"> | undefined;
}

type Route = Handler<{ Variables: UpdatesVariables }>;

export const latestRelease: Route = async (context) => {
  const latest = context.var.updatesLatest;
  if (!latest) throw new HttpError(501, "latest release is not available on this host");

  try {
    return context.json(await latest.get());
  } catch (error) {
    if (error instanceof LatestError) throw new HttpError(503, error.message);
    throw error;
  }
};

export const releaseNotes: Route = async (context) => {
  const releaseList = context.var.updatesReleases;
  if (!releaseList) throw new HttpError(501, "release notes are not available on this host");
  const from = context.req.query("from");
  const to = context.req.query("to");
  if (!from || !to) throw new HttpError(400, "from and to are required");

  return context.json(await releaseList.between(from, to));
};

export const updateHistory: Route = (context) => {
  const history = context.var.updatesHistory;

  return history ? context.json(history.list()) : context.json({ error: "update history not available" }, 501);
};

export const updateEntries: Route = (context) => {
  const record = context.var.updatesRecord;

  return record ? context.json(record.list()) : context.json({ error: "update record not available" }, 501);
};
