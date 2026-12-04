import { expect, test } from "vitest";
import { isBehind, isTestBuild, releaseOf, versionLabel } from "./version";

test("releaseOf gives the release a local build is based on", () => {
  expect(releaseOf("0.12.4+feat-x.abc1234.dirty")).toBe("0.12.4");
  expect(releaseOf("0.12.4")).toBe("0.12.4");
  expect(releaseOf("dev")).toBeUndefined();
});

test("isBehind compares releases and ignores build metadata", () => {
  expect(isBehind("0.12.3", "0.12.4")).toBe(true);
  expect(isBehind("0.12.10", "0.12.9")).toBe(false);
  expect(isBehind("0.12.3+main.abc", "0.12.4")).toBe(true);
  expect(isBehind("0.12.4+main.abc", "0.12.4")).toBe(false);
  expect(isBehind("1.0.0-rc.1", "1.0.0")).toBe(true);
  expect(isBehind("dev", "0.12.4")).toBe(false);
  expect(isBehind("0.12.3", undefined)).toBe(false);
});

test("isTestBuild is true only for X.Y.Z-test.<branch>.<sha>", () => {
  expect(isTestBuild("0.33.1-test.ssh.5bf4ca1")).toBe(true);
  expect(isTestBuild("0.33.1")).toBe(false);
  expect(isTestBuild("0.33.1-rc.1")).toBe(false);
  expect(isTestBuild("0.33.1+ssh.5bf4ca1")).toBe(false);
  expect(isTestBuild(undefined)).toBe(false);
});

test("a test build is based on its release and is older than the release with its number", () => {
  expect(releaseOf("0.33.1-test.ssh.5bf4ca1")).toBe("0.33.1");
  expect(isBehind("0.33.1-test.ssh.5bf4ca1", "0.33.1")).toBe(true);
  expect(isBehind("0.33.1-test.ssh.5bf4ca1", "0.33.0")).toBe(false);
  expect(isBehind("0.33.0-test.ssh.5bf4ca1", "0.33.0")).toBe(true);
  expect(isBehind("0.33.0-test.ssh.5bf4ca1", "0.33.1")).toBe(true);
});

test("versionLabel shows a test build as its base plus (test build) and leaves other versions alone", () => {
  expect(versionLabel("0.33.1-test.ssh.5bf4ca1")).toBe("0.33.1 (test build)");
  expect(versionLabel("0.12.4")).toBe("0.12.4");
  expect(versionLabel("0.12.4+x.abc")).toBe("0.12.4+x.abc");
  expect(versionLabel("dev")).toBe("dev");
});

test("a local build on top of a test tag is a test build based on the release", () => {
  const value = "0.33.1-test.ssh.5bf4ca1+branch.sha";
  expect(isTestBuild(value)).toBe(true);
  expect(releaseOf(value)).toBe("0.33.1");
  expect(isBehind(value, "0.33.1")).toBe(true);
  expect(isBehind("0.33.0-test.ssh.5bf4ca1+branch.sha", "0.33.1")).toBe(true);
  expect(versionLabel(value)).toBe("0.33.1 (test build)");
});

test("results for local builds, dev and releases are unchanged", () => {
  expect(releaseOf("0.8.3+branch.sha")).toBe("0.8.3");
  expect(isTestBuild("0.8.3+branch.sha")).toBe(false);
  expect(versionLabel("0.8.3+branch.sha")).toBe("0.8.3+branch.sha");
  expect(releaseOf("dev")).toBeUndefined();
  expect(releaseOf("0.8.3-rc.1")).toBe("0.8.3-rc.1");
});

test("edge cases of the test build form", () => {
  expect(isTestBuild("0.33.1-test.")).toBe(false);
  expect(isTestBuild("0.33.1-test..")).toBe(false);
  expect(isTestBuild("0.33.1-test.a..b")).toBe(false);
  expect(isTestBuild("0.33.1-test.a-b")).toBe(false);
  expect(isTestBuild("0.33.1-test.a")).toBe(true);
});

test("pre-release parts compare as numbers when both are numbers", () => {
  expect(isBehind("1.0.0-rc.2", "1.0.0-rc.10")).toBe(true);
  expect(isBehind("1.0.0-rc.10", "1.0.0-rc.2")).toBe(false);
  expect(isBehind("1.0.0-rc.2", "1.0.0-rc.2")).toBe(false);
});

test("a numeric pre-release part is older than a text part", () => {
  expect(isBehind("1.0.0-1", "1.0.0-alpha")).toBe(true);
  expect(isBehind("1.0.0-alpha", "1.0.0-1")).toBe(false);
});

test("text pre-release parts compare as text", () => {
  expect(isBehind("1.0.0-alpha", "1.0.0-beta")).toBe(true);
  expect(isBehind("1.0.0-beta", "1.0.0-alpha")).toBe(false);
});

test("a pre-release with fewer parts is older than one with more parts", () => {
  expect(isBehind("1.0.0-rc", "1.0.0-rc.1")).toBe(true);
  expect(isBehind("1.0.0-rc.1", "1.0.0-rc")).toBe(false);
});

test("a release is newer than its pre-release, and the numbers decide before the pre-release", () => {
  expect(isBehind("1.0.0-rc.1", "1.0.0")).toBe(true);
  expect(isBehind("1.0.0", "1.0.0-rc.1")).toBe(false);
  expect(isBehind("1.0.1-rc.1", "1.1.0-alpha")).toBe(true);
});
