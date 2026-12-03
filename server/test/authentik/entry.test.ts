import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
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

  test("a missing token prints the error and exits 1", async () => {
    const { err } = capture();
    const code = await authentikSetupMain(["--public-url", "https://rc.example.com"], {
      AUTHENTIK_URL: ENV.AUTHENTIK_URL,
    });
    expect(code).toBe(1);
    expect(err).toEqual(["error: AUTHENTIK_TOKEN is not set"]);
  });
});
