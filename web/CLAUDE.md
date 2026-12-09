The Svelte MCP server gives you the Svelte 5 and SvelteKit documentation. Use its tools as follows.

## Available Svelte MCP Tools:

### 1. list-sections

Use this FIRST to discover all available documentation sections. Returns a structured list with titles, use_cases, and paths.
When asked about Svelte or SvelteKit topics, ALWAYS use this tool at the start of the chat to find relevant sections.

### 2. get-documentation

Retrieves full documentation content for specific sections. Accepts single or multiple sections.
After list-sections, read the sections that it returns, especially their use_cases field. Then fetch every section that applies to the task with get-documentation.

### 3. svelte-autofixer

Analyzes Svelte code and returns issues and suggestions.
You MUST use this tool whenever writing Svelte code before sending it to the user. Keep calling it until no issues or suggestions are returned.

### 4. playground-link

Generates a Svelte Playground link with the provided code.
When the code is complete, ask the user whether they want a playground link. If the user says yes, call this tool. Never call it for code that you wrote to files of the project.

## Other MCPs 

### shadcn-svelte MCP
Use it whenever you write or change components. `shadcn-svelte-search` finds the component that fits. `shadcn-svelte-get` (with `type: "component"`) gives Svelte usage, examples and the install command. `bits-ui-get` gives the props, events and data attributes of the Bits UI primitive. `shadcn-svelte-icons` finds Lucide icons. Add a component with `bun run shadcn-svelte add <name>` in `web/`.

### Icons
Icons come from `unplugin-icons`. Import one as `import Home from "~icons/tabler/home"`, or `~icons/lucide/<name>` in the shadcn components. The sets are the `@iconify-json/tabler` and `@iconify-json/lucide` packages. Set the size with `width` and `height`. The svg has no `size` or `stroke` prop and no icon class. A shadcn component that you add with `bun run shadcn-svelte add` imports `@lucide/svelte`: change that import to `~icons/lucide/<name>`.

The server is the community package `shadcn-svelte-mcp`, pinned in `.mcp.json`. Read the code of a new version before you change the pin.

If the MCP is not available, read `https://shadcn-svelte.com/docs/components/<name>.md`. The index of all pages is `https://shadcn-svelte.com/llms.txt`.

## Wire contracts

The wire types of the browser streams come from `#contracts/...` (the root folder `shared/contracts/`), with `import type` only. Do not declare a copy in the web.
