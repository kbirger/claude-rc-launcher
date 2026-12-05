import type { Hono } from "hono";
import {
  remoteAction,
  remoteDelete,
  remoteFolders,
  remoteList,
  remoteLogs,
  remoteMakeFolder,
  remoteRestart,
  remoteSettings,
  remoteSettingsHelp,
  remoteStart,
  remoteUsers,
} from "./handlers/instanceRoutes";
import type { RemoteVariables } from "./handlers/remote";

/** The routes of the instances of a node: lifecycle, settings and folders. */
export function instanceRoutes(remote: Hono<{ Variables: RemoteVariables }>): void {
  remote.get("/instances", remoteList);
  remote.post("/instances", remoteStart);
  remote.delete("/instances/:id", remoteDelete);
  remote.post("/instances/:id/pause", remoteAction("pause"));
  remote.post("/instances/:id/resume", remoteAction("resume"));
  remote.post("/instances/:id/restart", remoteRestart);
  remote.patch("/instances/:id", remoteSettings);
  remote.get("/instance-settings", remoteSettingsHelp);
  remote.get("/instances/:id/logs", remoteLogs);
  remote.get("/fs", remoteFolders);
  remote.get("/users", remoteUsers);
  remote.post("/fs/mkdir", remoteMakeFolder);
}
