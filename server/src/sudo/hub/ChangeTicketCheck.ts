import { createPublicKey, verify } from "node:crypto";
import type { SignerSummary } from "./SignerCache";
import type { ChangeRecord, EnrolledDevice } from "./SudoDeviceStore";
import { ticketParts } from "./ticket";

// The check of a device ticket before the hub keeps it for a change. A node refuses a ticket of a key it does not
// trust, and a refusal is never retried, so the change would be used up. The hub therefore refuses such a ticket
// early and leaves the change pending. The nodes still decide trust: this only saves the owner a lost change.

export interface ChangeTicketCheckDeps {
  /** An enrolled device by its id. The hub holds its public key. */
  device: (kid: string) => EnrolledDevice | undefined;
  /** What a host last reported. `null`: no sudo. `undefined`: the host never answered. */
  summary: (hostId: string) => SignerSummary | null | undefined;
}

const DEVICE_ISSUER = "claude-rc-device";
const DEVICE_AUDIENCE = "claude-rc-elevate";
export const NOT_ES256 = "the ticket is not signed with ES256 (and no crit)";

/** True for the algorithm ES256 exactly and no `crit` member at all. */
function isPlainEs256(header: Record<string, unknown>): boolean {
  // The node refuses a header with a `crit` member of any value, also an empty list.
  return header.alg === "ES256" && !("crit" in header);
}

/** The audience as the node takes it: the string, or a list with exactly that one element. */
function audienceIs(aud: unknown): boolean {
  return Array.isArray(aud) ? aud.length === 1 && aud[0] === DEVICE_AUDIENCE : aud === DEVICE_AUDIENCE;
}

export class ChangeTicketCheck {
  constructor(private readonly deps: ChangeTicketCheckDeps) {}

  /** Why the hub refuses the device ticket for a change, or undefined when it may keep it. */
  error(change: Pick<ChangeRecord, "hosts">, ticket: string): string | undefined {
    const { header } = ticketParts(ticket);
    const { kid } = header;
    // The node takes exactly ES256 and no crit (elevate/internal/ticket/ticket.go): it refuses anything else for good.
    if (!isPlainEs256(header)) return NOT_ES256;
    if (typeof kid !== "string" || kid === "") return "the ticket names no key";
    const device = this.deps.device(kid);
    if (device) return deviceError(device, ticket);

    return this.nodeKnows(change, kid) ? undefined : `no node trusts the key ${kid}`;
  }

  /** True when a target host reports the kid, or cannot be judged (no kids list, or it never answered). */
  private nodeKnows(change: Pick<ChangeRecord, "hosts">, kid: string): boolean {
    return Object.keys(change.hosts).some((hostId) => {
      const summary = this.deps.summary(hostId);
      if (summary === null) return false;

      return summary?.kids === undefined || summary.kids.includes(kid);
    });
  }
}

/** Why an enrolled device does not stand behind a ticket: its signature, then its approver and audience. */
function deviceError(device: EnrolledDevice, ticket: string): string | undefined {
  if (!signatureHolds(device, ticket)) return `the ticket signature does not match device ${device.kid}`;
  const { claims } = ticketParts(ticket);
  const right = claims.iss === DEVICE_ISSUER && audienceIs(claims.aud) && claims.sub === device.approver;

  return right ? undefined : `the ticket is not for the approver of device ${device.kid}`;
}

/** True when the ES256 signature (raw r and s) is of the device key. */
function signatureHolds(device: EnrolledDevice, ticket: string): boolean {
  const [header, claims, signature] = ticket.split(".");

  try {
    const key = createPublicKey({ key: device.key, format: "jwk" });

    return verify(
      "sha256",
      Buffer.from(`${header}.${claims}`),
      { key, dsaEncoding: "ieee-p1363" },
      Buffer.from(signature, "base64url"),
    );
  } catch {
    return false;
  }
}
