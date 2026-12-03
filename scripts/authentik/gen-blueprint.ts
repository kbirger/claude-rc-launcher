/**
 * Writes the release files of the sudo blueprint into a folder.
 *
 *   bun scripts/authentik/gen-blueprint.ts <folder>
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { blueprintYaml, expectJson } from "./blueprint-model";

const folder = process.argv[2];

if (!folder) throw new Error("usage: bun scripts/authentik/gen-blueprint.ts <folder>");

mkdirSync(folder, { recursive: true });
writeFileSync(join(folder, "claude-rc-sudo-blueprint.yaml"), blueprintYaml());
writeFileSync(join(folder, "claude-rc-sudo-blueprint.expect.json"), expectJson());
console.log(`wrote the sudo blueprint and its expected values into ${folder}`);
