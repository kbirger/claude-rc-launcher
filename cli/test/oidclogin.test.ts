import { describe, expect, test } from "bun:test";
import { ExitError } from "../src/creds";
import { login } from "../src/oidc";
import { rejectionOf } from "./support";

const HUB = "https://hub.example.com";
const ISSUER = "https://idp.example.com/o/cli/";
const AUTHORIZE = "https://idp.example.com/authorize";
const TOKEN = "https://idp.example.com/token";
const NOT_ENABLED = `${HUB}/cli/config did not return the CLI settings. Make sure that the hub runs a version with CLI support and that config.toml has a [cli_auth.oidc] table. If the hub is behind an authenticating proxy (proxy-jwt mode), the proxy must let paths that start with /cli/ through without its own login.`;

type Answer = Response | Error;

const b64 = (item: unknown) => Buffer.from(JSON.stringify(item)).toString("base64url");
const idToken = (claims: Record<string, unknown>) => `${b64({ alg: "none" })}.${b64(claims)}.sig`;

interface Script {
  config?: Answer;
  disco?: Answer;
  /** The answer of the token endpoint. It gets the nonce of the login. */
  token?: (nonce: string) => Answer;
  /** The query that the browser sends back to the listener. It gets the state. */
  callback?: (state: string) => string;
  readLine?: () => Promise<string>;
  /** The browser cannot be opened. The URL is still captured. */
  openFails?: boolean;
}

const goodConfig = () => Response.json({ issuer: ISSUER, client_id: "cli" });
const goodDisco = () => Response.json({ authorization_endpoint: AUTHORIZE, token_endpoint: TOKEN });

/** Runs `login` with a hub and an identity provider that answer from the script. The browser is the real fetch. */
function rig(script: Script = {}) {
  const log: string[] = [];
  const requests: string[] = [];
  let nonce = "";

  const answer = (item: Answer): Promise<Response> =>
    item instanceof Error ? Promise.reject(item) : Promise.resolve(item);

  const scripted = (input: URL | RequestInfo): Promise<Response> => {
    const url = input instanceof URL ? input.href : input instanceof Request ? input.url : input;
    requests.push(url);
    if (url === `${HUB}/cli/config`) return answer(script.config ?? goodConfig());
    if (url.endsWith("/.well-known/openid-configuration")) return answer(script.disco ?? goodDisco());
    const token = script.token?.(nonce) ?? Response.json({ id_token: idToken({ nonce, exp: 4_000_000_000 }) });
    return answer(token);
  };

  let opened = 0;

  const capture = (url: string) => {
    nonce = new URL(url).searchParams.get("nonce") ?? "";
  };

  const open = async (url: string) => {
    opened++;
    const auth = new URL(url);
    capture(url);
    if (script.openFails) throw new Error("no browser");
    const state = auth.searchParams.get("state") ?? "";
    const query = script.callback ? script.callback(state) : `code=C1&state=${state}`;
    await fetch(`${auth.searchParams.get("redirect_uri")}?${query}`);
  };

  const run = (over: { hub?: string; noBrowser?: boolean } = {}) =>
    login({
      hub: over.hub ?? HUB,
      noBrowser: over.noBrowser ?? false,
      open,
      readLine: script.readLine ?? (() => Promise.resolve("")),
      log: (line) => log.push(line),
      fetch: Object.assign(scripted, { preconnect: () => {} }),
      timeoutMs: 2000,
    });

  return { run, log, requests, capture, opened: () => opened };
}

const failureOf = async (script: Script, over: { hub?: string } = {}) =>
  (await rejectionOf(rig(script).run(over), ExitError)).message;

