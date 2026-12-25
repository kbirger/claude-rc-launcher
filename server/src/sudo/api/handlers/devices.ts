import type { Context, Handler } from "hono";
import { HttpError } from "../../../shared/HttpError";
import { isObject, readObject } from "../../../shared/requests";
import { publicChange } from "../../hub/changeView";
import {
  CHANGE_WAITS,
  ChangeRefused,
  NO_SUCH_CHANGE,
  NO_SUDO_NODES,
  NOT_ENROLLED,
  NOTHING_MISSING,
  UNKNOWN_CHANGE,
} from "../../hub/SudoChangeService";
import type { AddInput, SudoChangeService } from "../../hub/SudoChangeService";
import type { ChangeRecord } from "../../hub/SudoDeviceStore";
import { NOT_SET_UP } from "../../hub/SudoService";
import { ticketOf } from "./hub";

// The device changes of the hub's sudo: the enrolled devices, a new add or removal, and the approval or refusal of a
// change. A change never leaves the hub with its ticket.

/** What the router of the API puts on the context for these handlers. */
export interface SudoDevicesVariables {
  sudoChanges: SudoChangeService | undefined;
  /** The name of the user of the request. */
  sudoUser: (context: Context) => string;
}

type Route = Handler<{ Variables: SudoDevicesVariables }>;

/** The status of a refusal that is about the state of the hub. Others are 400: the input is wrong. */
const REFUSAL_STATUS: Record<string, 404 | 409 | 422> = {
  [CHANGE_WAITS]: 409,
  [NO_SUDO_NODES]: 422,
  [NOT_ENROLLED]: 404,
  [NOTHING_MISSING]: 409,
};

/** The status of an approval that is not about the ticket. Others are 400: the ticket is wrong. */
const APPROVAL_STATUS: Record<string, 404 | 409> = {
  [NO_SUCH_CHANGE]: 404,
  [UNKNOWN_CHANGE]: 409,
};

function changesOf(context: { var: SudoDevicesVariables }): SudoChangeService {
  const changes = context.var.sudoChanges;
  if (!changes) throw new HttpError(404, NOT_SET_UP);

  return changes;
}

/** A refusal of a begin becomes its status (409 for a conflict with the nodes); any other failure stays a server error. */
function refusal(error: unknown): unknown {
  if (!(error instanceof ChangeRefused)) return error;

  return new HttpError(error.conflict ? 409 : (REFUSAL_STATUS[error.message] ?? 400), error.message);
}

/** A begun change: 201 with the change, without its ticket. */
async function begun(context: Context, change: Promise<ChangeRecord>): Promise<Response> {
  try {
    return context.json(publicChange(await change), 201);
  } catch (error) {
    throw refusal(error);
  }
}

/** The add of `POST /devices`: `{ name, approver?, key }`. The approver is the admin when the body has none. */
async function addInputOf(context: Context, user: string): Promise<AddInput> {
  const { name, approver = user, key } = await readObject(context);
  if (typeof name !== "string" || typeof approver !== "string")
    throw new HttpError(400, "name and approver must be strings");
  if (!isObject(key)) throw new HttpError(400, "key must be a JWK object");

  return { name, approver, key };
}

export const listDevices: Route = (context) => context.json(changesOf(context).overview());

export const addDevice: Route = async (context) => {
  const changes = changesOf(context);
  const user = context.var.sudoUser(context);

  return begun(context, changes.beginAdd(await addInputOf(context, user), user));
};

/** Begins an add of an enrolled device for the nodes that miss it: 201 with the change. */
export const catchUpDevice: Route = (context) =>
  begun(context, changesOf(context).beginCatchUp(context.req.param("kid") ?? "", context.var.sudoUser(context)));

export const removeDevice: Route = (context) =>
  begun(context, changesOf(context).beginRemove(context.req.param("kid") ?? "", context.var.sudoUser(context)));

/** A trusted device approved a change: 204; 404 for an unknown change, 409 when it is not pending, 400 for a bad ticket. */
export const changeTicket: Route = async (context) => {
  const changes = changesOf(context);
  const result = await changes.approve(context.req.param("id") ?? "", await ticketOf(context), "device");
  if (!result.ok) throw new HttpError(APPROVAL_STATUS[result.error] ?? 400, result.error);

  return context.body(null, 204);
};

export const denyChange: Route = async (context) => {
  const changes = changesOf(context);
  if (!(await changes.deny(context.req.param("id") ?? "", context.var.sudoUser(context))))
    throw new HttpError(404, UNKNOWN_CHANGE);

  return context.body(null, 204);
};
