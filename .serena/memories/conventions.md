# Conventions

- Commits: conventional (`feat:`, `fix:`, `docs:`, `ci:`, with a scope such as `feat(web):`). git-cliff reads them for versions and notes.
- Server code is grouped by feature folder in `server/src/`. The rules are in `server/CLAUDE.md`.
  - A file with one class has the PascalCase name of the class. Other files have lowercase names.
  - A feature imports another feature only through its `index.ts`.
  - Tests mirror the source path in `server/test/` and add `.test.ts`.
- Code for one OS lives in `server/src/platform/linux/` or `platform/windows/`. The feature holds an interface for it, and `PlatformDriver` (`platform/driver.ts`) holds a field for it. The entry point picks the driver.
- Hub forwards, node acts. A route that changes a host needs: role row, audit line (`action=... old= new= want=`), hub validation, node implementation on Linux and Windows.
- Node explanation texts for the UI come from the node (for example the settings help route) and render as text. The web page ignores keys or values it does not know.
- Web: state logic lives in tested `.svelte.ts` models that take the `QueryClient` as an argument, import no `.svelte`, and are used by thin components. Feature folders under `web/src/lib/features/<name>/` with `api.ts`, `queries.ts`, `mutations.ts`, `model.svelte.ts`, `index.ts`.
- Web UI uses shadcn-svelte components from `#lib/components/ui/`. Hand-written components copy the shadcn style (`cn`, `data-slot`, `WithElementRef`).
- Docs and user-facing text follow simple English: short sentences, no contractions, no em-dashes or semicolons.
