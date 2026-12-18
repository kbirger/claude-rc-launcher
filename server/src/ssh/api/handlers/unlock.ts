import type { Handler } from "hono";
import { HttpError } from "../../../shared/HttpError";
import { readObject } from "../../../shared/requests";
import { recoveryCode } from "../hubrequests";
import { parseNewSlot, parseSeedProof, parseSlotBegin, phoneName } from "../unlockrequests";
import type { SshHubVariables } from "./hub";

// The handlers of the unlock slots: the setup, the slots, the rotation, the recovery and the move from `keys.json`.
// Each one parses the body, calls one method of `SshUnlockService` and maps the result.

type Route = Handler<{ Variables: SshHubVariables }>;

/**
 * `GET /unlock`: the salt of each slot, or of each key of `keys.json`, for a client that makes an unlock, and the phones
 * that wait for a confirm.
 */
export const unlockInfo: Route = (context) => context.json(context.var.sshUnlockSlots.unlockInfo());

/** `POST /unlock/slots/pending`: a phone asks to join the vault. The answer is its slot id and the code to compare. */
export const pendPhone: Route = async (context) => {
  const body = await readObject(context);
  const name = phoneName(body);
  const secret = context.var.sshUnlock.secret(context, body.secret, "secret");
  return context.json(context.var.sshUnlockSlots.pendPhone(name, secret, context.var.sshUser(context)));
};

/** `POST /unlock/slots/:id/confirm`: the owner confirms a waiting phone with an existing slot. */
export const confirmPhone: Route = async (context) => {
  const body = await readObject(context);
  const unlock = context.var.sshUnlock.parse(context, body.unlock);
  const id = context.req.param("id") ?? "";
  const made = await context.var.sshUnlockSlots.confirmPhone(id, unlock, context.var.sshUser(context));
  return context.json({ slot: made, slots: context.var.sshKeys.slots() });
};

/** `POST /unlock/slots/begin`: the id and the salt of a new slot. It works before the setup too. */
export const beginSlot: Route = async (context) => {
  const { type, name } = parseSlotBegin(await readObject(context));
  return context.json(context.var.sshUnlockSlots.beginSlot(type, name));
};

/** `POST /setup`: the vault and its first slot. The recovery code is in the answer, once. */
export const setUpSsh: Route = async (context) => {
  const body = await readObject(context);
  const slot = parseNewSlot(context, body, context.var.sshUnlock);
  const settingUp = context.var.sshSettingUp;
  if (context.var.sshKeys.isSetUp() || settingUp.busy) throw new HttpError(409, "SSH access is set up already");
  settingUp.busy = true;

  try {
    const answer = await context.var.sshUnlockSlots.setup(slot, context.var.sshUser(context));
    context.header("cache-control", "no-store");
    return context.json(answer);
  } finally {
    settingUp.busy = false;
  }
};

/** `POST /recovery/begin`: the recovery code opens the vault, and the new slot becomes the only one. */
export const beginRecovery: Route = async (context) => {
  const body = await readObject(context);
  const input = { code: recoveryCode(body), slot: parseNewSlot(context, body, context.var.sshUnlock) };
  return context.json({ slot: await context.var.sshUnlockSlots.recover(input, context.var.sshUser(context)) });
};

/** `POST /unlock/slots`: a new slot, with the unlock of an existing one. */
export const addSlot: Route = async (context) => {
  const body = await readObject(context);
  const slot = parseNewSlot(context, body, context.var.sshUnlock);
  const unlock = context.var.sshUnlock.parse(context, body.unlock);
  const made = await context.var.sshUnlockSlots.addSlot({ slot, unlock }, context.var.sshUser(context));
  return context.json({ slot: made, slots: context.var.sshKeys.slots() });
};

/** `DELETE /unlock/slots/:id`, with the unlock of another slot. */
export const removeSlot: Route = async (context) => {
  const body = await readObject(context);
  const unlock = context.var.sshUnlock.parse(context, body.unlock);
  await context.var.sshUnlockSlots.removeSlot(context.req.param("id") ?? "", unlock, context.var.sshUser(context));
  return context.json({ slots: context.var.sshKeys.slots() });
};

/** `POST /unlock/rotate`: a new vault key. Every other slot goes, and every active grant ends. */
export const rotateVault: Route = async (context) => {
  const body = await readObject(context);
  await context.var.sshUnlockSlots.rotate(
    context.var.sshUnlock.parse(context, body.unlock),
    context.var.sshUser(context),
  );
  return context.json({ slots: context.var.sshKeys.slots() });
};

/** `POST /unlock/migrate`: moves `keys.json` to the vault, with its first slot. */
export const migrateVault: Route = async (context) => {
  const body = await readObject(context);
  const input = {
    proof: parseSeedProof(context, body, context.var.sshUnlock),
    slot: parseNewSlot(context, body, context.var.sshUnlock),
  };
  return context.json({ slot: await context.var.sshUnlockSlots.migrate(input, context.var.sshUser(context)) });
};
