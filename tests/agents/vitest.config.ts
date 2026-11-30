// The agent sources live in services/agents; pg and ioredis resolve to this package's copy.
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const nm = join(dirname(fileURLToPath(import.meta.url)), "node_modules");
export default defineConfig({
  resolve: { alias: { pg: join(nm, "pg"), ioredis: join(nm, "ioredis") } },
  test: {
    include: ["*.test.ts"],
    testTimeout: 60_000,
    hookTimeout: 120_000,
    pool: "forks",
    // Files share one Redis in CI and each test flushes it, so files run one at a time (about 10 s in all).
    fileParallelism: false,
  },
});
