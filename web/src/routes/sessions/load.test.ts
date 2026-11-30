import { expect, test } from "vitest";
import { load } from "./+page";

const run = (address: string) => load({ url: new URL(address) } as Parameters<typeof load>[0]);

test("the session list is wide", () => {
  expect(run("http://x/sessions")).toEqual({ width: "wide" });
});

test("the session list of one instance is wide", () => {
  expect(run("http://x/sessions?host=local&instance=a")).toEqual({ width: "wide" });
});

test("a single session is wide too", () => {
  expect(run("http://x/sessions?host=local&instance=a&session=s1")).toEqual({ width: "wide" });
});

test("an empty session value is wide", () => {
  expect(run("http://x/sessions?session=")).toEqual({ width: "wide" });
});
