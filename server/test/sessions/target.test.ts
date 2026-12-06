import { describe, expect, test } from "bun:test";
import { labelOf } from "../../src/sessions/target";

// All secrets here are fake.
const TABLE: [string, string, string, string | undefined][] = [
  [
    "uv",
    "/root/.local/bin/uv tool uvx --from authentik-mcp==0.1.2 --with mcp<2.0 authentik-mcp --token FAKE",
    "uv",
    "authentik-mcp",
  ],
  ["uv", "uv tool uvx -p 3.13 --from git+https://github.com/o/serena serena start-mcp-server", "uv", "serena"],
  ["uv", "uv tool uvx mcp-grafana==2.1.1 --disable-write", "uv", "mcp-grafana==2.1.1"],
  ["python", "/c/v/bin/python /c/v/bin/authentik-mcp --token FAKE", "python", "authentik-mcp"],
  ["node-MainThread", "node /root/.npm/_npx/ab/node_modules/.bin/svelte-mcp", "node", "svelte-mcp"],
  ["node-MainThread", "node /usr/lib/node_modules/npm/bin/npx-cli.js -y some-mcp --token FAKE", "node", "some-mcp"],
  ["node-MainThread", "node /a/node_modules/@playwright/mcp/cli.js --api-key FAKE", "node", "@playwright/mcp"],
  ["node-MainThread", "node --key FAKE app.js", "node", undefined],
  ["python3.12", "python3.12 -m http.server", "python3.12", "http.server"],
  ["sh", "sh -c svelte-mcp", "sh", undefined],
  ["sh", "sh KEY=FAKE", "sh", undefined],
  ["git", "git clone https://tok@host/r", "git", undefined],
  ["2.1.332", "/root/.local/share/claude/versions/2.1.332 --print", "claude", undefined],
  ["node-MainThread", "node --inspect --token FAKE app.js", "node", undefined],
  // Windows paths: a later Windows reader uses the same rules.
  ["node", String.raw`node C:\x\node_modules\npm\bin\npx-cli.js -y some-mcp --token FAKE`, "node", "some-mcp"],
];

describe("labelOf", () => {
  test.each(TABLE)("%s: %s", (comm, line, name, target) => {
    const label = labelOf(comm, line.split(" "));
    expect([label.name, label.target]).toEqual([name, target]);
  });

  test("reads the title that npm writes over its arguments", () => {
    const label = labelOf("npm exec @svelt", ["npm exec @sveltejs/mcp", "", ""]);
    expect([label.name, label.target]).toEqual(["npm", "@sveltejs/mcp"]);
  });

  test("removes user, password, query and fragment from a URL", () => {
    expect(labelOf("bun", "bun https://us:pw@host/x.js?t=1#f".split(" ")).target).toBe("https://host/x.js");
  });

  test.each([
    "pwsh -NoProfile -Command FAKE",
    "bash --norc -c FAKE",
    "bash -lc code FAKE",
    "pwsh -enc FAKE",
    "node --eval code FAKE",
    "node -pe code FAKE",
  ])("takes no target from inline code: %s", (line) => {
    const [program] = line.split(" ");
    expect(labelOf(program, line.split(" "))).toEqual({ name: program });
  });

  test("keeps option values of a rewritten process title out of the name", () => {
    expect(labelOf("app", ["app --url postgres://us:FAKE@host"]).name).toBe("app");
    expect(labelOf("worker", ["worker FAKE"])).toEqual({ name: "worker" });
    expect(labelOf("node", [String.raw`C:\Program Files\nodejs\node.exe`, "app.js"])).toEqual({
      name: "node",
      target: "app.js",
    });
  });

  test("cuts a long target to 80 characters", () => {
    expect(labelOf("bun", ["bun", "a".repeat(200)]).target).toBe("a".repeat(80));
  });
});

