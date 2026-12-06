/**
 * The end-to-end test of sudo approval (docs/superpowers/specs/2026-12-02-sudo-approval-design.md, "Tests").
 * It starts authentik 2026.8.4 and an ubuntu:24.04 node in Docker, runs the real `authentik-setup --sudo`, enrolls a
 * virtual passkey in headless Chromium, builds each request with the real Go helper on the node, approves it on the real
 * authentik page and gives the ticket to `sudo claude-rc-elevate run`. See scripts/e2e/README.md.
 *
 *   E2E_AUTHENTIK_PORT=19100 bun run e2e:sudo
 *
 * Each case prints `ok <name>` or `FAIL <name>: <reason>`. The exit code is 1 when a case or the preparation fails.
 * The stack, its volumes and the temporary folder are removed at the end, also after a failure or Ctrl-C.
 */
import { chromium } from "playwright-core";
import type { Browser, BrowserContext, CDPSession, Page } from "playwright-core";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ExitError } from "../../cli/src/creds";
import { SUDO_CHECK_ARGV, sudoCommand } from "../../cli/src/sudocmd";
import type { SudoDeps } from "../../cli/src/sudocmd";
import { onError } from "../../server/src/app";
import { BLUEPRINT_INSTANCE_NAME, jwkFingerprint } from "../../server/src/authentik";
import type { Jwk } from "../../server/src/authentik";
import { SUDO_SECRET_FILE } from "../../server/src/authentik/hubconfig";
import { DEFAULTS, sudoNames } from "../../server/src/authentik/settings";
import type { AuthentikBlueprintSettings } from "../../server/src/config";
import type { HostClient } from "../../server/src/hosts";
import type { NodeTopics } from "../../server/src/hosts/nodeTopics";
import { applyBlueprint, BLUEPRINT_FILE, BLUEPRINT_PREV } from "../../server/src/platform/linux/authentikupdate";
import type { BlueprintIo, ExpectFile } from "../../server/src/platform/linux/authentikupdate";
import { realBlueprintIo } from "../../server/src/platform/linux/updateenv";
import type { PushMessage } from "../../server/src/push";
import { MessageBus } from "../../server/src/shared/MessageBus";
import { localHostClient } from "../../server/src/ssh/api/local";
import {
  ELEVATE_CONFIG_PATH,
  ELEVATE_HELPER_PATH,
  ELEVATE_SUDOERS_PATH,
  SudoBroker,
  elevateConfigText,
  sudoersText,
} from "../../server/src/sudo";
import { sudoLocalRouter } from "../../server/src/sudo/api/local";
import { sudoDiscover, sudoExchange } from "../../server/src/sudo/hub/openid";
import { SudoService } from "../../server/src/sudo/hub/SudoService";
import { EXPRESSIONS, blueprintYaml, expectJson } from "../authentik/blueprint-model";

const ROOT = resolve(import.meta.dir, "../..");
const PROJECT = "crl-e2e-sudo";
const COMPOSE_FILE = join(import.meta.dir, "sudo-compose.yml");
const AUTHENTIK_PORT = Number(process.env.E2E_AUTHENTIK_PORT ?? "19000");
const CALLBACK_PORT = Number(process.env.E2E_CALLBACK_PORT ?? "8765");
// WebAuthn refuses an IP address as the relying party, so the browser and the setup use the name localhost.
const AUTHENTIK = `http://localhost:${AUTHENTIK_PORT}`;
// The hub address of the setup. The sudo redirect then lands on the catcher of this script.
const PUBLIC_URL = `http://127.0.0.1:${CALLBACK_PORT}`;
const REDIRECT = `${PUBLIC_URL}/sudo/callback`;
const SUDO = sudoNames(DEFAULTS.sudoSlug);
/** The authentik user who approves. The ID token names this user in `sub`. */
const OWNER = "e2e-owner";
/** The Linux user of the session on the node. It differs from the approver on purpose. */
const SESSION_USER = "dev";
const SESSION_HOME = `/home/${SESSION_USER}`;
/** A Linux user on the node with no sudoers line, for the check that `claude-rc sudo` runs first. */
const OTHER_USER = "nosudo";
/** The node id of the hub test: the hub calls the node by this id. */
const NODE_HOST = "e2e-node-host";
const NODE_NAME = "e2e-node";
const SECONDS = 1000;

const RUN_ID = randomBytes(4).toString("hex");
/** The folder of this run: the hub files, the helper and the updater token. */
const WORK_DIR = join(tmpdir(), `crl-e2e-sudo-${RUN_ID}`);
/**
 * The parent of the blueprint folder. The agent refuses a blueprint folder that a user other than root can write, and
 * that includes every parent, so it cannot be under /tmp (mode 1777). /run belongs to root and only root can write it.
 * The script runs as root.
 */
const BLUEPRINT_ROOT = join("/run", `crl-e2e-sudo-${RUN_ID}`);
/** `claude-rc/` inside the blueprint folder that authentik watches. The release file is `sudo.yaml` in it. */
const BLUEPRINT_DIR = join(BLUEPRINT_ROOT, "blueprints");
const UPDATER_TOKEN_FILE = join(WORK_DIR, "updater.token");
const BLUEPRINT_PATH = join(BLUEPRINT_DIR, BLUEPRINT_FILE);

/** Fresh values for each run. They go to Docker in the environment only, never into a file. */
const secrets = {
  E2E_BLUEPRINT_DIR: BLUEPRINT_DIR,
  PG_PASS: randomBytes(24).toString("base64url"),
  AUTHENTIK_SECRET_KEY: randomBytes(48).toString("base64url"),
  AUTHENTIK_BOOTSTRAP_TOKEN: randomBytes(32).toString("base64url"),
  AUTHENTIK_BOOTSTRAP_PASSWORD: randomBytes(24).toString("base64url"),
  AUTHENTIK_BOOTSTRAP_EMAIL: "admin@e2e.invalid",
  E2E_AUTHENTIK_PORT: String(AUTHENTIK_PORT),
};
const ownerPassword = randomBytes(18).toString("base64url");

const b64u = (text: string) => Buffer.from(text).toString("base64url");
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

