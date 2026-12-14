/**
 * `wrong-unlock`: the secret does not open the key. `no-key`: no key for the target. `not-set-up`: no unlock method yet.
 * `already-set-up`: `setup` ran before. `wrong-recovery-code`: the recovery code is not the one of this hub, or does not
 * open the key. `needs-rewrap`: a recovery changed the unlock method, and the key is not sealed under the new one yet.
 * `no-slot`: no unlock slot matches the unlock. `last-slot`: the last unlock slot cannot be removed. `slot-refused`: a
 * new unlock slot breaks a limit or does not open the vault. `needs-migration`: the hub still uses `keys.json`.
 */
export class KeyError extends Error {
  constructor(
    readonly code:
      | "wrong-unlock"
      | "no-key"
      | "not-set-up"
      | "bad-recovery-key"
      | "already-set-up"
      | "wrong-recovery-code"
      | "needs-rewrap"
      | "no-slot"
      | "last-slot"
      | "slot-refused"
      | "needs-migration",
    message: string,
  ) {
    super(message);
    this.name = "KeyError";
  }
}
