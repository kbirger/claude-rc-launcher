import type { Hono } from "hono";
import {
  remoteClone,
  remoteCloneStatus,
  remoteLogin,
  remoteLoginStatus,
  remoteNode,
  remoteRepos,
  remoteUpdate,
} from "./handlers/nodeRoutes";
import type { RemoteVariables } from "./handlers/remote";

/** The node itself, its update, and the clone and the GitHub login that the node runs for a user. */
export function nodeRoutes(remote: Hono<{ Variables: RemoteVariables }>): void {
  remote.get("/node", remoteNode);
  remote.post("/update", remoteUpdate);
  remote.post("/clone", remoteClone);
  remote.get("/clone/:id", remoteCloneStatus);
  remote.get("/github/repos", remoteRepos);
  remote.post("/github/login", remoteLogin);
  remote.get("/github/login/:id", remoteLoginStatus);
}
