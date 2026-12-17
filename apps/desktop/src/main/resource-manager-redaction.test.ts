import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import { ResourceManagerBridge } from "./resource-manager.js";

describe("ResourceManagerBridge export redaction", () => {
  it("strips commandSummary and redacts local model keys, provider keys, URL creds, and non-home paths during exportSnapshot", async () => {
    const tmpHome = await mkdtemp(path.join(os.tmpdir(), "linger-rm-redact-"));
    try {
      const instDir = path.join(tmpHome, "instances", "desktop");
      const deploymentDir = path.join(
        tmpHome,
        "runtime",
        "localmodels",
        "models",
        "deployments",
        "qwen3",
      );
      const localmodelsStateDir = path.join(
        tmpHome,
        "runtime",
        "localmodels",
        "state",
      );
      await mkdir(instDir, { recursive: true });
      await mkdir(deploymentDir, { recursive: true });
      await mkdir(localmodelsStateDir, { recursive: true });
      await writeFile(
        path.join(instDir, "user.env"),
        "COMPOSIO_API_KEY=comp_live_provider_secret_987654\n",
        "utf8",
      );
      await writeFile(
        path.join(deploymentDir, "api-key"),
        "lm_local_model_secret_654321\n",
        "utf8",
      );
      await writeFile(
        path.join(localmodelsStateDir, "byok.json"),
        JSON.stringify({ api_key: "byok_secret_key_777888" }),
        "utf8",
      );

      let exportedText = "";
      const bridge = new ResourceManagerBridge({
        requestDaemon: vi.fn(async () => ({
          status: 200,
          body: {
            processes: [
              {
                pid: 2222,
                ppid: 1,
                pgid: 2222,
                start_time_ns: "1797331200123456789",
                name: "worker",
                role: "agent",
                category: "active_tasks",
                command_summary:
                  "node /Users/secretuser/work/app.js --token secret_abc -H Authorization: Bearer tok_super_secret_1234567890",
                operation_id:
                  "op-https://alice:pass_xyz@host.internal/api-comp_live_provider_secret_987654-lm_local_model_secret_654321-byok_secret_key_777888",
                workitem_id: "/opt/corp-private/secrets/vault.json",
                memory_bytes: 1024,
                subtree_memory_bytes: 1024,
                cpu_pct: 1,
                elapsed_ms: 1000,
                is_orphan: false,
                can_kill: true,
                kill_scope: "tree",
              },
            ],
          },
        })),
        getAppMetrics: () => [],
        resolveLocalServerHome: () => tmpHome,
        homeDir: "/Users/secretuser",
        saveExportFile: async (filename, content) => {
          exportedText = content;
          return {
            ok: true,
            path: `/tmp/${filename}`,
            filename,
            sizeBytes: Buffer.byteLength(content, "utf8"),
          };
        },
      });

      const result = await bridge.exportSnapshot();
      expect(result.ok).toBe(true);
      expect(exportedText).toContain("lingerx.resource-diagnostics/v1");
      // Free-form commandSummary is stripped by default from exported diagnostics.
      expect(exportedText).not.toContain('"commandSummary"');
      // Zero plaintext secrets or sensitive paths may remain.
      for (const secret of [
        "/Users/secretuser",
        "secret_abc",
        "tok_super_secret_1234567890",
        "comp_live_provider_secret_987654",
        "lm_local_model_secret_654321",
        "byok_secret_key_777888",
        "pass_xyz",
        "/opt/corp-private/secrets",
      ]) {
        expect(exportedText).not.toContain(secret);
      }
    } finally {
      await rm(tmpHome, { recursive: true, force: true });
    }
  });

  it("redacts JSON-escaped secrets, Windows paths, and non-home paths BEFORE JSON serialization", async () => {
    const trickySecret = 'sk-"quoted"\\backslash\nnewline_secret_999';
    let exportedText = "";
    const bridge = new ResourceManagerBridge({
      requestDaemon: vi.fn(async () => ({
        status: 200,
        body: {
          processes: [
            {
              pid: 3333,
              ppid: 1,
              pgid: 3333,
              start_time_ns: "1797331200123456789",
              name: "worker",
              role: "agent",
              category: "active_tasks",
              operation_id: `op-${trickySecret}`,
              workitem_id:
                "C:\\Users\\alice\\repo /data/customer/db /workspace/secret-proj \\\\fileserver\\corp\\vault.db",
              memory_bytes: 1024,
              subtree_memory_bytes: 1024,
              cpu_pct: 1,
              elapsed_ms: 1000,
              is_orphan: false,
              can_kill: false,
              kill_scope: "none",
            },
          ],
        },
      })),
      getAppMetrics: () => [],
      extraRedactionSecrets: () => [trickySecret],
      homeDir: "/Users/alice",
      saveExportFile: async (filename, content) => {
        exportedText = content;
        return {
          ok: true,
          path: `/tmp/${filename}`,
          filename,
          sizeBytes: Buffer.byteLength(content, "utf8"),
        };
      },
    });

    const result = await bridge.exportSnapshot();
    expect(result.ok).toBe(true);
    // Output must remain valid parseable JSON with zero plaintext residue.
    const parsed = JSON.parse(exportedText) as { schema?: string };
    expect(parsed.schema).toBe("lingerx.resource-diagnostics/v1");
    for (const leaked of [
      "quoted",
      "backslash",
      "newline_secret_999",
      "C:\\Users\\alice\\repo",
      "C:\\\\Users\\\\alice\\\\repo",
      "/data/customer/db",
      "/workspace/secret-proj",
      "fileserver",
    ]) {
      expect(exportedText).not.toContain(leaked);
    }
  });
});
