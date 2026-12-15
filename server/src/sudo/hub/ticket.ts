import { isObject } from "../../shared/requests";

// The checks that the hub makes on a ticket before it carries it: an ID token of authentik or a device ticket. The
// hub checks no signature: the helper on the node does.

/** A ticket is a compact JWS: three base64url parts with dots. */
const TICKET_FORM = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const MAX_TICKET = 16_384;

export const NOT_A_TICKET = "the ticket is not a signed token";

/** True for a compact JWS of at most 16384 characters. */
export function isTicketForm(ticket: string): boolean {
  return ticket.length <= MAX_TICKET && TICKET_FORM.test(ticket);
}

/**
 * The `nonce` of the payload of a ticket (part 2, base64url JSON), with no check of the signature. The hub uses it to
 * tie a ticket to its request or change, so that a ticket of another request cannot end one.
 */
export function ticketNonce(ticket: string): unknown {
  return ticketParts(ticket).claims.nonce;
}

/** The header and the claims of a ticket as objects, with no check of the signature. A part that is no object is `{}`. */
export function ticketParts(ticket: string): { header: Record<string, unknown>; claims: Record<string, unknown> } {
  const [header, claims] = ticket.split(".");

  return { header: partOf(header), claims: partOf(claims) };
}

function partOf(part: string | undefined): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(Buffer.from(part ?? "", "base64url").toString("utf8"));

    return isObject(value) ? value : {};
  } catch {
    return {};
  }
}
