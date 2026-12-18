// @vitest-environment jsdom
import { mount, unmount } from "svelte";
import { afterEach, expect, test, vi } from "vitest";
import { createQueryClient } from "#lib/shared/query";
import PasskeyStepBannerHarness from "./PasskeyStepBannerHarness.svelte";
import { fakeBridge } from "../../../../test/fakebridge";

const phoneAnswer = (joined: boolean) => ({
  ok: true as const,
  value: { joined, push: true, keyStore: "tee", sudoSigner: false },
});

let cleanup: () => void = () => {};

afterEach(() => cleanup());

function show(answers: Parameters<typeof fakeBridge>[0]) {
  const bridge = fakeBridge(answers);
  const remove = bridge.install();
  const target = document.createElement("div");
  document.body.append(target);
  const component = mount(PasskeyStepBannerHarness, { target, props: { client: createQueryClient() } });

  cleanup = () => {
    unmount(component);
    target.remove();
    remove();
  };

  return { target, bridge };
}

test("on a phone that has joined, the banner says the phone's own key approves", async () => {
  const { target } = show({ phone: phoneAnswer(true) });
  await vi.waitFor(() => expect(target.querySelector("[data-joined]")).not.toBeNull());
  expect(target.textContent).toContain("This phone already approves SSH sign-ins with its own built-in key");
  expect(target.querySelector("a")).toBeNull();
});

test("on a phone that has not joined, the banner links to This phone", async () => {
  const { target } = show({ phone: phoneAnswer(false) });
  await vi.waitFor(() => expect(target.querySelector("[data-not-joined]")).not.toBeNull());
  expect(target.querySelector("a")?.getAttribute("href")).toMatch(/\/settings\/phone-app$/);
  expect(target.textContent).toContain("Open in Chrome");
});

test("when the app does not answer about the phone, the banner shows the set-up text", async () => {
  const { target } = show({ phone: { ok: false, error: "broken" } });
  await vi.waitFor(() => expect(target.querySelector("[data-not-joined]")).not.toBeNull());
});

test("in a browser there is no banner", () => {
  const target = document.createElement("div");
  document.body.append(target);
  const component = mount(PasskeyStepBannerHarness, { target, props: { client: createQueryClient() } });

  cleanup = () => {
    unmount(component);
    target.remove();
  };

  expect(target.querySelector("[data-passkey-step]")).toBeNull();
});
