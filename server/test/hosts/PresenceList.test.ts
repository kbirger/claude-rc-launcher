import { describe, expect, test } from "bun:test";
import { PresenceList } from "../../src/hosts/PresenceList";

describe("PresenceList", () => {
  test("an unattached list is empty", () => {
    expect(new PresenceList().list()).toEqual([]);
  });

  test("an attached list reads the source", () => {
    const list = new PresenceList();
    list.attach({ presence: () => [{ host: "nas", status: "online", at: "" }] });
    expect(list.list()).toEqual([{ host: "nas", status: "online", at: "" }]);
  });
});