interface Result {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs a program in the checkout and collects its output. */
async function exec(cmd: string[], env: Record<string, string> = {}): Promise<Result> {
  const proc = Bun.spawn(cmd, {
    cwd: ROOT,
    env: { ...process.env, ...env },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

/** Like `exec`, but a non-zero exit is an error. */
async function must(cmd: string[], env: Record<string, string> = {}): Promise<string> {
  const result = await exec(cmd, env);
  if (result.code !== 0)
    throw new Error(
      `${cmd.slice(0, 6).join(" ")} failed with exit code ${result.code}: ${(result.stderr || result.stdout).trim().slice(-1500)}`,
    );
  return result.stdout;
}

const compose = (args: string[]) => must(["docker", "compose", "-p", PROJECT, "-f", COMPOSE_FILE, ...args], secrets);

/** A command on the node container, as `user` in `dir`. */
const onNode = (user: string, args: string[], dir = "/") =>
  exec(
    ["docker", "compose", "-p", PROJECT, "-f", COMPOSE_FILE, "exec", "-T", "-u", user, "-w", dir, "node", ...args],
    secrets,
  );

async function onNodeMust(user: string, args: string[]): Promise<string> {
  const result = await onNode(user, args);
  if (result.code !== 0) throw new Error(`${args.join(" ").slice(0, 80)} on the node failed: ${result.stderr.trim()}`);
  return result.stdout;
}

/** True when nothing listens on the port of the loopback address. */
function portFree(port: number): boolean {
  try {
    const server = Bun.listen({ hostname: "127.0.0.1", port, socket: { data: () => undefined } });
    server.stop(true);
    return true;
  } catch {
    return false;
  }
}

/** The Chromium headless shell: PLAYWRIGHT_CHROMIUM, else the newest one in the Playwright cache. */
function chromiumPath(): string {
  const fromEnv = process.env.PLAYWRIGHT_CHROMIUM;

  if (fromEnv) {
    if (!existsSync(fromEnv)) throw new Error(`PLAYWRIGHT_CHROMIUM points to a missing file: ${fromEnv}`);
    return fromEnv;
  }

  const cache = join(homedir(), ".cache", "ms-playwright");
  const revision = (name: string) => Number(name.split("-").at(-1));
  const folders = existsSync(cache)
    ? readdirSync(cache)
        .filter((name) => name.startsWith("chromium_headless_shell-"))
        .sort((left, right) => revision(right) - revision(left))
    : [];

  for (const folder of folders) {
    const path = join(cache, folder, "chrome-headless-shell-linux64", "chrome-headless-shell");
    if (existsSync(path)) return path;
  }

  throw new Error(
    `no Chromium headless shell in ${cache}. Set PLAYWRIGHT_CHROMIUM to the path of a chrome-headless-shell executable`,
  );
}

type JsonObject = Record<string, unknown>;

/** One call of the authentik API with the bootstrap token. */
async function api(method: string, path: string, body?: unknown): Promise<JsonObject> {
  const response = await fetch(`${AUTHENTIK}/api/v3${path}`, {
    method,
    headers: {
      authorization: `Bearer ${secrets.AUTHENTIK_BOOTSTRAP_TOKEN}`,
      "content-type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${path}: HTTP ${response.status} ${text.slice(0, 300)}`);
  return text ? (JSON.parse(text) as JsonObject) : {};
}

const count = async (path: string) => ((await api("GET", path)).results as unknown[] | undefined)?.length ?? 0;

/** Waits until the check is true. A thrown error counts as false. */
async function waitUntil(what: string, timeoutMs: number, check: () => Promise<boolean>): Promise<void> {
  const until = Date.now() + timeoutMs;

  while (Date.now() < until) {
    if (await check().catch(() => false)) return;
    await sleep(3 * SECONDS);
  }

  throw new Error(`timed out after ${timeoutMs / SECONDS} s waiting for ${what}`);
}

/** Authentik answers the API, and the worker has applied the default flows and scope mappings that the setup needs. */
async function waitForAuthentik(): Promise<void> {
  await waitUntil("the authentik API", 300 * SECONDS, async () => {
    await api("GET", "/core/users/me/");
    return true;
  });
  // The flows and scope mappings that the setup and the browser use.
  const needed = [
    ...[
      "default-authentication-flow",
      "default-authenticator-webauthn-setup",
      "default-provider-authorization-implicit-consent",
      "default-provider-invalidation-flow",
    ].map((slug) => `/flows/instances/?slug=${slug}`),
    ...["openid", "email", "profile", "offline_access"].map(
      (scope) => `/propertymappings/provider/scope/?managed=goauthentik.io/providers/oauth2/scope-${scope}`,
    ),
  ];
  await waitUntil("the authentik default flows", 300 * SECONDS, async () => {
    const found = await Promise.all(needed.map(count));
    // The web and CLI providers sign with the first key pair, which authentik makes at startup.
    const keys = await count("/crypto/certificatekeypairs/?has_key=true");
    return found.every((items) => items === 1) && keys > 0;
  });
}

/** The approver in authentik, with a password. The setup adds this user to the admin role group. */
async function createOwner(): Promise<void> {
  const user = await api("POST", "/core/users/", {
    username: OWNER,
    name: "E2E owner",
    email: "owner@e2e.invalid",
    is_active: true,
    path: "users",
  });
  await api("POST", `/core/users/${String(user.pk)}/set_password/`, { password: ownerPassword });
}

/** What the setup prints for the hub and the nodes. */
interface SudoValues {
  issuer: string;
  clientId: string;
  clientSecret: string;
  jwk: Jwk;
  fingerprint: string;
}

/** What a run of the real setup command left: its output and the number of changes from its last line. */
interface SetupRun {
  output: string;
  changes: number;
}

/** Runs the real setup command. It returns its output and the number of changes from its last line. */
async function runSetup(hubDir: string): Promise<SetupRun> {
  const result = await exec(
    [
      process.execPath,
      "server/src/index.ts",
      "authentik-setup",
      "--sudo",
      "--apply",
      "--public-url",
      PUBLIC_URL,
      "--admin-user",
      OWNER,
      "--write-hub-config",
      hubDir,
      "--updater-token-file",
      UPDATER_TOKEN_FILE,
      // The folder exists here, so the setup checks it as the agent does.
      "--blueprint-folder",
      BLUEPRINT_DIR,
    ],
    { AUTHENTIK_URL: AUTHENTIK, AUTHENTIK_TOKEN: secrets.AUTHENTIK_BOOTSTRAP_TOKEN },
  );
  const output = `${result.stdout}\n${result.stderr}`;
  const finished = /finished: (\d+) change\(s\) made/.exec(output);
  if (result.code !== 0 || !finished)
    throw new Error(`the setup failed with exit code ${result.code}: ${output.trim().slice(-1500)}`);
  return { output, changes: Number(finished[1]) };
}

function sudoValues(output: string, hubDir: string): SudoValues {
  const line = (label: string) => {
    const match = new RegExp(`^sudo ${label}: (.+)$`, "m").exec(output);
    if (!match) throw new Error(`the setup printed no "sudo ${label}:" line`);
    return match[1].trim();
  };

  return {
    issuer: line("issuer"),
    clientId: line("client id"),
    clientSecret: readFileSync(join(hubDir, SUDO_SECRET_FILE), "utf8").trim(),
    jwk: JSON.parse(line("key \\(JWK\\)")) as Jwk,
    fingerprint: line("key fingerprint"),
  };
}

/** The node installer reads the key from `<issuer>jwks/`. It must hold exactly the key that the setup printed. */
async function checkPublishedKey(sudo: SudoValues): Promise<void> {
  const reply = (await (await fetch(`${sudo.issuer}jwks/`)).json()) as { keys?: JsonObject[] };
  const keys = reply.keys ?? [];
  if (keys.length !== 1) throw new Error(`${sudo.issuer}jwks/ holds ${keys.length} keys, not 1`);
  const [published] = keys;
  const fields = ["kid", "kty", "crv", "x", "y"] as const;
  const differs = fields.filter((field) => published[field] !== sudo.jwk[field]);
  if (differs.length) throw new Error(`the published key differs from the printed one in: ${differs.join(", ")}`);
}

/** The ubuntu container: the helper, its configuration, the sudoers line and a syslog. */
const testNode = {
  /** Installs sudo and rsyslog, adds the session user and starts the syslog. The helper fails closed without it. */
  async prepare(): Promise<void> {
    await onNodeMust("root", [
      "bash",
      "-c",
      [
        "set -e",
        "apt-get update -qq",
        "DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends sudo rsyslog >/dev/null",
        `useradd -m -s /bin/bash ${SESSION_USER}`,
        `useradd -m -s /bin/bash ${OTHER_USER}`,
        "rsyslogd",
        "mkdir -p /etc/claude-rc /usr/local/libexec",
      ].join("\n"),
    ]);
  },

  /** Copies a file of this machine to the node, owned by root with this mode. */
  async install(source: string, target: string, mode: string): Promise<void> {
    await compose(["cp", source, `node:${target}`]);
    await onNodeMust("root", ["bash", "-c", `chown root:root '${target}' && chmod ${mode} '${target}'`]);
  },

  /**
   * The files of `claude-rc-launcher elevate install`. The installer accepts only an https issuer, so the script copies
   * the files itself, with the texts and modes of the installer. The helper makes its state folder on the first run.
   */
  async installElevate(helper: string, dir: string, sudo: SudoValues): Promise<void> {
    await this.install(helper, ELEVATE_HELPER_PATH, "755");
    const config = join(dir, "elevate.json");
    const sudoers = join(dir, "sudoers");
    writeFileSync(
      config,
      elevateConfigText({
        node: NODE_NAME,
        issuer: sudo.issuer,
        clientId: sudo.clientId,
        key: sudo.jwk,
        approvers: [OWNER],
        runAs: ["root"],
      }),
    );
    writeFileSync(sudoers, sudoersText([SESSION_USER]));
    await this.install(config, ELEVATE_CONFIG_PATH, "644");
    await this.install(sudoers, ELEVATE_SUDOERS_PATH, "440");
    await onNodeMust("root", ["visudo", "-cf", ELEVATE_SUDOERS_PATH]);
  },

  /** The helper's `request` mode, as the session user in the home folder. It prints the nonce. */
  async request(argv: string[], expires?: number): Promise<string> {
    const flags = expires === undefined ? [] : ["--expires", String(expires)];
    const result = await onNode(SESSION_USER, [ELEVATE_HELPER_PATH, "request", ...flags, "--", ...argv], SESSION_HOME);
    if (result.code !== 0) throw new Error(`the helper request failed: ${result.stderr.trim()}`);
    return result.stdout.trim();
  },

  /** The helper's `run` mode through sudo, as the session user. */
  run(ticket: string): Promise<Result> {
    return onNode(SESSION_USER, ["sudo", "-n", ELEVATE_HELPER_PATH, "run", ticket], SESSION_HOME);
  },

  authLog(): Promise<string> {
    return onNodeMust("root", ["cat", "/var/log/auth.log"]);
  },
};

type TestNode = typeof testNode;

interface Approval {
  /** The prompt stage with the request code field was on the page. */
  prompt: boolean;
  /** The page text before the click. */
  shown: string;
  /** The page text after the click, when no redirect came. */
  after: string;
  code?: string;
  redirect?: string;
  /** The passkey assertions in this approval. */
  taps: number;
}

/** The visible text of the page, through the shadow roots, without the language list. */
function flowText(page: Page): Promise<string> {
  return page.evaluate(() => {
    const walk = (node: Node, out: string[]): string[] => {
      if (node instanceof Element && node.shadowRoot) walk(node.shadowRoot, out);

      for (const child of node.childNodes) {
        if (child.nodeType === 3) out.push(child.textContent ?? "");
        else walk(child, out);
      }

      return out;
    };

    return walk(document.body, [])
      .join(" ")
      .replace(/\s+/g, " ")
      .replace(/^.*Korean\)/, "")
      .trim();
  });
}

/** The text of every h1 element, through the shadow roots. */
function headings(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const found: string[] = [];

    const walk = (root: Document | ShadowRoot) => {
      for (const element of root.querySelectorAll("*")) {
        if (element.tagName === "H1") found.push(element.textContent);
        if (element.shadowRoot) walk(element.shadowRoot);
      }
    };

    walk(document);
    return found;
  });
}

/** What the owner's browser is made of. */
interface OwnerParts {
  browser: Browser;
  context: BrowserContext;
  page: Page;
  cdp: CDPSession;
  authenticatorId: string;
  clientId: string;
}

/** The owner's browser: a password session in authentik, a virtual passkey, and a catcher for the sudo redirect. */
class Owner {
  private captured: string | undefined;
  private assertions = 0;
  private catcher: ReturnType<typeof Bun.serve> | undefined;
  readonly browser: Browser;
  readonly context: BrowserContext;
  readonly page: Page;
  private readonly cdp: CDPSession;
  private readonly authenticatorId: string;
  private readonly clientId: string;

  private constructor(parts: OwnerParts) {
    this.browser = parts.browser;
    this.context = parts.context;
    this.page = parts.page;
    this.cdp = parts.cdp;
    this.authenticatorId = parts.authenticatorId;
    this.clientId = parts.clientId;
  }

  static async start(executablePath: string, clientId: string): Promise<Owner> {
    // localhost is the IPv4 loopback, where Docker publishes the port.
    const browser = await chromium.launch({ executablePath, args: ["--host-resolver-rules=MAP localhost 127.0.0.1"] });
    const context = await browser.newContext({ viewport: { width: 900, height: 900 } });
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    await cdp.send("WebAuthn.enable");
    const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
      options: {
        protocol: "ctap2",
        transport: "internal",
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,
      },
    });
    const owner = new Owner({ browser, context, page, cdp, authenticatorId, clientId });
    cdp.on("WebAuthn.credentialAsserted", () => {
      owner.assertions++;
    });
    owner.catcher = Bun.serve({
      hostname: "127.0.0.1",
      port: CALLBACK_PORT,
      fetch(request) {
        owner.captured = request.url;
        return new Response("captured");
      },
    });
    return owner;
  }

  async close(): Promise<void> {
    await this.catcher?.stop(true);
    await this.browser.close();
  }

  /** Logs in with the password, then enrolls the virtual passkey in the default setup flow. */
  async enroll(): Promise<void> {
    const { page } = this;
    await page.goto(`${AUTHENTIK}/if/flow/default-authentication-flow/`);
    await page.locator("input[name=uidField]").fill(OWNER);
    await page.locator("button[type=submit]").click();
    await page.locator("input[name=password]").waitFor({ timeout: 20 * SECONDS });
    // The password field takes input only after the stage has settled. The spike needed the same waits.
    await page.waitForTimeout(1500);
    await page.locator("input[name=password]").pressSequentially(ownerPassword);
    await page.waitForTimeout(300);
    await page.locator("input[name=password]").press("Enter");
    await page.waitForURL(/\/if\/user\//, { timeout: 30 * SECONDS });

    await page.goto(`${AUTHENTIK}/if/flow/default-authenticator-webauthn-setup/`);
    await page.waitForTimeout(3 * SECONDS);
    const nameField = page.locator("input[name=name], input[name=device_name]");

    if (await nameField.count()) {
      await nameField.first().fill("virtual");
      await page.locator("button[type=submit]").first().click();
    }

    await page.waitForURL(/\/if\/user\//, { timeout: 30 * SECONDS });
    const { credentials } = await this.cdp.send("WebAuthn.getCredentials", { authenticatorId: this.authenticatorId });
    if (credentials.length !== 1)
      throw new Error(`the virtual authenticator holds ${credentials.length} passkeys, not 1`);
  }

  authorizeUrl(label: string, nonce: string, extra = ""): string {
    const query = new URLSearchParams({
      client_id: this.clientId,
      response_type: "code",
      scope: "openid",
      redirect_uri: REDIRECT,
      state: `s-${label}`,
      nonce,
    });
    return `${AUTHENTIK}/application/o/authorize/?${query.toString()}${extra}`;
  }

  /** Clears the last redirect and returns the passkey count, for a case that drives the pages itself. */
  mark(): number {
    this.captured = undefined;
    return this.assertions;
  }

  taps(since: number): number {
    return this.assertions - since;
  }

  /** The code of the last redirect, when its state is the one of this label. */
  code(label: string): string | undefined {
    return this.codeFor(`s-${label}`);
  }

  /** The code of the last redirect, when it has this state. */
  codeFor(state: string): string | undefined {
    if (!this.captured) return undefined;
    const params = new URL(this.captured).searchParams;
    return params.get("state") === state ? (params.get("code") ?? undefined) : undefined;
  }

  get redirect(): string | undefined {
    return this.captured;
  }

  /** Leaves the page and waits, so that late passkey answers of the old page do not count in the next approval. */
  async settle(): Promise<void> {
    await this.page.goto("about:blank");
    await sleep(SECONDS);
  }

  async waitCaptured(ms: number): Promise<void> {
    const until = Date.now() + ms;
    while (!this.captured && Date.now() < until) await sleep(250);
  }

  /** Opens an authorize link of this script and, unless `click` is false, clicks Continue on the prompt stage. */
  approve(label: string, nonce: string, options: { extra?: string; click?: boolean } = {}): Promise<Approval> {
    return this.approveUrl(this.authorizeUrl(label, nonce, options.extra), `s-${label}`, options);
  }

  /** Opens any authorize link, such as the one the hub builds, and expects the redirect with this state. */
  async approveUrl(url: string, state: string, options: { click?: boolean } = {}): Promise<Approval> {
    const { page } = this;
    const before = this.mark();
    await page.goto(url);
    const prompt = await page
      .locator("input[name=sudo_check]")
      .waitFor({ timeout: 15 * SECONDS })
      .then(
        () => true,
        () => false,
      );
    const shown = await flowText(page);
    const submit = page.locator("button[type=submit]");

    if (options.click !== false && !this.captured && (await submit.count())) {
      await submit.first().click();
      await this.waitCaptured(15 * SECONDS);
    }

    return {
      prompt,
      shown,
      after: this.captured ? "" : await flowText(page),
      code: this.codeFor(state),
      redirect: this.captured,
      taps: this.taps(before),
    };
  }
}

/** The ID token for a code, from the token endpoint with the client secret, as the hub gets it. */
async function exchange(sudo: SudoValues, code: string): Promise<string> {
  const response = await fetch(`${AUTHENTIK}/application/o/token/`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT,
      client_id: sudo.clientId,
      client_secret: sudo.clientSecret,
    }),
  });
  const json = (await response.json()) as JsonObject;
  if (typeof json.id_token !== "string")
    throw new Error(`the token endpoint gave no ID token: ${JSON.stringify(json)}`);
  return json.id_token;
}

const claimsOf = (token: string) =>
  JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8")) as JsonObject;
const requestOf = (nonce: string) => JSON.parse(Buffer.from(nonce, "base64url").toString("utf8")) as JsonObject;

function expect(condition: boolean, reason: string): void {
  if (!condition) throw new Error(reason);
}

const short = (text: string) => (text.length > 300 ? `${text.slice(0, 300)}...` : text);

/** The approvals that needed a second try, for the case lines and the summary. */
const retries: string[] = [];

/**
 * Runs an approval, with one more try for the known passkey loop. Some runs show a loop on the passkey stage: the page
 * sends one passkey answer twice in parallel. The first answer ends the flow, the second puts the page back on the
 * passkey stage, and every later answer fails with "Client data challenge was not expected challenge". The spike saw
 * it too. Only this signature gets one more try, and the case line says so.
 */
async function withRetry(
  owner: Owner,
  label: string,
  first: () => Promise<Approval>,
  again: () => Promise<Approval>,
): Promise<Approval> {
  let approval = await first();

  if (approval.code === undefined && approval.taps > 1) {
    const note = `the passkey stage looped with ${approval.taps} assertions`;
    retries.push(`${label}: ${note}`);
    console.log(`-- retry ${label}: ${note}`);
    await owner.settle();
    approval = await again();
    if (approval.code === undefined && approval.taps > 1)
      throw new Error(`the passkey stage looped again, with ${approval.taps} assertions`);
  }

  return approval;
}

/** The approval of a valid request gives a code, one passkey assertion and an ID token that holds the nonce. */
async function approvedTicket(owner: Owner, sudo: SudoValues, label: string, nonce: string): Promise<string> {
  const approval = await withRetry(
    owner,
    label,
    () => owner.approve(label, nonce),
    () => owner.approve(`${label}-retry`, nonce),
  );

  expect(approval.prompt, `the prompt stage did not show: ${short(approval.shown)}`);
  expect(
    approval.code !== undefined,
    `no code came back after ${approval.taps} passkey assertion(s): ${approval.redirect ?? short(approval.after)}`,
  );
  expect(approval.taps === 1, `the approval made ${approval.taps} passkey assertions, not 1`);
  const ticket = await exchange(sudo, approval.code ?? "");
  const claims = claimsOf(ticket);
  expect(claims.iss === sudo.issuer, `the ticket issuer ${String(claims.iss)} is not the setup's ${sudo.issuer}`);
  expect(claims.nonce === nonce, "the ticket nonce is not the request");
  expect(claims.sub === OWNER, `the ticket subject is ${String(claims.sub)}`);
  return ticket;
}

/** Runs the ticket on the node and expects `id -un` to print root, with an audit line in the syslog. */
async function runsAsRoot(node: TestNode, ticket: string, nonce: string): Promise<void> {
  const result = await node.run(ticket);
  expect(
    result.code === 0 && result.stdout.trim() === "root",
    `the helper gave exit code ${result.code}, output ${JSON.stringify(result.stdout.trim())}, error ${JSON.stringify(result.stderr.trim())}`,
  );
  await audited(node, nonce);
}

/** Waits for the audit line of the request in the syslog of the node. */
async function audited(node: TestNode, nonce: string): Promise<void> {
  const rand = String(requestOf(nonce).rand);
  // rsyslog writes the line a moment after the helper sends it.
  await waitUntil("the audit line", 10 * SECONDS, async () =>
    (await node.authLog()).split("\n").some((line) => line.includes(`approved by ${OWNER}`) && line.includes(rand)),
  );
}

/**
 * The product path from the hub to `sudo -n`: the real `SudoService` with the real discovery and code exchange of
 * openid-client, the real node routes and `SudoBroker`, and the real `claude-rc sudo` command. Only the transports are
 * short cuts. The hub reaches the node routes in process, as it does for its own node. The command talks to the broker
 * directly instead of through the control socket. Its helper and its `sudo` run in the node container, as the session
 * user. The redirect catcher of the browser stands in for the callback host of the hub.
 */
class HubRig {
  readonly events = new MessageBus<NodeTopics>();
  readonly broker = new SudoBroker({ events: this.events });
  readonly service: SudoService;
  /** The calls of the hub to the node routes. */
  readonly calls: { path: string; json: unknown }[] = [];
  readonly pushes: PushMessage[] = [];
  readonly audit: string[] = [];

