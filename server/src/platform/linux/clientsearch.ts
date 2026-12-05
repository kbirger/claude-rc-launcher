import { CLIENT } from "../../updates";
import type { UpdateEnv } from "./update";

export interface FindClientsInput {
  pathEnv: string;
  homes: string[];
  exists(path: string): boolean;
  realpath(path: string): string;
  /** Paths from the client registry. They come first, in the order given. */
  registered?: string[];
  /** Whether a registered client (by its real path) may be updated as root. A missing check allows it. Scanned entries are not checked. */
  trustedClient?(realPath: string): boolean;
}

interface Candidate {
  path: string;
  registered: boolean;
}

const trimTrailingSlashes = (text: string) => text.replace(/\/+$/, "");

/** The registered paths that exist, in the order given. */
function registeredCandidates(input: FindClientsInput): Candidate[] {
  return (input.registered ?? []).filter((item) => input.exists(item)).map((path) => ({ path, registered: true }));
}

/** The first `claude-rc` on `pathEnv`, as `which` finds it. */
function firstOnPath(input: FindClientsInput): string | undefined {
  return input.pathEnv
    .split(":")
    .filter((part) => part !== "")
    .map((part) => `${trimTrailingSlashes(part)}/${CLIENT}`)
    .find((item) => input.exists(item));
}

/** The `~/.local/bin/claude-rc` of each home that has one. */
function homeCopies(input: FindClientsInput): string[] {
  return input.homes
    .map((home) => `${trimTrailingSlashes(home)}/.local/bin/${CLIENT}`)
    .filter((item) => input.exists(item));
}

function scannedCandidates(input: FindClientsInput): Candidate[] {
  const onPath = firstOnPath(input);
  const paths = [...(onPath ? [onPath] : []), ...homeCopies(input)];
  return paths.map((path) => ({ path, registered: false }));
}

function realPathOf(input: FindClientsInput, candidate: Candidate): string | undefined {
  try {
    return input.realpath(candidate.path);
  } catch {
    return undefined;
  }
}

/** Whether a registered candidate is refused by the trust check. Scanned candidates are never checked. */
function isRefused(input: FindClientsInput, candidate: Candidate, real: string): boolean {
  return candidate.registered && input.trustedClient !== undefined && !input.trustedClient(real);
}

/**
 * The client copies on this machine: the registered ones first, then the first `claude-rc` on `pathEnv` (as `which`
 * finds it) and `~/.local/bin/claude-rc` of each home. Each entry is a real path, and each real file is listed
 * once. A registered entry that `trustedClient` refuses is dropped, and the scan may still find the same file.
 */
export function findClients(input: FindClientsInput): string[] {
  const found = new Set<string>();

  for (const candidate of [...registeredCandidates(input), ...scannedCandidates(input)]) {
    const real = realPathOf(input, candidate);
    if (real !== undefined && !isRefused(input, candidate, real)) found.add(real);
  }

  return [...found];
}

/** The client copies of the machine `env` describes: the one place that passes the registry to `findClients`. */
export const clientsOf = (env: UpdateEnv): string[] =>
  findClients({ ...env, registered: env.registeredClients?.() ?? [] });
