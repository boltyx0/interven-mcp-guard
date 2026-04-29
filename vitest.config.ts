import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // Integration tests spawn child processes and the proxy under test —
    // bumped from the 5s default to give a slow CI runner room.
    testTimeout: 20_000,
    hookTimeout: 20_000,
    // Single-threaded — the integration tests share the mock /v1/scan
    // server's `nextDecision` global. Parallel runs would race.
    pool: "forks",
    fileParallelism: false,
  },
});
