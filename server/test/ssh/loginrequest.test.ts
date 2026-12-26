import { describe, expect, test } from "bun:test";
import { parseRequest, publicKeyBlob } from "../../src/ssh/agentproto";
import { loginProblem } from "../../src/ssh/loginrequest";
import {
  bindingOf,
  bytes,
  ed25519HostKey,
  HOST_BOUND,
  pinnedLine,
  PLAIN,
  RECORDED,
  sessionIdOf,
  sshText,
  userauth,
} from "./loginvectors";
import type { LoginFields } from "./loginvectors";

const host = ed25519HostKey();
const otherHost = ed25519HostKey();
const keyBlob = publicKeyBlob(new Uint8Array(32).fill(7));
const otherBlob = publicKeyBlob(new Uint8Array(32).fill(8));
const binding = bindingOf(host);

const plain: LoginFields = {
  sessionId: binding.sessionId,
  code: 50,
  user: "deploy",
  service: "ssh-connection",
  method: PLAIN,
  signed: 1,
  algorithm: "ssh-ed25519",
  keyBlob,
};
const hostBound: LoginFields = { ...plain, method: HOST_BOUND, hostKey: host.blob };
const input = { keyBlob, account: "deploy", hostKey: pinnedLine(host), binding };
const NOT_A_LOGIN = "the data to sign is not an SSH login";

describe("loginProblem", () => {
  test.each([
    [PLAIN, plain],
    [HOST_BOUND, hostBound],
  ])("takes a login with the method %s, with and without a binding", (_method, fields) => {
    const data = userauth(fields);
    expect(loginProblem({ ...input, data })).toBeUndefined();
    expect(loginProblem({ ...input, data, binding: undefined })).toBeUndefined();
  });

  test("takes a real OpenSSH login", () => {
    const bind = parseRequest(RECORDED.bind);
    const request = parseRequest(RECORDED.sign);
    if (bind.type !== "session-bind" || request.type !== "sign") throw new Error("the recording is not a login");
    const { account, hostKey } = RECORDED;
    const login = { data: request.data, keyBlob: RECORDED.keyBlob, account, hostKey, binding: bind };
    expect(loginProblem(login)).toBeUndefined();
    expect(loginProblem({ ...login, account: "admin" })).toBe("the login is for another account");
  });

  const refused: [string, LoginFields, string][] = [
    ["another account", { ...plain, user: "root" }, "the login is for another account"],
    // A text decoder drops this mark, so a comparison of decoded texts takes the wrong account.
    [
      "an account with a byte order mark",
      { ...plain, user: bytes(Uint8Array.of(0xef, 0xbb, 0xbf), Buffer.from("deploy")) },
      "the login is for another account",
    ],
    ["another key", { ...plain, keyBlob: otherBlob }, "the login is for another key"],
    ["another algorithm", { ...plain, algorithm: "ssh-rsa" }, "the login names another key algorithm"],
    ["another service", { ...plain, service: "ssh-userauth" }, NOT_A_LOGIN],
    ["another method", { ...plain, method: "hostbased" }, NOT_A_LOGIN],
    ["another message", { ...plain, code: 51 }, NOT_A_LOGIN],
    ["no signature flag", { ...plain, signed: 0 }, NOT_A_LOGIN],
    ["another host-bound key", { ...hostBound, hostKey: otherHost.blob }, "the login is for another host key"],
    ["a host key with the plain method", { ...plain, hostKey: host.blob }, NOT_A_LOGIN],
    ["no host key with the host-bound method", { ...hostBound, hostKey: undefined }, NOT_A_LOGIN],
  ];

  test.each(refused)("refuses %s, with and without a binding", (_name, fields, problem) => {
    const data = userauth(fields);
    expect(loginProblem({ ...input, data })).toBe(problem);
    expect(loginProblem({ ...input, data, binding: undefined })).toBe(problem);
  });

  test("only a binding shows another session id", () => {
    const data = userauth({ ...hostBound, sessionId: sessionIdOf(2) });
    expect(loginProblem({ ...input, data })).toBe("the login is for another connection");
    expect(loginProblem({ ...input, data, binding: undefined })).toBeUndefined();
  });

  test("refuses a binding to a host that is not pinned", () => {
    const data = userauth(plain);
    expect(loginProblem({ ...input, data, binding: bindingOf(otherHost) })).toBe(
      "the connection is to another host key",
    );
  });

  test("refuses a binding with a signature of another host key", () => {
    const forged = { ...binding, signature: otherHost.sign(binding.sessionId) };
    expect(loginProblem({ ...input, data: userauth(plain), binding: forged })).toBe(
      "the host key did not sign the connection",
    );
  });

  test("refuses data that is cut at any byte, and extra bytes at the end", () => {
    for (const fields of [plain, hostBound]) {
      const data = userauth(fields);
      for (let length = 0; length < data.length; length += 1)
        expect(loginProblem({ ...input, data: data.subarray(0, length) })).toBe(NOT_A_LOGIN);
      expect(loginProblem({ ...input, data: bytes(data, Uint8Array.of(0)) })).toBe(NOT_A_LOGIN);
    }
  });

  test("refuses the data of a file signature", () => {
    const data = bytes(
      Buffer.from("SSHSIG"),
      ...["file", "", "sha512"].map((value) => sshText(value)),
      sshText(new Uint8Array(64)),
    );
    expect(loginProblem({ ...input, data, binding: undefined })).toBe(NOT_A_LOGIN);
  });

  test("a pinned line without a key matches nothing, also not an empty host key", () => {
    const data = userauth({ ...hostBound, hostKey: new Uint8Array(0) });
    for (const hostKey of ["", "ssh-ed25519", "ssh-ed25519 "])
      expect(loginProblem({ ...input, data, hostKey, binding: undefined })).toBe("the login is for another host key");
  });
});
