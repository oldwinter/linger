import type { E2EConfig } from "e2e";
import { web } from "@e2e-dev/web";

const externalAppUrl = process.env.APP_URL?.trim();

// Full-stack browser E2E suite backed by real PostgreSQL, TeamHub, Document
// Runtime, and production Web assets. Set APP_URL to target an already-running
// stack (such as `pnpm dev` or `verify-linger.mjs up`) instead of spawning a
// disposable stack.
export default {
  projectId: "linger-web-real",
  tests: ["tests/real/**/*.e2e.ts"],
  workers: 1,
  timeout: 120_000,
  assertionTimeout: 10_000,
  trace: "retain-on-failure",
  reporters: process.env.CI ? ["list", "junit"] : ["list"],
  credentials: {
    alice: {
      username: process.env.E2E_USER_ALICE_USERNAME ?? "alice@example.com",
      password: process.env.E2E_USER_ALICE_PASSWORD ?? "teamhub-dev-alice",
    },
  },
  targets: [
    {
      name: "web-real",
      engine: web({
        locale: "en-US",
      }),
      app: externalAppUrl
        ? {
            url: externalAppUrl,
            identity: "linger-web-real",
            environment: "test",
            permissions: {
              "clipboard-read": "grant",
              "clipboard-write": "grant",
            },
          }
        : {
            url: "http://127.0.0.1:0",
            readyUrl: "http://127.0.0.1:{port}/healthz",
            identity: "linger-web-real",
            environment: "test",
            permissions: {
              "clipboard-read": "grant",
              "clipboard-write": "grant",
            },
            command: {
              executable: "node",
              args: ["e2e/start-real-stack.mjs", "--port", "{port}"],
              inheritEnv: [
                "DOCKER_*",
                "E2E_REAL_*",
                "GO*",
                "PLAYWRIGHT_*",
                "pnpm_config_enable_global_virtual_store",
                "ROOM_DOCUMENT_*",
                "TEAMHUB_*",
              ],
              startupTimeout: 240_000,
              shutdownTimeout: 30_000,
              log: ".e2e/logs/real-stack.log",
            },
          },
    },
  ],
} satisfies E2EConfig;
