import type { SshdDropin } from "../../server/src/ssh";
import type { Flags } from "./args";
import type { Credentials } from "./creds";
import type { HubClient } from "./hub";
import type { NodeFs } from "./nodecmd";
import type { Sys } from "./nodesetup";

/** The parts of the machine that the commands use. Tests replace them. */
export interface Env {
  credsFile: string;
  fetch?: typeof fetch;
  open: (url: string) => Promise<void>;
  readLine: (prompt: string, signal?: AbortSignal) => Promise<string>;
  nodeFs?: NodeFs;
  sys?: Sys;
  /** The sshd drop-in of `node sshd`. Tests replace it. */
  sshdDropin?: SshdDropin;
  /** The environment variables. Tests replace it. The default is `process.env`. */
  environ?: Record<string, string | undefined>;
  /** Asks for a secret and does not show what is typed. */
  readSecret?: (prompt: string) => Promise<string>;
  /** Runs a program on this machine with `stdin` as its input. Tests replace it. */
  runLocal?: (argv: string[], stdin: string) => Promise<{ code: number; stderr: string; stdout?: string }>;
  /** Waits between polls. Tests replace it so that they do not wait in real time. */
  sleep?: (ms: number) => Promise<void>;
}

/** Where a command prints its lines. */
export interface Io {
  out: (line: string) => void;
  err: (line: string) => void;
}

/** What a command gets from the command line: its name, the words after it and the flags. */
export interface CommandContext {
  name: string;
  args: string[];
  flags: Flags;
  io: Io;
  env: Env;
}

/** A command that talks to the hub as the signed-in user. */
export interface HubContext extends CommandContext {
  hub: HubClient;
  creds: Credentials;
}

/** A command that runs without a login. It returns its exit code, or `undefined` when it needs the hub. */
export type LocalCommand = (context: CommandContext) => Promise<number | undefined>;

/** A command that needs the login. It returns its exit code. */
export type HubCommand = (context: HubContext) => Promise<number>;
