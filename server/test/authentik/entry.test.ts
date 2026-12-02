import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { authentikSetupMain } from "../../src/authentik";
import { fakeAuthentik } from "./fake";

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

  test("a missing token prints the error and exits 1", async () => {
    const { err } = capture();
    const code = await authentikSetupMain(["--public-url", "https://rc.example.com"], {
      AUTHENTIK_URL: ENV.AUTHENTIK_URL,
    });
    expect(code).toBe(1);
    expect(err).toEqual(["error: AUTHENTIK_TOKEN is not set"]);
  });
});
