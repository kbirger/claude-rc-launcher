import { expect, test } from "vitest";
import type { GlobalSession } from "./api";
import {
  ago,
  backgroundOffer,
  humanSize,
  joinPath,
  lastSegments,
  relativeTo,
  sessionBranch,
  sessionDetail,
  sessionMatches,
  sessionState,
  sessionTitle,
  sessionsHref,
  stopOffer,
  noActionReason,
  originLabel,
  safeClaudeUrl,
  showHidden,
  touchedRows,
  worktreeName,
  splitPath,
} from "./format";

test("relativeTo cuts the root off a path inside it", () => {
  expect(relativeTo("/r/p", "/r/p/src/a.ts")).toBe("src/a.ts");
  expect(relativeTo("/r/p/", "/r/p/a.ts")).toBe("a.ts");
});

test("relativeTo gives undefined for the root itself or a path outside", () => {
  expect(relativeTo("/r/p", "/r/p")).toBeUndefined();
  expect(relativeTo("/r/p", "/r/pq/a.ts")).toBeUndefined();
  expect(relativeTo("/r/p", "/x/a.ts")).toBeUndefined();
});

test("lastSegments keeps the final two", () => {
  expect(lastSegments("/a/b/c/d.txt")).toBe("c/d.txt");
  expect(lastSegments("d.txt")).toBe("d.txt");
});

test("joinPath joins without a leading slash", () => {
  expect(joinPath("", "a")).toBe("a");
  expect(joinPath("a/b", "c")).toBe("a/b/c");
});

test("humanSize uses B, KB and MB", () => {
  expect(humanSize(12)).toBe("12 B");
  expect(humanSize(2048)).toBe("2.0 KB");
  expect(humanSize(5 * 1024 * 1024)).toBe("5.0 MB");
});

test("ago gives a short relative time", () => {
  const now = Date.parse("2026-01-02T00:00:00Z");
  expect(ago("2026-01-01T23:59:30Z", now)).toBe("now");
  expect(ago("2026-01-01T23:15:00Z", now)).toBe("45m ago");
  expect(ago("2026-01-01T20:00:00Z", now)).toBe("4h ago");
  expect(ago("2025-12-30T00:00:00Z", now)).toBe("3d ago");
  expect(ago("nonsense", now)).toBe("—");
});

test("worktreeName gives the last segment of a work tree root", () => {
  expect(worktreeName("/p/.claude/worktrees/feat-x")).toBe("feat-x");
  expect(worktreeName("/p")).toBeUndefined();
});

test("sessionsHref leaves empty values out", () => {
  expect(sessionsHref({ host: "h", instance: "i", session: undefined, path: "" })).toBe("/sessions?host=h&instance=i");
});

test("relativeTo handles Windows paths", () => {
  expect(relativeTo("C:\\r\\p", "C:\\r\\p\\src\\a.ts")).toBe("src/a.ts");
  expect(relativeTo("c:\\R\\p", "C:\\r\\P\\a.ts")).toBe("a.ts");
  expect(relativeTo("C:\\", "C:\\a.ts")).toBe("a.ts");
  expect(relativeTo("C:\\r\\p", "C:\\r\\p")).toBeUndefined();
  expect(relativeTo("C:\\r\\p", "C:\\r\\pq\\a.ts")).toBeUndefined();
  expect(relativeTo("C:\\r\\p", "D:\\r\\p\\a.ts")).toBeUndefined();
});

test("relativeTo stays case-sensitive for a POSIX root", () => {
  expect(relativeTo("/r/P", "/r/p/a.ts")).toBeUndefined();
});

test("worktreeName handles a Windows root", () => {
  expect(worktreeName("C:\\r\\p\\.claude\\worktrees\\feat-x")).toBe("feat-x");
});

test("touchedRows keeps the node order, newest first", () => {
  const helper = (path: string, at: string) => ({ path, inside: true, tool: "edit" as const, at, confirmed: true });
  const rows = touchedRows(
    [
      helper("/r/new.ts", "2026-11-11T12:00:00Z"),
      helper("/r/mid.ts", "2026-11-11T11:00:00Z"),
      helper("/r/old.ts", "2026-11-11T10:00:00Z"),
    ],
    "/r",
  );
  expect(rows.map((row) => row.rel)).toEqual(["new.ts", "mid.ts", "old.ts"]);
});

