import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "./cli.js";
import { writeCliConfig } from "./test-support/cli-config.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

describe("teamhub mcp list", () => {
  it("lists external MCP server metadata without plaintext secrets", async () => {
    const configDir = await mkdtemp(path.join(tmpdir(), "cli-mcp-"));
    roots.push(configDir);
    const env = writeCliConfig(configDir, {
      url: "https://teamhub.test",
      token: `th_agent_${"B".repeat(43)}`,
      scope: { kind: "room", id: "room_one" },
    });
    const fetchMock = vi.fn(async () =>
      Response.json({
        inherit_shared_mcps: true,
        servers: [
          {
            mcp_server_id: "mcp_1",
            agent_actor_id: "agent_1",
            scope: "agent",
            name: "github-ext",
            transport: "streamable_http",
            url: "https://mcp.github.example/v1",
            args: [],
            allowed_tools: [],
            enabled: true,
            auth_configured: true,
            secret_previews: [
              {
                kind: "header",
                key: "Authorization",
                masked_preview: "Bear***9999",
              },
            ],
            created_at: "2026-12-01T00:00:00Z",
            updated_at: "2026-12-01T00:00:00Z",
          },
          {
            mcp_server_id: "mcp_2",
            scope: "tenant_shared",
            name: "sqlite-local",
            transport: "stdio",
            command: "uvx",
            args: ["mcp-server-sqlite"],
            allowed_tools: [],
            enabled: true,
            auth_configured: false,
            secret_previews: [],
            created_at: "2026-12-01T00:00:00Z",
            updated_at: "2026-12-01T00:00:00Z",
          },
        ],
      }),
    );
    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = await runCli(["mcp", "list"], {
      cwd: configDir,
      env,
      fetch: fetchMock,
      stdout: (text) => {
        stdout.push(text);
      },
      stderr: (text) => {
        stderr.push(text);
      },
    });
    expect(code, stderr.join("")).toBe(0);
    const output = stdout.join("");
    expect(output).toContain("Shared MCP inheritance: enabled");
    expect(output).toContain(
      "github-ext  [agent/streamable_http/enabled/auth:configured]  https://mcp.github.example/v1",
    );
    expect(output).toContain(
      "sqlite-local  [tenant_shared/stdio/enabled/auth:none]  uvx mcp-server-sqlite",
    );
  });
});
