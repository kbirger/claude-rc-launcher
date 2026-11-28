import { envLine, execWord } from "./unit";

/** A session id that a server created is a v5 uuid. Claude Code made the others. */
export const isServerSessionId = (id: string): boolean => /^[0-9a-f]{8}-[0-9a-f]{4}-5/.test(id);

export const shortId = (sessionId: string): string => sessionId.slice(0, 8);

export const resumeArgs = (sessionId: string): string[] => ["--bg", "--remote-control", "--resume", sessionId];

export const daemonUnitName = (user: string): string => `claude-rc-daemon-${user}.service`;

export function parseBackgrounded(
  stdout: string,
  sessionId: string,
  ownDaemonFails: boolean,
): { ok: true } | { ok: false; error: string } {
  if (stdout.includes("started a copy as")) {
    return { ok: false, error: "Claude Code started a copy of the session instead of the session itself." };
  }
  if (ownDaemonFails && stdout.includes("Starting background service")) {
    return { ok: false, error: "The session started outside the daemon unit. A node restart stops it." };
  }
  if (stdout.includes(`backgrounded · ${shortId(sessionId)}`)) return { ok: true };
  return { ok: false, error: "Claude Code did not start the session in the background." };
}

/** True when the output of `claude agents --json` lists a job for the session. */
export function hasJob(agentsJson: string, sessionId: string): boolean {
  try {
    const jobs: unknown = JSON.parse(agentsJson);
    return Array.isArray(jobs) && jobs.some((job) => (job as { sessionId?: unknown })?.sessionId === sessionId);
  } catch {
    return false;
  }
}

/** Read the origin line of `claude daemon status`. No pid line means the daemon does not run. */
export function parseDaemonOrigin(statusStdout: string): "foreground" | "transient" | "other" | undefined {
  if (!/^pid:/m.test(statusStdout)) return undefined;
  const match = /^origin:\s*(\S+)/m.exec(statusStdout);
  if (!match) return undefined;
  if (match[1] === "foreground") return "foreground";
  if (match[1] === "transient") return "transient";
  return "other";
}

export function renderDaemonUnit(o: {
  scope: "system" | "user";
  user: string;
  home: string;
  path: string;
  claudeBin: string;
}): string {
  const userScope = o.scope === "user";
  return [
    "[Unit]",
    "Description=Claude Code background daemon",
    "After=network-online.target",
    "Wants=network-online.target",
    "",
    "[Service]",
    "Type=simple",
    ...(userScope ? [] : [`User=${o.user}`]),
    envLine("HOME", o.home),
    envLine("PATH", o.path),
    `ExecStart=${[o.claudeBin, "daemon", "run"].map(execWord).join(" ")}`,
    "KillMode=process",
    "Restart=always",
    "RestartSec=5",
    "",
    "[Install]",
    userScope ? "WantedBy=default.target" : "WantedBy=multi-user.target",
    "",
  ].join("\n");
}
