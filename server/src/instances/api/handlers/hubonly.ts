import type { Handler } from "hono";
import { HttpError } from "../../../shared/HttpError";
import { NO_SESSIONS_HERE } from "../../noinstances";

/** Every instance, session and folder route of a hub that runs no sessions. */
export const noSessionsHere: Handler = () => {
  throw new HttpError(404, NO_SESSIONS_HERE);
};
