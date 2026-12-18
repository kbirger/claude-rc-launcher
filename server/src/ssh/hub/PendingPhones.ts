import { randomInt } from "node:crypto";
import { TargetError } from "../TargetStore";

/** How long a phone waits for the owner to confirm it. */
export const PHONE_WAIT_MS = 10 * 60_000;
const MAX_PHONES = 3;
const CODE_RANGE = 1_000_000;

interface Phone {
  name: string;
  code: string;
  /** A copy of the device secret. The request bytes are zeroed when the request ends, so the entry keeps its own. */
  secret: Uint8Array;
  expiresAt: number;
}

/** A waiting phone as the owner sees it: no secret. */
export interface PendingPhone {
  id: string;
  name: string;
  code: string;
  expiresAt: string;
}

/**
 * The phones that wait for the owner to confirm them as unlock slots of the vault (decision 4 of
 * `docs/superpowers/specs/2026-12-15-android-approver-app-design.md`). Each entry holds a copy of the phone's device
 * secret and a 6 digit code that the owner compares with the phone. The copy is zeroed when the entry is confirmed,
 * when it expires after 10 minutes, and when it is dropped. At most 3 phones wait at once.
 */
export class PendingPhones {
  private readonly phones = new Map<string, Phone>();

  /** `now` is for tests. */
  constructor(private readonly now: () => number = Date.now) {}

  /** Throws `TargetError` 409 when 3 phones wait already. */
  needRoom(): void {
    this.sweep();
    if (this.phones.size >= MAX_PHONES) throw new TargetError(409, "3 phones are waiting already");
  }

  /** Keeps a copy of the secret under the id of the pending slot, and gives the code. */
  add(id: string, name: string, secret: Uint8Array): string {
    this.needRoom();
    const code = randomInt(0, CODE_RANGE).toString().padStart(6, "0");
    this.phones.set(id, { name, code, secret: new Uint8Array(secret), expiresAt: this.now() + PHONE_WAIT_MS });
    // The sweep also runs on every call. The timer zeroes a secret that no call would reach.
    setTimeout(() => {
      this.sweep();
    }, PHONE_WAIT_MS + 1000).unref();
    return code;
  }

  /** The secret of a waiting phone. Throws `TargetError` 404 for an unknown or expired id. */
  secretOf(id: string): Uint8Array {
    this.sweep();
    const phone = this.phones.get(id);
    if (!phone) throw new TargetError(404, "no phone waits with this id");
    return phone.secret;
  }

  /** Drops a phone and zeroes its secret. */
  remove(id: string): void {
    this.phones.get(id)?.secret.fill(0);
    this.phones.delete(id);
  }

  list(): PendingPhone[] {
    this.sweep();
    return [...this.phones].map(([id, phone]) => ({
      id,
      name: phone.name,
      code: phone.code,
      expiresAt: new Date(phone.expiresAt).toISOString(),
    }));
  }

  private sweep(): void {
    const now = this.now();
    for (const [id, phone] of this.phones) if (phone.expiresAt <= now) this.remove(id);
  }
}