test("sessionsHref carries hidden=1 and drops a false hidden", () => {
  expect(sessionsHref({ session: "s", view: "folder", path: "src", hidden: true })).toBe(
    "/sessions?session=s&view=folder&path=src&hidden=1",
  );
  expect(sessionsHref({ session: "s", view: "folder", hidden: false })).toBe("/sessions?session=s&view=folder");
});

test("showHidden reads hidden=1 and turns on for a path through a dot name", () => {
  expect(showHidden("1", "")).toBe(true);
  expect(showHidden(null, "src/a")).toBe(false);
  expect(showHidden("0", "src")).toBe(false);
  expect(showHidden(null, ".github/workflows")).toBe(true);
  expect(showHidden(undefined, "src/.cache")).toBe(true);
  expect(showHidden(null, "src\\.cache")).toBe(true);
});

test("lastSegments accepts Windows separators", () => {
  expect(lastSegments("C:\\r\\p\\src\\a.ts")).toBe("src/a.ts");
});

test("sessionsHref encodes awkward values so they come back unchanged", () => {
  const vals = { path: "a b/#?%&+.txt", file: "javascript:alert(1)", host: "//evil.example", instance: "i d" };
  const href = sessionsHref(vals);
  expect(href.startsWith("/sessions?")).toBe(true);
  // Stays a same-origin path: never a protocol or a protocol-relative URL.
  expect(new URL(href, "https://hub.example").origin).toBe("https://hub.example");
  const urlSearchParams = new URL(href, "https://hub.example").searchParams;
  for (const [key, value] of Object.entries(vals)) expect(urlSearchParams.get(key)).toBe(value);
  expect(href).not.toContain("#");
  expect(href).toContain("%2B");
});

const sess = { id: "abcdef1234567890", root: "/r", startedAt: "", lastActiveAt: "2026-01-01T00:00:00Z" };
const NOW = Date.parse("2026-01-01T02:00:00Z");

test("sessionTitle gives the name or a placeholder", () => {
  expect(sessionTitle({ ...sess, name: "Fix bug" })).toBe("Fix bug");
  expect(sessionTitle(sess)).toBeUndefined();
});

test("sessionDetail lists the id and the age, and the branch has its own function", () => {
  expect(sessionDetail({ ...sess, branch: "main" }, NOW)).toEqual(["abcdef12", expect.stringMatching(/^2h ago · /)]);
  expect(sessionDetail(sess, NOW)).toEqual(["abcdef12", expect.stringMatching(/^2h ago · /)]);
});

test("sessionBranch returns a real branch only", () => {
  expect(sessionBranch({ ...sess, branch: "main" })).toBe("main");
  expect(sessionBranch({ ...sess, branch: "HEAD" })).toBeUndefined();
  expect(sessionBranch(sess)).toBeUndefined();
});

test("sessionsHref encodes an abs value so it comes back unchanged", () => {
  for (const abs of ["/home/u/a b#c?d%e&f+g é.txt", "C:\\Users\\u\\ü.txt", "/x/%2e%2e/y"]) {
    const href = sessionsHref({ host: "h", instance: "i", session: "s", view: "touched", abs });
    expect(href.startsWith("/sessions?")).toBe(true);
    expect(href).not.toContain("#");
    expect(new URL(href, "https://hub.example").origin).toBe("https://hub.example");
    expect(new URL(href, "https://hub.example").searchParams.get("abs")).toBe(abs);
  }
});

test("touchedRows gives no link to a file that was not written (denied, failed or no result)", () => {
  const rows = touchedRows(
    [
      { path: "/r/src/a.ts", inside: true, tool: "edit", at: "", confirmed: false },
      { path: "/home/u/.ssh/id_rsa", inside: false, tool: "edit", at: "", confirmed: false },
    ],
    "/r",
  );
  expect(rows.map((row) => [row.rel, row.link])).toEqual([
    ["src/a.ts", undefined],
    [undefined, undefined],
  ]);
});

test("touchedRows keeps the link when an older node sends no confirmed field (the node is the gate)", () => {
  const rows = touchedRows([{ path: "/r/a.ts", inside: true, tool: "edit", at: "" }], "/r");
  expect(rows[0]!.link).toEqual({ file: "a.ts" });
});

