import { QueryClient } from "@tanstack/svelte-query";
import { afterEach, expect, test, vi } from "vitest";
import { MIN_REFRESH_MS, refreshScreen, refreshWithMinimum } from "./refresh";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

test("refreshWithMinimum lasts at least MIN_REFRESH_MS when the refetch is instant", async () => {
  vi.useFakeTimers();
  let done = false;
  void refreshWithMinimum(new QueryClient()).then(() => (done = true));

  await vi.advanceTimersByTimeAsync(MIN_REFRESH_MS - 1);
  expect(done).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(done).toBe(true);
});

test("refreshWithMinimum waits for a refetch that takes longer than the minimum", async () => {
  vi.useFakeTimers();
  const client = new QueryClient();
  let finish!: () => void;
  vi.spyOn(client, "invalidateQueries").mockReturnValue(
    new Promise<void>((resolve) => {
      finish = resolve;
    }),
  );
  let done = false;
  void refreshWithMinimum(client).then(() => (done = true));

  await vi.advanceTimersByTimeAsync(MIN_REFRESH_MS * 3);
  expect(done).toBe(false);
  finish();
  await vi.advanceTimersByTimeAsync(0);
  expect(done).toBe(true);
});

test("refreshScreen marks every query but me as invalid", async () => {
  const client = new QueryClient();
  client.setQueryData(["me"], { name: "a" });
  client.setQueryData(["instances", "h"], []);
  client.setQueryData(["sessions"], []);

  await refreshScreen(client);

  expect(client.getQueryState(["instances", "h"])!.isInvalidated).toBe(true);
  expect(client.getQueryState(["sessions"])!.isInvalidated).toBe(true);
  expect(client.getQueryState(["me"])!.isInvalidated).toBe(false);
});
