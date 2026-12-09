---
paths:
  - "server/src/**/*.ts"
---

# Server files

- Keep business logic out of route handlers. A router file only connects paths to handlers that sit in `api/handlers/`. The lint (`routes/no-inline-handler`) refuses a handler written inside a route registration.
- The lint sets a complexity limit of 7 (5 in `api/` files, 10 in tests), and the rules `consistent-return`, `class-methods-use-this`, `no-unused-vars` and `eqeqeq`. Fix the code to pass. Do not raise a limit and do not add `eslint-disable`.
- Keep a separate business logic layer with a strong object-oriented design.
- Follow SOLID principles.
- Follow the layout, file name and import rules in `server/CLAUDE.md`.
