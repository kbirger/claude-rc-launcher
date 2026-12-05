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
  ["node-MainThread", "node --key FAKE app.js", "node", "app.js"],
  ["python3.12", "python3.12 -m http.server", "python3.12", "http.server"],
  ["sh", "sh -c svelte-mcp", "sh", undefined],
  ["sh", "sh KEY=FAKE", "sh", undefined],
  ["git", "git clone https://tok@host/r", "git", undefined],
  ["2.1.332", "/root/.local/share/claude/versions/2.1.332 --print", "claude", undefined],
  ["node-MainThread", "node --inspect --token FAKE app.js", "node", "app.js"],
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
