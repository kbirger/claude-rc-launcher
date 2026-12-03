import { existsSync } from "node:fs";
import { HostPlatform } from "../shared/HostPlatform";
import { BLUEPRINT_PATH } from "./updater";

/** The machine parts of the folder check. Tests replace them. */
export interface FolderIo {
  exists(file: string): boolean;
  /** Throws, with the folder and the reason, unless only root can write the folder and every folder above it. */
  assertRootOnlyFolder(dir: string): void;
}

/** The real disk. The rule is the one of the agent, from `HostPlatform`, so the setup and the update agree. */
export function realFolderIo(): FolderIo {
  const host = HostPlatform.current();
  return {
    exists: (file) => existsSync(file),
    assertRootOnlyFolder: (dir) => {
      host.assertRootOnlyFolder(dir);
    },
  };
}

/** The release file in the blueprint folder. Authentik refuses an instance whose file is missing. */
export const BLUEPRINT_FILE = BLUEPRINT_PATH.slice(BLUEPRINT_PATH.lastIndexOf("/") + 1);

export interface FolderCheck {
  /** What stops the update of the agent, or authentik. */
  problems: string[];
  /** What the person must know, but what is no fault. */
  notes: string[];
}

/**
 * Checks the blueprint folder that the setup prints for the agent config. It reads only. When the folder is not on this
 * machine, the setup cannot check it: it says so, because the setup may run on another machine than the authentik host.
 * The agent refuses a folder that a user other than root can write, so the setup reports it now, not at the first update.
 */
export function checkBlueprintFolder(folder: string, io: FolderIo): FolderCheck {
  if (!io.exists(folder))
    return {
      problems: [],
      notes: [
        `note: the blueprint folder ${folder} does not exist on this machine, so the setup did not check it. Either the setup runs on another machine than the authentik host, or the folder is missing. The agent refuses a folder unless it exists and only root can write it and every folder above it`,
      ],
    };

  const problems: string[] = [];

  try {
    io.assertRootOnlyFolder(folder);
  } catch (error) {
    problems.push(
      `the blueprint folder ${folder} is not safe: ${(error as Error).message}. The agent refuses it. A group or ACL right counts too (getfacl shows it). Use another folder with --blueprint-folder`,
    );
  }

  const file = HostPlatform.current().paths.join(folder, BLUEPRINT_FILE);
  if (!io.exists(file))
    problems.push(
      `the release file ${BLUEPRINT_FILE} is not in the blueprint folder ${folder}. Put claude-rc-sudo-blueprint.yaml there as ${BLUEPRINT_FILE}, because authentik refuses a blueprint instance whose file is missing`,
    );

  return { problems, notes: [] };
}
