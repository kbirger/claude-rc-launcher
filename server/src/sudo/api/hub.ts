import { Hono } from "hono";
import type { Context, MiddlewareHandler } from "hono";
import { HttpError } from "../../shared/HttpError";
import { GONE, NO_TICKET, NOT_SET_UP, SIGN_IN_FAILED, UNKNOWN } from "../hub/SudoService";
import type { SudoService } from "../hub/SudoService";

// The routes of sudo approval on the hub. They only parse a request, call the service and map the result.
// - `sudoApi` is mounted at `/sudo` of the browser API and of the CLI API: `GET /requests` lists the pending requests
//   (no verifier, and the nonce only inside the `link` that Open uses, never shown as text) and
//   `POST /requests/:id/deny` refuses one. Both need the admin role (`roles.ts`).
// - `sudoPages` is mounted at `/sudo` of the app root. `GET /callback` is where authentik sends the browser back. It has
//   no hub login, like `/auth`: the state of the request is the proof. It redirects to Access requests with a result code. `GET /open/:id` is the target of the push. It
//   needs the hub login and the admin role, and redirects to the authentik link of the request.
// Without a service (a hub with no sudo wiring) the list is empty and the other routes answer 404.

export interface SudoApiOptions {
  service?: SudoService | undefined;
  /** The name of the user of the request. */
  user: (context: Context) => string;
}

export interface SudoPagesOptions {
  service?: SudoService | undefined;
  /** The hub login, then the admin check, in this order. They guard `/open/:id` only. */
  guards: [MiddlewareHandler, MiddlewareHandler];
}

/** The result code that the callback puts in the link to the app, for each error of the service. Others are `failed`. */
const RESULT_CODES: Record<string, string> = {
  [NOT_SET_UP]: "off",
  [UNKNOWN]: "ended",
  [SIGN_IN_FAILED]: "sign-in",
  [GONE]: "gone",
  [NO_TICKET]: "no-ticket",
};

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

/** Escapes a value for HTML text and attributes. */
const escapeHtml = (value: string): string => value.replace(/[&<>"']/g, (char) => ESCAPES[char]);

const page = (message: string): string =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">` +
  `<title>Sudo approval</title></head><body><p>${escapeHtml(message)}</p></body></html>`;

export function sudoApi(options: SudoApiOptions): Hono {
  const { service } = options;
  const app = new Hono();

  app.get("/requests", (context) => context.json(service ? service.list() : []));

  app.post("/requests/:id/deny", async (context) => {
    if (!service) throw new HttpError(404, NOT_SET_UP);
    if (!(await service.deny(context.req.param("id"), options.user(context))))
      throw new HttpError(404, "unknown or finished request");
    return context.body(null, 204);
  });

  return app;
}

export function sudoPages(options: SudoPagesOptions): Hono {
  const { service } = options;
  const app = new Hono();

  app.get("/callback", async (context) => {
    // The URL holds the code: no cache, and no referrer to any other page.
    context.header("Cache-Control", "no-store");
    context.header("Referrer-Policy", "no-referrer");
    const result = service
      ? await service.callback(new URL(context.req.url))
      : { ok: false as const, error: NOT_SET_UP };
    // Back to the access requests in the app, so that the owner does not have to go back through the authentik pages.
    // The link holds a fixed code only: the app chooses the text, so a made-up link cannot show any other text.
    const code = result.ok ? "approved" : (RESULT_CODES[result.error] ?? "failed");
    return context.redirect(`/access?sudo=${code}`, 303);
  });

  app.get("/open/:id", ...options.guards, (context) => {
    if (!service) return context.html(page(NOT_SET_UP), 404);
    const link = service.link(context.req.param("id"));
    if (!link) return context.html(page("This sudo request has ended or is not ready yet."), 404);
    context.header("Cache-Control", "no-store");
    context.header("Referrer-Policy", "no-referrer");
    return context.redirect(link, 302);
  });

  return app;
}
