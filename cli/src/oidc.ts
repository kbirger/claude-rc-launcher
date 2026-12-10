import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { ExitError, LOGIN_MESSAGE } from "./creds";
import type { OidcCredentials } from "./creds";
import { isObject, readJson } from "./json";

const SCOPE = "openid email profile offline_access";

/** The hub can name one more scope that carries the role claim. Only a plain token is used, so the value cannot add a scope or break the request. */
const roleScopeOf = (value: unknown): string | undefined =>
  typeof value === "string" && /^[\w.:-]{1,64}$/.test(value) ? value : undefined;
const SUCCESS_PAGE =
  "<!doctype html><meta charset=utf-8><title>claude-rc</title><p>You are signed in. You can close this tab.</p>";

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Tokens and codes travel on these URLs, so they must be https. Plain http is accepted only for the local machine. */
function requireSecure(what: string, url: string): void {
  let parsedUrl: URL;

  try {
    parsedUrl = new URL(url);
  } catch {
    throw new ExitError(`${what} is not a valid URL: ${url}`, 1);
  }

  if (parsedUrl.protocol !== "https:" && !(parsedUrl.protocol === "http:" && LOOPBACK.has(parsedUrl.hostname)))
    throw new ExitError(`${what} must use https: ${url}`, 1);
}

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const rand = () => randomBytes(32).toString("base64url");
const challengeOf = (verifier: string) => createHash("sha256").update(verifier).digest("base64url");
const same = (left: string, right: string) =>
  left.length === right.length && timingSafeEqual(Buffer.from(left), Buffer.from(right));

function decodeClaims(jwt: string): Record<string, unknown> {
  let claims: unknown;

  try {
    claims = JSON.parse(Buffer.from(jwt.split(".")[1] ?? "", "base64url").toString("utf8"));
  } catch {
    throw new ExitError("the identity provider returned an ID token that cannot be read", 1);
  }

  if (!isObject(claims)) throw new ExitError("the identity provider returned an ID token that cannot be read", 1);

  return claims;
}

async function postForm(
  fetchImpl: typeof fetch,
  url: string,
  form: Record<string, string>,
): Promise<{ ok: boolean; body: Record<string, unknown> }> {
  let res: Response;

  try {
    res = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams(form),
    });
  } catch (error) {
    throw new ExitError(`cannot reach the identity provider at ${url}: ${(error as Error).message}`, 1);
  }

  let body: Record<string, unknown> = {};

  try {
    const parsed = await readJson(res);
    if (isObject(parsed)) body = parsed;
  } catch {
    /* keep {} */
  }

  return { ok: res.ok, body };
}

/** The reason that the identity provider gave for a failed token request. */
function describeError(body: Record<string, unknown>): string {
  const reason = body.error_description ?? body.error;
  return typeof reason === "string" ? reason : "no ID token";
}

/** When the ID token expires: the exp claim, or else the lifetime that the token answer names, or else five minutes from now. */
function expiryOf(claims: Record<string, unknown>, body: Record<string, unknown>): number {
  if (typeof claims.exp === "number") return claims.exp;
  const lifetime =
    typeof body.expires_in === "number" || typeof body.expires_in === "string" ? Number(body.expires_in) : 300;
  return Math.floor(Date.now() / 1000) + lifetime;
}

/** Starts a one-shot listener on the loopback address. It answers only `GET /callback` with the right state. */
function listen(state: string) {
  let resolve!: (url: URL) => void;
  let reject!: (error: Error) => void;
  const result = new Promise<URL>((res, rej) => ((resolve = res), (reject = rej)));
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const parsedUrl = new URL(req.url);
      if (parsedUrl.pathname !== "/callback") return new Response("not found", { status: 404 });
      const given = parsedUrl.searchParams.get("state");
      if (!given || !same(given, state)) return new Response("invalid state", { status: 400 });
      resolve(parsedUrl);
      return new Response(SUCCESS_PAGE, { headers: { "content-type": "text/html; charset=utf-8" } });
    },
  });
  const { port } = server;
  if (port === undefined) throw new Error("the login listener did not get a port");

  return { port, result, fail: reject, close: () => server.stop() };
}

