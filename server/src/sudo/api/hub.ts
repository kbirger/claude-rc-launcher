import { Hono } from "hono";
import type { Context, MiddlewareHandler } from "hono";
import { HttpError } from "../../shared/HttpError";
import { NOT_SET_UP } from "../hub/SudoService";
import type { SudoService } from "../hub/SudoService";

// The routes of sudo approval on the hub. They only parse a request, call the service and map the result.
// - `sudoApi` is mounted at `/sudo` of the browser API and of the CLI API: `GET /requests` lists the pending requests
//   (no verifier, and the nonce only inside the `link` that Open uses, never shown as text) and
//   `POST /requests/:id/deny` refuses one. Both need the admin role (`roles.ts`).
// - `sudoPages` is mounted at `/sudo` of the app root. `GET /callback` is where authentik sends the browser back. It has
//   no hub login, like `/auth`: the state of the request is the proof. `GET /open/:id` is the target of the push. It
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
    if (!service) return context.html(page(`Not approved: ${NOT_SET_UP}`), 404);
    const result = await service.callback(new URL(context.req.url));
    if (result.ok) return context.html(page("Approved. The command runs now. You can close this page."));
    return context.html(page(`Not approved: ${result.error}`), 400);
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
