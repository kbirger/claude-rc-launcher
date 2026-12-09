// The mock data of the demo hub: three machines, a few instances and sessions, blocked calls and files.
// The values are made up. They show the features that the README demo points at.
import type { Instance } from "#contracts/instances";
import type { Session } from "#contracts/sessions";

const MB = 1024 * 1024;

/** A time `minutes` before now, as an ISO string. */
export const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

export const HOSTS = [
  { id: "local", name: "homelab", platform: "linux" },
  { id: "devbox", name: "devbox", platform: "linux" },
  { id: "gaming-pc", name: "gaming-pc", platform: "win32" },
].map((host) => ({ ...host, status: "ok", version: "0.43.0", clientVersion: "0.43.0", sessions: true }));

export const hostName = (id: string) => HOSTS.find((host) => host.id === id)?.name ?? id;

/** The folder separator of a host. */
export const separatorOf = (host: string) => (host === "gaming-pc" ? "\\" : "/");

const SAME_DIR = { createSession: true, spawnMode: "same-dir" as const };

const instance = (id: string, path: string, minutes: number, memory: number): Instance => ({
  id,
  path,
  name: path.split(/[\\/]/).pop() ?? path,
  state: "active",
  startedAt: minutesAgo(minutes),
  user: "alex",
  settings: SAME_DIR,
  memory: memory * MB,
});

/** The instances of each host. A start adds one at the front. */
export const instances: Partial<Record<string, Instance[]>> = {
  local: [instance("a1", "/srv/projects/blog", 95, 412), instance("a2", "/srv/projects/home-automations", 1560, 288)],
  devbox: [
    { ...instance("b1", "/home/alex/code/api-server", 40, 530), settings: { ...SAME_DIR, spawnMode: "worktree" } },
  ],
  "gaming-pc": [instance("c1", "C:\\Users\\alex\\src\\mod-tools", 12, 350)],
};

/** A session with the host and the instance that it belongs to. */
export type DemoSession = Session & { host: string; instance: string };

/** The busy session that the demo opens. */
export const BLOG_SESSION = "3f9c2a71-5d0e-4b8a-9e61-0c2d7f4ab8e2";

interface SessionSeed {
  id: string;
  host: string;
  instance: string;
  name: string;
  branch: string;
  started: number;
}

const session = (seed: SessionSeed, active: number, status?: string): DemoSession => {
  const root = instances[seed.host]?.find((item) => item.id === seed.instance)?.path ?? "";
  const live = status ? { live: { status, remoteControl: true }, memory: 300 * MB } : {};
  const { started, ...rest } = seed;
  return {
    ...rest,
    root,
    startedAt: minutesAgo(started),
    lastActiveAt: minutesAgo(active),
    origin: "server",
    remoteControl: true,
    ...live,
  };
};

export const sessions: DemoSession[] = [
  session(
    {
      id: BLOG_SESSION,
      host: "local",
      instance: "a1",
      name: "Add a dark mode toggle to the header",
      branch: "main",
      started: 95,
    },
    0.2,
    "busy",
  ),
  session(
    {
      id: "a81e44c0-2b7f-4f3d-8c15-6e9d0b3a7f14",
      host: "devbox",
      instance: "b1",
      name: "Fix the flaky login tests",
      branch: "fix-flaky-login",
      started: 40,
    },
    3,
    "idle",
  ),
  session(
    {
      id: "c4d2b9e8-7a10-4e6c-b3f5-91a8e2d6c053",
      host: "gaming-pc",
      instance: "c1",
      name: "Port the build script to PowerShell",
      branch: "main",
      started: 12,
    },
    1,
    "busy",
  ),
  session(
    {
      id: "5be07f13-9c4d-48a2-a6e1-d27c3f9b0e85",
      host: "local",
      instance: "a2",
      name: "Porch lights at sunset, off at midnight",
      branch: "main",
      started: 1560,
    },
    300,
    "idle",
  ),
  session(
    {
      id: "e19a6d52-0f8b-4c37-9d24-7b5e1a3c6f90",
      host: "devbox",
      instance: "b1",
      name: "Upgrade to Postgres 17",
      branch: "pg17",
      started: 1800,
    },
    1680,
  ),
  session(
    {
      id: "78c3e0a9-4d16-4b5f-8a72-c0e9d4b2f631",
      host: "local",
      instance: "a1",
      name: "Write the release notes page",
      branch: "main",
      started: 3000,
    },
    2880,
  ),
];