export interface LoginOptions {
  hub: string;
  noBrowser: boolean;
  open: (url: string) => Promise<void>;
  readLine: (prompt: string, signal?: AbortSignal) => Promise<string>;
  log: (line: string) => void;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

/** The explanation that every failure of `/cli/config` starts with. */
const notEnabledText = (hub: string) =>
  `${hub}/cli/config did not return the CLI settings. Make sure that the hub runs a version with CLI support and that ` +
  `config.toml has a [cli_auth.oidc] table. If the hub is behind an authenticating proxy (proxy-jwt mode), ` +
  `the proxy must let paths that start with /cli/ through without its own login.`;

/** Reads the JSON object of an answer. Anything that is not an object counts as an empty one. */
async function readObject(response: Response): Promise<Record<string, unknown>> {
  const parsed = await readJson(response);
  return isObject(parsed) ? parsed : {};
}

/** A redirect and an error status of `/cli/config` are failures. */
function refuseBadStatus(response: Response, hub: string): void {
  if (response.status >= 300 && response.status < 400)
    throw new ExitError(
      `${notEnabledText(hub)} The hub answered with a redirect to ${response.headers.get("location") ?? "another page"}.`,
      1,
    );
  if (!response.ok) throw new ExitError(`${notEnabledText(hub)} The hub answered HTTP ${response.status}.`, 1);
}

/** Asks the hub for `/cli/config`. A redirect, an error status and a web page each get their own explanation. */
async function fetchHubSettings(fetchImpl: typeof fetch, hub: string): Promise<Record<string, unknown>> {
  try {
    const response = await fetchImpl(`${hub}/cli/config`, { redirect: "manual" });
    refuseBadStatus(response, hub);

    try {
      return await readObject(response);
    } catch {
      throw new ExitError(`${notEnabledText(hub)} The hub answered with a web page, not JSON.`, 1);
    }
  } catch (error) {
    if (error instanceof ExitError) throw error;
    throw new ExitError(`cannot reach ${hub}: ${errorMessage(error)}`, 1);
  }
}

/** The identity provider and the client of the hub, and the extra scope that carries the role. */
async function readCliSettings(
  fetchImpl: typeof fetch,
  hub: string,
): Promise<{ issuer: string; clientId: string; scope: string }> {
  const settings = await fetchHubSettings(fetchImpl, hub);
  const { issuer, client_id: clientId } = settings;
  if (typeof issuer !== "string" || typeof clientId !== "string")
    throw new ExitError(`${hub}/cli/config returned an unexpected answer`, 1);

  requireSecure("the issuer", issuer);
  const roleScope = roleScopeOf(settings.role_scope);
  return { issuer, clientId, scope: roleScope ? `${SCOPE} ${roleScope}` : SCOPE };
}

/** The OpenID discovery document of the issuer. */
async function fetchDiscovery(fetchImpl: typeof fetch, issuer: string): Promise<Record<string, unknown>> {
  try {
    const response = await fetchImpl(`${issuer.replace(/\/+$/, "")}/.well-known/openid-configuration`);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await readObject(response);
  } catch (error) {
    throw new ExitError(`OIDC discovery failed for ${issuer}: ${errorMessage(error)}`, 1);
  }
}

/** The two endpoints of the login. Codes and tokens travel to them, so they must be https. */
function readEndpoints(disco: Record<string, unknown>): { authorizationEndpoint: string; tokenEndpoint: string } {
  const { authorization_endpoint: authorizationEndpoint, token_endpoint: tokenEndpoint } = disco;
  if (typeof authorizationEndpoint !== "string" || typeof tokenEndpoint !== "string")
    throw new ExitError("the OIDC discovery document has no authorization or token endpoint", 1);

  requireSecure("the authorization endpoint", authorizationEndpoint);
  requireSecure("the token endpoint", tokenEndpoint);
  return { authorizationEndpoint, tokenEndpoint };
}

/** What one try of the login holds: the secrets of this try and where the browser goes back to. */
interface Challenge {
  state: string;
  nonce: string;
  verifier: string;
}

function newChallenge(): Challenge {
  return { state: rand(), nonce: rand(), verifier: rand() };
}

/** The URL that the user opens to sign in. */
function authorizationUrl(
  endpoint: string,
  client: { clientId: string; scope: string; redirectUri: string },
  challenge: Challenge,
): URL {
  const auth = new URL(endpoint);
  const parameters = {
    response_type: "code",
    client_id: client.clientId,
    redirect_uri: client.redirectUri,
    scope: client.scope,
    state: challenge.state,
    nonce: challenge.nonce,
    code_challenge: challengeOf(challenge.verifier),
    code_challenge_method: "S256",
  };
  for (const [key, value] of Object.entries(parameters)) auth.searchParams.set(key, value);
  return auth;
}

/**
 * The wait for the redirect of the browser. The listener catches it when the browser runs on this machine. When it
 * does not (for example over ssh), the user pastes the URL that the browser ended up on. The listener, the prompt and
 * the timer end with `dispose`.
 */
class LoginAttempt {
  private readonly listener: ReturnType<typeof listen>;
  private readonly stop = new AbortController();
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly options: LoginOptions,
    private readonly state: string,
  ) {
    this.listener = listen(state);
  }

