import { askSettings, terminalIo } from "./prompt";
import { parseSettings } from "./settings";
import type { Parsed } from "./settings";
import { runSetup } from "./setup";
import { SetupReport } from "./SetupReport";

/** With `--interactive`, the operator answers the questions first. The terminal is closed again, also after an error. */
async function askWhenInteractive(parsed: Parsed): Promise<Parsed> {
  if (!parsed.interactive) return parsed;
  const { io, close } = terminalIo();

  try {
    return await askSettings(parsed, io);
  } finally {
    close();
  }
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
    const parsed = await askWhenInteractive(parseSettings(args, env));
    const outcome = await runSetup({
      url: parsed.url,
      token: parsed.token,
      apply: parsed.apply,
      removeOldHub: parsed.settings.removeOldHub,
      settings: parsed.settings,
      publicUrl: parsed.publicUrl,
      blueprintFolder: parsed.blueprintFolder,
      ...(fetchImpl ? { fetch: fetchImpl } : {}),
    });
    new SetupReport(parsed).print(outcome);
    return 0;
  } catch (caught) {
    console.error(`error: ${(caught as Error).message}`);
    return 1;
  }
}
