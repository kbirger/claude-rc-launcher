---
paths:
  - "web/**/*.svelte"
  - "web/**/*.svelte.ts"
  - "web/**/*.svelte.js"
---

# Svelte files

- Follow the best practices in the `svelte:svelte-core-bestpractices` skill for all Svelte components.
- Prefer bits-ui components, themed with shadcn and Tailwind, over custom UI patterns.
- For shadcn-svelte usage, use the `shadcn-svelte` MCP: `shadcn-svelte-search` finds the component that fits, `shadcn-svelte-get` (with `type: "component"`) gives Svelte usage and examples, and `bits-ui-get` gives the props, events and data attributes. If the MCP is not available, read `https://shadcn-svelte.com/docs/components/<name>.md`, with the index at `https://shadcn-svelte.com/llms.txt`.
- Keep complex logic out of components. Move it into view models and models.
