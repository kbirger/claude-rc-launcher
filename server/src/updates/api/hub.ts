import { Hono } from "hono";
import { latestRelease, releaseNotes, updateEntries, updateHistory } from "./handlers/hub";
import type { UpdatesVariables } from "./handlers/hub";

export interface UpdatesApiOptions {
  latest?: UpdatesVariables["updatesLatest"];
  releaseList?: UpdatesVariables["updatesReleases"];
  history?: UpdatesVariables["updatesHistory"];
  record?: UpdatesVariables["updatesRecord"];
}

/**
 * The read routes of the updates of a hub: the latest release, the release notes between two versions, the history
 * and the current entries. A route answers 501 when the hub has no part to answer it.
 */
export function updatesApi(options: UpdatesApiOptions): Hono<{ Variables: UpdatesVariables }> {
  const hono = new Hono<{ Variables: UpdatesVariables }>();

  hono.use("*", async (context, next) => {
    context.set("updatesLatest", options.latest);
    context.set("updatesReleases", options.releaseList);
    context.set("updatesHistory", options.history);
    context.set("updatesRecord", options.record);
    await next();
  });
  hono.get("/latest", latestRelease);
  hono.get("/release-notes", releaseNotes);
  hono.get("/updates/history", updateHistory);
  hono.get("/updates", updateEntries);

  return hono;
}
