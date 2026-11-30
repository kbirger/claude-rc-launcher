// Checks a compiled binary for the strings of the Windows code. Usage: bun scripts/ci/binary-markers.ts absent|present <binary>
// The Linux binary must hold none of them, and the Windows binary must hold all of them. reg.exe comes from
// server/src/platform/windows/clients.ts, and openssh-ssh-agent is a value in server/src/platform/windows/pipe.ts. The Windows check proves that
// the markers are still in the compiled code, so the Linux check cannot pass because a marker was renamed.
// server/test/platform-boundary.test.ts checks the imports. This script checks the binary.
import { readFileSync, statSync } from "node:fs";

export const WINDOWS_MARKERS = ["reg.exe", "openssh-ssh-agent"] as const;

export type Mode = "absent" | "present";

/** The problems that the check finds in `file`. An empty list means the check passes. */
export function checkMarkers(mode: Mode, file: string): string[] {
  let size = 0;

  try {
    size = statSync(file).size;
  } catch {
    // a missing file is reported below
  }

  if (size === 0) return [`${file} is missing or empty`];
  const content = readFileSync(file);
  const problems: string[] = [];

  for (const marker of WINDOWS_MARKERS) {
    const found = content.includes(marker);
    if (mode === "absent" && found)
      problems.push(`${file} contains ${marker}, a string of the Windows code in server/src/platform/windows/`);
    if (mode === "present" && !found)
      problems.push(`${file} does not contain ${marker}, a string of the Windows code in server/src/platform/windows/`);
  }

  return problems;
}

if (import.meta.main) {
  const [mode = "", file = ""] = process.argv.slice(2);

  if ((mode !== "absent" && mode !== "present") || file === "") {
    process.stderr.write("Usage: bun scripts/ci/binary-markers.ts absent|present <binary>\n");
    process.exitCode = 2;
  } else {
    const problems = checkMarkers(mode, file);
    for (const problem of problems) process.stderr.write(`${problem}\n`);
    process.exitCode = problems.length > 0 ? 1 : 0;
  }
}
