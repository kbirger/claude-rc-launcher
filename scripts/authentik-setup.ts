/**
 * Sets up authentik for the hub (see docs/authentication.md, "Authentik setup script"). It shows the plan and changes nothing, unless you pass --apply.
 * It can run again: it changes only what differs. The release binary runs the same code as `claude-rc-launcher authentik-setup`.
 *
 *   AUTHENTIK_URL=https://auth.example.com AUTHENTIK_TOKEN=... bun scripts/authentik-setup.ts --admin-user kir [--apply] [--remove-old-hub]
 */
import { authentikSetupMain } from "../server/src/authentik";

// eslint-disable-next-line n/no-process-exit -- the entry point ends the process with an exit code
process.exit(await authentikSetupMain(process.argv.slice(2), process.env));
