import { expect, test } from "vitest";
import { AppShell, type PhoneStatus } from "../../shared/appshell";
import { fakeBridge } from "../../../../test/fakebridge";
import { ThisPhoneModel } from "./thisphone.svelte";

const JOINED: PhoneStatus = { joined: true, push: true, keyStore: "strongbox", sudoSigner: false };
const NEW: PhoneStatus = { joined: false, push: false, keyStore: "none", sudoSigner: false };

test("load reads the phone's state and says where its key is", async () => {
  const model = new ThisPhoneModel(new AppShell(fakeBridge({ phone: { ok: true, value: JOINED } }).port));
  await model.load();
  expect(model.status).toEqual(JOINED);
  expect(model.keyText).toBe("in the phone's StrongBox chip");
});

test("join asks the app, then reads the state again", async () => {
  let joined = false;
  const bridge = fakeBridge({
    phone: () => ({ ok: true, value: joined ? JOINED : NEW }),
    join: () => ((joined = true), { ok: true, value: "done" }),
  });
  const model = new ThisPhoneModel(new AppShell(bridge.port));
  await model.load();
  await model.join();
  expect(model.status?.joined).toBe(true);
  expect(model.problem).toBe("");
  expect(bridge.sent.map((message) => message.type)).toEqual(["phone", "join", "phone"]);
});

test("a cancelled leave says so", async () => {
  const model = new ThisPhoneModel(
    new AppShell(fakeBridge({ phone: { ok: true, value: JOINED }, leave: { ok: true, value: "cancelled" } }).port),
  );
  await model.leave();
  expect(model.problem).toBe("Cancelled.");
});

test("push shows the state that the app answers", async () => {
  const model = new ThisPhoneModel(
    new AppShell(fakeBridge({ phone: { ok: true, value: JOINED }, push: { ok: true, value: true } }).port),
  );
  await model.load();
  await model.setPush(false);
  expect(model.status?.push).toBe(true);
  expect(model.problem).toBe("The phone did not change its notifications.");
});

test("an error of the app shows as the problem and ends the busy state", async () => {
  const model = new ThisPhoneModel(new AppShell(fakeBridge({ phone: { ok: false, error: "no key store" } }).port));
  await model.load();
  expect(model.problem).toBe("no key store");
  expect(model.busy).toBe(false);
});

test("adding this phone as a sudo device keeps the change and reads the state again", async () => {
  let pending = false;
  const bridge = fakeBridge({
    phone: () => ({ ok: true, value: { ...JOINED, sudoPending: pending, kid: "d-1" } }),
    sudoEnroll: () => ((pending = true), { ok: true, value: { changeId: "c1", fingerprint: "abcd 1234 ef56 7890" } }),
  });
  const model = new ThisPhoneModel(new AppShell(bridge.port));
  await model.load();
  await model.addSudo();
  expect(model.enrolled).toEqual({ changeId: "c1", fingerprint: "abcd 1234 ef56 7890" });
  expect(model.status?.sudoPending).toBe(true);
  expect(bridge.sent.map((message) => message.type)).toEqual(["phone", "sudoEnroll", "phone"]);
});

test("a refused sudo add shows the app's reason", async () => {
  const model = new ThisPhoneModel(
    new AppShell(
      fakeBridge({
        phone: { ok: true, value: JOINED },
        sudoEnroll: { ok: false, error: "The hub's fingerprint does not match this phone's key" },
      }).port,
    ),
  );
  await model.load();
  await model.addSudo();
  expect(model.enrolled).toBeUndefined();
  expect(model.problem).toBe("The hub's fingerprint does not match this phone's key");
});

test("approving the add of this phone opens authentik's page for the change in a Chrome tab", async () => {
  let signer = false;
  const bridge = fakeBridge({
    phone: () => ({ ok: true, value: { ...JOINED, sudoSigner: signer, sudoPending: !signer, kid: "d-1" } }),
    browserStep: () => ((signer = true), { ok: true, value: "done" }),
  });
  const model = new ThisPhoneModel(new AppShell(bridge.port));
  await model.load();
  await model.approveAdd("c 1");
  expect(bridge.sent.find((message) => message.type === "browserStep")).toMatchObject({ path: "/sudo/open/c%201" });
  expect(model.status?.sudoSigner).toBe(true);
  expect(model.problem).toBe("");
});

test("an approval in Chrome that did not finish says so", async () => {
  const model = new ThisPhoneModel(
    new AppShell(fakeBridge({ phone: { ok: true, value: JOINED }, browserStep: { ok: true, value: "failed" } }).port),
  );
  await model.load();
  await model.approveAdd("c1");
  expect(model.problem).toBe("The app could not finish it.");
});
