import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    testTimeout: 5_000,
    environment: "node",
    include: ["src/**/*.test.ts"],
    setupFiles: ["test/wait-for-interval.ts"],
    pool: "forks",
    slowTestThreshold: 300,
  },
});
