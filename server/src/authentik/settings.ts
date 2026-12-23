export interface AppNames {
  slug: string;
  name: string;
  provider: string;
}
export interface Settings {
  claim: string;
  /** The claim and the user or group attribute with the accounts that a person may run sessions as. */
  runAsClaim: string;
  scope: string;
  mappingName: string;
  groups: { name: string; role: string }[];
  adminGroup: string;
  adminUser?: string;
  webApp: AppNames;
  cliApp: AppNames;
  oldHub: { application: string; provider: string };
  removeOldHub: boolean;
  /** Whether the setup makes the sudo approval application and its flow. */
  sudo: boolean;
  sudoSlug: string;
}

/** The names of the sudo objects in authentik. They all come from the slug of the sudo application. */
export function sudoNames(slug: string) {
  return {
    key: `${slug} signing`,
    passkey: `${slug} passkey`,
    prompt: `${slug} prompt`,
    show: `${slug} show`,
    check: `${slug} check`,
    validate: `${slug} validate`,
    flow: `${slug}-authorization`,
    provider: `Provider for ${slug}`,
    application: slug,
  };
}

export const DEFAULTS: Settings = {
  claim: "clauderc_role",
  runAsClaim: "clauderc_run_as",
  scope: "clauderc",
  mappingName: "clauderc role",
  groups: [
    { name: "ak-clauderc-admins", role: "admin" },
    { name: "ak-clauderc-writers", role: "write" },
    { name: "ak-clauderc-ro", role: "read" },
  ],
  adminGroup: "ak-clauderc-admins",
  webApp: { slug: "claude-rc-launcher", name: "Claude RC launcher", provider: "Provider for Claude RC launcher" },
  cliApp: { slug: "claude-rc-cli", name: "Claude RC CLI", provider: "Provider for Claude RC CLI" },
  oldHub: { application: "claude-rc-hub", provider: "Provider for Claude RC hub" },
  removeOldHub: false,
  sudo: false,
  sudoSlug: "claude-rc-sudo",
};

