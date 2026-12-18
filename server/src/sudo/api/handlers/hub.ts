import type { Context, Handler } from "hono";
import { deleteCookie, getCookie } from "hono/cookie";
import { APP_STEP_COOKIE, appStepLink } from "../../../auth";
import { HttpError } from "../../../shared/HttpError";
import { readObject } from "../../../shared/requests";
import { GONE, NO_TICKET, NOT_SET_UP, SIGN_IN_FAILED, UNKNOWN } from "../../hub/SudoService";
import type { SudoService } from "../../hub/SudoService";

/** What the router of the API puts on the context. */
export interface SudoVariables {
  sudoService: SudoService | undefined;
  /** The name of the user of the request. */
  sudoUser: (context: Context) => string;
}

/** What the router of the pages puts on the context. */
export interface SudoPageVariables {
  sudoPageService: SudoService | undefined;
}

type Route = Handler<{ Variables: SudoVariables }>;

type PageRoute = Handler<{ Variables: SudoPageVariables }>;

/** The result code that the callback puts in the link to the app, for each error of the service. Others are `failed`. */
const RESULT_CODES: Record<string, string> = {
  [NOT_SET_UP]: "off",
  [UNKNOWN]: "ended",
  [SIGN_IN_FAILED]: "sign-in",
  [GONE]: "gone",
  [NO_TICKET]: "no-ticket",
};

/** The status of each error of a device ticket. Others are 400: the ticket is not a signed token or not for the request. */
const TICKET_STATUS: Record<string, 409 | 410 | 502> = {
  [UNKNOWN]: 409,
  [GONE]: 410,
  [NO_TICKET]: 502,
};

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

/** Escapes a value for HTML text and attributes. */
const escapeHtml = (value: string): string => value.replace(/[&<>"']/g, (char) => ESCAPES[char]);

const page = (message: string): string =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">` +
  `<title>Sudo approval</title></head><body><p>${escapeHtml(message)}</p></body></html>`;

export const listRequests: Route = (context) => context.json(context.var.sudoService?.requests() ?? []);

export const denyRequest: Route = async (context) => {
  const service = context.var.sudoService;
  if (!service) throw new HttpError(404, NOT_SET_UP);
  if (!(await service.deny(context.req.param("id") ?? "", context.var.sudoUser(context))))
    throw new HttpError(404, "unknown or finished request");

  return context.body(null, 204);
};

/** The `ticket` string of a JSON body. */
export async function ticketOf(context: Context): Promise<string> {
  const { ticket } = await readObject(context);
  if (typeof ticket !== "string") throw new HttpError(400, "ticket must be a string");

  return ticket;
}

/** A trusted device approved a request: its ticket goes to the node. The first valid ticket wins. */
export const deviceTicket: Route = async (context) => {
  const service = context.var.sudoService;
  if (!service) throw new HttpError(404, NOT_SET_UP);
  const result = await service.deviceTicket(context.req.param("id") ?? "", await ticketOf(context));
  if (!result.ok) throw new HttpError(TICKET_STATUS[result.error] ?? 400, result.error);

  return context.body(null, 204);
};

/**
 * Where a callback ends: Access requests with the code, or the Android app when the app opened this tab for the step
 * (spec 2026-12-16, decision 6). The app knows only the step results `done` and `failed`; the page reloads the
 * request lists to show the rest.
 */
function resultPage(context: Context, code: string): string {
  const step = getCookie(context, APP_STEP_COOKIE);
  if (!step) return `/access?sudo=${code}`;
  deleteCookie(context, APP_STEP_COOKIE, { path: "/" });
  return appStepLink(step, code === "approved" ? "done" : "failed");
}

export const signInCallback: PageRoute = async (context) => {
  // The URL holds the code: no cache, and no referrer to any other page.
  context.header("Cache-Control", "no-store");
  context.header("Referrer-Policy", "no-referrer");
  const service = context.var.sudoPageService;
  const result = service ? await service.callback(new URL(context.req.url)) : { ok: false as const, error: NOT_SET_UP };
  // Back to the access requests in the app, so that the owner does not have to go back through the authentik pages.
  // The link holds a fixed code only: the app chooses the text, so a made-up link cannot show any other text.
  const code = result.ok ? "approved" : (RESULT_CODES[result.error] ?? "failed");

  return context.redirect(resultPage(context, code), 303);
};

export const openRequest: PageRoute = (context) => {
  const service = context.var.sudoPageService;
  if (!service) return context.html(page(NOT_SET_UP), 404);
  const result = service.open(context.req.param("id") ?? "");
  if ("error" in result) return context.html(page(result.error), result.status);
  context.header("Cache-Control", "no-store");
  context.header("Referrer-Policy", "no-referrer");

  return context.redirect(result.link, 302);
};
