// @vitest-environment jsdom
import { flushSync, mount, unmount } from "svelte";
import { QueryClient } from "@tanstack/svelte-query";
import { afterEach, expect, test, vi } from "vitest";
import { MIN_REFRESH_MS } from "./refresh";
import RefreshButtonHarness from "./RefreshButtonHarness.svelte";

const open: Array<() => void> = [];
afterEach(() => {
  for (const stop of open.splice(0)) stop();
  document.body.innerHTML = "";
});

function show(client: QueryClient) {
  const target = document.createElement("div");
  document.body.append(target);
  const item = mount(RefreshButtonHarness, { target, props: { client } });
  open.push(() => unmount(item));
  flushSync();
  return target.querySelector("button")!;
}

test("the button has the name Refresh and a tooltip", () => {
  const button = show(new QueryClient());
  expect(button.getAttribute("aria-label")).toBe("Refresh");
  expect(button.getAttribute("title")).toBe("Refresh");
});

test("a click refreshes once, and a second click during the refresh does nothing", async () => {
  const client = new QueryClient();
  let finish!: () => void;
  const spy = vi.spyOn(client, "invalidateQueries").mockReturnValue(
    new Promise<void>((resolve) => {
      finish = resolve;
    }),
  );
  const button = show(client);

  button.click();
  flushSync();
  button.click();
  flushSync();

  expect(spy).toHaveBeenCalledTimes(1);
  expect(button.disabled).toBe(true);

  finish();
  await vi.waitFor(() => expect(button.disabled).toBe(false));
});

test("the button stays busy for the minimum time, also when the refetch is instant", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout"] });

  try {
    const button = show(new QueryClient());
    button.click();
    flushSync();

    await vi.advanceTimersByTimeAsync(MIN_REFRESH_MS - 1);
    flushSync();
    expect(button.disabled).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    flushSync();
    expect(button.disabled).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});