  get redirectUri(): string {
    return `http://127.0.0.1:${this.listener.port}/callback`;
  }

  /** Reads lines until one is the URL of this login. A closed input waits for the browser for ever. */
  private async readPastedUrl(): Promise<URL> {
    for (;;) {
      let line = "";

      try {
        line = (await this.options.readLine("Paste the URL here (or wait for the browser): ", this.stop.signal)).trim();
      } catch {
        /* input closed or aborted: treated as nothing typed */
      }

      if (!line) return new Promise<never>(() => {}); // nothing typed or stdin closed: wait for the browser
      const parsed = this.parsePasted(line);
      if (parsed) return parsed;
    }
  }

  /** The pasted URL when it is from this login. Otherwise tells the user and returns `undefined`. */
  private parsePasted(line: string): URL | undefined {
    let parsedUrl: URL;

    try {
      parsedUrl = new URL(line);
    } catch {
      this.options.log("That is not a URL.");
      return undefined;
    }

    const given = parsedUrl.searchParams.get("state");
    if (given && same(given, this.state)) return parsedUrl;
    this.options.log("That URL is not from this login. Paste the URL from the browser that just signed in.");
    return undefined;
  }

  /** Waits for the redirect: the listener, a pasted URL or the time limit, whichever comes first. */
  awaitRedirect(): Promise<URL> {
    const timeout = new Promise<never>(
      (_unused, rej) =>
        (this.timer = setTimeout(() => {
          rej(new ExitError("login timed out", 1));
        }, this.options.timeoutMs ?? 300_000)),
    );
    const pasted = this.readPastedUrl();
    pasted.catch(() => {}); // an aborted read after the login finished
    return Promise.race([this.listener.result, pasted, timeout]);
  }

  dispose(): void {
    clearTimeout(this.timer);
    this.stop.abort();
    void this.listener.close();
  }
}

/** Tells the user where to sign in, and opens the browser unless `--no-browser` is given. */
async function showAuthorizationUrl(options: LoginOptions, href: string): Promise<void> {
  options.log("Open this URL in a browser and sign in:");
  options.log(href);
  options.log(
    "If the browser runs on another machine, it will end on an error page for 127.0.0.1 after you sign in. " +
      "Copy the URL from its address bar and paste it here.",
  );
  if (options.noBrowser) return;

  try {
    await options.open(href);
  } catch {
    /* the URL is printed above */
  }
}

/** The code of the redirect, or the failure that the identity provider reported. */
function codeOfRedirect(callback: URL): string {
  const err = callback.searchParams.get("error");
  if (err) throw new ExitError(`login failed: ${callback.searchParams.get("error_description") ?? err}`, 1);
  const code = callback.searchParams.get("code");
  if (!code) throw new ExitError("login failed: the identity provider sent no code", 1);
  return code;
}

/** What the token endpoint gave for the code: the ID token, its claims and the whole answer. */
interface TokenAnswer {
  idToken: string;
  claims: Record<string, unknown>;
  body: Record<string, unknown>;
}