test("touchedRows links every written row: inside files by relative path, the rest by abs", () => {
  const rows = touchedRows(
    [
      { path: "/r/src/a.ts", inside: true, tool: "edit", at: "", confirmed: true },
      { path: "/home/u/notes.md", inside: false, tool: "write", at: "", confirmed: true },
      { path: "/r", inside: true, tool: "write", at: "", confirmed: true },
    ],
    "/r",
  );
  expect(rows.map((row) => row.link)).toEqual([{ file: "src/a.ts" }, { abs: "/home/u/notes.md" }, { abs: "/r" }]);
  expect(rows[1]!.rel).toBeUndefined();
});

test("sessionState is live for a running session, and busy only for the busy status", () => {
  expect(sessionState({ ...sess, live: { status: "busy", remoteControl: false } })).toEqual({
    live: true,
    busy: true,
    label: "live",
    title: "Running, busy",
    remoteControl: false,
  });
  expect(sessionState({ ...sess, live: { status: "idle", remoteControl: false } })).toEqual({
    live: true,
    busy: false,
    label: "live",
    title: "Running, idle",
    remoteControl: false,
  });
});

test("sessionState carries the Remote Control flag", () => {
  expect(sessionState({ ...sess, live: { status: "idle", remoteControl: true } }).remoteControl).toBe(true);
});

test("sessionState is offline for a session that is not running", () => {
  expect(sessionState(sess)).toEqual({
    live: false,
    busy: false,
    label: "offline",
    title: "Not running",
    remoteControl: false,
  });
});

test("sessionState names no status for a value other than busy or idle, or for none", () => {
  expect(sessionState({ ...sess, live: { status: "x".repeat(32), remoteControl: false } }).title).toBe("Running");
  expect(sessionState({ ...sess, live: { status: "", remoteControl: true } })).toMatchObject({
    live: true,
    title: "Running",
    remoteControl: true,
  });
  expect(sessionState({ ...sess, live: { remoteControl: false } }).title).toBe("Running");
});

test("splitPath gives the last name and the folder above it", () => {
  expect(splitPath("src/lib/a.svelte")).toEqual({ name: "a.svelte", dir: "src/lib" });
  expect(splitPath("a.svelte")).toEqual({ name: "a.svelte", dir: "" });
  expect(splitPath("/etc/hosts")).toEqual({ name: "hosts", dir: "/etc" });
  expect(splitPath("/x")).toEqual({ name: "x", dir: "/" });
  expect(splitPath("C:\\proj\\src\\a.ts")).toEqual({ name: "a.ts", dir: "C:/proj/src" });
});

test("sessionMatches needs every word in the name, id, branch or folder", () => {
  const item = { ...sess, name: "Fix login", branch: "feat/auth", root: "/r/app" };
  expect(sessionMatches(item, "")).toBe(true);
  expect(sessionMatches(item, "LOGIN auth")).toBe(true);
  expect(sessionMatches(item, "abcdef12")).toBe(true);
  expect(sessionMatches(item, "login nope")).toBe(false);
});

test("globalMatches also matches the node name and the instance name", async () => {
  const { globalMatches } = await import("./format");
  const text: GlobalSession = {
    id: "abcdef12",
    root: "/work/proj",
    startedAt: "",
    lastActiveAt: "",
    instance: { id: "i", name: "Blog", path: "/p", state: "active" },
    host: { id: "nas", name: "Basement NAS" },
  };
  expect(globalMatches(text, "basement")).toBe(true);
  expect(globalMatches(text, "BLOG")).toBe(true);
  expect(globalMatches(text, "proj")).toBe(true);
  expect(globalMatches(text, "zzz")).toBe(false);
  expect(globalMatches(text, "")).toBe(true);
});

test("backgroundOffer", () => {
  const base = { id: "s1", root: "/p", startedAt: "", lastActiveAt: "" };
  expect(backgroundOffer(base)).toBe("start");
  expect(backgroundOffer({ ...base, live: { remoteControl: false } })).toBe("restart");
  expect(backgroundOffer({ ...base, live: { remoteControl: true } })).toBeUndefined();
  expect(backgroundOffer({ ...base, id: "2c82c1e2-c87f-5ad0-8721-058760173de5" })).toBeUndefined();
});

