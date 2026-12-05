import { defineConfig } from "vitest/config";
import { sveltekit } from "@sveltejs/kit/vite";
import Icons from "unplugin-icons/vite";
import { kitConfig } from "./kit.config.ts";

// Tests compile .svelte.ts models with the same Svelte plugin as the build. The custom environment makes that a client
// compile, and the "browser" condition loads Svelte's client build, so effects run.
export default defineConfig({
  plugins: [Icons({ compiler: "svelte" }), sveltekit(kitConfig)],
  resolve: { conditions: ["browser"] },
  test: {
    include: ["src/**/*.test.ts", "test/**/*.test.ts"],
    environment: "./test/client-env.ts",
    // Used by `bun run test:coverage` only. The v8 provider does not work on Bun.
    coverage: { provider: "istanbul", reporter: ["lcovonly", "text-summary"], include: ["src/**/*.{ts,svelte}"] },
  },
});
