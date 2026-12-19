import type { E2EConfig } from "e2e";
import { web } from "@e2e-dev/web";

// Fast, hermetic browser E2E suite for the LingerX web app. The runner picks an
// ephemeral loopback port and boots Vite itself with all backend proxy targets
// aimed at closed port 9 so tests never contact a developer's local stack
// (default ports 3000/4319/4321/8080, ~/.lingerx, ~/.simplexai, .linger-runtime/).
export default {
  projectId: "linger-web",
  tests: ["tests/**/*.e2e.ts", "!tests/real/**"],
  actionTimeout: 10_000,
  trace: "retain-on-failure",
  reporters: process.env.CI ? ["list", "junit"] : ["list"],
  targets: [
    {
      name: "web",
      engine: web({
        locale: "en-US",
      }),
      app: {
        url: "http://127.0.0.1:0",
        readyUrl: "http://127.0.0.1:{port}/healthz",
        identity: "linger-web",
        environment: "test",
        permissions: {
          "clipboard-read": "grant",
          "clipboard-write": "grant",
        },
        command: {
          executable: "pnpm",
          // Match the install layout selected by .github/actions/setup.
          inheritEnv: ["pnpm_config_enable_global_virtual_store"],
          args: [
            "--dir",
            "apps/web",
            "exec",
            "vite",
            "--port",
            "{port}",
            "--strictPort",
          ],
          env: {
            TEAMHUB_BASE_URL: "http://127.0.0.1:9",
            TEAMHUB_DOCUMENT_RUNTIME_URL: "http://127.0.0.1:9",
            TEAMHUB_NODE_SERVICES_URL: "http://127.0.0.1:9",
            PORT: "{port}",
          },
          startupTimeout: 120_000,
          log: ".e2e/logs/web-dev.log",
        },
      },
    },
  ],
} satisfies E2EConfig;
