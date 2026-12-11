import { win32 } from "node:path";

/** The names that the Windows update works with: the release assets, the installed files and the update marker. */
export const WIN_ASSET = "claude-rc-launcher-win-x64.exe";
export const WIN_CLIENT_ASSET = "claude-rc-windows-x64.exe";
export const SERVICE_EXE = "claude-rc-launcher.exe";
export const WINSW_EXE = "claude-rc-launcher-svc.exe";
export const PENDING_FILE = "update-pending.json";
/** The same time as on Linux: the new agent must run this long, or the launcher rolls the update back. */
export const STAY_ACTIVE_SECONDS = 30;
/** The exit code of an agent that stops itself for an update. Any non-zero code makes WinSW restart the service. */
export const UPDATE_EXIT_CODE = 75;

export const CLIENT_PREFIX = "claude-rc";
export const BY_HAND = "Update the client by hand: run install.ps1 -ClientOnly in an elevated PowerShell";

/** The elevate helper: its release asset, the name of the installed file, and what to do when the update cannot replace it. */
export const WIN_ELEVATE_ASSET = "claude-rc-elevate.exe";
export const ELEVATE_HELPER_EXE = "claude-rc-elevate.exe";
export const BY_HAND_HELPER = "Update the sudo helper by hand: run install.ps1 -Sudo in an elevated PowerShell";

export const pendingPath = (dataDir: string): string => win32.join(dataDir, PENDING_FILE);
