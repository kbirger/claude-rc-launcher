/* eslint-disable id-length -- x and y are the member names of an EC JWK, and n and e those of an RSA JWK */
import { createHash, generateKeyPairSync } from "node:crypto";
import type { ElevateMachine, ElevateStat } from "../../../src/sudo";

// A fake machine for the elevate installer. It keeps files in memory and records every call, so a test can tell what
// the install wrote and in what order. It never touches the disk, /etc or the real visudo.

export interface FakeFile {
  data: Uint8Array;
  mode: number;
}

export const text = (data: Uint8Array | undefined): string => new TextDecoder().decode(data);

export class FakeElevate implements ElevateMachine {
  root = true;
  host = "node-1";
  cpu = "x64";
  /** Final files by path. */
  files = new Map<string, FakeFile>();
  /** Folders by path, with their mode. */
  dirs = new Map<string, number>();
  /** Temporary files that are not renamed yet. */
  temps = new Map<string, FakeFile>();
  /** Files on the local disk that the command reads: the helper file and the key file. */
  local = new Map<string, Uint8Array>();
  /** What the fake `visudo` answers. */
  visudoAnswer = { code: 0, stdout: "parsed OK", stderr: "" };
  /** The text that `visudo -cf` was given. */
  visudoSaw: string[] = [];
  visudoWholeRuns = 0;
  /** The order of the writes and renames. */
  log: string[] = [];
  /** Answers by url. A missing url is a 404. */
  web = new Map<string, Uint8Array | string>();
  fetched: string[] = [];
  /** The `redirect` option of each request. */
  redirects: (RequestRedirect | undefined)[] = [];
  /** The path whose rename fails, for the test of a failure in the middle. */
  failRenameOf: string | undefined;
  private nextTemp = 0;

  isRoot(): boolean {
    return this.root;
  }

  hostname(): string {
    return this.host;
  }

  arch(): string {
    return this.cpu;
  }

  fetch(url: string, init?: RequestInit): Promise<Response> {
    this.fetched.push(url);
    this.redirects.push(init?.redirect);
    const body = this.web.get(url);
    if (body === undefined) return Promise.resolve(new Response("not found", { status: 404 }));
    return Promise.resolve(new Response(typeof body === "string" ? body : body.slice()));
  }

  readFile(path: string): Promise<Uint8Array | undefined> {
    return Promise.resolve(this.files.get(path)?.data ?? this.local.get(path));
  }

  writeTemp(path: string, data: Uint8Array | string, mode: number): Promise<string> {
    const temp = `${path}.tmp-${(this.nextTemp += 1)}`;
    this.temps.set(temp, { data: typeof data === "string" ? new TextEncoder().encode(data) : data, mode });
    this.log.push(`temp ${temp}`);
    return Promise.resolve(temp);
  }

  ensureDir(path: string, mode: number): Promise<void> {
    this.dirs.set(path, mode);
    this.log.push(`dir ${path}`);
    return Promise.resolve();
  }

  rename(from: string, to: string): Promise<void> {
    if (to === this.failRenameOf) return Promise.reject(new Error(`cannot rename to ${to}`));
    const file = this.temps.get(from);
    if (!file) return Promise.reject(new Error(`no temporary file ${from}`));
    this.temps.delete(from);
    this.files.set(to, file);
    this.log.push(`rename ${to}`);
    return Promise.resolve();
  }

  removeFile(path: string): Promise<void> {
    this.files.delete(path);
    this.temps.delete(path);
    this.log.push(`remove ${path}`);
    return Promise.resolve();
  }

  removeDir(path: string): Promise<void> {
    this.dirs.delete(path);
    this.log.push(`removedir ${path}`);
    return Promise.resolve();
  }

  stat(path: string): Promise<ElevateStat | undefined> {
    const file = this.files.get(path);
    if (file) return Promise.resolve({ kind: "file", mode: file.mode, uid: 0 });
    const dirMode = this.dirs.get(path);
    if (dirMode !== undefined) return Promise.resolve({ kind: "dir", mode: dirMode, uid: 0 });
    return Promise.resolve(undefined);
  }

  visudo(file?: string): Promise<{ code: number; stdout: string; stderr: string }> {
    if (file === undefined) this.visudoWholeRuns += 1;
    else this.visudoSaw.push(text(this.temps.get(file)?.data));
    return Promise.resolve(this.visudoAnswer);
  }

  /** The paths of the final files and folders. */
  paths(): string[] {
    return [...this.files.keys(), ...this.dirs.keys()].sort();
  }
}

export interface TestKey {
  kid: string;
  kty: "EC";
  crv: "P-256";
  x: string;
  y: string;
}

/** A new P-256 public key as a JWK with a key id. */
export function makeKey(kid = "key-1"): TestKey {
  const { publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" });
  return { kid, kty: "EC", crv: "P-256", x: String(jwk.x), y: String(jwk.y) };
}

/** A new key of another kind: an RSA public key as a JWK. */
export function makeRsaKey(kid = "rsa-1"): Record<string, string> {
  const { publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = publicKey.export({ format: "jwk" });
  return { kid, kty: "RSA", n: String(jwk.n), e: String(jwk.e) };
}

export const sha256Hex = (data: Uint8Array | string): string => createHash("sha256").update(data).digest("hex");
