import { defineConfig } from "vitest/config";

// Against a real PostgreSQL 18, and NATS for the consumers, that Testcontainers starts, so a Docker daemon must run. One
// file at a time: each starts its own containers, and two at once only compete for the machine.
export default defineConfig({
  test: {
    include: ["tests/integration/**/*.test.ts"],
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 180_000,
  },
});