export interface Parsed {
  settings: Settings;
  publicUrl: string;
  apply: boolean;
  interactive: boolean;
  /** Where the setup writes the client secret of the web application. Without it (and without `writeHubConfig`), the setup does not write the secret. */
  secretFile?: string;
  writeHubConfig?: string;
  /** The blueprint folder of the authentik host. The setup prints it and, with `--sudo`, checks it. */
  blueprintFolder: string;
  /** Where the setup writes the API token of the updater, with mode 0600. Without it, the setup prints the token once. */
  updaterTokenFile?: string;
  force: boolean;
  url: string;
  token: string;
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** A web address as an origin. https only, except for the loopback address. Throws a plain message. */
export function cleanOrigin(label: string, url: string): string {
  let parsedUrl: URL;

  try {
    parsedUrl = new URL(url);
  } catch {
    throw new Error(`${label} is not a web address: ${url}`);
  }

  if (parsedUrl.protocol !== "https:" && !(parsedUrl.protocol === "http:" && LOOPBACK.has(parsedUrl.hostname)))
    throw new Error(`${label} must use https`);
  return parsedUrl.origin;
}

/** The hub address. The redirect needs the origin only, so a path is a mistake. A trailing slash is fine. */
export function publicOrigin(url: string): string {
  const origin = cleanOrigin("--public-url", url);
  const parsedUrl = new URL(url);
  if (parsedUrl.pathname !== "/" || parsedUrl.search || parsedUrl.hash)
    throw new Error("--public-url must be an address without a path, for example https://rc.example.com");
  return origin;
}

export const validSlug = (value: string): string | undefined =>
  /^[a-z0-9][a-z0-9-]*$/.test(value) ? undefined : "a slug has only a-z, 0-9 and -";
export const validName = (value: string): string | undefined =>
  /^[A-Za-z0-9_.-]+$/.test(value) ? undefined : "use only letters, digits, _, . and -";

const VALUE_FLAGS: Record<string, string> = {
  "--public-url": "PUBLIC_URL",
  "--web-slug": "WEB_SLUG",
  "--cli-slug": "CLI_SLUG",
  "--web-name": "WEB_NAME",
  "--cli-name": "CLI_NAME",
  "--group-prefix": "GROUP_PREFIX",
  "--claim": "CLAIM",
  "--scope": "SCOPE",
  "--admin-user": "ADMIN_USER",
  "--secret-file": "SECRET_FILE",
  "--write-hub-config": "WRITE_HUB_CONFIG",
  "--sudo-slug": "SUDO_SLUG",
  "--updater-token-file": "UPDATER_TOKEN_FILE",
  "--blueprint-folder": "BLUEPRINT_FOLDER",
};

/** Where the agent on the authentik host finds the blueprint folder, when the operator gives no other. Not under /opt, which some hosts open to a group. */
export const DEFAULT_BLUEPRINT_FOLDER = "/srv/claude-rc/authentik-blueprints";
const BOOL_FLAGS: Record<string, string> = {
  "--apply": "apply",
  "--force": "force",
  "--interactive": "interactive",
  "--remove-old-hub": "removeOldHub",
  "--sudo": "sudo",
};

/** A reason when the sudo slug is the slug of the web or CLI application. The setup would then link that application to the sudo provider. */
const sudoSlugClash = (settings: Settings, slug: string): string | undefined =>
  slug === settings.webApp.slug || slug === settings.cliApp.slug
    ? `the sudo slug must differ from the web and CLI application slugs (${settings.webApp.slug}, ${settings.cliApp.slug})`
    : undefined;

/** Applies one setting by its key. It is also used by the interactive questions. */
export function applySetting(settings: Settings, key: string, value: string): Settings {
  const bad = (text: string | undefined) => {
    if (text) throw new Error(`${key}: ${text}`);
  };

  switch (key) {
    case "WEB_SLUG":
      bad(validSlug(value));
      return { ...settings, webApp: { ...settings.webApp, slug: value } };
    case "CLI_SLUG":
      bad(validSlug(value));
      return { ...settings, cliApp: { ...settings.cliApp, slug: value } };
    case "WEB_NAME":
      return { ...settings, webApp: { ...settings.webApp, name: value, provider: `Provider for ${value}` } };
    case "CLI_NAME":
      return { ...settings, cliApp: { ...settings.cliApp, name: value, provider: `Provider for ${value}` } };

    case "GROUP_PREFIX": {
      bad(validName(value));
      const suffix: Record<string, string> = { admin: "admins", write: "writers", read: "ro" };
      const groups = settings.groups.map((group) => ({
        ...group,
        name: `${value}-${suffix[group.role] ?? group.role}`,
      }));
      const admin = groups.find((group) => group.role === "admin");
      if (!admin) throw new Error("the groups have no admin role");
      return { ...settings, groups, adminGroup: admin.name };
    }

    case "CLAIM":
      bad(validName(value));
      return { ...settings, claim: value };
    case "SCOPE":
      bad(validName(value));
      return { ...settings, scope: value };
    case "ADMIN_USER":
      return { ...settings, adminUser: value };
    case "SUDO_SLUG":
      bad(validSlug(value) ?? sudoSlugClash(settings, value));
      return { ...settings, sudoSlug: value };
    default:
      return settings;
  }
}

/** A value with its `undefined` case in the type. Reading past the end of an array gives `undefined`. */
const widen = (value: string | undefined): string | undefined => value;

/** The flags of the command line: the ones with a value, by their setting key, and the switches that are on. */
interface Flags {
  values: Map<string, string>;
  switches: Set<string>;
}

function parseFlags(argv: string[]): Flags {
  const values = new Map<string, string>();
  const switches = new Set<string>();

  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg in VALUE_FLAGS) {
      const value = widen(argv[++index]);
      if (value === undefined) throw new Error(`${arg} needs a value`);
      values.set(VALUE_FLAGS[arg], value);
    } else if (arg in BOOL_FLAGS) switches.add(BOOL_FLAGS[arg]);
    else throw new Error(`unknown flag: ${arg}`);
  }

  return { values, switches };
}

