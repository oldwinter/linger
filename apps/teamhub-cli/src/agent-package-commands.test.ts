import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "./cli.js";
import { writeCliConfig } from "./test-support/cli-config.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

async function runWithMock(
  args: readonly string[],
  fetchMock: typeof fetch,
  cwdOverride?: string,
) {
  const cwd =
    cwdOverride ?? (await mkdtemp(path.join(tmpdir(), "cli-pkg-cwd-")));
  const configDir = await mkdtemp(path.join(tmpdir(), "cli-pkg-cfg-"));
  if (!cwdOverride) tempDirs.push(cwd);
  tempDirs.push(configDir);
  const env = writeCliConfig(configDir, {
    url: "https://teamhub.test",
    token: `th_agent_${"B".repeat(43)}`,
    scope: { kind: "room", id: "room_one" },
  });
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await runCli(args, {
    cwd,
    env,
    fetch: fetchMock,
    stdout: (chunk) => {
      stdout.push(chunk);
    },
    stderr: (chunk) => {
      stderr.push(chunk);
    },
  });
  return {
    code,
    cwd,
    stdout: stdout.join(""),
    stderr: stderr.join(""),
  };
}

describe("teamhub agent package export & import commands", () => {
  it("exports a verified .linger-agent.zip file and prevents accidental overwrite", async () => {
    const zipBytes = Uint8Array.from([0x50, 0x4b, 0x05, 0x06, 0, 0, 0, 0]);
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      const req = new Request(url, init);
      expect(req.url).toBe(
        "https://teamhub.test/api/agent/v1/agents/package/export",
      );
      expect(req.method).toBe("POST");
      const sent = (await req.json()) as Record<string, unknown>;
      expect(sent.include_memory).toBe(false);
      expect(sent.actor_id).toBe("actor_target");
      return new Response(zipBytes, {
        status: 200,
        headers: {
          "content-type": "application/zip",
          "content-disposition":
            'attachment; filename="release-bot.linger-agent.zip"',
          "x-linger-package-sha256": "abc123",
        },
      });
    });

    const first = await runWithMock(
      [
        "agent",
        "package",
        "export",
        "--output",
        "out.linger-agent.zip",
        "--agent-id",
        "actor_target",
        "--no-memory",
        "--json",
      ],
      fetchMock,
    );
    expect(first.code).toBe(0);
    const parsed = JSON.parse(first.stdout) as Record<string, unknown>;
    expect(parsed.filename).toBe("release-bot.linger-agent.zip");
    expect(parsed.size_bytes).toBe(zipBytes.byteLength);
    expect(parsed.sha256).toBe("abc123");
    const saved = await readFile(path.join(first.cwd, "out.linger-agent.zip"));
    expect(new Uint8Array(saved)).toEqual(zipBytes);

    // Without --force, existing file must not be overwritten.
    const dup = await runWithMock(
      [
        "agent",
        "package",
        "export",
        "--output",
        "out.linger-agent.zip",
        "--agent-id",
        "actor_target",
        "--no-memory",
      ],
      fetchMock,
      first.cwd,
    );
    expect(dup.code).not.toBe(0);
    expect(dup.stderr).toContain("--force");
  });

  it("refuses export with non-zero exit and sanitized findings when server returns 422 blocked", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () =>
      Response.json(
        {
          blocked: true,
          code: "SECRET_SCAN_BLOCKED",
          message:
            "Export blocked: potential secrets were detected in this Agent.",
          findings: [
            {
              file: "SOUL.md",
              line: 4,
              column: 12,
              rule: "openai_api_key",
              severity: "critical",
              masked_location: "SOUL.md:4:12 [redacted 38 chars]",
            },
          ],
          stripped: [],
        },
        { status: 422 },
      ),
    );

    const blocked = await runWithMock(
      [
        "agent",
        "package",
        "export",
        "--output",
        "blocked.linger-agent.zip",
        "--json",
      ],
      fetchMock,
    );
    expect(blocked.code).not.toBe(0);
    const errPayload = JSON.parse(blocked.stderr) as {
      error?: { details?: { blocked?: boolean; findings?: unknown[] } };
    };
    expect(errPayload.error?.details?.blocked).toBe(true);
    expect(errPayload.error?.details?.findings).toHaveLength(1);
  });

  it("previews dry-run import plan and imports a General Agent with runtime overrides", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "cli-pkg-imp-"));
    tempDirs.push(cwd);
    const zipBytes = Uint8Array.from([0x50, 0x4b, 0x05, 0x06, 0, 0, 0, 0]);
    await writeFile(path.join(cwd, "bot.linger-agent.zip"), zipBytes);

    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      const req = new Request(url, init);
      const sent = (await req.json()) as Record<string, unknown>;
      expect(sent.archive_base64).toBe(
        Buffer.from(zipBytes).toString("base64"),
      );
      if (sent.dry_run === true) {
        return Response.json({
          dry_run: true,
          blocked: false,
          manifest: {
            schema_version: "1.0",
            package_kind: "linger-agent",
            name: "Triage Bot",
            description: "Triages issues.",
            has_memory: true,
            memory_files: [],
            skills: ["triage"],
            schedules_count: 1,
            mcp_servers_count: 1,
          },
          plan: {
            comes: [
              { kind: "agent", name: "Triage Bot", detail: "Triages issues." },
            ],
            stripped: [
              {
                kind: "mcp_stdio",
                name: "shell-mcp",
                reason: "Local stdio MCP stripped.",
              },
            ],
            warnings: ["1 schedule(s) will be imported disabled by default."],
            required_connectors: ["linear"],
          },
          findings: [],
        });
      }
      expect(sent.name).toBe("Custom Triage Bot");
      expect(sent.runtime_type).toBe("claude");
      expect(sent.model).toBe("claude-sonnet-4-5");
      return Response.json(
        {
          dry_run: false,
          blocked: false,
          manifest: {
            schema_version: "1.0",
            package_kind: "linger-agent",
            name: "Triage Bot",
            description: "Triages issues.",
            has_memory: true,
            memory_files: [],
            skills: ["triage"],
            schedules_count: 1,
            mcp_servers_count: 1,
          },
          plan: {
            comes: [],
            stripped: [],
            warnings: [],
            required_connectors: ["linear"],
          },
          findings: [],
          imported_agent: {
            actor_id: "actor_imported_1",
            name: "Custom Triage Bot",
            description: "Triages issues.",
            memory_imported: true,
            skills_imported: 1,
            schedules_imported: 1,
            mcp_servers_imported: 1,
          },
        },
        { status: 201 },
      );
    });

    const preview = await runWithMock(
      [
        "agent",
        "package",
        "import",
        "--file",
        "bot.linger-agent.zip",
        "--dry-run",
      ],
      fetchMock,
      cwd,
    );
    expect(preview.code).toBe(0);
    expect(preview.stdout).toContain("Dry-run preview: Triage Bot");
    expect(preview.stdout).toContain("Stripped for safety:");
    expect(preview.stdout).toContain("Required connectors: linear");

    const imported = await runWithMock(
      [
        "agent",
        "package",
        "import",
        "--file",
        "bot.linger-agent.zip",
        "--name",
        "Custom Triage Bot",
        "--runtime-type",
        "claude",
        "--model",
        "claude-sonnet-4-5",
      ],
      fetchMock,
      cwd,
    );
    expect(imported.code).toBe(0);
    expect(imported.stdout).toContain(
      "Imported General Agent: Custom Triage Bot (actor_imported_1)",
    );
    expect(imported.stdout).toContain("schedules=1 (disabled)");
  });
});
