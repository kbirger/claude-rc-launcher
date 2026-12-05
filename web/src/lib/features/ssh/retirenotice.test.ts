import { expect, test } from "vitest";
import type { RetireResult } from "./api";
import { retireNotice } from "./retirenotice";

const base: RetireResult = {
  id: "nas",
  account: "admin",
  address: "10.0.0.5",
  port: 22,
  systemType: "linux",
  managed: true,
  line: "failed",
};

test("retireNotice drops a trailing period of the detail, so that no sentence ends with two periods", () => {
  for (const detail of ["connect refused.", "connect refused...", "connect refused. ", "connect refused"]) {
    const text = retireNotice({ ...base, detail });
    expect(text).toContain("from admin@10.0.0.5: connect refused. You can remove");
    expect(text).not.toContain("..");
  }
});

test("retireNotice has a text for a failed result without a detail", () => {
  expect(retireNotice(base)).toContain("the removal failed. You can remove");
});

const COMMENTS = ["claude-rc:nas", "claude-rc-provisioner:nas"];

test("the retire notice names both comments after a failed uninstall", () => {
  const text = retireNotice({
    ...base,
    managed: false,
    comments: COMMENTS,
    script: "/home/admin/p-nas.sh",
    detail: "run failed",
  });
  expect(text).toContain("claude-rc:nas and claude-rc-provisioner:nas");
  expect(text).toContain("/home/admin/p-nas.sh");
  expect(text).toContain("They no longer work.");
});

test("the retire notice does not repeat the lines that the detail names", () => {
  const detail = `run failed. The key lines stay on the machine: remove the lines that end with ${COMPS()}`;
  const text = retireNotice({ ...base, managed: false, comments: COMMENTS, detail });
  expect(text.match(/claude-rc-provisioner:nas/g)).toHaveLength(1);
});

function COMPS() {
  return "claude-rc:nas and claude-rc-provisioner:nas";
}

const WHERE = "admin@10.0.0.5";
const REMOVE = `You can remove the lines that end with ${COMMENTS.join(" and ")} from the authorized_keys file of ${WHERE}. They no longer work.`;
const SCRIPT = " You can also delete the provisioner script /home/admin/p-nas.sh.";

test("a removed line gives its exact text", () => {
  expect(retireNotice({ ...base, line: "removed" })).toBe(`Retired nas. The key line was removed from ${WHERE}.`);
});

test("a line that was not found gives its exact text", () => {
  expect(retireNotice({ ...base, line: "not-found" })).toBe(`Retired nas. The key line was not on ${WHERE}.`);
});

test("a failed removal without comments gives its exact text", () => {
  expect(retireNotice({ ...base, detail: "boom" })).toBe(
    `Retired nas. The hub could not remove the key line from ${WHERE}: boom. You can remove the line that ends with claude-rc:nas yourself. It no longer works.`,
  );
});

test("a manual retire without comments gives its exact text", () => {
  expect(retireNotice({ ...base, line: "manual" })).toBe(
    `Retired nas. You can remove the line that ends with claude-rc:nas from the authorized_keys file of ${WHERE}. It no longer works.`,
  );
});

test("empty comments act like no comments", () => {
  expect(retireNotice({ ...base, line: "removed", comments: [] })).toBe(
    `Retired nas. The key line was removed from ${WHERE}.`,
  );
});

test("comments on a removed or not-found line change nothing", () => {
  expect(retireNotice({ ...base, line: "removed", comments: COMMENTS })).toBe(
    `Retired nas. The key line was removed from ${WHERE}.`,
  );
  expect(retireNotice({ ...base, line: "not-found", comments: COMMENTS })).toBe(
    `Retired nas. The key line was not on ${WHERE}.`,
  );
});

test("a manual retire with comments and a script gives its exact text", () => {
  const text = retireNotice({ ...base, line: "manual", comments: COMMENTS, script: "/home/admin/p-nas.sh" });
  expect(text).toBe(`Retired nas. The hub did not clean up the machine. ${REMOVE}${SCRIPT}`);
});

test("a failed removal with comments gives the advice after the detail", () => {
  const text = retireNotice({ ...base, comments: COMMENTS, detail: "boom." });
  expect(text).toBe(`Retired nas. The hub did not remove the key lines from ${WHERE}: boom. ${REMOVE}`);
});

test("a failed removal with comments and no detail says the removal failed", () => {
  const text = retireNotice({ ...base, comments: COMMENTS, detail: undefined });
  expect(text).toBe(`Retired nas. The hub did not remove the key lines from ${WHERE}: the removal failed. ${REMOVE}`);
});

test("a failed removal with comments and a script puts the script advice last", () => {
  const text = retireNotice({ ...base, comments: COMMENTS, detail: "boom", script: "/home/admin/p-nas.sh" });
  expect(text).toBe(`Retired nas. The hub did not remove the key lines from ${WHERE}: boom. ${REMOVE}${SCRIPT}`);
});

test("a detail that names the lines keeps only the script advice", () => {
  const detail = `lines stay: ${COMMENTS.join(" and ")}`;
  const text = retireNotice({ ...base, comments: COMMENTS, detail, script: "/home/admin/p-nas.sh" });
  expect(text).toBe(`Retired nas. The hub did not remove the key lines from ${WHERE}: ${detail}.${SCRIPT}`);
});

test("a detail that names the lines and no script gives no advice", () => {
  const detail = `lines stay: ${COMMENTS.join(" and ")}`;
  const text = retireNotice({ ...base, comments: COMMENTS, detail });
  expect(text).toBe(`Retired nas. The hub did not remove the key lines from ${WHERE}: ${detail}.`);
});

test("the retire notice for a retire without cleanup names both comments", () => {
  const text = retireNotice({ ...base, managed: false, line: "manual", comments: COMMENTS });
  expect(text).toContain("The hub did not clean up the machine.");
  expect(text).toContain("claude-rc:nas and claude-rc-provisioner:nas");
});
