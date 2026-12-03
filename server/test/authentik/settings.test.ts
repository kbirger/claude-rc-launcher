import { describe, expect, test } from "bun:test";
import { DEFAULTS, parseSettings } from "../../src/authentik/settings";

const base = ["--public-url", "https://rc.example.com"];
const env = { AUTHENTIK_URL: "https://auth.example.com", AUTHENTIK_TOKEN: "t" };

describe("parseSettings", () => {
  test("defaults match the old constants", () => {
    const parsed = parseSettings(base, env);
    expect(parsed.settings).toEqual({ ...DEFAULTS });
    expect(parsed.apply).toBe(false);
    expect(parsed.interactive).toBe(false);
    // No default: the setup writes the client secret only when a flag or a variable asks for it.
    expect(parsed.secretFile).toBeUndefined();
    expect(parseSettings(base, { ...env, CLAUDERC_SECRET_FILE: "/tmp/e" }).secretFile).toBe("/tmp/e");
    expect(parsed.publicUrl).toBe("https://rc.example.com");
  });
  test("a flag wins over an environment variable", () => {
    const parsed = parseSettings([...base, "--claim", "from_flag"], { ...env, CLAUDERC_CLAIM: "from_env" });
    expect(parsed.settings.claim).toBe("from_flag");
    expect(parseSettings(base, { ...env, CLAUDERC_CLAIM: "from_env" }).settings.claim).toBe("from_env");
  });
  test("the blueprint folder defaults to /srv, takes a flag or a variable, and must be absolute", () => {
    expect(parseSettings(base, env).blueprintFolder).toBe("/srv/claude-rc/authentik-blueprints");
    expect(parseSettings([...base, "--blueprint-folder", "/data/bp"], env).blueprintFolder).toBe("/data/bp");
    expect(parseSettings(base, { ...env, CLAUDERC_BLUEPRINT_FOLDER: "/data/env" }).blueprintFolder).toBe("/data/env");
    expect(() => parseSettings([...base, "--blueprint-folder", "bp"], env)).toThrow(/absolute/);
  });
  test("--group-prefix renames all three groups", () => {
    const parsed = parseSettings([...base, "--group-prefix", "team"], env);
    expect(parsed.settings.groups.map((group) => group.name)).toEqual(["team-admins", "team-writers", "team-ro"]);
    expect(parsed.settings.adminGroup).toBe("team-admins");
  });
  test("public url must be https unless loopback", () => {
    expect(() => parseSettings(["--public-url", "http://rc.example.com"], env)).toThrow(/https/);
    expect(parseSettings(["--public-url", "http://127.0.0.1:8080"], env).publicUrl).toBe("http://127.0.0.1:8080");
  });
  test("public url with a trailing slash is cleaned, and a path is refused", () => {
    expect(parseSettings(["--public-url", "https://rc.example.com/"], env).publicUrl).toBe("https://rc.example.com");
    expect(() => parseSettings(["--public-url", "https://rc.example.com/some/path/"], env)).toThrow(/without a path/);
  });
  test("a slug must match [a-z0-9-]+", () => {
    expect(() => parseSettings([...base, "--web-slug", "Bad Slug"], env)).toThrow(/slug/);
  });
  test("a missing public url is an error unless --interactive", () => {
    expect(() => parseSettings([], env)).toThrow(/--public-url/);
    expect(parseSettings(["--interactive"], env).interactive).toBe(true);
  });
  test("flags: apply, force, secret file, hub config, admin user, remove old hub", () => {
    const parsed = parseSettings(
      [
        ...base,
        "--apply",
        "--force",
        "--secret-file",
        "/tmp/s",
        "--write-hub-config",
        "/etc/x",
        "--admin-user",
        "kir",
        "--remove-old-hub",
      ],
      env,
    );
    expect(parsed).toMatchObject({ apply: true, force: true, secretFile: "/tmp/s", writeHubConfig: "/etc/x" });
    expect(parsed.settings.adminUser).toBe("kir");
    expect(parsed.settings.removeOldHub).toBe(true);
  });
  test("the sudo part is off by default, and --sudo or CLAUDERC_SUDO=1 turns it on", () => {
    expect(parseSettings(base, env).settings).toMatchObject({ sudo: false, sudoSlug: "claude-rc-sudo" });
    expect(parseSettings([...base, "--sudo"], env).settings.sudo).toBe(true);
    expect(parseSettings(base, { ...env, CLAUDERC_SUDO: "1" }).settings.sudo).toBe(true);
    expect(parseSettings(base, { ...env, CLAUDERC_SUDO: "0" }).settings.sudo).toBe(false);
  });
  test("--sudo-slug and CLAUDERC_SUDO_SLUG name the sudo application, and a bad slug is refused", () => {
    expect(parseSettings([...base, "--sudo-slug", "my-sudo"], env).settings.sudoSlug).toBe("my-sudo");
    expect(parseSettings(base, { ...env, CLAUDERC_SUDO_SLUG: "env-sudo" }).settings.sudoSlug).toBe("env-sudo");
    expect(() => parseSettings([...base, "--sudo-slug", "Bad Slug"], env)).toThrow(/slug/);
  });
  test("the sudo slug must differ from the web and CLI slugs", () => {
    for (const slug of ["claude-rc-launcher", "claude-rc-cli"])
      expect(() => parseSettings([...base, "--sudo", "--sudo-slug", slug], env)).toThrow(/must differ/);
    expect(() => parseSettings([...base, "--sudo", "--web-slug", "claude-rc-sudo"], env)).toThrow(/must differ/);
    expect(() => parseSettings([...base, "--sudo", "--cli-slug", "claude-rc-sudo"], env)).toThrow(/must differ/);
    // Without the sudo part, the default sudo slug is not used, so it cannot clash.
    expect(parseSettings([...base, "--web-slug", "claude-rc-sudo"], env).settings.webApp.slug).toBe("claude-rc-sudo");
  });
  test("an unknown flag and a missing token are errors", () => {
    expect(() => parseSettings([...base, "--nope"], env)).toThrow(/unknown flag/);
    expect(() => parseSettings(base, { AUTHENTIK_URL: "https://a" })).toThrow(/AUTHENTIK_TOKEN/);
  });
  test("the authentik url must be https unless loopback", () => {
    expect(() => parseSettings(base, { AUTHENTIK_URL: "http://auth.example.com", AUTHENTIK_TOKEN: "t" })).toThrow(
      /https/,
    );
  });
});