/** The address and the token of authentik, from the environment only, so that the token is never on the command line. */
function authentikLogin(env: Record<string, string | undefined>): { url: string; token: string } {
  const { AUTHENTIK_URL: url, AUTHENTIK_TOKEN: token } = env;
  if (!url) throw new Error("AUTHENTIK_URL is not set");
  if (!token) throw new Error("AUTHENTIK_TOKEN is not set");
  cleanOrigin("AUTHENTIK_URL", url);
  return { url, token };
}

/** The settings that a flag or a CLAUDERC_ variable can change. Their order is the order in which they apply. */
const SETTING_KEYS = [
  "WEB_SLUG",
  "CLI_SLUG",
  "WEB_NAME",
  "CLI_NAME",
  "GROUP_PREFIX",
  "CLAIM",
  "SCOPE",
  "ADMIN_USER",
  "SUDO_SLUG",
];

/** Applies each setting that has a value. The default sudo slug can also clash with a web or CLI slug that a flag set. */
function applySettingKeys(start: Settings, get: (key: string) => string | undefined): Settings {
  let settings = start;

  for (const key of SETTING_KEYS) {
    const response = get(key);
    if (response !== undefined) settings = applySetting(settings, key, response);
  }

  const clash = settings.sudo ? sudoSlugClash(settings, settings.sudoSlug) : undefined;
  if (clash) throw new Error(`SUDO_SLUG: ${clash}`);
  return settings;
}

/** The files that the setup writes. Each one is there only when the operator named it. */
function outputFiles(
  get: (key: string) => string | undefined,
): Pick<Parsed, "secretFile" | "updaterTokenFile" | "writeHubConfig"> {
  const hub = get("WRITE_HUB_CONFIG");
  const updaterTokenFile = get("UPDATER_TOKEN_FILE");
  const secretFile = get("SECRET_FILE");
  return {
    ...(secretFile ? { secretFile } : {}),
    ...(updaterTokenFile ? { updaterTokenFile } : {}),
    ...(hub ? { writeHubConfig: hub } : {}),
  };
}

function blueprintFolderOf(get: (key: string) => string | undefined): string {
  const blueprintFolder = get("BLUEPRINT_FOLDER") ?? DEFAULT_BLUEPRINT_FOLDER;
  if (!blueprintFolder.startsWith("/")) throw new Error("--blueprint-folder must be an absolute path");
  return blueprintFolder;
}

export function parseSettings(argv: string[], env: Record<string, string | undefined>): Parsed {
  const { values, switches } = parseFlags(argv);

  const get = (key: string): string | undefined => {
    const fromEnv = env[`CLAUDERC_${key}`];
    return values.get(key) ?? (fromEnv === "" ? undefined : fromEnv);
  };

  const interactive = switches.has("interactive");
  const { url, token } = authentikLogin(env);
  const settings = applySettingKeys(
    {
      ...DEFAULTS,
      removeOldHub: switches.has("removeOldHub"),
      sudo: switches.has("sudo") || env.CLAUDERC_SUDO === "1",
    },
    get,
  );

  const rawPublic = get("PUBLIC_URL");
  if (!rawPublic && !interactive) throw new Error("--public-url is required (or use --interactive)");
  const files = outputFiles(get);
  const blueprintFolder = blueprintFolderOf(get);
  return {
    blueprintFolder,
    ...files,
    settings,
    publicUrl: rawPublic ? publicOrigin(rawPublic) : "",
    apply: switches.has("apply"),
    interactive,
    force: switches.has("force"),
    url,
    token,
  };
}
