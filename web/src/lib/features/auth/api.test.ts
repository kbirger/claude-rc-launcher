import { expect, test } from "vitest";
import { logoutUrlOf } from "./api";

const me = { sub: "u1", name: "Ann" };

test("the hub login logs out at /auth/logout, and a proxy at its own address", () => {
  expect(logoutUrlOf(me)).toBe("/auth/logout");
  expect(logoutUrlOf(undefined)).toBe("/auth/logout");
  expect(logoutUrlOf({ ...me, logoutUrl: "https://auth.example.com/out" })).toBe("https://auth.example.com/out");
});

test("a hub without login has no log out", () => {
  expect(logoutUrlOf({ ...me, noLogin: true })).toBeUndefined();
});