describe("login: the hub settings", () => {
  test("a hub URL that is not a URL, or is plain http, is refused before any request", async () => {
    const bad = rig();
    expect((await rejectionOf(bad.run({ hub: "nope" }), ExitError)).message).toBe(
      "the hub URL is not a valid URL: nope",
    );
    expect((await rejectionOf(bad.run({ hub: "http://hub.example.com" }), ExitError)).message).toBe(
      "the hub URL must use https: http://hub.example.com",
    );
    expect(bad.requests).toEqual([]);
  });

  test("a hub that cannot be reached names the hub", async () => {
    expect(await failureOf({ config: new Error("boom") })).toBe(`cannot reach ${HUB}: boom`);
  });

  test("a trailing slash of the hub is dropped", async () => {
    const harness = rig({ config: new Error("boom") });
    await rejectionOf(harness.run({ hub: `${HUB}//` }), ExitError);
    expect(harness.requests).toEqual([`${HUB}/cli/config`]);
  });

  test("a redirect, an error status and a web page each have their own text", async () => {
    const redirect = new Response(null, { status: 302, headers: { location: "/auth/login" } });
    expect(await failureOf({ config: redirect })).toBe(
      `${NOT_ENABLED} The hub answered with a redirect to /auth/login.`,
    );
    expect(await failureOf({ config: new Response(null, { status: 301 }) })).toBe(
      `${NOT_ENABLED} The hub answered with a redirect to another page.`,
    );
    expect(await failureOf({ config: new Response("no", { status: 503 }) })).toBe(
      `${NOT_ENABLED} The hub answered HTTP 503.`,
    );
    expect(await failureOf({ config: new Response("<html>") })).toBe(
      `${NOT_ENABLED} The hub answered with a web page, not JSON.`,
    );
  });

  test("settings without an issuer or a client id are an unexpected answer", async () => {
    const text = `${HUB}/cli/config returned an unexpected answer`;
    expect(await failureOf({ config: Response.json({ client_id: "cli" }) })).toBe(text);
    expect(await failureOf({ config: Response.json({ issuer: ISSUER }) })).toBe(text);
    expect(await failureOf({ config: Response.json([1]) })).toBe(text);
  });

  test("an issuer on plain http is refused before discovery", async () => {
    const harness = rig({ config: Response.json({ issuer: "http://idp.example.com/o/", client_id: "cli" }) });
    const error = await rejectionOf(harness.run(), ExitError);
    expect(error.message).toBe("the issuer must use https: http://idp.example.com/o/");
    expect(harness.requests).toEqual([`${HUB}/cli/config`]);
  });
});

describe("login: discovery", () => {
  test("a failed discovery names the issuer and the reason", async () => {
    const head = `OIDC discovery failed for ${ISSUER}: `;
    expect(await failureOf({ disco: new Response("no", { status: 500 }) })).toBe(`${head}HTTP 500`);
    expect(await failureOf({ disco: new Error("down") })).toBe(`${head}down`);
  });

  test("a document without both endpoints is refused", async () => {
    const text = "the OIDC discovery document has no authorization or token endpoint";
    expect(await failureOf({ disco: Response.json({ token_endpoint: TOKEN }) })).toBe(text);
    expect(await failureOf({ disco: Response.json({ authorization_endpoint: AUTHORIZE }) })).toBe(text);
    expect(await failureOf({ disco: Response.json([]) })).toBe(text);
  });

  test("an endpoint on plain http is refused", async () => {
    const plain = "http://idp.example.com/x";
    expect(await failureOf({ disco: Response.json({ authorization_endpoint: plain, token_endpoint: TOKEN }) })).toBe(
      `the authorization endpoint must use https: ${plain}`,
    );
    expect(
      await failureOf({ disco: Response.json({ authorization_endpoint: AUTHORIZE, token_endpoint: plain }) }),
    ).toBe(`the token endpoint must use https: ${plain}`);
  });
});

describe("login: the browser step", () => {
  test("the three lines for the user are printed in order, with the URL in the second", async () => {
    const harness = rig();
    await harness.run();
    expect(harness.log).toHaveLength(3);
    expect(harness.log[0]).toBe("Open this URL in a browser and sign in:");
    expect(harness.log[1]).toStartWith(`${AUTHORIZE}?`);
    expect(harness.log[2]).toBe(
      "If the browser runs on another machine, it will end on an error page for 127.0.0.1 after you sign in. Copy the URL from its address bar and paste it here.",
    );
  });

  test("the URL carries the PKCE and OIDC parameters", async () => {
    const harness = rig();
    await harness.run();
    const url = new URL(harness.log[1] ?? "");
    expect([...url.searchParams.keys()].sort()).toEqual(
      [
        "client_id",
        "code_challenge",
        "code_challenge_method",
        "nonce",
        "redirect_uri",
        "response_type",
        "scope",
        "state",
      ].sort(),
    );
    expect(url.searchParams.get("scope")).toBe("openid email profile offline_access");
  });

  test("a browser that cannot be opened does not stop the login: the pasted URL completes it", async () => {
    const pasted = (): string => {
      const auth = new URL(harness.log[1] ?? "");
      return `${auth.searchParams.get("redirect_uri")}?code=C1&state=${auth.searchParams.get("state")}`;
    };

    const harness: ReturnType<typeof rig> = rig({ openFails: true, readLine: () => Promise.resolve(pasted()) });
    const credentials = await harness.run();
    expect(harness.opened()).toBe(1);
    expect(credentials.hub).toBe(HUB);
  });

  test("--no-browser opens nothing", async () => {
    const harness: ReturnType<typeof rig> = rig({
      readLine: () => {
        const auth = new URL(harness.log[1] ?? "");
        harness.capture(auth.href);
        return Promise.resolve(
          `${auth.searchParams.get("redirect_uri")}?code=C1&state=${auth.searchParams.get("state")}`,
        );
      },
      openFails: true,
    });
    await harness.run({ noBrowser: true });
    expect(harness.opened()).toBe(0);
  });

  test("a line that cannot be read counts as nothing typed", async () => {
    const harness = rig({ readLine: () => Promise.reject(new Error("closed")) });
    const credentials = await harness.run();
    expect(credentials.issuer).toBe(ISSUER);
  });
});