test("stopOffer", () => {
  const base = { id: "s1", root: "/p", startedAt: "", lastActiveAt: "" };
  expect(stopOffer({ ...base, live: { remoteControl: true, background: true } })).toBe("background");
  expect(stopOffer({ ...base, id: "2c82c1e2-c87f-5ad0-8721-058760173de5", live: { remoteControl: true } })).toBe(
    "server",
  );
  expect(stopOffer({ ...base, live: { remoteControl: false } })).toBeUndefined();
  expect(
    stopOffer({ ...base, id: "2c82c1e2-c87f-5ad0-8721-058760173de5", live: { remoteControl: false } }),
  ).toBeUndefined();
  expect(stopOffer({ ...base, id: "2c82c1e2-c87f-5ad0-8721-058760173de5" })).toBeUndefined();
  expect(stopOffer(base)).toBeUndefined();
});

const plain = { id: "s1", root: "/p", startedAt: "", lastActiveAt: "" };
const v5 = "2c82c1e2-c87f-5ad0-8721-058760173de5";

test("without origin the id rule decides", () => {
  expect(backgroundOffer({ ...plain, id: v5 })).toBeUndefined();
  expect(backgroundOffer(plain)).toBe("start");
  expect(stopOffer({ ...plain, id: v5, live: { remoteControl: true } })).toBe("server");
});

test("origin server decides the offers", () => {
  const server = { ...plain, origin: "server" as const };
  expect(backgroundOffer(server)).toBeUndefined();
  expect(stopOffer({ ...server, live: { remoteControl: true } })).toBe("server");
  // A version 5 id does not decide when the origin says otherwise.
  expect(backgroundOffer({ ...plain, id: v5, origin: "terminal" })).toBe("start");
  expect(stopOffer({ ...plain, id: v5, origin: "terminal", live: { remoteControl: true } })).toBeUndefined();
});

test("noActionReason: a server session that is not running", () => {
  expect(noActionReason({ ...plain, origin: "server" })).toBe(
    "Its server starts it when you open it in the Claude app.",
  );
});

test("noActionReason: a live terminal session with Remote Control", () => {
  expect(noActionReason({ ...plain, origin: "terminal", live: { remoteControl: true } })).toBe(
    "It runs in a terminal. Stop it there.",
  );
});

test("noActionReason: any other case", () => {
  expect(noActionReason({ ...plain, origin: "script", live: { remoteControl: true } })).toBe(
    "This session has no action here.",
  );
  expect(noActionReason({ ...plain, origin: "server", live: { remoteControl: true } })).toBe(
    "This session has no action here.",
  );
});

test("originLabel names the four origins", () => {
  expect(originLabel("server")).toBe("Server session");
  expect(originLabel("background")).toBe("Background session");
  expect(originLabel("terminal")).toBe("Terminal session");
  expect(originLabel("script")).toBe("Script");
  expect(originLabel(undefined)).toBeUndefined();
});

test("safeClaudeUrl accepts only a claude.ai session address", () => {
  const good = "https://claude.ai/code/session_abcdefghij123";
  expect(safeClaudeUrl(good)).toBe(good);
  expect(safeClaudeUrl(`https://claude.ai/code/session_${"a".repeat(64)}`)).toBeDefined();
  expect(safeClaudeUrl("javascript:alert(1)")).toBeUndefined();
  expect(safeClaudeUrl("https://evil.example/code/session_abcdefghij123")).toBeUndefined();
  expect(safeClaudeUrl("https://claude.ai.evil.com/code/session_abcdefghij123")).toBeUndefined();
  expect(safeClaudeUrl(`${good}/x`)).toBeUndefined();
  expect(safeClaudeUrl(`${good}?next=x`)).toBeUndefined();
  expect(safeClaudeUrl(`${good}\n`)).toBeUndefined();
  expect(safeClaudeUrl("http://claude.ai/code/session_abcdefghij123")).toBeUndefined();
  expect(safeClaudeUrl("https://claude.ai/code/session_short")).toBeUndefined();
  expect(safeClaudeUrl(`https://claude.ai/code/session_${"a".repeat(65)}`)).toBeUndefined();
  expect(safeClaudeUrl(undefined)).toBeUndefined();
  expect(safeClaudeUrl(42)).toBeUndefined();
  expect(safeClaudeUrl({ toString: () => good })).toBeUndefined();
});
