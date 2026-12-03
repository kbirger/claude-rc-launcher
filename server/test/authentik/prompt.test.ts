import { describe, expect, test } from "bun:test";
import { askSettings } from "../../src/authentik/prompt";
import type { Io } from "../../src/authentik/prompt";
import { parseSettings } from "../../src/authentik/settings";
import { rejection } from "../support";

const env = { AUTHENTIK_URL: "https://auth.example.com", AUTHENTIK_TOKEN: "t" };

const scripted = (answers: string[], tty = true): Io & { asked: string[] } => {
  const asked: string[] = [];
  return {
    tty,
    asked,
    ask: (item: string) => {
      asked.push(item);
      if (asked.length > 30) return Promise.reject(new Error("too many questions"));
      return Promise.resolve(answers.shift() ?? "");
    },
  };
};

describe("askSettings", () => {
  test("empty answers keep every default, but the public url has none and is asked again", async () => {
    const base = parseSettings(["--interactive"], env);
    const io = scripted(["", "https://rc.example.com"]);
    const parsed = await askSettings(base, io);
    expect(parsed.publicUrl).toBe("https://rc.example.com");
    expect(parsed.settings).toEqual({ ...base.settings });
  });
  test("an answer replaces the value and the default shows in the question", async () => {
    const base = parseSettings(["--interactive", "--public-url", "https://rc.example.com"], env);
    const io = scripted(["", "my-web", "", "", "my_claim", "", "kir"]);
    const parsed = await askSettings(base, io);
    expect(parsed.settings.webApp.slug).toBe("my-web");
    expect(parsed.settings.claim).toBe("my_claim");
    expect(parsed.settings.adminUser).toBe("kir");
    expect(io.asked[0]).toContain("[https://rc.example.com]");
    expect(io.asked[1]).toContain("[claude-rc-launcher]");
  });
  test("an invalid answer repeats the question with the reason", async () => {
    const base = parseSettings(["--interactive", "--public-url", "https://rc.example.com"], env);
    const io = scripted(["", "Bad Slug", "good-slug"]);
    const parsed = await askSettings(base, io);
    expect(parsed.settings.webApp.slug).toBe("good-slug");
    expect(io.asked[2]).toContain("a slug has only");
  });
  test("without a terminal it refuses", async () => {
    const base = parseSettings(["--interactive", "--public-url", "https://rc.example.com"], env);
    expect((await rejection(askSettings(base, scripted([], false)))).message).toMatch(/needs a terminal/);
  });
  test("the sudo question comes last, and the answer n skips the sudo part", async () => {
    const base = parseSettings(["--interactive", "--public-url", "https://rc.example.com"], env);
    const io = scripted(["", "", "", "", "", "", "", "n"]);
    const parsed = await askSettings(base, io);
    expect(io.asked).toHaveLength(8);
    expect(io.asked[7]).toBe("Set up sudo approval for sessions? [y/N] ");
    expect(parsed.settings.sudo).toBe(false);
  });
  test("the answer y turns the sudo part on and asks for its slug", async () => {
    const base = parseSettings(["--interactive", "--public-url", "https://rc.example.com"], env);
    const io = scripted(["", "", "", "", "", "", "", "y", "Bad Slug", "my-sudo"]);
    const parsed = await askSettings(base, io);
    expect(parsed.settings.sudo).toBe(true);
    expect(parsed.settings.sudoSlug).toBe("my-sudo");
    expect(io.asked[8]).toContain("[claude-rc-sudo]");
    expect(io.asked[9]).toContain("a slug has only");
  });
  test("a sudo slug that is the web slug asks again with the reason", async () => {
    const base = parseSettings(["--interactive", "--public-url", "https://rc.example.com"], env);
    const io = scripted(["", "", "", "", "", "", "", "y", "claude-rc-launcher", "my-sudo"]);
    const parsed = await askSettings(base, io);
    expect(io.asked[9]).toContain("must differ from the web and CLI application slugs");
    expect(parsed.settings.sudoSlug).toBe("my-sudo");
  });
  test("an unclear sudo answer asks again, and --sudo makes yes the default", async () => {
    const base = parseSettings(["--interactive", "--sudo", "--public-url", "https://rc.example.com"], env);
    const io = scripted(["", "", "", "", "", "", "", "maybe", "", ""]);
    const parsed = await askSettings(base, io);
    expect(io.asked[7]).toBe("Set up sudo approval for sessions? [Y/n] ");
    expect(io.asked[8]).toContain("Answer y or n.");
    expect(parsed.settings.sudo).toBe(true);
  });
  test("a group prefix answer renames the groups", async () => {
    const base = parseSettings(["--interactive", "--public-url", "https://rc.example.com"], env);
    const parsed = await askSettings(base, scripted(["", "", "", "team"]));
    expect(parsed.settings.groups.map((group) => group.name)).toEqual(["team-admins", "team-writers", "team-ro"]);
  });
});