interface Dir {
  name: string;
  kind?: "git" | "github";
}

/** The folders that the folder browser lists, by host and path. */
export const FOLDERS: Partial<Record<string, Partial<Record<string, Dir[]>>>> = {
  local: {
    "/srv/projects": [
      { name: "blog", kind: "github" },
      { name: "home-automations", kind: "github" },
      { name: "recipes-app", kind: "github" },
      { name: "infra", kind: "git" },
      { name: "scratch" },
    ],
  },
  devbox: {
    "/home/alex/code": [
      { name: "api-server", kind: "github" },
      { name: "mobile-app", kind: "github" },
      { name: "data-pipeline", kind: "git" },
      { name: "experiments" },
    ],
  },
  "gaming-pc": {
    "C:\\Users\\alex\\src": [
      { name: "mod-tools", kind: "github" },
      { name: "save-sync", kind: "git" },
    ],
  },
};

/** The folder that the browser opens first on each host. */
export const HOMES: Partial<Record<string, string>> = {
  local: "/srv/projects",
  devbox: "/home/alex/code",
  "gaming-pc": "C:\\Users\\alex\\src",
};

const needsApproval = (tool: string) => ({
  reason: "needs_approval",
  text: `Claude needs your permission to use ${tool}`,
});

/** The blocked tool calls of each session. A saved rule removes the calls of its tool. */
export const blocked: Partial<Record<string, Record<string, unknown>[]>> = {
  [BLOG_SESSION]: [
    { id: "bl1", at: minutesAgo(2), tool: "Bash", input: { command: "npm run build" }, ...needsApproval("Bash") },
    {
      id: "bl2",
      at: minutesAgo(9),
      tool: "WebFetch",
      input: { url: "https://tailwindcss.com/docs/dark-mode", prompt: "How does the class strategy work?" },
      ...needsApproval("WebFetch"),
    },
  ],
};

const rule = (raw: string, list: string, scope: string) => {
  const [tool, specifier] = raw.replace(/\)$/, "").split("(");
  return { raw, list, tool, specifier, scope };
};

/** The permission rules of each settings file. */
export const rules = {
  user: [
    rule("Bash(git status)", "allow", "user"),
    rule("Bash(npm test:*)", "allow", "user"),
    rule("Bash(rm -rf:*)", "deny", "user"),
  ],
  project: [rule("Edit(src/**)", "allow", "project")],
  local: [] as ReturnType<typeof rule>[],
};

export const addRule = (raw: string, list: string, scope: keyof typeof rules) =>
  rules[scope].push(rule(raw, list, scope));

const BLOG = "/srv/projects/blog";

export const touched = [
  { path: `${BLOG}/src/components/ThemeToggle.svelte`, tool: "write", at: minutesAgo(1) },
  { path: `${BLOG}/src/routes/+layout.svelte`, tool: "edit", at: minutesAgo(3) },
  { path: `${BLOG}/src/app.css`, tool: "edit", at: minutesAgo(5) },
  { path: `${BLOG}/docs/dark-mode-plan.md`, tool: "write", at: minutesAgo(14) },
].map((file) => ({ ...file, inside: true, confirmed: true }));

export const PLAN_MD = `# Dark mode plan

Add a theme toggle to the site header that remembers the reader's choice.

## Steps

1. Use Tailwind's \`class\` strategy, so the toggle sets \`dark\` on \`<html>\`.
2. Add \`ThemeToggle.svelte\` with a sun and moon icon.
3. Store the choice in \`localStorage\`; fall back to \`prefers-color-scheme\`.
4. Set the class in \`app.html\` before paint, so there is no flash.

## Checks

- Contrast of links and code blocks in dark mode
- Toggle reachable by keyboard
- Run \`npm run build\` and check the bundle size

| Page | Light | Dark |
| --- | --- | --- |
| Home | ok | ok |
| Blog post | ok | ok |
| Recipes | ok | needs review |
`;

export const TOGGLE_SVELTE = `<script lang="ts">
  let dark = $state(document.documentElement.classList.contains("dark"));

  function toggle() {
    dark = !dark;
    document.documentElement.classList.toggle("dark", dark);
    localStorage.setItem("theme", dark ? "dark" : "light");
  }
</script>

<button onclick={toggle} aria-label="Toggle dark mode">{dark ? "Dark" : "Light"}</button>
`;
