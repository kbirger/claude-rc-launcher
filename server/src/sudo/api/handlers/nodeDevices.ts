import type { Handler } from "hono";
import { HttpError } from "../../../shared/HttpError";
import { readObject } from "../../../shared/requests";
import type { ElevateSigners } from "../../node/signers";

/** What the router puts on the context for these handlers. Missing: the node has no signers. */
export interface SudoSignersVariables {
  sudoSigners: ElevateSigners | undefined;
}

type Route = Handler<{ Variables: SudoSignersVariables }>;

/** A ticket is a compact JWS: three base64url parts with dots. The helper checks the rest. */
const TICKET_FORM = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const MAX_TICKET = 16_384;

function signersOf(context: { var: SudoSignersVariables }): ElevateSigners {
  const signers = context.var.sudoSigners;
  if (!signers) throw new HttpError(404, "this node has no signers");

  return signers;
}

/** The status of a listing without signers: 404, the node has no sudo; 503, the helper cannot answer now. */
const NO_LIST_STATUS = { none: 404, unavailable: 503 } as const;

export const getSigners: Route = async (context) => {
  const listing = await signersOf(context).list();
  if (listing.kind !== "signers") throw new HttpError(NO_LIST_STATUS[listing.kind], listing.reason);

  return context.json(listing.list);
};

export const applyDevices: Route = async (context) => {
  const signers = signersOf(context);
  const body = await readObject(context);
  const { ticket } = body;
  if (typeof ticket !== "string" || ticket.length > MAX_TICKET || !TICKET_FORM.test(ticket))
    throw new HttpError(400, "ticket must be a signed token of at most 16384 characters");

  // An error of the helper is still a 200. The hub records it when it has `refused: true`, and tries again otherwise.
  return context.json(await signers.apply(ticket));
};
