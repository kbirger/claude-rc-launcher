import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { authentikSetupMain, jwkFingerprint } from "../../src/authentik";
import { defined } from "../support";
import { fakeAuthentik, fakeJwk } from "./fake";

const ENV = { AUTHENTIK_URL: "https://auth.example.com", AUTHENTIK_TOKEN: "sekret-token" };

describe("authentikSetupMain", () => {
  const spies: { mockRestore(): void }[] = [];
  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
  });

  const capture = () => {
    const out: string[] = [];
    const err: string[] = [];
    spies.push(
      spyOn(console, "log").mockImplementation((line: unknown) => void out.push(String(line))),
      spyOn(console, "error").mockImplementation((line: unknown) => void err.push(String(line))),
    );
    return { out, err };
  };

  test("a plan prints the plan line, writes nothing and exits 0", async () => {
    const { out } = capture();
    const authentik = fakeAuthentik();
    const code = await authentikSetupMain(["--public-url", "https://rc.example.com"], ENV, authentik.fetch);
    expect(code).toBe(0);
    expect(authentik.writes()).toEqual([]);
    expect(out.some((line) => line.startsWith("plan only:"))).toBe(true);
  });

  test("apply with --sudo prints the three node lines and the JWK, and writes the sudo secret with mode 600", async () => {
    const { out } = capture();
    const authentik = fakeAuthentik();
    const hubDir = mkdtempSync(join(tmpdir(), "sudo-entry-"));
    writeFileSync(
      join(hubDir, "config.toml"),
      readFileSync(join(import.meta.dir, "../../../deploy/config.example.toml")),
    );
    const code = await authentikSetupMain(
      ["--public-url", "https://rc.example.com", "--sudo", "--apply", "--write-hub-config", hubDir],
      ENV,
      authentik.fetch,
    );
    expect(code).toBe(0);
    const provider = defined(authentik.providers.find((json) => json.name === "Provider for claude-rc-sudo"));
    const key = defined(authentik.keys.find((json) => json.name === "claude-rc-sudo signing"));
    const jwk = fakeJwk(String(key.pk));
    const text = out.join("\n");
    expect(out).toContain("sudo issuer: https://auth.example.com/application/o/claude-rc-sudo/");
    expect(out).toContain(`sudo client id: ${defined(provider.client_id)}`);
    expect(out).toContain(`sudo key fingerprint: ${jwkFingerprint(jwk)}`);
    expect(text).toContain(JSON.stringify(jwk));
    expect(text).not.toContain(defined(provider.client_secret));

    const secret = join(hubDir, "sudo-client.secret");
    expect(readFileSync(secret, "utf8").trim()).toBe(defined(provider.client_secret));
    expect(statSync(secret).mode & 0o777).toBe(0o600);
    const config = Bun.TOML.parse(readFileSync(join(hubDir, "config.toml"), "utf8")) as { sudo: { client_id: string } };
    expect(config.sudo.client_id).toBe(defined(provider.client_id));
  });

  describe("the client secret of the hub", () => {
    const FLAGS = ["--public-url", "https://rc.example.com", "--apply"];

    /** Runs the setup with the current folder set to an empty folder, and gives the folder, the output and the secret. */
    const inEmptyFolder = async (extra: (folder: string) => string[]) => {
      const { out } = capture();
      const folder = mkdtempSync(join(tmpdir(), "secret-cwd-"));
      const before = process.cwd();
      // No provider exists yet, so the setup makes the web provider and gets its client secret.
      const authentik = fakeAuthentik({ providers: [], apps: [] });
      process.chdir(folder);

      try {
        const code = await authentikSetupMain([...FLAGS, ...extra(folder)], ENV, authentik.fetch);
        expect(code).toBe(0);
      } finally {
        process.chdir(before);
      }

      const provider = defined(authentik.providers.find((json) => json.name === "Provider for Claude RC launcher"));
      return { folder, out, secret: defined(provider.client_secret) };
    };

    test("is not written to the current folder when no flag asks for it", async () => {
      const { folder, out, secret } = await inEmptyFolder(() => []);
      expect(existsSync(join(folder, "oidc-client.secret"))).toBe(false);
      expect(readdirSync(folder)).toEqual([]);
      const text = out.join("\n");
      expect(text).toContain("The client secret was not written");
      expect(text).toContain("--write-hub-config");
      expect(text).toContain("--secret-file");
      expect(text).not.toContain(secret);
    });

    test("is written to the file of --secret-file", async () => {
      const { folder, out, secret } = await inEmptyFolder((cwd) => ["--secret-file", join(cwd, "chosen.secret")]);
      expect(readFileSync(join(folder, "chosen.secret"), "utf8").trim()).toBe(secret);
      expect(statSync(join(folder, "chosen.secret")).mode & 0o777).toBe(0o600);
      expect(existsSync(join(folder, "oidc-client.secret"))).toBe(false);
      expect(out.join("\n")).not.toContain(secret);
    });

    test("is written next to config.toml with --write-hub-config", async () => {
      const hub = mkdtempSync(join(tmpdir(), "secret-hub-"));
      writeFileSync(
        join(hub, "config.toml"),
        readFileSync(join(import.meta.dir, "../../../deploy/config.example.toml")),
      );
      const { folder, secret } = await inEmptyFolder(() => ["--write-hub-config", hub]);
      expect(readFileSync(join(hub, "oidc-client.secret"), "utf8").trim()).toBe(secret);
      expect(readdirSync(folder)).toEqual([]);
    });
  });

  test("the printed [authentik_blueprint] table uses --blueprint-folder", async () => {
    const { out } = capture();
    const args = ["--public-url", "https://rc.example.com", "--sudo", "--apply", "--blueprint-folder", "/nowhere/bp"];
    expect(await authentikSetupMain(args, ENV, fakeAuthentik().fetch)).toBe(0);
    const text = out.join("\n");
    expect(text).toContain('folder = "/nowhere/bp"');
    expect(text).toContain("does not exist on this machine");
  });

  test("a missing token prints the error and exits 1", async () => {
    const { err } = capture();
    const code = await authentikSetupMain(["--public-url", "https://rc.example.com"], {
      AUTHENTIK_URL: ENV.AUTHENTIK_URL,
    });
    expect(code).toBe(1);
    expect(err).toEqual(["error: AUTHENTIK_TOKEN is not set"]);
  });
});
