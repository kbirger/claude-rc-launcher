import type { Hono } from "hono";
import type { RemoteVariables } from "./handlers/remote";
import {
  remoteBackground,
  remoteDownload,
  remoteFile,
  remoteFiles,
  remoteSessionRead,
  remoteSessions,
  remoteStop,
} from "./handlers/sessionRoutes";

/** The routes of the sessions of an instance. */
export function sessionRoutes(remote: Hono<{ Variables: RemoteVariables }>): void {
  remote.get("/instances/:id/sessions", remoteSessions);

  for (const what of ["touched", "blocked", "changed"] as const) {
    remote.get(`/instances/:id/sessions/:sid/${what}`, remoteSessionRead(what));
  }

  remote.get("/instances/:id/sessions/:sid/files", remoteFiles);
  remote.get("/instances/:id/sessions/:sid/file", remoteFile);
  remote.post("/instances/:id/sessions/:sid/background", remoteBackground);
  remote.post("/instances/:id/sessions/:sid/stop", remoteStop);
  remote.get("/instances/:id/sessions/:sid/download", remoteDownload);
}
