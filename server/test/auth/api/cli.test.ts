import { Hono } from "hono";
import { describe, expect, test } from "bun:test";
import { cliConfigRoute } from "../../../src/auth/api/cli";

const ISS = "https://auth.example.com/o/cli/";
const AUD = "cli-client";
const APPROVER = { api: 1, sshDevice: true, sudoDevices: false };

describe("cliConfigRoute", () => {
  test("returns exactly issuer, client_id and the approver flags", async () => {
    const app = new Hono().route("/", cliConfigRoute({ issuer: ISS, clientId: AUD }));
    const response = await app.request("/");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ issuer: ISS, client_id: AUD, approver: APPROVER });
  });
  test("the config route reports the role scope", async () => {
    const app = new Hono().route("/", cliConfigRoute({ issuer: "https://i/", clientId: "c", roleScope: "clauderc" }));
    expect(await (await app.request("/")).json()).toEqual({
      issuer: "https://i/",
      client_id: "c",
      role_scope: "clauderc",
      approver: APPROVER,
    });
    const bare = new Hono().route("/", cliConfigRoute({ issuer: "https://i/", clientId: "c" }));
    expect(await (await bare.request("/")).json()).toEqual({
      issuer: "https://i/",
      client_id: "c",
      approver: APPROVER,
    });
  });
});
