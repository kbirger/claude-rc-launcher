import { QueryClient } from "@tanstack/svelte-query";
import { expect, test } from "vitest";
import { refreshScreen } from "./refresh";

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
