import { createHash } from "node:crypto";
import type { Config } from "../config";

const NAME_RE = /^[A-Za-z0-9._][A-Za-z0-9._-]{0,63}$/; // no leading "-": it would be parsed as a CLI flag

export function instanceId(absPath: string): string {
  return createHash("sha256").update(absPath).digest("hex").slice(0, 12);
}

export function isValidName(name: string): boolean {
  return NAME_RE.test(name);
}

export function defaultName(cfg: Pick<Config, "namePrefix">, absPath: string): string {
  // A drive-letter or UNC path uses "\" as well as "/"; a POSIX path only "/".
  const windowsStyle = /^([A-Za-z]:|\\\\)/.test(absPath);
  const rest = windowsStyle ? absPath.replace(/^[A-Za-z]:/, "") : absPath;
  const base =
    rest
      .split(windowsStyle ? /[\\/]/ : "/")
      .filter(Boolean)
      .pop() ?? "";
  const raw = (cfg.namePrefix + base)
    .replace(/[^A-Za-z0-9._-]/gu, "-")
    .replace(/^-+/, "")
    .slice(0, 64);
  return raw || "claude";
}
