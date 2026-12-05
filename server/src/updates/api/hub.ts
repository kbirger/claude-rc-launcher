import { Hono } from "hono";
import { HttpError } from "../../shared/HttpError";
import { LatestError } from "../latest";
import type { createLatestRelease } from "../latest";
import type { createReleaseList } from "../releaselist";
import type { UpdateHistory } from "../UpdateHistory";
import type { UpdateRecord } from "../UpdateRecord";

export interface UpdatesApiOptions {
  latest?: ReturnType<typeof createLatestRelease> | undefined;
  releaseList?: ReturnType<typeof createReleaseList> | undefined;
  history?: UpdateHistory | undefined;
  record?: UpdateRecord | undefined;
}

/**
 * The read routes of the updates of a hub: the latest release, the release notes between two versions, the history
 * and the current entries. A route answers 501 when the hub has no part to answer it.
 */
export function updatesApi(options: UpdatesApiOptions): Hono {
  const { latest, releaseList, history, record } = options;
  const hono = new Hono();

  hono.get("/latest", async (context) => {
    if (!latest) throw new HttpError(501, "latest release is not available on this host");

    try {
      return context.json(await latest.get());
    } catch (error) {
      if (error instanceof LatestError) throw new HttpError(503, error.message);
      throw error;
    }
  });

  hono.get("/release-notes", async (context) => {
    if (!releaseList) throw new HttpError(501, "release notes are not available on this host");
    const from = context.req.query("from");
    const to = context.req.query("to");
    if (!from || !to) throw new HttpError(400, "from and to are required");
    return context.json(await releaseList.between(from, to));
  });

  hono.get("/updates/history", (context) =>
    history ? context.json(history.list()) : context.json({ error: "update history not available" }, 501),
  );
  hono.get("/updates", (context) =>
    record ? context.json(record.list()) : context.json({ error: "update record not available" }, 501),
  );
  return hono;
}
