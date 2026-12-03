import { describe, expect, test } from "bun:test";
import { checkBlueprintFolder } from "../../src/authentik/blueprintfolder";
import type { FolderIo } from "../../src/authentik/blueprintfolder";
import { DEFAULTS } from "../../src/authentik/settings";
import { runSetup } from "../../src/authentik/setup";
import { rejectsWith } from "../support";
import { fakeAuthentik } from "./fake";

const FOLDER = "/srv/claude-rc/authentik-blueprints";

/** A disk with the given files, and a root-only rule that refuses the listed folders. */
const disk = (files: string[], unsafe: Record<string, string> = {}): FolderIo => ({
  exists: (file) => files.includes(file),
  assertRootOnlyFolder: (dir) => {
    for (const [folder, why] of Object.entries(unsafe))
      if (dir.startsWith(folder)) throw new Error(`${folder} can be written by a user other than root (${why})`);
  },
});

describe("checkBlueprintFolder", () => {
  test("a safe folder with the release file has no problem and no note", () => {
    expect(checkBlueprintFolder(FOLDER, disk([FOLDER, `${FOLDER}/sudo.yaml`]))).toEqual({ problems: [], notes: [] });
  });

  test("a folder that is not on this machine gives a note and no problem", () => {
    const result = checkBlueprintFolder(FOLDER, disk([]));
    expect(result.problems).toEqual([]);
    expect(result.notes).toHaveLength(1);
    expect(result.notes[0]).toContain(FOLDER);
    expect(result.notes[0]).toContain("another machine");
    expect(result.notes[0]).toContain("only root can write it and every folder above it");
  });

  test("a folder that the rule refuses is a problem that names the path and the reason", () => {
    const result = checkBlueprintFolder(
      "/opt/claude-rc/authentik-blueprints",
      disk(["/opt/claude-rc/authentik-blueprints", "/opt/claude-rc/authentik-blueprints/sudo.yaml"], {
        "/opt": "group can write",
      }),
    );
    expect(result.problems).toHaveLength(1);
    expect(result.problems[0]).toContain("/opt/claude-rc/authentik-blueprints");
    expect(result.problems[0]).toContain("/opt can be written by a user other than root (group can write)");
    expect(result.problems[0]).toContain("getfacl");
  });

  test("a folder without sudo.yaml is a problem", () => {
    const result = checkBlueprintFolder(FOLDER, disk([FOLDER]));
    expect(result.problems).toHaveLength(1);
    expect(result.problems[0]).toContain("sudo.yaml");
    expect(result.problems[0]).toContain("authentik refuses");
  });
});

describe("the folder check in the setup", () => {
  const run = (fake: ReturnType<typeof fakeAuthentik>, io: FolderIo, apply: boolean, folder: string | undefined) => {
    const log: string[] = [];
    return {
      log,
      result: () =>
        runSetup({
          url: "https://auth.example.com/",
          token: "t",
          apply,
          removeOldHub: false,
          settings: { ...DEFAULTS, sudo: true },
          publicUrl: "https://rc.example.com",
          ...(folder ? { blueprintFolder: folder } : {}),
          folderIo: io,
          fetch: fake.fetch,
          log: (line: string) => log.push(line),
        }),
    };
  };

  const unsafe = disk([FOLDER, `${FOLDER}/sudo.yaml`], { "/srv": "group can write" });

  test("apply with an unsafe folder stops before any write", async () => {
    const fake = fakeAuthentik();
    await rejectsWith(run(fake, unsafe, true, FOLDER).result(), "/srv can be written by a user other than root");
    expect(fake.writes()).toEqual([]);
  });

  test("apply with a missing sudo.yaml stops before any write", async () => {
    const fake = fakeAuthentik();
    await rejectsWith(run(fake, disk([FOLDER]), true, FOLDER).result(), "sudo.yaml");
    expect(fake.writes()).toEqual([]);
  });

  test("a plan with an unsafe folder writes nothing and ends with the problem", async () => {
    const fake = fakeAuthentik();
    await rejectsWith(run(fake, unsafe, false, FOLDER).result(), "/srv can be written");
    expect(fake.writes()).toEqual([]);
  });

  test("a folder that is not on this machine prints the note and the setup goes on", async () => {
    const fake = fakeAuthentik();
    const rig = run(fake, disk([]), true, FOLDER);
    await rig.result();
    expect(rig.log.some((line) => line.includes("does not exist on this machine"))).toBe(true);
  });

  test("a safe folder with the file passes, and no folder given means no check", async () => {
    await run(fakeAuthentik(), disk([FOLDER, `${FOLDER}/sudo.yaml`]), true, FOLDER).result();
    const rig = run(fakeAuthentik(), unsafe, true, undefined);
    await rig.result();
    expect(rig.log.some((line) => line.includes("does not exist on this machine"))).toBe(false);
  });
});
