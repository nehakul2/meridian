import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    testTimeout: 60_000,
    hookTimeout: 60_000,
    pool: "forks",
    // A shared Redis (CI service container) is flushed per file: run files one at a time.
    fileParallelism: !process.env.TEST_REDIS_URL,
  },
});
