// The persistent Claude Code daemon unit of an instance user, for background sessions (see sessions/background/).
import { envLine, execWord } from "./unit";

export const daemonUnitName = (user: string): string => `claude-rc-daemon-${user}.service`;

/** Read the origin line of `claude daemon status`. No pid line means the daemon does not run. */
export function parseDaemonOrigin(statusStdout: string): "foreground" | "transient" | "other" | undefined {
  if (!/^pid:/m.test(statusStdout)) return undefined;
  const match = /^origin:\s*(\S+)/m.exec(statusStdout);
  if (!match) return undefined;
  if (match[1] === "foreground") return "foreground";
  if (match[1] === "transient") return "transient";
  return "other";
}

export function renderDaemonUnit(unit: {
  scope: "system" | "user";
  user: string;
  home: string;
  path: string;
  claudeBin: string;
}): string {
  const userScope = unit.scope === "user";
  return [
    "[Unit]",
    "Description=Claude Code background daemon",
    "After=network-online.target",
    "Wants=network-online.target",
    "",
    "[Service]",
    "Type=simple",
    ...(userScope ? [] : [`User=${unit.user}`]),
    envLine("HOME", unit.home),
    envLine("PATH", unit.path),
    // When Claude Code updates itself, the daemon starts its successor and exits. KillMode=process keeps the successor
    // in the unit, and a new `daemon run` cannot displace it. This line stops any left-over daemon before each start.
    // The sessions keep running, and the new daemon adopts them. If no daemon runs, the "-" lets the start go on.
    `ExecStartPre=-${[unit.claudeBin, "daemon", "stop", "--any", "--keep-workers"].map(execWord).join(" ")}`,
    `ExecStart=${[unit.claudeBin, "daemon", "run"].map(execWord).join(" ")}`,
    "KillMode=process",
    "Restart=always",
    "RestartSec=5",
    "",
    "[Install]",
    userScope ? "WantedBy=default.target" : "WantedBy=multi-user.target",
    "",
  ].join("\n");
}
