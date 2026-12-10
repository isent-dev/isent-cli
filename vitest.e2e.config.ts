import { defineConfig } from "vitest/config";

// End-to-end: the CLI runs as a process (bun src/cli.ts) against Prism and a local receiver.
export default defineConfig({
  test: {
    include: ["test/e2e/*.test.ts"],
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