describe("login: the callback and the token", () => {
  test("an error of the identity provider is the text of the failure", async () => {
    const described = await failureOf({
      callback: (state) => `error=access_denied&error_description=No%20way&state=${state}`,
    });
    expect(described).toBe("login failed: No way");
    const bare = await failureOf({ callback: (state) => `error=access_denied&state=${state}` });
    expect(bare).toBe("login failed: access_denied");
  });

  test("a callback without a code is refused", async () => {
    expect(await failureOf({ callback: (state) => `state=${state}` })).toBe(
      "login failed: the identity provider sent no code",
    );
  });

  test("a refused token request gives the reason of the provider", async () => {
    const refused = (body: unknown) => () => Response.json(body, { status: 400 });
    expect(await failureOf({ token: refused({ error: "invalid_grant", error_description: "code used" }) })).toBe(
      "login failed: code used",
    );
    expect(await failureOf({ token: refused({ error: "invalid_grant" }) })).toBe("login failed: invalid_grant");
    expect(await failureOf({ token: refused({}) })).toBe("login failed: no ID token");
    expect(await failureOf({ token: () => Response.json({ refresh_token: "R" }) })).toBe("login failed: no ID token");
  });

  test("an ID token that cannot be read, or has no nonce, is refused", async () => {
    expect(await failureOf({ token: () => Response.json({ id_token: "not.a-token.x" }) })).toBe(
      "the identity provider returned an ID token that cannot be read",
    );
    expect(await failureOf({ token: () => Response.json({ id_token: idToken({ sub: "u" }) }) })).toBe(
      "login failed: the ID token has the wrong nonce",
    );
  });

  test("the credentials hold the optional values only when the provider sent them", async () => {
    const plain = await rig().run();
    expect(Object.keys(plain).sort()).toEqual([
      "clientId",
      "expiresAt",
      "hub",
      "idToken",
      "issuer",
      "scope",
      "tokenEndpoint",
    ]);
    expect(plain.expiresAt).toBe(4_000_000_000);
    const full = await rig({
      disco: Response.json({
        authorization_endpoint: AUTHORIZE,
        token_endpoint: TOKEN,
        revocation_endpoint: "https://idp.example.com/revoke",
      }),
      token: (nonce) => Response.json({ id_token: idToken({ nonce, exp: 5 }), refresh_token: "R9" }),
    }).run();
    expect(full).toMatchObject({
      revocationEndpoint: "https://idp.example.com/revoke",
      refreshToken: "R9",
      expiresAt: 5,
    });
  });

  test("without an exp claim the expiry comes from expires_in, as a number or a text, else five minutes", async () => {
    const lifetime = async (expiresIn: unknown) => {
      const before = Math.floor(Date.now() / 1000);
      const credentials = await rig({
        token: (nonce) =>
          Response.json({
            id_token: idToken({ nonce }),
            ...(expiresIn === undefined ? {} : { expires_in: expiresIn }),
          }),
      }).run();
      return credentials.expiresAt - before;
    };

    expect(await lifetime(120)).toBeWithin(119, 123);
    expect(await lifetime("90")).toBeWithin(89, 93);
    expect(await lifetime(undefined)).toBeWithin(299, 303);
  });

  test("the role scope of the hub is added to the scope when it is a plain token", async () => {
    const withRole = async (value: unknown) =>
      (await rig({ config: Response.json({ issuer: ISSUER, client_id: "cli", role_scope: value }) }).run()).scope;
    expect(await withRole("roles")).toBe("openid email profile offline_access roles");
    expect(await withRole("bad scope!")).toBe("openid email profile offline_access");
    expect(await withRole(5)).toBe("openid email profile offline_access");
  });
});