  constructor(sudo: SudoValues) {
    const routes = localHostClient(sudoLocalRouter({ events: this.events, broker: this.broker }, onError), NODE_HOST);
    const node: HostClient = {
      call: (method, path, options) => {
        this.calls.push({ path, json: options?.json });
        return routes.call(method, path, options);
      },
      stream: () => Promise.reject(new Error("no stream in the e2e")),
    };
    this.service = new SudoService({
      oidc: {
        redirectUri: REDIRECT,
        discover: sudoDiscover({ issuer: sudo.issuer, clientId: sudo.clientId, clientSecret: sudo.clientSecret }),
        exchange: sudoExchange,
      },
      client: (hostId) => (hostId === NODE_HOST ? node : undefined),
      names: () => Promise.resolve({ node: NODE_NAME, instance: "e2e" }),
      push: (message) => {
        this.pushes.push(message);
      },
      audit: (line) => {
        this.audit.push(line);
      },
    });
    // The node events go to the service, as the node watcher of the hub sends them.
    this.events.all().subscribe(({ name, value }) => {
      if (name.startsWith("sudo.")) this.service.onNodeEvent(NODE_HOST, name, value);
    });
  }

  /** The last call of the hub to a node route that ends with `op`. */
  last(op: "link" | "ticket" | "reject"): { path: string; json: unknown } | undefined {
    return this.calls.filter((call) => call.path.endsWith(`/${op}`)).at(-1);
  }
}

/** What one `claude-rc sudo` run gave. */
interface CliRun {
  code: number;
  stderr: string[];
  /** The output of `sudo -n <helper> run <token>` on the node. */
  stdout: string;
}

/** The dependencies of `claude-rc sudo` for the e2e: the helper and `sudo` run in the node container as `user`. */
function cliDeps(rig: HubRig, user: string, stderr: string[], output: { text: string }): SudoDeps {
  const home = `/home/${user}`;
  return {
    environ: { CLAUDE_RC_SSH_CONTROL: "e2e" },
    platform: "linux",
    runHelper: (argv) => onNode(user, argv, home),
    canRunHelper: async () => (await onNode(user, ["sudo", ...SUDO_CHECK_ARGV], home)).code === 0,
    userName: () => user,
    askControl: async (_control, message, onLink) => {
      try {
        const { token } = await rig.broker.request(
          {
            instanceId: "e2e-instance",
            nonce: String(message.nonce),
            ...(typeof message.reason === "string" ? { reason: message.reason } : {}),
          },
          onLink,
        );
        return { ok: true, token };
      } catch (error) {
        throw new ExitError(error instanceof Error ? error.message : String(error), 1);
      }
    },
    runSudo: async (argv) => {
      const result = await onNode(user, ["sudo", ...argv], home);
      output.text = result.stdout;
      if (result.stderr.trim()) stderr.push(result.stderr.trim());
      return result.code;
    },
    readScript: async (file) => new Uint8Array(await Bun.file(file).arrayBuffer()),
    out: () => {},
    err: (line) => {
      stderr.push(line);
    },
  };
}

/**
 * Waits until the hub sent the link of the running command and the command printed it, and returns that link. `start`
 * is the number of calls to the hub before the command.
 */
async function linkOfRun(rig: HubRig, start: number, stderr: string[], command: { ended: boolean }): Promise<string> {
  const linkCall = () => rig.calls.slice(start).find((call) => call.path.endsWith("/link"));
  const until = Date.now() + 30 * SECONDS;
  const printed = () => stderr.some((line) => line.startsWith("waiting for approval: "));
  while (!(linkCall() && printed()) && !command.ended && Date.now() < until) await sleep(200);
  const sent = linkCall();
  if (!sent)
    throw new Error(
      `the hub sent no link. The command said: ${stderr.join(" | ")}. The hub: ${rig.audit.join(" | ").slice(-600)}`,
    );
  const linkText = (sent.json as { url: string }).url;
  expect(
    stderr.includes(`waiting for approval: ${linkText}`),
    `the command did not print the link of the hub: ${stderr.join(" | ")}`,
  );
  return linkText;
}

/**
 * Runs `claude-rc sudo -- <argv>` as the session user through the hub. The owner opens the link that the hub gave to
 * the node, and the captured redirect goes to `service.callback` with another origin, as a proxy in front of the hub
 * would send it. Returns the command result, the link and the approval.
 */
async function hubRun(
  owner: Owner,
  rig: HubRig,
  label: string,
  /** The arguments of `claude-rc sudo` after `--reason`: `["--", ...argv]` or `["--script", file]`. */
  args: string[],
): Promise<{ run: CliRun; link: URL; approval: Approval; callback: { ok: boolean; error?: string } }> {
  const stderr: string[] = [];
  const output = { text: "" };
  const start = rig.calls.length;
  // An object, because the callback sets the flag while linkOfRun reads it.
  const command = { ended: false };
  const running = sudoCommand(
    ["--reason", `e2e ${label}`, ...args],
    cliDeps(rig, SESSION_USER, stderr, output),
  ).finally(() => {
    command.ended = true;
  });
  const link = new URL(await linkOfRun(rig, start, stderr, command));
  const state = link.searchParams.get("state") ?? "";
  const approval = await withRetry(
    owner,
    label,
    () => owner.approveUrl(link.href, state),
    () => owner.approveUrl(link.href, state),
  );
  if (!approval.redirect) throw new Error(`no redirect came back: ${short(approval.after)}`);
  const captured = new URL(approval.redirect);
  // A proxy in front of the hub: the request reaches the hub on another origin. The hub must still use its redirect.
  const behindProxy = new URL(`http://hub.internal:1${captured.pathname}${captured.search}`);
  const callback = await rig.service.callback(behindProxy);
  const code = await running;
  return { run: { code, stderr, stdout: output.text }, link, approval, callback };
}

/** The link of the hub goes to authentik, with an S256 PKCE challenge and the redirect of the hub. */
function expectAuthorizeLink(link: URL): void {
  expect(link.href.startsWith(`${AUTHENTIK}/application/o/authorize/`), `the link is ${link.href}`);
  expect(link.searchParams.get("code_challenge_method") === "S256", `the link has no S256 challenge: ${link.href}`);
  expect((link.searchParams.get("code_challenge") ?? "").length === 43, "the link has no PKCE challenge");
  const redirect = link.searchParams.get("redirect_uri") ?? "";
  expect(redirect === REDIRECT, `the redirect is ${redirect}`);
}

/** The ticket that the hub sent is from this issuer, for the owner and for the request with this nonce. */
function expectHubTicket(rig: HubRig, issuer: string, nonce: string): void {
  const token = (rig.last("ticket")?.json as { token?: string } | undefined)?.token ?? "";
  const claims = claimsOf(token);
  expect(claims.iss === issuer && claims.sub === OWNER, `the ticket has iss ${String(claims.iss)}`);
  expect(claims.nonce === nonce, "the ticket nonce is not the request");
}

/** The two release files of the sudo blueprint, as the update downloads them. */
class Release {
  readonly yaml: Uint8Array;
  readonly expect: ExpectFile;

