// Checks a compiled binary for the strings of the code of each platform.
// Usage: bun scripts/ci/binary-markers.ts linux|windows <binary>
// A Linux binary must hold every Linux marker and no Windows marker. A Windows binary must hold every Windows marker
// and no Linux marker. The check for the markers of its own platform proves that they are still in the compiled code.
// So the check for the markers of the other platform cannot pass only because a marker was renamed.
// Windows markers: reg.exe comes from server/src/platform/windows/clients.ts, and openssh-ssh-agent is a value in
// server/src/platform/windows/pipe.ts.
// Linux markers: --collect is an argument of systemd-run in server/src/platform/linux/updateenv.ts, and
// loginctl comes from server/src/platform/linux/LinuxInstances.ts. The marker is --collect and not systemd-run,
// because the web UI, which the Linux binary embeds, also holds the text systemd-run. /usr/bin/setpriv is the first
// path of the user switch in server/src/platform/linux/asuser.ts.
// server/test/platform-boundary.test.ts checks the imports. This script checks the binary.
import { readFileSync, statSync } from "node:fs";

export const WINDOWS_MARKERS = ["reg.exe", "openssh-ssh-agent"] as const;
export const LINUX_MARKERS = ["--collect", "loginctl", "/usr/bin/setpriv"] as const;

export type Kind = "linux" | "windows";

const MARKERS: Record<Kind, { own: readonly string[]; other: readonly string[]; otherKind: Kind }> = {
  linux: { own: LINUX_MARKERS, other: WINDOWS_MARKERS, otherKind: "windows" },
  windows: { own: WINDOWS_MARKERS, other: LINUX_MARKERS, otherKind: "linux" },
};

const describeMarker = (kind: Kind) =>
  `a string of the ${kind === "linux" ? "Linux" : "Windows"} code in server/src/platform/${kind}/`;

/** The problems that the check finds in `file`, a binary of `kind`. An empty list means the check passes. */
export function checkBinary(kind: Kind, file: string): string[] {
  let size = 0;

  try {
    size = statSync(file).size;
  } catch {
    // a missing file is reported below
  }

  if (size === 0) return [`${file} is missing or empty`];
  const content = readFileSync(file);
  const { own, other, otherKind } = MARKERS[kind];
  const problems: string[] = [];

  for (const marker of own) {
    if (!content.includes(marker)) problems.push(`${file} does not contain ${marker}, ${describeMarker(kind)}`);
  }

  for (const marker of other) {
    if (content.includes(marker)) problems.push(`${file} contains ${marker}, ${describeMarker(otherKind)}`);
  }

  return problems;
}

if (import.meta.main) {
  const [kind = "", file = ""] = process.argv.slice(2);

  if ((kind !== "linux" && kind !== "windows") || file === "") {
    process.stderr.write("Usage: bun scripts/ci/binary-markers.ts linux|windows <binary>\n");
    process.exitCode = 2;
  } else {
    const problems = checkBinary(kind, file);
    for (const problem of problems) process.stderr.write(`${problem}\n`);
    process.exitCode = problems.length > 0 ? 1 : 0;
  }
}
