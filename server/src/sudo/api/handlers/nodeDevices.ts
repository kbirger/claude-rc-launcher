import type { Handler } from "hono";
import { HttpError } from "../../../shared/HttpError";
import { readObject } from "../../../shared/requests";
import type { ElevateSigners } from "../../node/signers";

/** What the router puts on the context for these handlers. Missing: the node has no signers. */
export interface SudoSignersVariables {
  sudoSigners: ElevateSigners | undefined;
}

type Route = Handler<{ Variables: SudoSignersVariables }>;

function signersOf(context: { var: SudoSignersVariables }): ElevateSigners {
  const signers = context.var.sudoSigners;
  if (!signers) throw new HttpError(404, "this node has no signers");

  return signers;
}

export const getSigners: Route = async (context) => {
  const list = await signersOf(context).list();
  if (!list) throw new HttpError(404, "the elevate helper is missing or not set up");

  return context.json(list);
};

export const applyDevices: Route = async (context) => {
  const signers = signersOf(context);
  const body = await readObject(context);
  if (typeof body.ticket !== "string" || body.ticket === "") throw new HttpError(400, "ticket must be a text");

  // An error of the helper is still a 200: the hub records it.
  return context.json(await signers.apply(body.ticket));
};
