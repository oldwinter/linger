import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    setupFiles: ["src/test/wait-for-interval.ts"],
    pool: "forks",
    slowTestThreshold: 300,
    testTimeout: 15_000,
  },
});
