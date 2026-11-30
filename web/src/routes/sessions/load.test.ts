import { expect, test } from "vitest";
import { load } from "./+page";

const run = (address: string) => load({ url: new URL(address) } as Parameters<typeof load>[0]);

test("the session list is wide", () => {
  expect(run("http://x/sessions")).toEqual({ width: "wide" });
});

test("the session list of one instance is wide", () => {
  expect(run("http://x/sessions?host=local&instance=a")).toEqual({ width: "wide" });
});

test("a single session keeps the narrow column", () => {
  expect(run("http://x/sessions?host=local&instance=a&session=s1")).toEqual({});
});
