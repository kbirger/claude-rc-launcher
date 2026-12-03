import { Hono } from "hono";
import type { ErrorHandler } from "hono";
import type { SudoNodeOptions } from "../node/types";
import { sudoNodeApi } from "./node";

/**
 * The sudo routes of the host `local`, in the hub process: the same router as a node has, under `/api/sudo`. The hub
 * wraps it in an in-process client (`localHostClient` of ssh/api/local.ts) to reach its own broker. `onError` is the
 * error handler of the app, so that a local call answers as a call to a node does.
 */
export function sudoLocalRouter(options: SudoNodeOptions, onError: ErrorHandler): Hono {
  const api = new Hono();
  api.route("/sudo", sudoNodeApi(options));
  const router = new Hono();
  router.route("/api", api);
  router.onError(onError);
  return router;
}
