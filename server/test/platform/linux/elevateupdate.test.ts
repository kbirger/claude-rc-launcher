import { describe, expect, test } from "bun:test";
import { fetchHelper, installHelper, updateHelperFromRelease } from "../../../src/platform/linux/elevateupdate";
import type { UpdateEnv } from "../../../src/platform/linux/update";
import type { RunResult } from "../../../src/shared/runner";
import { ReleaseError, sha256 } from "../../../src/updates";
import { defined, rejection, requestUrl } from "../../support";

const HELPER = "/usr/local/libexec/claude-rc-elevate";
const enc = (item: string) => new TextEncoder().encode(item);
const dec = (uint8Array: Uint8Array) => new TextDecoder().decode(uint8Array);

/** A machine in memory. A helper file is text: "helper <v>" answers `version` with <v>, anything else does not run. */
function machine(options: { installed?: string; asset?: string; sumOf?: string } = {}) {
  const files = new Map<string, Uint8Array>();
  if (options.installed !== undefined) files.set(HELPER, enc(options.installed));
  const requested: string[] = [];
  const calls: string[][] = [];
  const asset = enc(options.asset ?? "helper 0.40.0");
  const sums = `${options.sumOf ?? sha256(asset)}  claude-rc-elevate-linux-x64`;
  const ok = (stdout = ""): RunResult => ({ code: 0, stdout, stderr: "" });

  const env = {
    exists: (file: string) => files.has(file),
    readFile: (file: string) => defined(files.get(file)),
    fetch: ((url: string | URL | Request) => {
      const entry = requestUrl(url);
      requested.push(entry);
      return Promise.resolve(entry.endsWith("SHA256SUMS") ? new Response(sums) : new Response(asset));
    }) as unknown as typeof fetch,
    run(args: string[]) {
      calls.push(args);
      const [cmd, ...rest] = args;

      if (cmd === "install") {
        files.set(rest[3], defined(files.get(rest[2])));
        return ok();
      }

      if (cmd === "cp") {
        files.set(rest[2], defined(files.get(rest[1])));
        return ok();
      }

      if (cmd === "mv") {
        files.set(rest[2], defined(files.get(rest[1])));
        files.delete(rest[1]);
        return ok();
      }

      if (cmd === "rm") {
        files.delete(rest[1]);
        return ok();
      }

      if (rest[0] === "version") {
        const [kind, value] = dec(defined(files.get(cmd))).split(" ");
        return kind === "helper" ? ok(`${value}\n`) : { code: 139, stdout: "", stderr: "segfault" };
      }

      return { code: 1, stdout: "", stderr: `unexpected ${args.join(" ")}` };
    },
    writeTemp(name: string, data: Uint8Array) {
      const entry = `/tmp/fake/${name}`;
      files.set(entry, data);
      return entry;
    },
    removeTemp(file: string) {
      files.delete(file);
    },
  } as unknown as UpdateEnv;

  return {
    env,
    files,
    requested,
    calls,
    text: (file: string) => (files.has(file) ? dec(defined(files.get(file))) : undefined),
  };
}

describe("fetchHelper", () => {
  test("no helper installed: undefined, nothing downloaded", async () => {
    const fake = machine();
    expect(await fetchHelper(fake.env, "x64", "v0.40.0")).toBeUndefined();
    expect(fake.requested).toEqual([]);
  });

  test("an installed helper: the asset of the cpu, checked against SHA256SUMS", async () => {
    const fake = machine({ installed: "helper 0.39.0" });
    const binary = await fetchHelper(fake.env, "x64", "v0.40.0");
    expect(dec(defined(binary))).toBe("helper 0.40.0");
    expect(fake.requested[0]).toContain("/download/v0.40.0/claude-rc-elevate-linux-x64");
  });

  test("a bad sum is a ReleaseError", async () => {
    const fake = machine({ installed: "helper 0.39.0", sumOf: "0".repeat(64) });
    expect(await rejection(fetchHelper(fake.env, "x64", "v0.40.0"))).toBeInstanceOf(ReleaseError);
  });
});

