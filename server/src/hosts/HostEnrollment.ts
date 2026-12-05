import { isIP } from "node:net";
import { hostUrlProblem } from "../config";
import type { HostConfig } from "../config";
import { HOST_ID_RE } from "../shared/hostid";
import { HttpError } from "../shared/HttpError";
import { PeekError, peekCertificate } from "./certpeek";
import { HostError } from "./client";
import type { HostClient } from "./client";
import type { HostRegistry } from "./HostRegistry";

const DNS_RE = /^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/;
const TEST_CALL_TIMEOUT_MS = 5_000;

const normalizeFingerprint = (text: string) =>
  text
    .toLowerCase()
    .replace(/^sha256:/, "")
    .replace(/:/g, "");

function checkUrl(value: unknown): string {
  if (typeof value !== "string") throw new HttpError(400, "url is required");
  const problem = hostUrlProblem(value);
  if (problem) throw new HttpError(400, `url ${problem}`);
  return value;
}

function checkServerName(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !(isIP(value) || DNS_RE.test(value)))
    throw new HttpError(400, "server_name must be a DNS name or an IP address");
  return value;
}

function checkName(value: unknown): string | undefined {
  if (value !== undefined && (typeof value !== "string" || !value))
    throw new HttpError(400, "name must be a non-empty string");
  return value;
}

function checkForce(value: unknown): boolean | undefined {
  if (value !== undefined && typeof value !== "boolean") throw new HttpError(400, "force must be true or false");
  return value;
}

/** The fingerprint that the caller expects, as 64 lowercase hexadecimal characters. */
function checkFingerprint(value: unknown): string {
  if (typeof value !== "string") throw new HttpError(400, "fingerprint is required");
  const want = normalizeFingerprint(value);
  if (!/^[0-9a-f]{64}$/.test(want)) throw new HttpError(400, "fingerprint must be 64 hexadecimal characters");
  return want;
}

export interface HostEnrollmentDeps {
  registry: HostRegistry;
  makeClient: (hostConfig: HostConfig) => HostClient;
  peek?: typeof peekCertificate;
}

/**
 * Adds a managed host. The caller names the node and the fingerprint of its certificate. The hub reads the
 * certificate, checks the fingerprint, tests the node with a call and only then stores the host with that certificate
 * as the pin.
 */
export class HostEnrollment {
  private readonly peek: typeof peekCertificate;

  constructor(private readonly deps: HostEnrollmentDeps) {
    this.peek = deps.peek ?? peekCertificate;
  }

  /** The certificate that the node at `body.url` presents, for the caller to check before it adds the host. */
  async probe(body: Record<string, unknown>) {
    const url = checkUrl(body.url);
    const peekedCert = await this.peekOrFail(url, checkServerName(body.server_name));
    return {
      fingerprint: peekedCert.fingerprint,
      names: peekedCert.names,
      subject: peekedCert.subject,
      not_after: peekedCert.notAfter,
      pem: peekedCert.pem,
    };
  }

  /** Checks the body, the certificate and the node, then adds the host. Returns the new host. */
  async enroll(body: Record<string, unknown>): Promise<HostConfig> {
    const id = this.checkNewId(body.id);
    const name = checkName(body.name);
    const force = checkForce(body.force);
    const url = checkUrl(body.url);
    const serverName = checkServerName(body.server_name);
    const want = checkFingerprint(body.fingerprint);
    const seen = await this.peekOrFail(url, serverName);
    if (normalizeFingerprint(seen.fingerprint) !== want)
      throw new HttpError(400, "fingerprint does not match the certificate that the node presents");

    const host: HostConfig = {
      id,
      name: name ?? id,
      url,
      ca: seen.pem,
      ...(serverName ? { serverName } : {}),
      auth: { type: "hub_key" },
    };

    if (force !== true) await this.testCall(host);
    await this.deps.registry.add(host);
    return host;
  }

  private checkNewId(id: unknown): string {
    if (id === "local") throw new HttpError(409, 'host id "local" is reserved');
    if (typeof id !== "string" || !HOST_ID_RE.test(id))
      throw new HttpError(400, `id is required and must match ${HOST_ID_RE.source}`);
    if (this.deps.registry.get(id)) throw new HttpError(409, `host ${id} already exists`);
    return id;
  }

  private async peekOrFail(url: string, serverName: string | undefined) {
    try {
      return await this.peek({ url, ...(serverName ? { serverName } : {}) });
    } catch (error) {
      if (error instanceof PeekError) throw new HttpError(502, `host ${url}: ${error.reason}`);
      throw error;
    }
  }

  private async testCall(host: HostConfig): Promise<void> {
    try {
      const res = await this.deps.makeClient(host).call("GET", "/api/node", { timeoutMs: TEST_CALL_TIMEOUT_MS });
      if (res.status !== 200) throw new HostError(host.id, "bad response");
    } catch (error) {
      if (error instanceof HostError) throw new HttpError(502, error.message, { host: host.id });
      throw error;
    }
  }
}
