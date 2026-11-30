const KEY = "claude-rc-sidebar";

// localStorage can be missing or throw (private windows, blocked storage). The sidebar then starts open.
export function readSidebarOpen(): boolean {
  try {
    return localStorage.getItem(KEY) !== "false";
  } catch {
    return true;
  }
}

export function writeSidebarOpen(open: boolean): void {
  try {
    localStorage.setItem(KEY, String(open));
  } catch {
    // The storage can be blocked. Then the choice is not remembered.
  }
}
