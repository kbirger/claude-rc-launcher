import { AgentProtocolError } from "./AgentProtocolError";
import { Cursor } from "./Cursor";
import { bindingHolds } from "./hostbinding";
import type { HostBinding } from "./hostbinding";

// The check of the data that a client asks to sign. A grant is for a login to one account of one host, so a key of the
// launcher signs nothing else, such as a file (`ssh-keygen -Y sign`). The hub and the agent of an instance both check
// with this file.

const USERAUTH_REQUEST = 50;
const SERVICE = "ssh-connection";
const PLAIN = "publickey";
/** The method of OpenSSH 8.9 and later. Its data also names the host key. */
const HOST_BOUND = "publickey-hostbound-v00@openssh.com";

/** The fields of a login that the caller checks. The constant fields are checked while reading. */
interface LoginRequest {
  sessionId: Uint8Array;
  user: Uint8Array;
  algorithm: string;
  keyBlob: Uint8Array;
  /** Only the host-bound method has it. */
  hostKey?: Uint8Array;
}

export interface LoginCheck {
  /** The data that the client asks to sign. */
  data: Uint8Array;
  /** The public key blob of the grant. */
  keyBlob: Uint8Array;
  account: string;
  /** The pinned host key: `<type> <base64>`. */
  hostKey: string;
  /** Without it, the session id cannot be checked. */
  binding?: HostBinding;
}

function expectField(holds: boolean): void {
  if (!holds) throw new AgentProtocolError("the data is not a login request");
}

/** Reads the data of a public key login (RFC 4252, section 7). Throws when it is anything else. */
function readLogin(data: Uint8Array): LoginRequest {
  const cursor = new Cursor(data);
  const sessionId = cursor.string();
  expectField(cursor.u8() === USERAUTH_REQUEST);
  const user = cursor.string();
  expectField(cursor.text() === SERVICE);
  const method = cursor.text();
  expectField(method === PLAIN || method === HOST_BOUND);
  // The flag that a signature follows. A request without it only asks if the key would be taken.
  expectField(cursor.u8() === 1);
  const algorithm = cursor.text();
  const keyBlob = cursor.string();
  const hostKey = method === HOST_BOUND ? cursor.string() : undefined;
  cursor.end();
  return { sessionId, user, algorithm, keyBlob, hostKey };
}

function loginOf(data: Uint8Array): LoginRequest | undefined {
  try {
    return readLogin(data);
  } catch (error) {
    if (error instanceof AgentProtocolError) return undefined;
    throw error;
  }
}

/** True for equal bytes. Empty bytes match nothing, so a pinned line without a key takes no host. */
function same(left: Uint8Array, right: Uint8Array): boolean {
  return left.length > 0 && Buffer.from(left).equals(right);
}

/** True when `hostKey` is the key blob of the pinned `<type> <base64>` line. A line without a key takes no host. */
export function isPinnedHost(hostKey: Uint8Array, pinnedLine: string): boolean {
  return same(hostKey, Buffer.from(pinnedLine.split(" ")[1] ?? "", "base64"));
}

/** Why a login is not to the account with the key of the grant. */
function accountProblem(login: LoginRequest, input: LoginCheck): string | undefined {
  // The bytes are compared, because a text decoder can turn two different names into one.
  if (!same(login.user, Buffer.from(input.account))) return "the login is for another account";
  if (!same(login.keyBlob, input.keyBlob)) return "the login is for another key";
  if (login.algorithm !== new Cursor(input.keyBlob).text()) return "the login names another key algorithm";
  return undefined;
}

/** Why a connection is not to the pinned host, or why the login is not for that connection. */
function bindingProblem(binding: HostBinding, pinnedLine: string, login: LoginRequest): string | undefined {
  if (!isPinnedHost(binding.hostKey, pinnedLine)) return "the connection is to another host key";
  if (!bindingHolds(binding)) return "the host key did not sign the connection";
  return same(login.sessionId, binding.sessionId) ? undefined : "the login is for another connection";
}

/**
 * Why a key of the launcher must not sign `data`, or undefined when it may: `data` is a login with the key of the
 * grant, to the account and the pinned host key of the target, on the connection of the binding.
 */
export function loginProblem(input: LoginCheck): string | undefined {
  const login = loginOf(input.data);
  if (!login) return "the data to sign is not an SSH login";
  const problem = accountProblem(login, input);
  if (problem) return problem;
  if (login.hostKey && !isPinnedHost(login.hostKey, input.hostKey)) return "the login is for another host key";
  return input.binding && bindingProblem(input.binding, input.hostKey, login);
}