  constructor(
    readonly yamlText: string,
    expectText: string,
  ) {
    this.yaml = new TextEncoder().encode(yamlText);
    this.expect = JSON.parse(expectText) as ExpectFile;
  }

  /** The same release with a harmless change in the `show` expression: a Python comment line at its end. */
  static withShowComment(comment: string): Release {
    const expressions = { ...EXPRESSIONS, show: `${EXPRESSIONS.show}\n# ${comment}` };
    return new Release(blueprintYaml(expressions), expectJson(expressions));
  }
}

const updaterToken = (): string => readFileSync(UPDATER_TOKEN_FILE, "utf8").trim();

/** One call of the authentik API with the view token. It returns the status and the parsed body. */
async function asUpdater(method: string, path: string, body?: unknown): Promise<{ status: number; json: JsonObject }> {
  const response = await fetch(`${AUTHENTIK}/api/v3${path}`, {
    method,
    headers: { authorization: `Bearer ${updaterToken()}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  let json: JsonObject = {};

  try {
    json = text ? (JSON.parse(text) as JsonObject) : {};
  } catch {
    // not JSON: the status is what counts
  }

  return { status: response.status, json };
}

/**
 * The agent side of the blueprint update, as the agent would run it: `applyBlueprint` in this process, with the real
 * disk, against the folder that the authentik containers mount, and with the view token that the setup wrote.
 */
class BlueprintRig {
  readonly settings: AuthentikBlueprintSettings = {
    folder: BLUEPRINT_DIR,
    url: AUTHENTIK,
    tokenFile: UPDATER_TOKEN_FILE,
  };
  readonly log: string[] = [];
  /** The copy of the old file goes into the work folder, not into /var/lib of this machine. */
  private readonly prev = join(WORK_DIR, "sudo.yaml.prev");
  private readonly io: BlueprintIo;

  constructor(
    readonly release: Release,
    readonly setupOutput: string,
  ) {
    const real = realBlueprintIo();
    this.io = {
      ...real,
      writeFile: (file, data, mode) => {
        real.writeFile(file === BLUEPRINT_PREV ? this.prev : file, data, mode);
      },
      mkdirp: (dir) => {
        if (dir !== join(BLUEPRINT_PREV, "..")) real.mkdirp(dir);
      },
    };
  }

  apply(release: Release, limitMs?: number) {
    return applyBlueprint(this.io, this.settings, release, { log: (line) => this.log.push(line), limitMs });
  }

  /** The same run as `apply`, for another blueprint folder. */
  applyIn(folder: string, release: Release, limitMs?: number) {
    return applyBlueprint(this.io, { ...this.settings, folder }, release, {
      log: (line) => this.log.push(line),
      limitMs,
    });
  }

  get prevText(): string {
    return readFileSync(this.prev, "utf8");
  }
}

/** The blueprint instance of the release, by its path. Every instance of that path is returned. */
async function releaseInstances(): Promise<JsonObject[]> {
  const list = await api("GET", "/managed/blueprints/?page_size=200");
  return ((list.results as JsonObject[] | undefined) ?? []).filter(
    (item) => item.path === "claude-rc/sudo.yaml" || item.name === BLUEPRINT_INSTANCE_NAME,
  );
}

/** One case of the run. A gated case needs the valid request to have passed first, or it proves nothing. */
interface Case {
  name: string;
  body: () => Promise<void>;
  gated: boolean;
}

/** The setup made the blueprint instance and the token file, and it printed the agent settings. */
async function instanceCase(rig: BlueprintRig): Promise<void> {
  const instances = await releaseInstances();
  expect(instances.length === 1, `authentik holds ${instances.length} blueprint instances of the release, not 1`);
  const [instance] = instances;
  expect(instance.name === BLUEPRINT_INSTANCE_NAME, `the instance is named ${String(instance.name)}`);
  expect(instance.path === "claude-rc/sudo.yaml", `the instance path is ${String(instance.path)}`);
  expect(instance.enabled === true, "the instance is not enabled");
  // The setup applies the instance itself, so it is applied now, with no wait for the hourly scan of authentik.
  expect(instance.status === "successful", `the instance status is ${String(instance.status)}, not successful`);
  const context = instance.context as JsonObject;
  expect(
    context.public_url === PUBLIC_URL &&
      context.slug === DEFAULTS.sudoSlug &&
      context.admin_group === "ak-clauderc-admins",
    `the instance context is ${JSON.stringify(context)}`,
  );
  const mode = statSync(UPDATER_TOKEN_FILE).mode & 0o777;
  expect(mode === 0o600, `the token file has mode ${mode.toString(8)}, not 600`);
  expect(updaterToken().length > 20, "the token file holds no token");
  const text = rig.setupOutput;
  expect(text.includes("[authentik_blueprint]"), "the setup printed no [authentik_blueprint] settings");
  expect(!text.includes(updaterToken()), "the setup printed the updater token although it wrote the file");
}

/** The view token reads the sudo objects. It cannot write, and it cannot see the provider. */
async function viewTokenCase(): Promise<void> {
  const [instance] = await releaseInstances();
  const read = await asUpdater("GET", `/managed/blueprints/${String(instance.pk)}/`);
  expect(read.status === 200, `the token read of the instance gave HTTP ${read.status}`);
  const write = await asUpdater("PATCH", `/managed/blueprints/${String(instance.pk)}/`, { enabled: false });
  expect(write.status === 403, `the token write of the instance gave HTTP ${write.status}, not 403`);
  const bindings = await asUpdater("GET", "/flows/bindings/?page_size=200");
  expect(
    bindings.status === 200 && Array.isArray(bindings.json.results) && bindings.json.results.length >= 2,
    `the token sees ${bindings.status} / ${JSON.stringify(bindings.json).slice(0, 120)} of the stage bindings`,
  );
  const providers = await asUpdater("GET", "/providers/oauth2/?page_size=200");
  const visible = Array.isArray(providers.json.results) ? providers.json.results.length : 0;
  expect(providers.status !== 200 || visible === 0, `the token lists ${visible} OAuth2 provider(s)`);
  const sudoProvider = (await api("GET", "/providers/oauth2/?page_size=200")).results as JsonObject[];
  const mine = sudoProvider.find((item) => item.name === sudoNames(DEFAULTS.sudoSlug).provider);
  expect(mine !== undefined, "the sudo provider was not found with the bootstrap token");
  const one = await asUpdater("GET", `/providers/oauth2/${String(mine?.pk)}/`);
  expect(one.status === 403 || one.status === 404, `the token read of the provider gave HTTP ${one.status}`);
}

/** The release file in the folder is applied and read back. */
async function releaseFileCase(rig: BlueprintRig): Promise<void> {
  const result = await rig.apply(rig.release, 120 * SECONDS);
  expect(result.status === "up-to-date", `applyBlueprint gave ${JSON.stringify(result)}`);
}

/** A blueprint folder that a user other than root can write is refused, and nothing is written. */
async function unsafeFolderCase(rig: BlueprintRig): Promise<void> {
  const folder = mkdtempSync(join(tmpdir(), "crl-e2e-unsafe-"));

  try {
    const result = await rig.applyIn(folder, Release.withShowComment("unsafe folder"), 30 * SECONDS);
    expect(result.status === "failed", `applyBlueprint gave ${JSON.stringify(result)}`);
    expect((result.error ?? "").includes(folder), `the error does not name the folder: ${result.error}`);
    expect(readdirSync(folder).length === 0, `the folder holds ${JSON.stringify(readdirSync(folder))}`);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/** A changed show expression is written, applied by authentik and read back, and the old file is kept. */
async function changedExpressionCase(rig: BlueprintRig): Promise<void> {
  const marker = `e2e ${randomBytes(3).toString("hex")}`;
  const changed = Release.withShowComment(marker);
  const result = await rig.apply(changed, 120 * SECONDS);
  expect(result.status === "updated", `applyBlueprint gave ${JSON.stringify(result)}`);
  expect(readFileSync(BLUEPRINT_PATH, "utf8") === changed.yamlText, "the file in the folder is not the new release");
  expect(rig.prevText === rig.release.yamlText, "the .prev file does not hold the old release");
  expect((statSync(BLUEPRINT_PATH).mode & 0o777) === 0o644, "the blueprint file is not mode 644");
  const prompt = await api("GET", `/stages/prompt/prompts/?field_key=sudo_display`);
  const found = (prompt.results as JsonObject[]).find((item) => item.field_key === "sudo_display");
  expect(String(found?.initial_value).endsWith(`# ${marker}`), "authentik does not hold the new show expression");
  const again = await rig.apply(changed, 120 * SECONDS);
  expect(again.status === "up-to-date", `the second apply gave ${JSON.stringify(again)}`);
}

/** The release is applied again, so that the approval cases run with the release expressions. */
async function reapplyReleaseCase(rig: BlueprintRig): Promise<void> {
  const result = await rig.apply(rig.release, 120 * SECONDS);
  expect(result.status === "updated", `applyBlueprint gave ${JSON.stringify(result)}`);
}

/** The blueprint cases. They run first, so that the approval cases run against the objects that the blueprint applied. */
const blueprintCases = (rig: BlueprintRig): Case[] => [
  {
    name: "the setup made the blueprint instance, the updater token file and printed the agent settings",
    body: () => instanceCase(rig),
    gated: false,
  },
  {
    name: "the updater token can view the sudo objects, but it cannot write, and it cannot see the provider",
    body: viewTokenCase,
    gated: false,
  },
  {
    name: "the release file in the folder is applied and read back (the hash, the fields and the sudo checks)",
    body: () => releaseFileCase(rig),
    gated: false,
  },
  {
    name: "a blueprint folder under /tmp is refused by applyBlueprint, which names it and writes nothing",
    body: () => unsafeFolderCase(rig),
    gated: false,
  },
  {
    name: "a changed show expression is written, applied by authentik and read back, and the old file is kept",
    body: () => changedExpressionCase(rig),
    gated: false,
  },
  {
    name: "the release is applied again, so that the approval cases run with the release expressions",
    body: () => reapplyReleaseCase(rig),
    gated: false,
  },
];

/** A stage order that somebody changed by hand in authentik is reported, and authentik stays changed until it is repaired. */
async function handEditBody(rig: BlueprintRig): Promise<void> {
  const flows = (await api("GET", `/flows/instances/?slug=${sudoNames(DEFAULTS.sudoSlug).flow}`))
    .results as JsonObject[];
  const bindings = (await api("GET", `/flows/bindings/?target=${String(flows[0]?.pk)}&order=20`))
    .results as JsonObject[];
  expect(bindings.length === 1, `found ${bindings.length} bindings at order 20`);
  const binding = String(bindings[0].pk);
  await api("PATCH", `/flows/bindings/${binding}/`, { order: 25 });

  try {
    // One poll of the read-back makes many calls, so the limit is long enough for a few polls.
    const result = await rig.apply(rig.release, 45 * SECONDS);
    expect(result.status === "failed", `applyBlueprint gave ${JSON.stringify(result)}`);
    const error = result.error ?? "";
    expect(error.includes("order"), `the error does not name the order: ${error}`);
    expect(error.includes("run authentik-setup --sudo --apply to repair it"), `the error has no repair hint: ${error}`);
  } finally {
    await api("PATCH", `/flows/bindings/${binding}/`, { order: 20 });
  }

  const repaired = await rig.apply(rig.release, 60 * SECONDS);
  expect(repaired.status === "up-to-date", `after the repair applyBlueprint gave ${JSON.stringify(repaired)}`);
}

const handEditCase = (rig: BlueprintRig): Case => ({
  name: "a stage order changed by hand in authentik is reported by applyBlueprint",
  body: () => handEditBody(rig),
  gated: false,
});

type Outcome = "ok" | "fail";

/** What the cases work with: the owner's browser, the node, the values of the setup and the blueprint rig. */
interface CaseWorld {
  owner: Owner;
  node: TestNode;
  sudo: SudoValues;
  setupChanges: number;
  blueprint: BlueprintRig;
}

const gatedCase = (name: string, body: () => Promise<void>): Case => ({ name, body, gated: true });
const openCase = (name: string, body: () => Promise<void>): Case => ({ name, body, gated: false });

/** Runs the cases one by one. It keeps the outcome of each, and whether the valid request has passed. */
class CaseRun {
  readonly outcomes: Outcome[] = [];
  validPassed = false;

  async run({ name, body, gated }: Case): Promise<void> {
    try {
      if (gated && !this.validPassed)
        throw new Error("not run, because the valid request failed, so this case proves nothing");
      const retriesBefore = retries.length;
      await body();
      console.log(retries.length > retriesBefore ? `ok ${name} (after a retry)` : `ok ${name}`);
      this.outcomes.push("ok");
    } catch (error) {
      console.log(`FAIL ${name}: ${error instanceof Error ? error.message : String(error)}`);
      this.outcomes.push("fail");
    }
  }
}

/** The cases, in order. They share one browser session, as the owner's phone would. */
async function runCases(world: CaseWorld): Promise<Outcome[]> {
  const run = new CaseRun();
  const approvals = new ApprovalCases(world, run);
  const setupAgain = openCase("the setup run again makes no changes", () => {
    expect(world.setupChanges === 0, `the second run made ${world.setupChanges} change(s)`);
    return Promise.resolve();
  });

  for (const item of [
    setupAgain,
    ...blueprintCases(world.blueprint),
    ...approvals.cases(),
    handEditCase(world.blueprint),
  ])
    await run.run(item);

  return run.outcomes;
}

/** The cases of the approval: the valid requests, the hub, and the requests that must give no code. */
class ApprovalCases {
  private firstTicket = "";
  private secondPassed = false;

  constructor(
    private readonly world: CaseWorld,
    private readonly run: CaseRun,
  ) {}

  cases(): Case[] {
    return [
      openCase("a valid request runs as root", () => this.validRequest()),
      gatedCase("the same ticket again is refused", () => this.sameTicketRefused()),
      gatedCase("a second request in the same session needs a new passkey assertion", () => this.secondRequest()),
      // The hub cases run before the adversarial cases. The swap case leaves the browser session in a flow that loops on
      // the passkey stage, and the next approval then needs a retry.
      gatedCase("the hub signs in with PKCE, and claude-rc sudo runs the ticket as root", () => this.hubSignIn()),
      gatedCase("a request near the 5632-byte limit shows on the page, is approved and runs", () => this.nearLimit()),
      gatedCase("--script shows the script as numbered lines, and the approved script runs as root", () =>
        this.scriptRequest(),
      ),
      // Right after a valid approval in the same session: the regression case of the policy cache.
      gatedCase("a garbage nonce after a valid request gives no code", () => this.garbageNonce()),
      gatedCase("an expired request gives no code", () => this.expiredRequest()),
      gatedCase("prompt=none gives no code", () => this.promptNone()),
      gatedCase("a command with HTML shows as text", () => this.htmlCommand()),
      gatedCase("two tabs and two clicks on Continue give no code", () => this.twoTabs()),
      gatedCase("a swap while the passkey answer is held gives no code", () => this.heldSwap()),
      openCase(
        "the sudoers check of claude-rc sudo passes for the session user and fails for a user without the line",
        () => this.sudoersCheck(),
      ),
    ];
  }

  private async validRequest(): Promise<void> {
    const { owner, node, sudo } = this.world;
    const nonce = await node.request(["id", "-un"]);
    this.firstTicket = await approvedTicket(owner, sudo, "valid", nonce);
    await runsAsRoot(node, this.firstTicket, nonce);
    this.run.validPassed = true;
  }

  private async sameTicketRefused(): Promise<void> {
    const result = await this.world.node.run(this.firstTicket);
    expect(result.code !== 0, `the helper ran the command again: ${result.stdout.trim()}`);
    expect(result.stderr.includes("ticket: already used"), `the helper said: ${result.stderr.trim()}`);
  }

  private async secondRequest(): Promise<void> {
    const { owner, node, sudo } = this.world;
    const nonce = await node.request(["id", "-un"]);
    const ticket = await approvedTicket(owner, sudo, "second", nonce);
    await runsAsRoot(node, ticket, nonce);
    this.secondPassed = true;
  }

  private async hubSignIn(): Promise<void> {
    const { owner, node, sudo } = this.world;
    const rig = new HubRig(sudo);
    const { run, link, approval, callback } = await hubRun(owner, rig, "hub", ["--", "id", "-un"]);
    expectAuthorizeLink(link);
    expect(approval.taps === 1, `the approval made ${approval.taps} passkey assertions, not 1`);
    expect(callback.ok, `the hub callback refused: ${callback.error ?? ""}. The hub: ${rig.audit.join(" | ")}`);
    const nonce = link.searchParams.get("nonce") ?? "";
    expectHubTicket(rig, sudo.issuer, nonce);
    expect(
      run.code === 0 && run.stdout.trim() === "root",
      `claude-rc sudo gave ${run.code}, output ${JSON.stringify(run.stdout.trim())}, stderr ${run.stderr.join(" | ")}`,
    );
    await audited(node, nonce);
    expect(rig.service.list().length === 0, "the hub still lists the request");
    expect(
      rig.pushes.some((message) => message.close === true),
      "the hub did not close the push",
    );
  }

  private async nearLimit(): Promise<void> {
    const { owner, node, sudo } = this.world;
    const program = "/usr/bin/true";
    const probe = Buffer.from(await node.request([program, "x".repeat(5000)]), "base64url").length;
    const long = "x".repeat(5000 + 5600 - probe);
    const size = Buffer.from(await node.request([program, long]), "base64url").length;
    expect(size >= 5590 && size <= 5610, `the request is ${size} bytes, not about 5600`);
    const rig = new HubRig(sudo);
    const { run, link, approval, callback } = await hubRun(owner, rig, "long", ["--", program, long]);
    const sha = createHash("sha256").update(long).digest("hex");
    expect(approval.shown.includes(long), `the page does not show the long argument: ${short(approval.shown)}`);
    expect(
      approval.shown.includes(sha),
      `the page does not show the SHA-256 of the argument: ${short(approval.shown)}`,
    );
    expect(callback.ok, `the hub callback refused: ${callback.error ?? ""}. The hub: ${rig.audit.join(" | ")}`);
    expect(run.code === 0, `claude-rc sudo gave ${run.code}: ${run.stderr.join(" | ")}`);
    await audited(node, link.searchParams.get("nonce") ?? "");
  }

  private async scriptRequest(): Promise<void> {
    const { owner, node, sudo } = this.world;
    const folder = mkdtempSync(join(tmpdir(), "e2e-script-"));
    const file = join(folder, "fix.sh");
    const script = 'set -euo pipefail\nwho="$(id -un)"\necho "ran as $who in <$(pwd)>"\n';
    writeFileSync(file, script);

    try {
      const rig = new HubRig(sudo);
      const { run, link, approval, callback } = await hubRun(owner, rig, "script", ["--script", file]);
      const sha = createHash("sha256").update(script).digest("hex");
      expect(
        approval.shown.includes("argument 3, below"),
        `the command does not name the script: ${short(approval.shown)}`,
      );
      expect(
        approval.shown.includes(`4 lines, ${Buffer.byteLength(script)} bytes, SHA-256 ${sha}`),
        `no script header: ${short(approval.shown)}`,
      );
      // The page text comes with each run of white space as one space, so `   3  echo` reads `3 echo` here.
      expect(
        approval.shown.includes('2 who="$(id -un)" 3 echo "ran as $who in <$(pwd)>" 4'),
        `the line is not shown as it runs: ${approval.shown.slice(approval.shown.indexOf("Argument 3"))}`,
      );
      expect(callback.ok, `the hub callback refused: ${callback.error ?? ""}. The hub: ${rig.audit.join(" | ")}`);
      expect(run.code === 0, `claude-rc sudo gave ${run.code}: ${run.stderr.join(" | ")}`);
      expect(run.stdout.startsWith("ran as root in <"), `the script printed: ${JSON.stringify(run.stdout)}`);
      await audited(node, link.searchParams.get("nonce") ?? "");
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  }

  private async garbageNonce(): Promise<void> {
    const { owner } = this.world;
    expect(this.secondPassed, "not run, because the second request failed, so no valid approval comes right before it");
    const approval = await owner.approve("garbage", b64u("not json"));
    expect(approval.shown.includes("INVALID REQUEST"), `the page did not mark the request: ${short(approval.shown)}`);
    expect(approval.code === undefined && !approval.redirect, `a redirect came: ${approval.redirect ?? ""}`);
    expect(/not valid/i.test(approval.after), `the page did not refuse: ${short(approval.after)}`);
  }

  private async expiredRequest(): Promise<void> {
    const { owner, node } = this.world;
    const nonce = await node.request(["id", "-un"], 1);
    await sleep(3 * SECONDS);
    const approval = await owner.approve("expired", nonce);
    expect(
      /INVALID REQUEST.*expired/.test(approval.shown),
      `the page did not mark it expired: ${short(approval.shown)}`,
    );
    expect(approval.code === undefined && !approval.redirect, `a redirect came: ${approval.redirect ?? ""}`);
    expect(/not valid.*expired/i.test(approval.after), `the page did not refuse: ${short(approval.after)}`);
  }

  private async promptNone(): Promise<void> {
    const { owner, node } = this.world;
    const nonce = await node.request(["id", "-un"]);
    const before = owner.mark();
    await owner.page.goto(owner.authorizeUrl("none", nonce, "&prompt=none"));
    await owner.waitCaptured(8 * SECONDS);
    expect(owner.code("none") === undefined, `a code came back: ${owner.redirect ?? ""}`);
    expect(owner.taps(before) === 0, "a passkey assertion happened");
    // Authentik either sends an error back or shows the page. It never approves without the owner.
    const shownPage = (await owner.page.locator("input[name=sudo_check]").count()) > 0;
    const errorBack = owner.redirect !== undefined && new URL(owner.redirect).searchParams.has("error");
    expect(shownPage || errorBack, `neither an error nor the page: ${short(await flowText(owner.page))}`);
  }

  private async htmlCommand(): Promise<void> {
    const { owner, node } = this.world;
    const html = "</code><h1>apt update</h1><code>";
    const nonce = await node.request(["echo", html]);
    const approval = await owner.approve("html", nonce, { click: false });
    expect(approval.prompt, `the prompt stage did not show: ${short(approval.shown)}`);
    expect(approval.shown.includes(html), `the page text has no literal HTML: ${short(approval.shown)}`);
    const injected = (await headings(owner.page)).filter((text) => text.includes("apt update"));
    expect(injected.length === 0, "the page has an h1 element from the command");
  }

  private async twoTabs(): Promise<void> {
    const { owner, node } = this.world;
    const first = await node.request(["apt-get", "update"]);
    const second = await node.request(["bash", "-c", "echo swapped"]);
    const before = owner.mark();
    await owner.page.goto(owner.authorizeUrl("tab-x", first));
    await owner.page.locator("input[name=sudo_check]").waitFor({ timeout: 15 * SECONDS });
    const tab = await owner.context.newPage();

    try {
      await tab.goto(owner.authorizeUrl("tab-y", second));
      await tab.locator("input[name=sudo_check]").waitFor({ timeout: 15 * SECONDS });
      await owner.page.bringToFront();
      await owner.page.locator("button[type=submit]").first().click();
      await owner.waitCaptured(10 * SECONDS);
      expect(!owner.redirect, `the first click gave a redirect: ${owner.redirect ?? ""}`);
      await owner.page.locator("button[type=submit]").first().click();
      await owner.waitCaptured(8 * SECONDS);
      expect(!owner.redirect, `the second click gave a redirect: ${owner.redirect ?? ""}`);
      const text = await flowText(owner.page);
      expect(/open a new link/i.test(text), `the page does not say "open a new link": ${short(text)}`);
      expect(owner.taps(before) === 0, "a passkey assertion happened");
    } finally {
      await tab.close();
    }
  }

  private async heldSwap(): Promise<void> {
    const { owner, node } = this.world;
    const first = await node.request(["apt-get", "update"]);
    const second = await node.request(["bash", "-c", "echo swapped"]);
    const route = `**/api/v3/flows/executor/${SUDO.flow}/**`;
    const { promise: held, resolve: release } = Promise.withResolvers<boolean>();
    // An object, because the route callback sets the flag after this function has read it.
    const hold = { seen: false };
    const before = owner.mark();

    await holdPasskeyAnswers(owner.page, route, { hold, held });
    const tab = await owner.context.newPage();

    try {
      await owner.page.goto(owner.authorizeUrl("held-x", first));
      await owner.page.locator("input[name=sudo_check]").waitFor({ timeout: 15 * SECONDS });
      await owner.page.locator("button[type=submit]").first().click();
      const until = Date.now() + 15 * SECONDS;
      while (!hold.seen && Date.now() < until) await sleep(200);
      expect(hold.seen, "the passkey answer was never sent, so nothing was held");
      await tab.goto(owner.authorizeUrl("held-y", second));
      await tab.locator("input[name=sudo_check]").waitFor({ timeout: 15 * SECONDS });
      const heldAnswer = owner.page.waitForResponse(
        (response) =>
          response.url().includes(`/api/v3/flows/executor/${SUDO.flow}/`) &&
          response.request().method() === "POST" &&
          (response.request().postData() ?? "").includes("webauthn"),
        { timeout: 15 * SECONDS },
      );
      release(true);
      const answer = await heldAnswer;
      await owner.waitCaptured(10 * SECONDS);
      expect(!owner.redirect, `a redirect came: ${owner.redirect ?? ""}`);
      // Authentik 2026.8.4 answers the held POST with a redirect to its own executor, not to the hub.
      const headers: Partial<Record<string, string>> = answer.headers();
      const location = headers.location ?? "";
      expect(!location.startsWith(PUBLIC_URL), `the held answer redirected to the hub: ${location}`);
      // The passkey did answer, and tab 1 stays on the authentik page. Today the page then asks again and again.
      expect(owner.taps(before) >= 1, "no passkey assertion happened, so the case proves nothing");
      const text = await flowText(owner.page);
      expect(
        owner.page.url().startsWith(AUTHENTIK) && text.includes("Approve sudo"),
        `tab 1 left the authentik page: ${owner.page.url()} ${short(text)}`,
      );
    } finally {
      release(true);
      await owner.page.unroute(route);
      await tab.close();
    }
  }

  private async sudoersCheck(): Promise<void> {
    const { sudo } = this.world;
    const version = (await onNode("root", ["sudo", "-V"])).stdout.split("\n")[0] ?? "";
    const allowed = await onNode(SESSION_USER, ["sudo", ...SUDO_CHECK_ARGV], SESSION_HOME);
    expect(allowed.code === 0, `${version}: the check failed for ${SESSION_USER}: ${allowed.stderr.trim()}`);
    const refused = await onNode(OTHER_USER, ["sudo", ...SUDO_CHECK_ARGV], `/home/${OTHER_USER}`);
    expect(refused.code !== 0, `${version}: the check passed for ${OTHER_USER}, who has no sudoers line`);
    // The real command stops before the hub hears of the request.
    const rig = new HubRig(sudo);
    const stderr: string[] = [];
    const code = await sudoCommand(["--", "id", "-un"], cliDeps(rig, OTHER_USER, stderr, { text: "" }));
    const message = `this user may not run the sudo helper: ask the owner to run claude-rc-launcher elevate install with --user ${OTHER_USER}`;
    expect(code === 1 && stderr.join("\n") === message, `the command gave ${code}: ${stderr.join(" | ")}`);
    expect(rig.calls.length === 0 && rig.service.list().length === 0, "the hub heard of the request");
  }
}

/** Holds each passkey answer that goes to the sudo flow until `held` is settled, and notes that one came. */
async function holdPasskeyAnswers(
  page: Page,
  route: string,
  gate: { hold: { seen: boolean }; held: Promise<boolean> },
): Promise<void> {
  await page.route(route, async (intercepted) => {
    const body = intercepted.request().postData() ?? "";

    if (intercepted.request().method() === "POST" && body.includes("webauthn")) {
      gate.hold.seen = true;
      await gate.held;
    }

    await intercepted.continue();
  });
}

let cleaning: Promise<void> | undefined;
let browserOwner: Owner | undefined;
let workDir: string | undefined;
let blueprintRoot: string | undefined;
let failed = false;
let stackStarted = false;

/** After a failure, keeps the authentik logs outside the checkout, before the stack goes. */
async function keepLogs(): Promise<void> {
  const path = join(tmpdir(), `${PROJECT}-authentik.log`);
  const result = await exec(
    ["docker", "compose", "-p", PROJECT, "-f", COMPOSE_FILE, "logs", "--no-color", "server", "worker"],
    secrets,
  );
  writeFileSync(path, result.stdout + result.stderr);
  console.log(`-- the authentik logs are in ${path}`);
}

/** Removes everything that this run made. It runs once, also after a failure or a signal. */
function cleanup(): Promise<void> {
  cleaning ??= (async () => {
    await browserOwner?.close().catch(() => {});
    if (failed && stackStarted) await keepLogs().catch(() => {});
    await compose(["down", "-v", "--remove-orphans", "--timeout", "5"]).catch((error: unknown) => {
      console.error(`could not remove the stack ${PROJECT}: ${String(error)}`);
    });
    if (workDir) rmSync(workDir, { recursive: true, force: true });
    if (blueprintRoot) rmSync(blueprintRoot, { recursive: true, force: true });
  })();
  return cleaning;
}

for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.on(signal, () => {
    console.error(`\n${signal}: removing the test stack`);
    // eslint-disable-next-line n/no-process-exit -- the run ends here after the cleanup
    void cleanup().then(() => process.exit(130));
  });

/**
 * The program must find Docker, Go and Chromium, and the two ports must be free. A stale run of this project would hold a
 * port. It returns the path of Chromium.
 */
async function checkPrerequisites(): Promise<string> {
  for (const tool of ["docker", "go"])
    if (!Bun.which(tool)) throw new Error(`${tool} is not on the PATH. The test needs Docker and Go`);
  const executablePath = chromiumPath();

  await compose(["down", "-v", "--remove-orphans", "--timeout", "5"]);

  for (const [name, port] of [
    ["E2E_AUTHENTIK_PORT", AUTHENTIK_PORT],
    ["E2E_CALLBACK_PORT", CALLBACK_PORT],
  ] as const)
    if (!portFree(port)) throw new Error(`port 127.0.0.1:${port} is busy. Set ${name} to a free port`);

  return executablePath;
}

/** Makes the folders of the run, and puts the release file in the blueprint folder. */
function prepareFolders(): { workDir: string; hubDir: string; release: Release } {
  workDir = WORK_DIR;
  mkdirSync(workDir, { mode: 0o700 });
  const hubDir = join(workDir, "hub");
  mkdirSync(hubDir);
  // The release files. The blueprint folder is mounted into the authentik containers, which run as another user, so it
  // and its file are readable by all. The setup needs the file there, because authentik refuses an instance without it.
  const release = new Release(blueprintYaml(), expectJson());
  if (process.getuid?.() !== 0)
    throw new Error("the test must run as root, because the blueprint folder is under /run");
  blueprintRoot = BLUEPRINT_ROOT;
  mkdirSync(BLUEPRINT_ROOT, { mode: 0o755 });
  chmodSync(BLUEPRINT_ROOT, 0o755);
  mkdirSync(BLUEPRINT_DIR);
  chmodSync(BLUEPRINT_DIR, 0o755);
  writeFileSync(join(BLUEPRINT_DIR, BLUEPRINT_FILE), release.yaml);
  chmodSync(join(BLUEPRINT_DIR, BLUEPRINT_FILE), 0o644);
  // `--write-hub-config` changes the config.toml of an installed hub, so it needs one.
  writeFileSync(join(hubDir, "config.toml"), "");
  return { workDir, hubDir, release };
}

/** Runs the setup twice. The second run must find nothing to change. It returns the values of the first run. */
async function runSetupTwice(hubDir: string): Promise<{ first: SetupRun; second: SetupRun; sudo: SudoValues }> {
  console.log("-- running the sudo setup twice");
  await createOwner();
  const first = await runSetup(hubDir);
  const sudo = sudoValues(first.output, hubDir);
  if (jwkFingerprint(sudo.jwk) !== sudo.fingerprint)
    throw new Error("the printed fingerprint is not the one of the key");
  await checkPublishedKey(sudo);
  const second = await runSetup(hubDir);
  // The changes of the second run are the differences between the setup and a real authentik.
  if (second.changes !== 0)
    console.log(
      second.output
        .split("\n")
        .filter((line) => line.startsWith("done:"))
        .join("\n"),
    );
  return { first, second, sudo };
}

async function main(): Promise<number> {
  const executablePath = await checkPrerequisites();
  const { workDir: runDir, hubDir, release } = prepareFolders();
  const helper = join(runDir, "claude-rc-elevate");
  console.log(`-- starting authentik on ${AUTHENTIK} and the node (project ${PROJECT})`);
  stackStarted = true;
  await compose(["up", "-d"]);
  const node = testNode;
  await Promise.all([
    waitForAuthentik(),
    must(["go", "-C", "elevate", "build", "-trimpath", "-o", helper, "."], { CGO_ENABLED: "0" }),
    node.prepare(),
  ]);

  const { first, second, sudo } = await runSetupTwice(hubDir);
  await node.installElevate(helper, runDir, sudo);

  console.log("-- enrolling a virtual passkey");
  const owner = await Owner.start(executablePath, sudo.clientId);
  browserOwner = owner;
  await owner.enroll();

  const blueprint = new BlueprintRig(release, first.output);
  const outcomes = await runCases({ owner, node, sudo, setupChanges: second.changes, blueprint });
  const failures = outcomes.filter((outcome) => outcome === "fail").length;
  console.log(failures ? `${failures} of ${outcomes.length} cases failed` : `all ${outcomes.length} cases passed`);
  if (retries.length) console.log(`${retries.length} approval(s) needed a retry: ${retries.join("; ")}`);
  return failures ? 1 : 0;
}

let exitCode = 1;

try {
  exitCode = await main();
} catch (error) {
  console.log(`FAIL preparation: ${error instanceof Error ? error.message : String(error)}`);
} finally {
  failed = exitCode !== 0;
  await cleanup();
}

// eslint-disable-next-line n/no-process-exit -- the entry point ends the process with an exit code
process.exit(exitCode);
