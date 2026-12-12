import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    pool: "forks",
    retry: 2,
    slowTestThreshold: 300,
  },
});
