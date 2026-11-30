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
When the code is complete, ask the user whether they want a playground link. Call this tool only if the user says yes. Never call it for code that you wrote to files of the project.

## Other MCPs 

### shadcn MCP
The shadcn MCP serves only the React registry. It cannot read the shadcn-svelte registry: the item formats differ. Use it to find a component, not for Svelte code.

### shadcn-svelte docs
For Svelte code and examples, read the page of the component at `https://shadcn-svelte.com/docs/components/<name>.md`. The index of all pages is `https://shadcn-svelte.com/llms.txt`. Add a component with `bun run shadcn-svelte add <name>` in `web/`.