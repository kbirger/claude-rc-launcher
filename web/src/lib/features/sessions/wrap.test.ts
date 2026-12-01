// @vitest-environment jsdom
// Class checks for the wrapped rows. The real proof that nothing scrolls sideways is the Chromium run in the task report.
import { flushSync, mount, unmount } from "svelte";
import { afterEach, expect, test, vi } from "vitest";
import { createQueryClient } from "#lib/shared/query";
import type { Listing, Session, TouchedFile } from "./api";
import WrapHarness from "./WrapHarness.svelte";

const long = "a".repeat(200);
const deep = `src/${"d".repeat(60)}/${"e".repeat(60)}/${long}.svelte`;
const touched: TouchedFile[] = [
  { path: `/proj/${deep}`, inside: true, tool: "write", at: "2026-11-12T10:00:00Z", confirmed: true },
  {
    path: `/var/opt/${"x".repeat(100)}/outside.ts`,
    inside: false,
    tool: "edit",
    at: "2026-11-12T10:00:00Z",
    confirmed: true,
  },
  { path: "/proj/not-written.ts", inside: true, tool: "write", at: "2026-11-12T10:00:00Z", confirmed: false },
];
const listing: Listing = {
  path: "",
  parent: null,
  entries: [
    { name: long, kind: "file", size: 5, mtime: "2026-11-12T10:00:00Z" },
    { name: long + "b", kind: "dir", mtime: "2026-11-12T10:00:00Z" },
    { name: "dev", kind: "other", mtime: "2026-11-12T10:00:00Z" },
  ],
};
const sessions: Session[] = [
  {
    id: "11111111-1111-4111-8111-111111111111",
    root: `/proj/.claude/worktrees/${long}`,
    name: long,
    branch: long,
    startedAt: "2026-11-12T10:00:00Z",
    lastActiveAt: "2026-11-12T10:00:00Z",
  },
];
vi.mock("../../realtime/sessions", () => ({ connectSessions: () => () => {} }));
vi.mock("./api", async (orig) => ({
  ...(await orig<typeof import("./api")>()),
  getTouched: async () => touched,
  listFiles: async () => listing,
  listAllSessions: async () => ({
    sessions: sessions.map((text) => ({
      ...text,
      instance: { id: "0123456789ab", name: "i", path: "/proj", state: "active" },
      host: { id: "h", name: "h" },
    })),
    hosts: [{ id: "h", name: "h", status: "ok" }],
  }),
}));

const open: Array<() => void> = [];
afterEach(() => {
  for (const url of open.splice(0)) url();
});

async function show(which: "touched" | "folder" | "list", path = "") {
  const target = document.createElement("div");
  document.body.append(target);
  const item = mount(WrapHarness, { target, props: { which, path, client: createQueryClient() } });
  open.push(() => {
    unmount(item);
    target.remove();
  });
  // A skeleton row is also an li, so only an li outside a busy skeleton means that data arrived.
  await vi.waitFor(() => expect(target.querySelector('li:not([aria-busy="true"] li)')).not.toBeNull());
  flushSync();
  return target;
}

const bad = (event: Element) => /\b(truncate|whitespace-nowrap|line-clamp-\d)\b/.test(event.className.toString());
// A badge holds one short fixed word (live, offline), never text from the user, so it may stay on one line. The session name in the list is cut with an ellipsis on purpose: it is the card heading (h3) of EntityCard. The branch name, the work tree name and the id and time of a session are cut the same way, so that each stays on one line: the tooltip holds the whole text.
const noClip = (item: HTMLElement) =>
  expect(
    [...item.querySelectorAll("*")].filter(
      (event) =>
        bad(event) &&
        event.getAttribute("data-slot") !== "badge" &&
        !event.matches(
          '[data-slot="entity-card"] h3, [data-session-branch] > span, [data-session-worktree] > span, [data-session-detail]',
        ),
    ),
  ).toEqual([]);

test("Touched rows show the name in bold and the folder below it, both wrapping", async () => {
  const item = await show("touched");
  noClip(item);
  const rows = item.querySelectorAll("li");
  expect(rows).toHaveLength(3);
  const name = rows[0].querySelector("[data-file-name]")!;
  expect(name.textContent).toBe(`${long}.svelte`);
  expect(name.className).toContain("font-semibold");
  expect(name.className).toContain("[overflow-wrap:anywhere]");
  const dir = rows[0].querySelector("[data-file-dir]")!;
  expect(dir.textContent).toBe(`src/${"d".repeat(60)}/${"e".repeat(60)}`);
  expect(dir.className).toContain("text-xs");
  expect(dir.className).toContain("[overflow-wrap:anywhere]");
  // Outside the session folder the absolute path stays.
  expect(rows[1].querySelector("[data-file-dir]")!.textContent).toBe(`/var/opt/${"x".repeat(100)}`);
  expect(rows[1].textContent).toContain("outside the session folder");

  // The row is a flex child that can shrink, at least 44 px high.
  for (const li of rows) {
    expect(li.className).toContain("min-w-0");
    expect(li.firstElementChild!.className).toContain("min-h-11");
    expect(li.firstElementChild!.className).toContain("min-w-0");
  }
});

test("Folder entries and the breadcrumb wrap", async () => {
  const item = await show("folder", `${"p".repeat(100)}/q`);
  noClip(item);
  const names = [...item.querySelectorAll("li span")].filter(
    (text) => text.textContent === long || text.textContent === `${long}b/`,
  );
  expect(names).toHaveLength(2);
  for (const count of names) expect(count.className).toContain("[overflow-wrap:anywhere]");
  const crumbs = item.querySelectorAll('nav[aria-label="Folder"] a');
  // The session folder and the first folder are links. The folder you are in (q) is the current crumb and not a link.
  expect(crumbs).toHaveLength(2);
  for (const crumb of crumbs) expect(crumb.className).toContain("[overflow-wrap:anywhere]");
  expect(item.querySelector('nav[aria-label="Folder"] [aria-current="page"]')!.textContent).toBe("q");
});

test("Session rows cut the title, the details and the work tree to one line each", async () => {
  const item = await show("list");
  noClip(item);
  expect(item.textContent).toContain(long);
  const title = item.querySelector("[data-session-title]")!.closest("h3")!;
  expect(title.className).toContain("truncate");
  expect(title.getAttribute("title")).toBe(long);
  const branch = item.querySelector("[data-session-branch] > span")!;
  expect(branch.className).toContain("truncate");
  expect(branch.getAttribute("title")).toBe(long);
  const worktree = item.querySelector("[data-session-worktree] > span")!;
  expect(worktree.className).toContain("truncate");
  expect(worktree.getAttribute("title")).toBe(long);

  for (const detail of item.querySelectorAll("[data-session-detail]")) {
    expect(detail.className).toContain("truncate");
    expect(detail.getAttribute("title")).toBe(detail.textContent);
  }
});
