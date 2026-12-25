import type { AuthentikBlueprintSettings } from "../../config";
import type { Timers } from "../../shared/timers";
import { downloadAsset, ReleaseError } from "../../updates";
import type { ComponentResult, ReleaseIo } from "../../updates";
import { BlueprintPoll } from "./BlueprintPoll";
import type { PollFailure } from "./BlueprintPoll";
import { BLUEPRINT_FILE, BLUEPRINT_PREV, BlueprintFailure, BlueprintWriter, blueprintHash } from "./BlueprintWriter";
import type { WrittenBlueprint } from "./BlueprintWriter";

export { BLUEPRINT_FILE, BLUEPRINT_PREV, blueprintHash };
export const BLUEPRINT_ASSET = "claude-rc-sudo-blueprint.yaml";
export const EXPECT_ASSET = "claude-rc-sudo-blueprint.expect.json";

export const REPAIR = "run authentik-setup --sudo --apply to repair it";

// ---- expect.json (made by scripts/authentik/blueprint-model.ts; the convention is described at its top) ----

type Scalar = string | number | boolean;

export interface ExpectRef {
  path: string;
  key: string;
  value: string;
}

export interface ExpectObject {
  path: string;
  key?: string;
  value?: string;
  match?: Record<string, ExpectRef | Scalar>;
  refs?: Record<string, ExpectRef | ExpectRef[]>;
  fields: Record<string, Scalar | Scalar[]>;
}

export interface ExpectFile {
  version: number;
  objects: ExpectObject[];
}

/** The machine, so that tests need no disk and no network. */
export interface BlueprintIo {
  readFile(file: string): Uint8Array;
  /** Throws when the file may be read by group or others. Used for the token file. Without it, the mode is not checked. */
  assertOwnerOnly?(file: string): void;
  /**
   * Throws when the folder, or a folder above it, is not owned by root or can be written by group or others. Authentik
   * applies every file in the blueprint folder with system rights, so a user who can write there controls authentik.
   * Without it, the folder is not checked.
   */
  assertRootOnlyFolder?(dir: string): void;
  writeFile(file: string, data: Uint8Array, mode: number): void;
  rename(from: string, to: string): void;
  remove(file: string): void;
  exists(file: string): boolean;
  mkdirp(dir: string): void;
  fetch: typeof fetch;
  sleep(ms: number): Promise<void>;
  now(): number;
  /** The timers of the later checks. Default: real timers. */
  timers?: Timers;
}

export interface Blueprint {
  yaml: Uint8Array;
  expect: ExpectFile;
}

/** How the blueprint step reports and how long it waits for authentik. */
export interface ApplyOptions {
  log: (line: string) => void;
  /** The most time that the read-back may use. The default is 90 seconds. */
  limitMs?: number;
  /**
   * Starts the later checks and gives their id. Called when the file is in place and authentik only did not apply it yet.
   * Without it, or when it gives no id, that is a failure like the others.
   */
  checkLater?: (file: { hash: string; expect: ExpectFile }) => string | undefined;
}

const WAITING =
  "waiting for authentik to apply the blueprint. The launcher checks again every 5 minutes, for up to 2 hours";

const DEFAULT_LIMIT_MS = 90_000;

/** The two release files, each checked against SHA256SUMS. Throws ReleaseError when one fails or the JSON has no objects. */
export async function fetchBlueprint(io: ReleaseIo, release: string | undefined): Promise<Blueprint> {
  const yaml = await downloadAsset(io, BLUEPRINT_ASSET, release);
  const raw = await downloadAsset(io, EXPECT_ASSET, release);
  let expect: unknown;

  try {
    expect = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    throw new ReleaseError(`${EXPECT_ASSET} is not valid JSON`);
  }

  const file = expect as Partial<ExpectFile> | null;
  if (file?.version !== 1 || !Array.isArray(file.objects))
    throw new ReleaseError(`${EXPECT_ASSET} has an unknown format (version 1 with a list of objects is expected)`);
  return { yaml, expect: file as ExpectFile };
}

const failed = (why: string): ComponentResult => ({ status: "failed", error: `${why}. ${REPAIR}` });

/** The result of a read-back without a match. When authentik can still catch up by itself, later checks take over. */
function afterReadBack(failure: PollFailure, checkLater: () => string | undefined): ComponentResult {
  const check = failure.cause === "not-applied" ? checkLater() : undefined;
  return check === undefined ? failed(failure.summary) : { status: "failed", error: WAITING, check };
}

/**
 * Puts the release blueprint into the watched folder and reads authentik back with a view-only token. The file is
 * replaced only by a rename of a dot file in the same folder, so authentik never sees half a file. The old file is
 * kept at `BLUEPRINT_PREV`, outside the folder. The read-back runs also when the file did not change, because it finds a
 * hand edit in authentik. It polls about every 3 seconds (less often when authentik is slow), for at most `limitMs`, until the instance has applied this file,
 * every field of `expect` matches and the safety checks of the sudo flow pass. This function does not throw, and it
 * writes nothing to authentik. The old file is not put back by a failure. When authentik only did not apply the file yet,
 * the result carries the id of the checks that `checkLater` started.
 */
export async function applyBlueprint(
  io: BlueprintIo,
  settings: AuthentikBlueprintSettings,
  blueprint: Blueprint,
  options: ApplyOptions,
): Promise<ComponentResult> {
  let written: WrittenBlueprint;

  try {
    written = new BlueprintWriter(io, settings, options.log).write(blueprint.yaml);
  } catch (error) {
    if (error instanceof BlueprintFailure) return failed(error.message);
    throw error;
  }

  const file = { hash: blueprintHash(blueprint.yaml), expect: blueprint.expect };
  const failure = await new BlueprintPoll(io, {
    settings,
    token: written.token,
    ...file,
    limitMs: options.limitMs ?? DEFAULT_LIMIT_MS,
  }).run();
  if (failure !== undefined) return afterReadBack(failure, () => options.checkLater?.(file));
  options.log("authentik matches the release");
  return { status: written.wrote ? "updated" : "up-to-date" };
}
