import { createHash, randomBytes } from "node:crypto";
import path from "node:path";
import { makeCtx } from "../../authentik";
import type { AuthentikBlueprintSettings } from "../../config";
import { downloadAsset, ReleaseError } from "../../updates";
import type { ComponentResult, ReleaseIo } from "../../updates";
import { ReadBack } from "./ReadBack";

/** The blueprint file in the watched folder. */
export const BLUEPRINT_FILE = "sudo.yaml";
/** The copy of the old file. It lies outside the watched folder, because authentik applies every `.yaml` file in it. */
export const BLUEPRINT_PREV = "/var/lib/claude-rc-launcher/authentik/sudo.yaml.prev";
export const BLUEPRINT_ASSET = "claude-rc-sudo-blueprint.yaml";
export const EXPECT_ASSET = "claude-rc-sudo-blueprint.expect.json";

const REPAIR = "run authentik-setup --sudo --apply to repair it";
const POLL_MS = 3000;
/** One poll never waits less than this for authentik, also at the end of the limit. */
const MIN_POLL_TIMEOUT_MS = 500;

/**
 * What authentik 2026.8.4 stores in `last_applied_hash` of a blueprint instance: the lowercase hex of the SHA-512 of the
 * file bytes (`sha512(content).hexdigest()` in `authentik/blueprints/v1/tasks.py`, where the hash is made and compared).
 */
export const blueprintHash = (bytes: Uint8Array): string => createHash("sha512").update(bytes).digest("hex");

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
}

export interface Blueprint {
  yaml: Uint8Array;
  expect: ExpectFile;
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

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

/**
 * Puts the release blueprint into the watched folder and reads authentik back with a view-only token. The file is
 * replaced only by a rename of a dot file in the same folder, so authentik never sees half a file. The old file is
 * kept at `BLUEPRINT_PREV`, outside the folder. The read-back runs also when the file did not change, because it finds a
 * hand edit in authentik. It polls about every 3 seconds (less often when authentik is slow), for at most `limitMs`, until the instance has applied this file,
 * every field of `expect` matches and the safety checks of the sudo flow pass. This function does not throw, and it
 * writes nothing to authentik. The old file is not put back by a failure.
 */
export async function applyBlueprint(
  io: BlueprintIo,
  settings: AuthentikBlueprintSettings,
  yaml: Uint8Array,
  expect: ExpectFile,
  log: (line: string) => void,
  limitMs = 90_000,
): Promise<ComponentResult> {
  const failed = (why: string): ComponentResult => ({ status: "failed", error: `${why}. ${REPAIR}` });
  const target = path.join(settings.folder, BLUEPRINT_FILE);
  const hash = blueprintHash(yaml);
  let wrote = false;
  let token: string;

  try {
    // Read here, not at config load, so that a bad token file shows in this result and does not stop the agent.
    try {
      io.assertOwnerOnly?.(settings.tokenFile);
      token = new TextDecoder().decode(io.readFile(settings.tokenFile)).trim();
    } catch (error) {
      return failed(`the authentik token file ${settings.tokenFile} cannot be used: ${message(error)}`);
    }

    if (token === "") return failed(`the authentik token file ${settings.tokenFile} is empty`);

    if (!io.exists(settings.folder))
      return failed(
        `the authentik blueprint folder ${settings.folder} does not exist, so the blueprint was not written`,
      );

    try {
      io.assertRootOnlyFolder?.(settings.folder);
    } catch (error) {
      return failed(
        `the authentik blueprint folder ${settings.folder} is not safe, so the blueprint was not written: ${message(error)}`,
      );
    }

    if (io.exists(target) && blueprintHash(io.readFile(target)) === hash) {
      log("the authentik blueprint is up to date");
    } else {
      if (io.exists(target)) {
        io.mkdirp(path.dirname(BLUEPRINT_PREV));
        io.writeFile(BLUEPRINT_PREV, io.readFile(target), 0o600);
        log(`copied the old authentik blueprint to ${BLUEPRINT_PREV}`);
      }

      const temporary = path.join(settings.folder, `.${BLUEPRINT_FILE}.${randomBytes(6).toString("hex")}`);

      try {
        io.writeFile(temporary, yaml, 0o644);
        io.rename(temporary, target);
      } catch (error) {
        try {
          io.remove(temporary);
        } catch {
          // the write error is the one that counts
        }

        throw error;
      }

      wrote = true;
      log(`wrote the authentik blueprint to ${target}`);
    }
  } catch (error) {
    return failed(`the authentik blueprint was not written: ${message(error)}`);
  }

  const deadline = io.now() + limitMs;
  let reason = "";
  let viewerChecked = false;

  for (;;) {
    const signal = AbortSignal.timeout(Math.max(deadline - io.now(), MIN_POLL_TIMEOUT_MS));
    // Every call of this poll shares one signal, so a hung authentik cannot hold the update past the limit.
    const bounded = ((input: string | URL | Request, init?: RequestInit) =>
      io.fetch(input, { ...init, signal })) as typeof fetch;
    const ctx = makeCtx({ url: settings.url, token, apply: false, fetch: bounded, log: () => {} });

    try {
      if (!viewerChecked) {
        const viewer = await ReadBack.viewerProblem(ctx);
        if (viewer !== undefined) return failed(viewer);
        viewerChecked = true;
      }

      const problem = await new ReadBack(ctx, hash, expect).problem();

      if (problem === undefined) {
        log("authentik matches the release");
        return { status: wrote ? "updated" : "up-to-date" };
      }

      reason = problem;
    } catch (error) {
      // A refused token stays refused, so there is no use in polling for 90 seconds.
      const code = (error as { status?: unknown }).status;
      if (code === 401 || code === 403)
        return failed(
          `the view token was refused (HTTP ${code}). Check the token in ${settings.tokenFile}: ${message(error)}`,
        );
      // The last poll is cut short by the limit. Its timeout must not hide the problem that the earlier polls found.
      const cut =
        (error as { name?: unknown }).name === "TimeoutError" || (error as { name?: unknown }).name === "AbortError";
      if (!(cut && reason !== "")) reason = `authentik did not answer: ${message(error)}`;
    }

    if (io.now() >= deadline) break;
    await io.sleep(Math.min(POLL_MS, deadline - io.now()));
  }

  return failed(`authentik does not match the release after ${Math.round(limitMs / 1000)} seconds. ${reason}`);
}
