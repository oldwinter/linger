import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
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
  it("rejects protected package outputs before requesting the archive, even with --force", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "cli-pkg-protected-"));
    tempDirs.push(cwd);
    const fetchMock = vi.fn<typeof fetch>(async () => new Response("fixture"));
    for (const name of [
      ".mcp.json",
      ".ENV",
      ".GiT/hooks/pre-push",
      ".mcp.json.",
      "sub\\.git\\hooks\\pre-push",
      ".git/../out.zip",
    ]) {
      const result = await runWithMock(
        ["agent", "package", "export", "-o", name, "--force"],
        fetchMock,
        cwd,
      );
      expect(result.code).not.toBe(0);
      expect(result.stderr).toMatch(/protected/i);
    }
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await readdir(cwd)).toEqual([]);
  });

  it.skipIf(process.platform === "win32")(
    "refuses package writes through a protected parent or file symlink",
    async () => {
      const cwd = await mkdtemp(path.join(tmpdir(), "cli-pkg-links-"));
      tempDirs.push(cwd);
      const hooks = path.join(cwd, ".git", "hooks");
      const hook = path.join(hooks, "pre-push");
      await mkdir(hooks, { recursive: true });
      await writeFile(hook, "original");
      await symlink(hooks, path.join(cwd, "assets"));
      await symlink(hook, path.join(cwd, "link_to_hook"));
      const fetchMock = vi.fn<typeof fetch>(
        async () => new Response("fixture"),
      );
      for (const name of [
        "assets/pre-commit",
        "assets/new/file",
        "link_to_hook",
      ]) {
        const result = await runWithMock(
          ["agent", "package", "export", "-o", name, "--force"],
          fetchMock,
          cwd,
        );
        expect(result.code).not.toBe(0);
        expect(result.stderr).toMatch(/protected|symbolic link/i);
      }
      expect(fetchMock).not.toHaveBeenCalled();
      expect(await readdir(hooks)).toEqual(["pre-push"]);
      expect(await readFile(hook, "utf8")).toBe("original");
    },
  );

  it.skipIf(process.platform === "win32")(
    "refuses a file link introduced during a forced export",
    async () => {
      const cwd = await mkdtemp(path.join(tmpdir(), "cli-pkg-change-"));
      tempDirs.push(cwd);
      const original = path.join(cwd, "original");
      await writeFile(original, "unchanged");
      const result = await runWithMock(
        ["agent", "package", "export", "-o", "out.zip", "--force"],
        async () => {
          await symlink(original, path.join(cwd, "out.zip"));
          return new Response("archive");
        },
        cwd,
      );
      expect(result.code).not.toBe(0);
      expect(await readFile(original, "utf8")).toBe("unchanged");
    },
  );

  it("allows --force to replace an ordinary archive", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "cli-pkg-replace-"));
    tempDirs.push(cwd);
    const filename = path.join(cwd, "out.zip");
    await writeFile(filename, "previous content");
    const result = await runWithMock(
      ["agent", "package", "export", "-o", "out.zip", "--force"],
      async () => new Response("new"),
      cwd,
    );
    expect(result.code).toBe(0);
    expect(await readFile(filename, "utf8")).toBe("new");
  });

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

  it("exports an encrypted full-machine bundle with workspace modules and redaction via --passphrase-file", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "cli-pkg-bundle-"));
    tempDirs.push(cwd);
    const secretPassphrase = "my-strong-migration-passphrase";
    await writeFile(
      path.join(cwd, "backup.pass"),
      `${secretPassphrase}\nextra-ignored-line\n`,
    );
    const encBytes = Uint8Array.from([
      0x4c, 0x47, 0x52, 0x45, 0x4e, 0x43, 0x30, 0x31, 0x01, 0x02,
    ]);

    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      const req = new Request(url, init);
      const sent = (await req.json()) as Record<string, unknown>;
      expect(sent.bundle).toBe(true);
      expect(sent.redact_secrets).toBe(true);
      expect(sent.include_personal_profile).toBe(true);
      expect(sent.include_my_rules).toBe(true);
      expect(sent.include_account_settings).toBe(true);
      expect(sent.include_look_around).toBe(false);
      expect(sent.passphrase).toBe(secretPassphrase);
      return new Response(encBytes, {
        status: 200,
        headers: {
          "content-type": "application/octet-stream",
          "content-disposition":
            'attachment; filename="linger-migration.linger-backup.enc"',
          "x-linger-package-sha256": "deadbeef",
          "x-linger-package-encrypted": "true",
          "x-linger-package-redactions-count": "2",
        },
      });
    });

    // Rejects --include-profile without --bundle.
    const invalid = await runWithMock(
      [
        "agent",
        "package",
        "export",
        "--output",
        "bad.zip",
        "--include-profile",
      ],
      fetchMock,
      cwd,
    );
    expect(invalid.code).not.toBe(0);
    expect(invalid.stderr).toContain("--bundle");

    const res = await runWithMock(
      [
        "agent",
        "package",
        "export",
        "--output",
        "migration.linger-backup.enc",
        "--bundle",
        "--redact-secrets",
        "--passphrase-file",
        "backup.pass",
        "--include-profile",
        "--include-rules",
        "--include-settings",
        "--no-look-around",
      ],
      fetchMock,
      cwd,
    );
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("encrypted (Argon2id + AES-256-GCM)");
    expect(res.stdout).toContain("Auto-redacted secrets: 2 location(s)");
    // Passphrase must never leak to stdout or stderr.
    expect(res.stdout).not.toContain(secretPassphrase);
    expect(res.stderr).not.toContain(secretPassphrase);
  });

  it("imports a v2.0 bundle with --computer-id, --workspace-grant-id, --conflict, selective workspace flags, and --passphrase-file", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "cli-pkg-imp-v2-"));
    tempDirs.push(cwd);
    const encBytes = Uint8Array.from([
      0x4c, 0x47, 0x52, 0x45, 0x4e, 0x43, 0x30, 0x31, 0xaa, 0xbb,
    ]);
    await writeFile(path.join(cwd, "bundle.linger-backup.enc"), encBytes);
    await writeFile(path.join(cwd, "pass.txt"), "correct-passphrase-123\n");

    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      const req = new Request(url, init);
      const sent = (await req.json()) as Record<string, unknown>;
      expect(sent.computer_id).toBe("comp_mac_studio");
      expect(sent.workspace_grant_id).toBe("grant_ws_1");
      expect(sent.conflict_policy).toBe("overwrite");
      expect(sent.workspace_merge_policy).toBe("replace");
      expect(sent.passphrase).toBe("correct-passphrase-123");
      expect(sent.import_personal_profile).toBe(true);
      expect(sent.import_my_rules).toBe(false);
      expect(sent.import_account_settings).toBe(true);
      expect(sent.import_skills).toBe(false);
      expect(sent.import_schedules).toBe(false);
      expect(sent.import_look_around).toBe(false);

      return Response.json(
        {
          dry_run: false,
          blocked: false,
          encrypted: true,
          package_kind: "linger-agent-bundle",
          schema_version: "2.0",
          manifest: {
            schema_version: "2.0",
            package_kind: "linger-agent-bundle",
            name: "Another Me",
            description: "Personal twin",
            has_memory: true,
            memory_files: [],
            skills: [],
            schedules_count: 0,
            mcp_servers_count: 1,
          },
          plan: {
            comes: [],
            stripped: [],
            warnings: [],
            required_connectors: ["github"],
          },
          findings: [],
          agents: [
            {
              slug: "another-me",
              agent_type: "anotherme",
              conflict_detected: true,
              effective_conflict_policy: "merge_into_another_me",
              runtime_resolution: {
                status: "resolved",
                match_kind: "cross_harness_fallback",
                runtime_type: "codex",
                model: "gpt-5.4",
              },
              manifest: {
                schema_version: "2.0",
                package_kind: "linger-agent",
                name: "Another Me",
                description: "Personal twin",
                has_memory: true,
                memory_files: [],
                skills: [],
                schedules_count: 0,
                mcp_servers_count: 1,
              },
              plan: {
                comes: [],
                stripped: [],
                warnings: [],
                required_connectors: ["github"],
              },
              imported_agent: {
                actor_id: "actor_am_1",
                name: "Another Me",
                description: "Personal twin",
                agent_type: "anotherme",
                action: "merged",
                direct_room_id: "room_am_1",
                memory_imported: true,
                skills_imported: 0,
                schedules_imported: 0,
                mcp_servers_imported: 1,
              },
            },
          ],
          workspace_import: {
            personal_profile_action: "replaced",
            voice_settings_action: "replaced",
            shared_mcps_imported: 0,
          },
          post_import_checklist: [
            {
              category: "mcp_stdio_review",
              severity: "action_required",
              agent_slug: "another-me",
              agent_name: "Another Me",
              title: 'Review & enable stdio MCP "local-git"',
              detail: "Supply GITHUB_TOKEN before enabling.",
            },
          ],
        },
        { status: 201 },
      );
    });

    const invalidConflict = await runWithMock(
      [
        "agent",
        "package",
        "import",
        "--file",
        "bundle.linger-backup.enc",
        "--conflict",
        "bogus",
      ],
      fetchMock,
      cwd,
    );
    expect(invalidConflict.code).not.toBe(0);
    expect(invalidConflict.stderr).toContain("--conflict");

    const res = await runWithMock(
      [
        "agent",
        "package",
        "import",
        "--file",
        "bundle.linger-backup.enc",
        "--computer-id",
        "comp_mac_studio",
        "--workspace-grant-id",
        "grant_ws_1",
        "--conflict",
        "overwrite",
        "--workspace-merge",
        "replace",
        "--passphrase-file",
        "pass.txt",
        "--include-profile",
        "--include-settings",
        "--no-skills",
        "--no-schedules",
        "--no-look-around",
      ],
      fetchMock,
      cwd,
    );
    expect(res.code).toBe(0);
    expect(res.stdout).toContain(
      "Imported migration bundle: 1 Agent(s) (schema 2.0, encrypted)",
    );
    expect(res.stdout).toContain("action=merged room=room_am_1");
    expect(res.stdout).toContain(
      "Workspace restore: personal_profile=replaced, voice_settings=replaced",
    );
    expect(res.stdout).toContain("Post-import checklist:");
    expect(res.stdout).toContain('Review & enable stdio MCP "local-git"');
    expect(res.stdout).not.toContain("correct-passphrase-123");
  });

  it.skipIf(process.platform === "win32")(
    "refuses symlinks and oversized inputs for package --file and --passphrase-file (#1765)",
    async () => {
      const cwd = await mkdtemp(path.join(tmpdir(), "cli-pkg-sym-cwd-"));
      const outside = await mkdtemp(path.join(tmpdir(), "cli-pkg-sym-out-"));
      tempDirs.push(cwd, outside);

      const secretArchive = path.join(outside, "secret.zip");
      const secretPass = path.join(outside, "secret.pass");
      await writeFile(secretArchive, "TOP_SECRET_ARCHIVE");
      await writeFile(secretPass, "TOP_SECRET_PASSPHRASE\n");
      await writeFile(path.join(cwd, "valid.zip"), "valid-bytes");
      await writeFile(path.join(cwd, "huge.pass"), "a".repeat(5000));
      await symlink(secretArchive, path.join(cwd, "link.zip"));
      await symlink(secretPass, path.join(cwd, "link.pass"));
      await symlink(outside, path.join(cwd, "escape-dir"));

      const fetchMock = vi.fn<typeof fetch>();

      // Import --file leaf symlink & directory symlink
      for (const badFile of ["link.zip", "escape-dir/secret.zip"]) {
        const res = await runWithMock(
          ["agent", "package", "import", "--file", badFile],
          fetchMock,
          cwd,
        );
        expect(res.code, badFile).toBe(2);
      }

      // Import --passphrase-file leaf symlink, dir symlink, and oversized file
      for (const badPass of [
        "link.pass",
        "escape-dir/secret.pass",
        "huge.pass",
      ]) {
        const res = await runWithMock(
          [
            "agent",
            "package",
            "import",
            "--file",
            "valid.zip",
            "--passphrase-file",
            badPass,
          ],
          fetchMock,
          cwd,
        );
        expect(res.code, badPass).toBe(2);
      }

      // Export --passphrase-file leaf symlink and oversized file
      for (const badPass of ["link.pass", "huge.pass"]) {
        const res = await runWithMock(
          [
            "agent",
            "package",
            "export",
            "--output",
            "out.enc",
            "--passphrase-file",
            badPass,
          ],
          fetchMock,
          cwd,
        );
        expect(res.code, badPass).toBe(2);
      }

      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it("enforces bounded memory reads when downloading exported agent packages (#1765)", async () => {
    const oversizedStream = new ReadableStream<Uint8Array>({
      start(controller) {
        const chunk = new Uint8Array(1024 * 1024);
        for (let i = 0; i < 49; i += 1) {
          controller.enqueue(chunk);
        }
        controller.close();
      },
    });
    const fetchMock = vi.fn<typeof fetch>(
      async () =>
        new Response(oversizedStream, {
          status: 200,
          headers: { "content-type": "application/zip" },
        }),
    );
    const res = await runWithMock(
      ["agent", "package", "export", "--output", "huge.zip"],
      fetchMock,
    );
    expect(res.code).not.toBe(0);
    expect(res.stderr).toMatch(/larger than/i);
  });
});
