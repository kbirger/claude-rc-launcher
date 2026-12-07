import { X509Certificate, createHash } from "node:crypto";
import { isIP } from "node:net";
import tls from "node:tls";
import type { PeerCertificate } from "node:tls";

export interface PeekedCert {
  pem: string;
  fingerprint: string;
  names: string[];
  subject: string;
  notAfter: string;
}

export class PeekError extends Error {
  constructor(public reason: "unreachable" | "timeout" | "no certificate") {
    super(reason);
    this.name = "PeekError";
  }
}

const toPem = (der: Buffer) =>
  `-----BEGIN CERTIFICATE-----\n${
    der
      .toString("base64")
      .match(/.{1,64}/g)
      ?.join("\n") ?? ""
  }\n-----END CERTIFICATE-----\n`;

/**
 * Reads the certificate that a node presents, so that a user can pin it after comparing the fingerprint.
 *
 * SECURITY: this is the only place where the hub connects without validating the peer. It completes the TLS
 * handshake, writes nothing, and closes the socket. The result must never be used to send a request. The hub
 * trusts the certificate only after the user typed a matching fingerprint.
 */
export function peekCertificate(options: {
  url: string;
  serverName?: string;
  timeoutMs?: number;
}): Promise<PeekedCert> {
  const parsedUrl = new URL(options.url);
  const host = parsedUrl.hostname.replace(/^\[|\]$/g, "");
  const servername = options.serverName ?? (isIP(host) ? undefined : host);
  return new Promise((resolve, reject) => {
    let done = false;

    const finish = (fn: () => void) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      fn();
    };

    const socket = tls.connect({
      host,
      port: Number(parsedUrl.port || 443),
      ...(servername ? { servername } : {}),
      rejectUnauthorized: false, // see the comment above: handshake only, nothing is sent
    });
    // Raw timer: a one-shot time limit of this call, cleared when the call ends. No poll, so no stop().
    const timer = setTimeout(() => {
      finish(() => {
        reject(new PeekError("timeout"));
      });
    }, options.timeoutMs ?? 5_000);
    socket.once("secureConnect", () => {
      // A socket without a certificate gives an empty object, or nothing.
      const peer = socket.getPeerCertificate(true) as Partial<PeerCertificate> | null;

      if (!peer?.raw) {
        finish(() => {
          reject(new PeekError("no certificate"));
        });
        return;
      }

      const raw = Buffer.from(peer.raw);
      const x509Certificate = new X509Certificate(raw);
      const names = (x509Certificate.subjectAltName ?? "")
        .split(/,\s*/)
        .map((part) => /^(?:DNS|IP Address):(.+)$/.exec(part)?.[1])
        .filter((item): item is string => !!item);
      finish(() => {
        resolve({
          pem: toPem(raw),
          fingerprint: `sha256:${createHash("sha256").update(raw).digest("hex")}`,
          names,
          subject: x509Certificate.subject.replace(/\n/g, ", "),
          notAfter: new Date(x509Certificate.validTo).toISOString(),
        });
      });
    });
    socket.once("error", () => {
      finish(() => {
        reject(new PeekError("unreachable"));
      });
    });
  });
}
