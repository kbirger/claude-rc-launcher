import type { Context } from "hono";
import type { Instances } from "../../../instances";
import { HttpError } from "../../../shared/HttpError";
import type { PinnedRoot } from "../../PinnedRoot";
import type { Session } from "../../Session";
import type { ClaudeHome } from "../../SessionBackground";
import type { SessionCatalog } from "../../SessionCatalog";
import { SESSION_ID } from "../../transcript";

/** An instance id: exactly 12 lowercase hex characters, for example "0123456789ab". */
const ID_RE = /^[0-9a-f]{12}$/;

/**
 * The lookups that every route of an instance's sessions starts with: the instance folder (400 for a bad id, 501 for a
 * host without sessions), the session found again from its transcript (400 for a bad id, 404 when there is none) and the
 * checked real root of that session.
 */
export function sessionLookup(instances: Instances, catalog: Pick<SessionCatalog, "instance">) {
  async function home(context: Context): Promise<ClaudeHome> {
    const id = context.req.param("id") ?? "";
    if (!ID_RE.test(id)) throw new HttpError(400, "invalid instance id");
    if (!instances.claudeHome) throw new HttpError(501, "sessions are not available on this host");

    return instances.claudeHome(id);
  }

  /** The session the request names, found again from its transcript on every request. */
  async function sessionOf(context: Context): Promise<Session> {
    const target = await home(context);
    const sessionId = context.req.param("sid") ?? "";
    if (!SESSION_ID.test(sessionId)) throw new HttpError(400, "invalid session id");
    const session = await catalog.instance(target).find(sessionId);
    if (!session) throw new HttpError(404, "session not found");

    return session;
  }

  /** The checked real root of the session the request names. */
  async function pinnedOf(context: Context): Promise<PinnedRoot> {
    return (await sessionOf(context)).open();
  }

  return { home, sessionOf, pinnedOf };
}
