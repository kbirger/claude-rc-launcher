/* eslint-disable id-length -- x and y are the member names of an EC JWK, and n and e those of an RSA JWK */
import { createHash, generateKeyPairSync } from "node:crypto";
import type { ElevateMachine, ElevateRead, ElevateStat } from "../../../src/sudo";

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
  /** Paths that are links: `readNoFollow` refuses them. */
  links = new Set<string>();
  /** The owner, mode or type of a local file. The default is a regular file of root with mode 644. */
  localStat = new Map<string, Partial<ElevateStat>>();
  /** A stat that `stat` gives for a path, whatever the file maps hold. */
  statOf = new Map<string, ElevateStat>();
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
  /** What `sudo -V` prints. `undefined`: sudo is not installed. */
  sudoText: string | undefined = "Sudo version 1.9.15p5\nSudoers policy plugin version 1.9.15p5\n";
  visudoInstalled = true;
  /** The paths that are sockets. */
  sockets = new Set(["/dev/log"]);
  /** The folders that cannot be written. */
  readOnly = new Set<string>();
  /** The names in a folder, for `listDir`. */
  listings = new Map<string, string[]>();
  private nextTemp = 0;

  private accounts: string[] = [];

  constructor() {
    // A machine that passes the preflight: sudo reads /etc/sudoers.d, and the accounts of the tests exist.
    this.local.set("/etc/sudoers", new TextEncoder().encode("Defaults env_reset\n@includedir /etc/sudoers.d\n"));
    this.addAccounts("root", "alice", "bob", "carol", "deploy", "evil");
  }

  /** Adds local accounts to /etc/passwd and their groups to /etc/group. */
  addAccounts(...names: string[]): void {
    this.accounts.push(...names);
    const passwd = this.accounts.map(
      (name, index) => `${name}:x:${index * 1000}:${index * 1000}::/home/${name}:/bin/bash`,
    );
    const group = this.accounts.map((name, index) => `${name}:x:${index * 1000}:`);
    this.local.set("/etc/passwd", new TextEncoder().encode(`${passwd.join("\n")}\n`));
    this.local.set("/etc/group", new TextEncoder().encode(`${group.join("\n")}\n`));
  }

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

  readNoFollow(path: string): Promise<ElevateRead> {
    if (this.links.has(path)) return Promise.resolve({ kind: "link" });
    const data = this.local.get(path);
    if (data === undefined) return Promise.resolve({ kind: "missing" });
    const stat: ElevateStat = { kind: "file", mode: 0o644, uid: 0, ...this.localStat.get(path) };
    return Promise.resolve({ kind: "ok", data, stat });
  }

  stat(path: string): Promise<ElevateStat | undefined> {
    const forced = this.statOf.get(path);
    if (forced) return Promise.resolve(forced);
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

  hasVisudo(): boolean {
    return this.visudoInstalled;
  }

  sudoVersion(): Promise<string | undefined> {
    return Promise.resolve(this.sudoText);
  }

  isSocket(path: string): Promise<boolean> {
    return Promise.resolve(this.sockets.has(path));
  }

  writable(path: string): Promise<boolean> {
    return Promise.resolve(!this.readOnly.has(path));
  }

  listDir(path: string): Promise<string[] | undefined> {
    return Promise.resolve(this.listings.get(path));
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