describe("labelOf leaks nothing", () => {
  const INPUTS: string[][] = [
    ["node", "--enable-source-maps", "app.js", "SECRET"],
    ["node", "--no-warnings", "app.js", "SECRET"],
    ["python3", "-B", "s.py", "SECRET"],
    ["python3", "-I", "s.py", "SECRET"],
    ["pwsh", "-File", "a.ps1", "SECRET"],
    ["pwsh", "-NoLogo", "-File", "a.ps1", "SECRET"],
    ["pwsh", "-NonInteractive", "-nop", "a.ps1", "SECRET"],
    ["bash", "-x", "deploy.sh", "SECRET"],
    ["sh", "-e", "s.sh", "SECRET"],
    ["bash", "--login", "s.sh", "SECRET"],
    ["npx", "--no-install", "pkg", "SECRET"],
    ["npx", "--quiet", "pkg", "SECRET"],
    ["deno", "run", "--allow-net", "s.ts", "SECRET"],
    ["uv", "run", "--no-project", "s.py", "SECRET"],
    ["python3", "-Wignore", "s.py", "SECRET"],
    ["uvx", "-p3.13", "pkg", "SECRET"],
    ["python3", "-Im", "mod", "SECRET"],
    ["python3", "-um", "mod", "SECRET"],
    ["node", "--token=a", "SECRET"],
    ["sh", "run", "SECRET"],
    ["npx", "pkg@https://u:SECRET@h/x.tgz"],
    ["uvx", "pkg @ https://u:SECRET@h/x"],
    ["uvx", "name@git+https://SECRET@h/x"],
    ["npx", "u:SECRET@h/r"],
    ["npx", "//u:SECRET@h/r"],
    ["bun", "https:/u:SECRET@h/x"],
    ["bun", "https:u:SECRET@h"],
    ["bun", "user:SECRET@host"],
    ["npx", "github:u/r#SECRET"],
    ["bun", "KEY+=SECRET"],
    ["bun", "a.b=SECRET"],
    ["bun", "A-B=SECRET"],
    ["bun", "key==SECRET"],
    ["bun", " KEY=SECRET"],
    ["bun", "Authorization:SECRET"],
    ["powershell", "Write-Host SECRET"],
    ["powershell", "$env:T='SECRET';x"],
    ["npm exec -c echo SECRET"],
    ["npm", "exec", "-c", "echo SECRET"],
    ["npm", "exec", "--call", "SECRET"],
    ["npx", "-c", "SECRET"],
    ["npx", "--call", "SECRET"],
    ["app /run/keys/SECRET"],
    ["app token abc/SECRET"],
    ["bun", "https://hooks.slack.com/services/T0/B0/SECRET"],
    ["/opt/u@SECRET"],
    ["/opt/KEY=SECRET", "x"],
    ["powershell", "Get-Content /run/keys/SECRET"],
    ["pwsh", "Get-Content /run/keys/SECRET"],
    ["powershell", "SECRET"],
    ["powershell", "-NoProfile", "SECRET"],
    ["bun", "cat /bin/SECRET"],
    ["bun", "x /node_modules/SECRET"],
    ["uv", "-p", "--token", "SECRET"],
    ["npx", "-p", "--call", "SECRET"],
    ["bun", "run", "x", "SECRET"],
    ["npm", "run", "x", "SECRET"],
    ["uv", "run", "tool", "SECRET"],
    ["uvx", "run", "SECRET"],
    ["sh", "/a/npm/bin/npm-cli.js", "SECRET"],
    ["bun", "https://h/SECRET"],
  ];

  test.each(INPUTS.map((argv) => [JSON.stringify(argv), argv] as const))("%s", (_line, argv) => {
    expect(JSON.stringify(labelOf("app", argv))).not.toContain("SECRET");
  });
});

describe("labelOf shapes", () => {
  test.each([
    [["pwsh", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", String.raw`C:\x\a.ps1`], "x/a.ps1"],
    [["bun", String.raw`C:\x\app.js`], "x/app.js"],
    [["npx", "-p", "dep", "@scope/tool@1.2.3"], "@scope/tool@1.2.3"],
    [["python3", "-Im", "http.server"], "http.server"],
    [["bun", "https://hooks.slack.com/services/T0/B0/token"], "https://hooks.slack.com"],
    [["bun", "https://host/a/b/x.js"], "https://host/x.js"],
    [["bun", "https://h/SECRET"], "https://h"],
    [["uv", "tool", "uvx", "pkg"], "pkg"],
    [["uvx", "run"], "run"],
    [["pwsh", "a.ps1"], "a.ps1"],
    [["powershell", "-f", "a.ps1"], "a.ps1"],
  ])("%j", (argv, target) => {
    expect(labelOf("app", argv).target).toBe(target);
  });

  test("cuts a long name to 80 characters", () => {
    expect(labelOf("app", ["a".repeat(200)]).name).toBe("a".repeat(80));
  });
});
