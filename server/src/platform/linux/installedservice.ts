import { parseVersion } from "../../updates";
import type { UpdateEnv } from "./update";

/** The installed system service: a root binary and a system unit. */
export const SERVICE_BIN = "/usr/local/bin/claude-rc-launcher";
export const SERVICE_UNIT = "claude-rc-launcher";
export const SERVICE_UNIT_PATH = `/etc/systemd/system/${SERVICE_UNIT}.service`;

/** Where the installed service lives. The updater works on these layouts only. */
export interface ServiceLayout {
  /** `user`: the launcher is a unit of the service user's own systemd manager, and runs `systemctl --user`. */
  scope: "system" | "user";
  bin: string;
  unitPath: string;
}

/**
 * The layout of a scope. A system-scope service is `/usr/local/bin` with a unit in `/etc/systemd/system`. A user-scope
 * service belongs to its account: `~/.local/bin` with a unit in `~/.config/systemd/user`, so it updates and restarts
 * itself without root.
 */
export function serviceLayout(scope: "system" | "user", serviceHome: string): ServiceLayout {
  if (scope === "system") return { scope, bin: SERVICE_BIN, unitPath: SERVICE_UNIT_PATH };
  const home = serviceHome.replace(/\/+$/, "");
  return {
    scope,
    bin: `${home}/.local/bin/${SERVICE_UNIT}`,
    unitPath: `${home}/.config/systemd/user/${SERVICE_UNIT}.service`,
  };
}

/** The new service must stay active this long, otherwise the watchdog puts the old binary back. */
export const STAY_ACTIVE_SECONDS = 30;

const VERSION_TIMEOUT_MS = 10_000;

/** The version a binary reports with `--version` (`<prefix> <version>`), or undefined when it does not answer. */
export function binaryVersion(env: Pick<UpdateEnv, "run">, binary: string, prefix: string): string | undefined {
  return parseVersion(env.run([binary, "--version"], { timeoutMs: VERSION_TIMEOUT_MS }), prefix);
}

const shQuote = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`;

/**
 * A POSIX shell script that restarts `unit` after a short delay and waits until it has been active for
 * `waitSeconds` in a row. If that does not happen within twice that time, it moves `<bin>.prev` back over `bin` and
 * restarts the unit again. It must run outside the service (for example in a transient systemd unit), because the
 * service process ends with the first restart. With `userScope`, every `systemctl` in it is `systemctl --user`.
 */
export function watchdogScript(options: {
  bin: string;
  unit: string;
  waitSeconds: number;
  userScope?: boolean;
}): string {
  const wait = Math.max(1, Math.floor(options.waitSeconds));
  const userManager = options.userScope ? `systemctl() { command systemctl --user "$@"; }\n` : "";
  return `${userManager}bin=${shQuote(options.bin)}
unit=${shQuote(options.unit)}
wait=${wait}
limit=$((wait * 2))
sleep 2
if ! systemctl restart "$unit"; then
  echo "restarting $unit failed: restoring $bin.prev"
  mv -f "$bin.prev" "$bin" || { echo "cannot restore $bin.prev"; exit 2; }
  systemctl restart "$unit"
  exit 1
fi
up=0
tries=0
while [ "$tries" -lt "$limit" ]; do
  sleep 1
  tries=$((tries + 1))
  if systemctl is-active --quiet "$unit"; then
    up=$((up + 1))
    if [ "$up" -ge "$wait" ]; then
      echo "$unit stayed active for $wait seconds: the update is kept"
      exit 0
    fi
  else
    up=0
  fi
done
echo "$unit did not stay active for $wait seconds: restoring $bin.prev"
mv -f "$bin.prev" "$bin" || { echo "cannot restore $bin.prev"; exit 2; }
systemctl restart "$unit"
exit 1
`;
}
