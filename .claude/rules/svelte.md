---
paths:
  - "web/**/*.svelte"
  - "web/**/*.svelte.ts"
  - "web/**/*.svelte.js"
---

# Svelte files

- Follow the best practices in the `svelte:svelte-core-bestpractices` skill for all Svelte components.
- Prefer bits-ui components, themed with shadcn and Tailwind, over custom UI patterns.
- For shadcn-svelte usage, read the page of the component at `https://shadcn-svelte.com/docs/components/<name>.md`. The index of all pages is `https://shadcn-svelte.com/llms.txt`. The shadcn MCP serves only the React registry and cannot read the shadcn-svelte one.
- Keep complex logic out of components. Move it into view models and models.
