import { join } from "node:path";
import { snippet, SUDO_SECRET_FILE, writeHubConfig, writeSecret } from "./hubconfig";
import { askSettings, realIo } from "./prompt";
import { parseSettings, sudoNames } from "./settings";
import type { Parsed } from "./settings";
import { runSetup } from "./setup";
import type { SudoResult } from "./sudo";
import type { UpdaterResult } from "./updater";

/**
 * The values that each node with sudo approval needs. The install script reads the three `sudo ...:` lines, so their
 * form stays as it is. The client secret goes only to the hub, and only into its file.
 */
function printSudo(sudo: SudoResult, parsed: Parsed): void {
  console.log("\nSettings for the nodes (claude-rc-launcher elevate install):");
  console.log(`sudo issuer: ${sudo.issuer}`);
  console.log(`sudo client id: ${sudo.clientId}`);
  console.log(`sudo key fingerprint: ${sudo.fingerprint}`);
  console.log(`sudo key (JWK): ${JSON.stringify(sudo.jwk)}`);
  console.log("Compare the fingerprint with the one that the node install shows.");

  if (!sudo.clientSecret)
    console.log("The script did not get the sudo client secret. Copy it from the sudo provider in authentik.");
  else if (parsed.writeHubConfig) {
    const path = join(parsed.writeHubConfig, SUDO_SECRET_FILE);
    console.log(`The sudo client secret file ${path}: ${writeSecret(path, sudo.clientSecret, parsed.force)}`);
  } else
    console.log(
      `Copy the client secret of "${sudoNames(parsed.settings.sudoSlug).provider}" from authentik into ${SUDO_SECRET_FILE} next to config.toml, with mode 600. Or run again with --write-hub-config.`,
    );
}

/** Where the agent on the authentik host finds the blueprint folder, when the operator gives no other. */
const DEFAULT_BLUEPRINT_FOLDER = "/opt/claude-rc/authentik-blueprints";
const DEFAULT_TOKEN_FILE = "/etc/claude-rc/authentik-updater.token";

/**
 * The agent settings of the authentik host, and the token of the updater. A token that already exists is never read
 * again, so a second run prints the settings only. A new token goes into the given file with mode 0600, else it is printed once.
 */
function printUpdater(updater: UpdaterResult, parsed: Parsed): void {
  const tokenFile = parsed.updaterTokenFile ?? DEFAULT_TOKEN_FILE;

  if (updater.token) {
    const shown = (reason: string) => {
      console.log(
        `\n${reason}\nThe API token of the updater (shown once, keep it in ${tokenFile} with mode 600, owned by root):\n${updater.token}`,
      );
    };

    if (parsed.updaterTokenFile) {
      try {
        console.log(`The updater token file ${tokenFile}: ${writeSecret(tokenFile, updater.token, true)}`);
      } catch (error) {
        // The key cannot be read again later, so it must not be lost with the write error.
        shown(`The updater token file ${tokenFile} could not be written: ${(error as Error).message}.`);
      }
    } else shown("No --updater-token-file was given.");
  } else console.log("The updater token already exists, so it is not shown again.");

  console.log(
    `\nSettings for the agent config of the authentik host (the folder must be the one that authentik mounts at /blueprints/claude-rc. The agent writes sudo.yaml from the release in it, and only root may be able to write the folder and the folders above it):\n\n[authentik_blueprint]\nfolder = "${DEFAULT_BLUEPRINT_FOLDER}"\nurl = "${parsed.url}"\ntoken_file = "${tokenFile}"`,
  );
}

/**
 * The command line of the setup: `claude-rc-launcher authentik-setup` and `bun scripts/authentik-setup.ts`.
 * It returns the exit code. The caller ends the process with it.
 */
export async function authentikSetupMain(
  args: string[],
  env: Record<string, string | undefined>,
  fetchImpl?: typeof fetch,
): Promise<number> {
  try {
    let parsed = parseSettings(args, env);

    if (parsed.interactive) {
      const { io, close } = realIo();

      try {
        parsed = await askSettings(parsed, io);
      } finally {
        close();
      }
    }

    const outcome = await runSetup({
      url: parsed.url,
      token: parsed.token,
      apply: parsed.apply,
      removeOldHub: parsed.settings.removeOldHub,
      settings: parsed.settings,
      publicUrl: parsed.publicUrl,
      ...(fetchImpl ? { fetch: fetchImpl } : {}),
    });

    if (outcome.apps) {
      console.log(`\nSettings for the hub (config.toml):\n\n${snippet(outcome.apps, parsed.settings, outcome.sudo)}`);
      if (parsed.apply) {
        // The secret goes to a file only when the person asked for one. A default in the current folder left copies behind.
        const secretPath = parsed.writeHubConfig
          ? join(parsed.writeHubConfig, "oidc-client.secret")
          : parsed.secretFile;
        if (!outcome.apps.webClientSecret)
          console.log("The script did not get the client secret. Copy it from the provider in authentik.");
        else if (secretPath)
          console.log(
            `The client secret file ${secretPath}: ${writeSecret(secretPath, outcome.apps.webClientSecret, parsed.force)}`,
          );
        else
          console.log(
            "The client secret was not written, because no file was asked for. Run again with --write-hub-config <dir> or --secret-file <path>, or copy the secret from the provider in authentik.",
          );
        if (outcome.sudo) printSudo(outcome.sudo, parsed);
        if (outcome.updater) printUpdater(outcome.updater, parsed);

        if (parsed.writeHubConfig) {
          const config = writeHubConfig(
            parsed.writeHubConfig,
            outcome.apps,
            parsed.settings,
            parsed.force,
            outcome.sudo,
          );
          console.log(
            `config.toml: ${config.changed.length} key(s) set${config.backup ? `, backup at ${config.backup}` : ""}`,
          );
          if (config.kept.length)
            console.log(`kept the values of: ${config.kept.join(", ")} (use --force to replace them)`);
        }
      } else if (parsed.writeHubConfig) console.log("Plan only: nothing is written to the hub directory.");
    }

    return 0;
  } catch (caught) {
    console.error(`error: ${(caught as Error).message}`);
    return 1;
  }
}