describe("installHelper", () => {
  const lines: string[] = [];
  const log = (line: string) => lines.push(line);

  test("the same sum: up-to-date and no write", () => {
    const fake = machine({ installed: "helper 0.40.0" });
    expect(installHelper(fake.env, enc("helper 0.40.0"), "v0.40.0", log)).toEqual({ status: "up-to-date" });
    expect(fake.calls).toEqual([]);
    expect(lines).toContain("the helper is up to date");
  });

  test("a new helper that answers the release version: updated, .prev kept", () => {
    const fake = machine({ installed: "helper 0.39.0" });
    const result = installHelper(fake.env, enc("helper 0.40.0"), "v0.40.0", log);
    expect(result).toEqual({ status: "updated", from: "0.39.0", to: "0.40.0" });
    expect(fake.text(HELPER)).toBe("helper 0.40.0");
    expect(fake.text(`${HELPER}.prev`)).toBe("helper 0.39.0");
    expect(fake.calls.find((call) => call[0] === "install")?.slice(0, 2)).toEqual(["install", "-m"]);
  });

  test("a new helper that answers another version: failed, .prev moved back", () => {
    const fake = machine({ installed: "helper 0.38.0" });
    const result = installHelper(fake.env, enc("helper 0.39.0"), "v0.40.0", log);
    expect(result.status).toBe("failed");
    expect(result.error).toContain("0.39.0");
    expect(fake.text(HELPER)).toBe("helper 0.38.0");
    expect(fake.files.has(`${HELPER}.prev`)).toBe(false);
  });

  test("a new helper that does not run: failed and restored", () => {
    const fake = machine({ installed: "helper 0.38.0" });
    const result = installHelper(fake.env, enc("broken"), "v0.40.0", log);
    expect(result.status).toBe("failed");
    expect(fake.text(HELPER)).toBe("helper 0.38.0");
  });

  test("no release tag: any valid version is accepted", () => {
    const fake = machine({ installed: "helper 0.38.0" });
    expect(installHelper(fake.env, enc("helper 0.41.2"), undefined, log).status).toBe("updated");
  });

  test("an old helper that does not answer leaves out `from`", () => {
    const fake = machine({ installed: "broken" });
    expect(installHelper(fake.env, enc("helper 0.40.0"), "v0.40.0", log)).toEqual({ status: "updated", to: "0.40.0" });
  });

  test("the error texts of a wrong version and of a helper that does not run", () => {
    const wrong = machine({ installed: "helper 0.38.0" });
    expect(installHelper(wrong.env, enc("helper 0.39.0"), "v0.40.0", log)).toEqual({
      status: "failed",
      from: "0.38.0",
      error: "the new helper answers 0.39.0, not the release version 0.40.0. The previous helper was restored",
    });
    const silent = machine({ installed: "helper 0.38.0" });
    expect(installHelper(silent.env, enc("broken"), "v0.40.0", log)).toEqual({
      status: "failed",
      from: "0.38.0",
      error: "the new helper did not answer version. The previous helper was restored",
    });
  });

  test("a helper that cannot be restored says so", () => {
    const fake = machine({ installed: "helper 0.38.0" });
    const run = fake.env.run.bind(fake.env);
    let moves = 0;

    fake.env.run = (args, opts) =>
      args[0] === "mv" && ++moves === 2 ? { code: 1, stdout: "", stderr: "busy" } : run(args, opts);
    const result = installHelper(fake.env, enc("broken"), "v0.40.0", log);
    expect(result.status).toBe("failed");
    expect(result.error).toBe(`the new helper did not answer version, and ${HELPER}.prev could not be restored`);
  });

  test("a write that is refused is a failed result with the reason, and nothing else changes", () => {
    const fake = machine({ installed: "helper 0.38.0" });
    const run = fake.env.run.bind(fake.env);
    fake.env.run = (args, opts) =>
      args[0] === "install" ? { code: 1, stdout: "", stderr: "EACCES" } : run(args, opts);
    const result = installHelper(fake.env, enc("helper 0.40.0"), "v0.40.0", log);
    expect(result.status).toBe("failed");
    expect(result.error).toContain("EACCES");
    expect(fake.text(HELPER)).toBe("helper 0.38.0");
  });
});

describe("updateHelperFromRelease", () => {
  const withMachine = (fake: ReturnType<typeof machine>, arch = "x64") =>
    Object.assign(fake.env, { arch, version: "0.40.0" });
  const logged: string[] = [];
  const log = (line: string) => logged.push(line);
  const asRoot = { isRoot: () => true, log };
  const failure = async (promise: Promise<unknown>) => (await rejection(promise)).message;

  test("installs the helper of the launcher's own release", async () => {
    const fake = machine({ installed: "helper 0.39.0" });
    const result = await updateHelperFromRelease(withMachine(fake), asRoot);
    expect(result).toEqual({ status: "updated", from: "0.39.0", to: "0.40.0" });
    expect(fake.requested.every((url) => url.includes("/download/v0.40.0/"))).toBe(true);
    expect(fake.text(HELPER)).toBe("helper 0.40.0");
  });

  test("takes the release that the caller names", async () => {
    const fake = machine({ installed: "helper 0.39.0" });
    await updateHelperFromRelease(withMachine(fake), { ...asRoot, release: "v0.41.0" });
    expect(fake.requested.every((url) => url.includes("/download/v0.41.0/"))).toBe(true);
  });

  test("refuses a caller that is not root, before any download", async () => {
    const fake = machine({ installed: "helper 0.39.0" });
    const notRoot = { isRoot: () => false, log };
    expect(await failure(updateHelperFromRelease(withMachine(fake), notRoot))).toContain("needs root");
    expect(fake.requested).toEqual([]);
  });

  test("refuses a node without the helper, and a CPU without a build", async () => {
    expect(await failure(updateHelperFromRelease(withMachine(machine()), asRoot))).toContain("elevate install");
    const fake = machine({ installed: "helper 0.39.0" });
    expect(await failure(updateHelperFromRelease(withMachine(fake, "ia32"), asRoot))).toContain("ia32");
  });

  test("a sum that does not match is a failed result, and the helper stays", async () => {
    const fake = machine({ installed: "helper 0.39.0", sumOf: "0".repeat(64) });
    const result = await updateHelperFromRelease(withMachine(fake), asRoot);
    expect(result.status).toBe("failed");
    expect(fake.text(HELPER)).toBe("helper 0.39.0");
  });
});
