import { createPublicKey, verify } from "node:crypto";
import { AgentProtocolError } from "./AgentProtocolError";
import { Cursor } from "./Cursor";

// The proof that an SSH connection goes to the owner of a host key. The host signs the session id in the key exchange,
// and the client passes that signature to its agent (`session-bind@openssh.com`). The hub and the agent of an instance
// both check it with this file. The code is pure: it does not know which host key is the right one.

/** What a client tells its agent about a connection. The bytes are as on the wire. */
export interface HostBinding {
  /** The public key blob of the host. */
  hostKey: Uint8Array;
  sessionId: Uint8Array;
  /** The signature blob of the host over the session id: the name of the algorithm and the signature. */
  signature: Uint8Array;
}

/** Checks a signature over `data`. `algorithm` is the name in the signature blob. */
type Verifier = (data: Uint8Array, algorithm: string, signature: Uint8Array) => boolean;

/** `size` is the byte length of a coordinate, and of r and s. */
const CURVES = {
  nistp256: { crv: "P-256", hash: "sha256", size: 32 },
  nistp384: { crv: "P-384", hash: "sha384", size: 48 },
  nistp521: { crv: "P-521", hash: "sha512", size: 66 },
};

/** `ssh-rsa`, the signature with SHA-1, is not here on purpose. */
const RSA_HASHES = new Map([
  ["rsa-sha2-256", "sha256"],
  ["rsa-sha2-512", "sha512"],
]);

/** The point starts with this byte when both coordinates follow. OpenSSH sends no other form. */
const UNCOMPRESSED = 4;

const base64url = (value: Uint8Array) => Buffer.from(value).toString("base64url");
const publicKeyOf = (jwk: JsonWebKey) => createPublicKey({ key: jwk, format: "jwk" });

/** The bytes of an mpint without the zeros at its start. */
function withoutZeros(value: Uint8Array): Uint8Array {
  const start = value.findIndex((byte) => byte !== 0);
  return start < 0 ? new Uint8Array(0) : value.subarray(start);
}

/** The bytes of an mpint with exactly `size` bytes. */
function padded(value: Uint8Array, size: number): Buffer {
  const digits = withoutZeros(value);
  if (digits.length > size) throw new AgentProtocolError("a number of the signature is too long");
  return Buffer.concat([Buffer.alloc(size - digits.length), digits]);
}

function ed25519Verifier(fields: Cursor): Verifier {
  // eslint-disable-next-line id-length -- `x` is the member name that the JWK format defines
  const key = publicKeyOf({ kty: "OKP", crv: "Ed25519", x: base64url(fields.string()) });
  return (data, algorithm, signature) => algorithm === "ssh-ed25519" && verify(null, data, key, signature);
}

function ecdsaVerifier(name: keyof typeof CURVES): (fields: Cursor) => Verifier {
  const { crv, hash, size } = CURVES[name];

  return (fields) => {
    if (fields.text() !== name) throw new AgentProtocolError("the host key names another curve");
    const point = fields.string();
    if (point.length !== 1 + 2 * size || point[0] !== UNCOMPRESSED)
      throw new AgentProtocolError("the point of the host key is malformed");
    const east = base64url(point.subarray(1, 1 + size));
    const north = base64url(point.subarray(1 + size));
    // eslint-disable-next-line id-length -- `x` and `y` are the member names that the JWK format defines
    const key = publicKeyOf({ kty: "EC", crv, x: east, y: north });

    return (data, algorithm, signature) => {
      if (algorithm !== `ecdsa-sha2-${name}`) return false;
      const numbers = new Cursor(signature);
      const raw = Buffer.concat([padded(numbers.string(), size), padded(numbers.string(), size)]);
      numbers.end();
      return verify(hash, data, { key, dsaEncoding: "ieee-p1363" }, raw);
    };
  };
}

function rsaVerifier(fields: Cursor): Verifier {
  const exponent = base64url(withoutZeros(fields.string()));
  const modulus = base64url(withoutZeros(fields.string()));
  // eslint-disable-next-line id-length -- `e` and `n` are the member names that the JWK format defines
  const key = publicKeyOf({ kty: "RSA", e: exponent, n: modulus });

  return (data, algorithm, signature) => {
    const hash = RSA_HASHES.get(algorithm);
    return hash !== undefined && verify(hash, data, key, signature);
  };
}

/** The host key types that Decision 4 of the design allows. Each entry reads the fields after the type. */
const VERIFIERS = new Map<string, (fields: Cursor) => Verifier>([
  ["ssh-ed25519", ed25519Verifier],
  ["ecdsa-sha2-nistp256", ecdsaVerifier("nistp256")],
  ["ecdsa-sha2-nistp384", ecdsaVerifier("nistp384")],
  ["ecdsa-sha2-nistp521", ecdsaVerifier("nistp521")],
  ["ssh-rsa", rsaVerifier],
]);

/** The verifier of a public key blob. Throws when the type is unknown or the key is malformed. */
function verifierOf(hostKey: Uint8Array): Verifier {
  const fields = new Cursor(hostKey);
  const read = VERIFIERS.get(fields.text());
  if (!read) throw new AgentProtocolError("the type of the host key is not supported");
  const verifier = read(fields);
  fields.end();
  return verifier;
}

/**
 * True when the host key signed the session id. An unknown key type and broken bytes give false, never a throw. It
 * does not say that the host key is the pinned one: the caller compares that.
 */
export function bindingHolds(binding: HostBinding): boolean {
  try {
    const fields = new Cursor(binding.signature);
    const algorithm = fields.text();
    const signature = fields.string();
    fields.end();
    return verifierOf(binding.hostKey)(binding.sessionId, algorithm, signature);
  } catch {
    return false;
  }
}
