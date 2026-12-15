// @vitest-environment jsdom
import { flushSync, mount, unmount } from "svelte";
import { afterEach, expect, test } from "vitest";
import { encode } from "uqr";
import PhoneAppCardHarness from "./PhoneAppCardHarness.svelte";
import { qrPath } from "./qr";

const HUB = "https://rc.example.com";
const open: Array<() => void> = [];

afterEach(() => {
  for (const close of open.splice(0)) close();
  document.body.innerHTML = "";
});

function show(hubUrl: string) {
  const target = document.createElement("div");
  document.body.append(target);
  const mounted = mount(PhoneAppCardHarness, { target, props: { hubUrl } });
  open.push(() => unmount(mounted));
  flushSync();
}

test("the card links the latest release, shows the hub address as a QR code, and names the redirect", () => {
  show(HUB);
  const link = [...document.querySelectorAll("a")].find((item) => item.textContent?.trim() === "Download the app");
  expect(link?.getAttribute("href")).toBe("https://github.com/kbirger/claude-rc-launcher/releases/latest");

  const svg = document.querySelector("[data-hub-qr]");
  expect(svg?.getAttribute("aria-label")).toBe(`QR code of ${HUB}`);
  expect(svg?.querySelector("path")?.getAttribute("d")).toBe(qrPath(HUB).path);
  expect(document.querySelector("figcaption")?.textContent).toBe(HUB);
  expect(document.querySelector("[data-app-redirect]")?.textContent).toBe("io.github.kbirger.clauderc:/oauth");
});

test("the QR path has one square for each dark module of the code", () => {
  const { size, path } = qrPath(HUB);
  const { data } = encode(HUB, { ecc: "M", border: 2 });
  expect(size).toBe(data.length);
  expect(path.split("z").length - 1).toBe(data.flat().filter(Boolean).length);
});
