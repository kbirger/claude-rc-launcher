import { join } from "node:path";
import type { AppsResult } from "./apps";
import { snippet, SUDO_SECRET_FILE, writeHubConfig, writeSecret } from "./hubconfig";
import { sudoNames } from "./settings";
import type { Parsed } from "./settings";
import type { SetupResult } from "./setup";
import type { SudoResult } from "./sudo";
import type { UpdaterResult } from "./updater";

const DEFAULT_TOKEN_FILE = "/etc/claude-rc/authentik-updater.token";

/** What the setup tells the operator after the run, and the files that it writes for the hub. */
export class SetupReport {
  constructor(private readonly parsed: Parsed) {}

  print(outcome: SetupResult): void {
    const { apps, sudo, updater } = outcome;
    if (!apps) return;
    console.log(`\nSettings for the hub (config.toml):\n\n${snippet(apps, this.parsed.settings, sudo)}`);

    if (!this.parsed.apply) {
      if (this.parsed.writeHubConfig) console.log("Plan only: nothing is written to the hub directory.");
      return;
    }

    this.printClientSecret(apps);
    if (sudo) this.printSudo(sudo);
    if (updater) this.printUpdater(updater);
    this.updateHubConfig(apps, sudo);
  }

  /** The secret goes to a file only when the person asked for one. A default in the current folder left copies behind. */
  private printClientSecret(apps: AppsResult): void {
    const { writeHubConfig: hubDir, secretFile, force } = this.parsed;
    const secretPath = hubDir ? join(hubDir, "oidc-client.secret") : secretFile;

    if (!apps.webClientSecret)
      console.log("The script did not get the client secret. Copy it from the provider in authentik.");
    else if (secretPath)
      console.log(`The client secret file ${secretPath}: ${writeSecret(secretPath, apps.webClientSecret, force)}`);
    else
      console.log(
        "The client secret was not written, because no file was asked for. Run again with --write-hub-config <dir> or --secret-file <path>, or copy the secret from the provider in authentik.",
      );
  }

  /**
   * The values that each node with sudo approval needs. The install script reads the three `sudo ...:` lines, so their
   * form stays as it is. The client secret goes only to the hub, and only into its file.
   */
  private printSudo(sudo: SudoResult): void {
    const { writeHubConfig: hubDir, force, settings } = this.parsed;
    console.log("\nSettings for the nodes (claude-rc-launcher elevate install):");
    console.log(`sudo issuer: ${sudo.issuer}`);
    console.log(`sudo client id: ${sudo.clientId}`);
    console.log(`sudo key fingerprint: ${sudo.fingerprint}`);
    console.log(`sudo key (JWK): ${JSON.stringify(sudo.jwk)}`);
    console.log("Compare the fingerprint with the one that the node install shows.");

    if (!sudo.clientSecret)
      console.log("The script did not get the sudo client secret. Copy it from the sudo provider in authentik.");
    else if (hubDir) {
      const path = join(hubDir, SUDO_SECRET_FILE);
      console.log(`The sudo client secret file ${path}: ${writeSecret(path, sudo.clientSecret, force)}`);
    } else
      console.log(
        `Copy the client secret of "${sudoNames(settings.sudoSlug).provider}" from authentik into ${SUDO_SECRET_FILE} next to config.toml, with mode 600. Or run again with --write-hub-config.`,
      );
  }

  /**
   * The agent settings of the authentik host, and the token of the updater. A token that already exists is never read
   * again, so a second run prints the settings only. A new token goes into the given file with mode 0600, else it is printed once.
   */
  private printUpdater(updater: UpdaterResult): void {
    const { updaterTokenFile, blueprintFolder, url } = this.parsed;
    const tokenFile = updaterTokenFile ?? DEFAULT_TOKEN_FILE;

    if (updater.token) this.printNewToken(updater.token, tokenFile);
    else console.log("The updater token already exists, so it is not shown again.");

    console.log(
      `\nSettings for the agent config of the authentik host (the folder must be the one that authentik mounts at /blueprints/claude-rc. The agent writes sudo.yaml from the release in it, and only root may be able to write the folder and the folders above it):\n\n[authentik_blueprint]\nfolder = "${blueprintFolder}"\nurl = "${url}"\ntoken_file = "${tokenFile}"`,
    );
  }

  /** Writes the new token of the updater to the file that the operator named. Else, or when the write fails, it prints the token once. */
  private printNewToken(token: string, tokenFile: string): void {
    const shown = (reason: string) => {
      console.log(
        `\n${reason}\nThe API token of the updater (shown once, keep it in ${tokenFile} with mode 600, owned by root):\n${token}`,
      );
    };

    if (!this.parsed.updaterTokenFile) {
      shown("No --updater-token-file was given.");
      return;
    }

    try {
      console.log(`The updater token file ${tokenFile}: ${writeSecret(tokenFile, token, true)}`);
    } catch (error) {
      // The key cannot be read again later, so it must not be lost with the write error.
      shown(`The updater token file ${tokenFile} could not be written: ${(error as Error).message}.`);
    }
  }

  /** Edits `config.toml` in the hub directory, when the operator named one. */
  private updateHubConfig(apps: AppsResult, sudo: SudoResult | undefined): void {
    const { writeHubConfig: hubDir, settings, force } = this.parsed;
    if (!hubDir) return;
    const config = writeHubConfig(hubDir, { apps, settings, ...(sudo ? { sudo } : {}) }, force);
    console.log(
      `config.toml: ${config.changed.length} key(s) set${config.backup ? `, backup at ${config.backup}` : ""}`,
    );
    if (config.kept.length) console.log(`kept the values of: ${config.kept.join(", ")} (use --force to replace them)`);
  }
}
