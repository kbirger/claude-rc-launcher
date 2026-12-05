import { expect, test } from "bun:test";
import { sshManagedApi } from "../../../src/ssh/api/node";

const nothing = () => Promise.reject(new Error("not in this test"));

test("GET /hostkey answers from the given installer, with no parent app", async () => {
  const router = sshManagedApi({
    installer: {
      hostKey: () => Promise.resolve("ssh-ed25519 AAAA"),
      authorize: nothing,
      deauthorize: nothing,
    },
  });
  const response = await router.request("/hostkey");

  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ keys: [{ line: "ssh-ed25519 AAAA" }] });
});