/** Trades the code for tokens. The ID token must carry the nonce of this login. */
async function exchangeCode(
  fetchImpl: typeof fetch,
  tokenEndpoint: string,
  form: Record<string, string>,
  nonce: string,
): Promise<TokenAnswer> {
  const answer = await postForm(fetchImpl, tokenEndpoint, form);
  const { id_token: idToken } = answer.body;
  if (!answer.ok || typeof idToken !== "string") throw new ExitError(`login failed: ${describeError(answer.body)}`, 1);
  const claims = decodeClaims(idToken);
  if (typeof claims.nonce !== "string" || !same(claims.nonce, nonce))
    throw new ExitError("login failed: the ID token has the wrong nonce", 1);
  return { idToken, claims, body: answer.body };
}

/** The credentials of a good login. The revocation endpoint and the refresh token are kept when there are some. */
function credentialsOf(
  login: { hub: string; issuer: string; clientId: string; tokenEndpoint: string; scope: string },
  disco: Record<string, unknown>,
  tokens: TokenAnswer,
): OidcCredentials {
  return {
    hub: login.hub,
    issuer: login.issuer,
    clientId: login.clientId,
    tokenEndpoint: login.tokenEndpoint,
    ...(typeof disco.revocation_endpoint === "string" ? { revocationEndpoint: disco.revocation_endpoint } : {}),
    idToken: tokens.idToken,
    scope: login.scope,
    ...(typeof tokens.body.refresh_token === "string" ? { refreshToken: tokens.body.refresh_token } : {}),
    expiresAt: expiryOf(tokens.claims, tokens.body),
  };
}

export async function login(options: LoginOptions): Promise<OidcCredentials> {
  const fetchImpl = options.fetch ?? fetch;
  const hub = options.hub.replace(/\/+$/, "");
  requireSecure("the hub URL", hub);
  const { issuer, clientId, scope } = await readCliSettings(fetchImpl, hub);
  const disco = await fetchDiscovery(fetchImpl, issuer);
  const { authorizationEndpoint, tokenEndpoint } = readEndpoints(disco);
  const challenge = newChallenge();
  const attempt = new LoginAttempt(options, challenge.state);

  try {
    const { redirectUri } = attempt;
    const auth = authorizationUrl(authorizationEndpoint, { clientId, scope, redirectUri }, challenge);
    await showAuthorizationUrl(options, auth.href);
    const code = codeOfRedirect(await attempt.awaitRedirect());
    const tokens = await exchangeCode(
      fetchImpl,
      tokenEndpoint,
      {
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        client_id: clientId,
        code_verifier: challenge.verifier,
      },
      challenge.nonce,
    );
    return credentialsOf({ hub, issuer, clientId, tokenEndpoint, scope }, disco, tokens);
  } finally {
    attempt.dispose();
  }
}

/** Exchanges the refresh token for a new ID token. Code 2 means that the user must log in again. */
export async function renew(credentials: OidcCredentials, fetchImpl: typeof fetch = fetch): Promise<OidcCredentials> {
  if (!credentials.refreshToken) throw new ExitError(LOGIN_MESSAGE, 2);
  const form = await postForm(fetchImpl, credentials.tokenEndpoint, {
    grant_type: "refresh_token",
    refresh_token: credentials.refreshToken,
    client_id: credentials.clientId,
    scope: credentials.scope ?? SCOPE,
  });
  const { id_token: idToken } = form.body;
  if (!form.ok || typeof idToken !== "string") throw new ExitError(LOGIN_MESSAGE, 2);
  const claims = decodeClaims(idToken);
  return {
    ...credentials,
    idToken,
    refreshToken: typeof form.body.refresh_token === "string" ? form.body.refresh_token : credentials.refreshToken,
    expiresAt: expiryOf(claims, form.body),
  };
}

/** Best effort: asks the identity provider to revoke the refresh token. Never throws. */
export async function logout(credentials: OidcCredentials, fetchImpl: typeof fetch = fetch): Promise<void> {
  if (!credentials.revocationEndpoint || !credentials.refreshToken) return;

  try {
    await postForm(fetchImpl, credentials.revocationEndpoint, {
      token: credentials.refreshToken,
      token_type_hint: "refresh_token",
      client_id: credentials.clientId,
    });
  } catch {
    /* best effort */
  }
}
