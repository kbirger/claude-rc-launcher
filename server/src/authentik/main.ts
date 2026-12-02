import { join } from "node:path";
import { snippet, writeHubConfig, writeSecret } from "./hubconfig";
import { askSettings, realIo } from "./prompt";
import { parseSettings } from "./settings";
import { runSetup } from "./setup";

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
      console.log(`\nSettings for the hub (config.toml):\n\n${snippet(outcome.apps, parsed.settings)}`);
      if (parsed.apply) {
        const secretPath = parsed.writeHubConfig
          ? join(parsed.writeHubConfig, "oidc-client.secret")
          : parsed.secretFile;
        if (outcome.apps.webClientSecret)
          console.log(
            `The client secret file ${secretPath}: ${writeSecret(secretPath, outcome.apps.webClientSecret, parsed.force)}`,
          );
        else console.log("The script did not get the client secret. Copy it from the provider in authentik.");

        if (parsed.writeHubConfig) {
          const config = writeHubConfig(parsed.writeHubConfig, outcome.apps, parsed.settings, parsed.force);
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
