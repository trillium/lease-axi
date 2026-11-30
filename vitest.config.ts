import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    setupFiles: ["./test/setup.ts"],
    // Built-CLI tests spawn node processes; allow for loaded CI/dev hosts.
    testTimeout: 30_000,
  },
});
