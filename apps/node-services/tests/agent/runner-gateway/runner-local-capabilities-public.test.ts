import { describe, expect, it, vi } from "vitest";
import {
  LocalComputerCapabilityError,
  LocalSkillOperationError,
  type LocalRuntimeType,
} from "../../../src/agent/runner-gateway/local-computer-management.js";
import type {
  ConnectedRunner,
  RunnerGatewayContext,
  RunnerGatewayControllers,
} from "../../../src/agent/runner-gateway/runner-gateway-context.js";
import { RunnerLocalCapabilities } from "../../../src/agent/runner-gateway/runner-local-capabilities.js";
import { createTestRunnerGateway } from "../test-support/runner-gateway.js";
import { CURRENT_RUNNER_CAPABILITIES } from "../test-support/runner-capabilities.js";

import {
  hello,
  authenticatedPrincipal,
  RecordingPeer,
} from "./runner-gateway-fixtures.js";
import { runtimeDiagnostics } from "./runtime-diagnostics-fixture.js";

describe("RunnerGateway", () => {
  it("scans owner-scoped local Skills through the negotiated capability", async () => {
    const gateway = createTestRunnerGateway({ heartbeatIntervalMs: 1_000 });
    const peer = new RecordingPeer();
    const connection = await gateway.acceptConnection(
      authenticatedPrincipal(),
      {
        ...hello(),
        capabilities: [...CURRENT_RUNNER_CAPABILITIES],
      },
      peer,
    );
    const expiresAt = "2099-08-17T09:10:00.000Z";
    const scanning = gateway.scanLocalSkills({
      tenantId: "tenant-acme",
      ownerActorId: "actor-alice",
      computerId: "runner-local",
      commandId: "skill-scan-command",
      scanId: "skill-scan-a",
      runtimeType: "codex",
      expiresAt,
    });
    const scan = peer.sent.at(-1);
    if (scan?.type !== "execute" || scan?.kind !== "skills_scan") {
      throw new Error("Expected capability.skills.scan");
    }
    await connection.receive({
      ...scan,
      type: "executed",
      kind: "skills_scan",
      outcome: "succeeded",
      items: [
        {
          candidate_ref: "candidate-a",
          name: "sample-skill",
          description: "Sample local Skill",
          package_sha256: "a".repeat(64),
          file_count: 1,
          size_bytes: 100,
          normalizations: [],
          risk_flags: [],
          importability: "ready",
        },
        {
          candidate_ref: "candidate-unsupported",
          name: "legacy-skill",
          description: "This local Skill cannot be imported safely.",
          package_sha256: "0".repeat(64),
          file_count: 1,
          size_bytes: 1,
          normalizations: [],
          risk_flags: [],
          importability: "unsupported",
          error_code: "LOCAL_SKILL_FRONTMATTER_UNSUPPORTED",
          error_detail: "SKILL.md contains unsupported frontmatter fields",
          manifest_excerpt:
            "---\nname: legacy-skill\ndescription: Legacy\nversion: 1.0.0\n---\n",
        },
      ],
    });
    await expect(scanning).resolves.toMatchObject({
      scanId: "skill-scan-a",
      computerId: "runner-local",
      items: [
        { candidateRef: "candidate-a", name: "sample-skill" },
        {
          candidateRef: "candidate-unsupported",
          errorCode: "LOCAL_SKILL_FRONTMATTER_UNSUPPORTED",
          errorDetail: "SKILL.md contains unsupported frontmatter fields",
          manifestExcerpt: expect.stringContaining("version: 1.0.0"),
        },
      ],
    });

    connection.disconnect();
  });

  it("blocks cross-tenant / cross-computer skill scan outcome spoofing", async () => {
    const gateway = createTestRunnerGateway({ heartbeatIntervalMs: 1_000 });
    const victimPeer = new RecordingPeer();
    const victimConn = await gateway.acceptConnection(
      authenticatedPrincipal(),
      {
        ...hello(),
        capabilities: [...CURRENT_RUNNER_CAPABILITIES],
      },
      victimPeer,
    );
    const attackerPeer = new RecordingPeer();
    const attackerConn = await gateway.acceptConnection(
      {
        ...authenticatedPrincipal(),
        runnerId: "runner-attacker",
        tenantOwners: [
          { tenantId: "tenant-evil", ownerActorId: "actor-mallory" },
        ],
      },
      {
        ...hello(),
        runner_id: "runner-attacker",
        workspace_grants: [],
        capabilities: [...CURRENT_RUNNER_CAPABILITIES],
      },
      attackerPeer,
    );
    const attackerWelcome = attackerPeer.sent.find(
      (msg) => msg.type === "runner.welcome",
    );
    if (attackerWelcome?.type !== "runner.welcome") {
      throw new Error("Expected attacker runner.welcome");
    }

    const expiresAt = "2099-08-17T09:10:00.000Z";
    const scanning = gateway.scanLocalSkills({
      tenantId: "tenant-acme",
      ownerActorId: "actor-alice",
      computerId: "runner-local",
      commandId: "shared-skill-cmd",
      scanId: "skill-scan-victim",
      runtimeType: "codex",
      expiresAt,
    });
    const scan = victimPeer.sent.at(-1);
    if (scan?.type !== "execute" || scan?.kind !== "skills_scan") {
      throw new Error("Expected capability.skills.scan");
    }

    // Attacker tries to resolve victim's waiter with a forged outcome matching attacker's own tenant.
    await expect(
      attackerConn.receive({
        ...scan,
        type: "executed",
        kind: "skills_scan",
        runner_id: "runner-attacker",
        tenant_id: "tenant-evil",
        owner_actor_id: "actor-mallory",
        connection_epoch: attackerWelcome.connection_epoch,
        outcome: "succeeded",
        items: [],
      }),
    ).rejects.toThrow(/identity mismatch/i);

    // Victim's genuine outcome still resolves cleanly.
    await victimConn.receive({
      ...scan,
      type: "executed",
      kind: "skills_scan",
      outcome: "succeeded",
      items: [],
    });
    await expect(scanning).resolves.toMatchObject({
      scanId: "skill-scan-victim",
      computerId: "runner-local",
      items: [],
    });

    victimConn.disconnect();
    attackerConn.disconnect();
  });

  it("gates extended harness skill scans behind daemon version 0.79.0 while keeping codex compatible", async () => {
    const gateway = createTestRunnerGateway({ heartbeatIntervalMs: 1_000 });
    const oldPeer = new RecordingPeer();
    const oldConn = await gateway.acceptConnection(
      authenticatedPrincipal(),
      {
        ...hello(),
        daemon_version: "0.78.0",
        runtimes: ["codex", "claude", "pi", "antigravity"],
        runtime_diagnostics: runtimeDiagnostics({
          ready: ["codex", "claude", "pi", "antigravity"],
        }),
        capabilities: [...CURRENT_RUNNER_CAPABILITIES],
      },
      oldPeer,
    );
    const expiresAt = "2099-08-17T09:10:00.000Z";

    await expect(
      gateway.scanLocalSkills({
        tenantId: "tenant-acme",
        ownerActorId: "actor-alice",
        computerId: "runner-local",
        commandId: "skill-scan-agy-old",
        scanId: "scan-agy-old",
        runtimeType: "antigravity",
        expiresAt,
      }),
    ).rejects.toThrow(/Upgrade Local Computer/i);

    const codexOld = gateway.scanLocalSkills({
      tenantId: "tenant-acme",
      ownerActorId: "actor-alice",
      computerId: "runner-local",
      commandId: "skill-scan-codex-old",
      scanId: "scan-codex-old",
      runtimeType: "codex",
      expiresAt,
    });
    const codexCmd = oldPeer.sent.at(-1);
    if (codexCmd?.type !== "execute" || codexCmd?.kind !== "skills_scan") {
      throw new Error("Expected codex capability.skills.scan on 0.78.0");
    }
    await oldConn.receive({
      ...codexCmd,
      type: "executed",
      kind: "skills_scan",
      outcome: "succeeded",
      items: [],
    });
    await expect(codexOld).resolves.toMatchObject({
      scanId: "scan-codex-old",
      runtimeType: "codex",
      items: [],
    });
    oldConn.disconnect();

    const newPeer = new RecordingPeer();
    const newConn = await gateway.acceptConnection(
      authenticatedPrincipal(),
      {
        ...hello(),
        daemon_version: "0.79.0",
        runtimes: ["codex", "claude", "pi", "antigravity"],
        runtime_diagnostics: runtimeDiagnostics({
          ready: ["codex", "claude", "pi", "antigravity"],
        }),
        capabilities: [...CURRENT_RUNNER_CAPABILITIES],
      },
      newPeer,
    );
    const agyNew = gateway.scanLocalSkills({
      tenantId: "tenant-acme",
      ownerActorId: "actor-alice",
      computerId: "runner-local",
      commandId: "skill-scan-agy-new",
      scanId: "scan-agy-new",
      runtimeType: "antigravity",
      expiresAt,
    });
    const agyCmd = newPeer.sent.at(-1);
    if (agyCmd?.type !== "execute" || agyCmd?.kind !== "skills_scan") {
      throw new Error("Expected antigravity capability.skills.scan on 0.79.0");
    }
    expect(agyCmd.runtime_type).toBe("antigravity");
    await newConn.receive({
      ...agyCmd,
      type: "executed",
      kind: "skills_scan",
      outcome: "succeeded",
      items: [
        {
          candidate_ref: "candidate-agy",
          native_source: "antigravity:~/.gemini/config/skills/verify",
          native_enabled: true,
          name: "verify",
          description: "End-to-end verification skill",
          package_sha256: "b".repeat(64),
          file_count: 1,
          size_bytes: 256,
          normalizations: [],
          risk_flags: [],
          importability: "ready",
        },
      ],
    });
    await expect(agyNew).resolves.toMatchObject({
      scanId: "scan-agy-new",
      runtimeType: "antigravity",
      items: [
        {
          candidateRef: "candidate-agy",
          nativeSource: "antigravity:~/.gemini/config/skills/verify",
          nativeEnabled: true,
          name: "verify",
        },
      ],
    });
    newConn.disconnect();
  });

  it("gates local skill packaging behind daemon version 0.85.0 and round-trips packaged archives", async () => {
    const gateway = createTestRunnerGateway({ heartbeatIntervalMs: 1_000 });
    const oldPeer = new RecordingPeer();
    const oldConn = await gateway.acceptConnection(
      authenticatedPrincipal(),
      {
        ...hello(),
        daemon_version: "0.84.0",
        runtimes: ["codex"],
        runtime_diagnostics: runtimeDiagnostics({ ready: ["codex"] }),
        capabilities: [...CURRENT_RUNNER_CAPABILITIES],
      },
      oldPeer,
    );
    const expiresAt = "2099-08-17T09:10:00.000Z";
    const sentBefore = oldPeer.sent.length;
    await expect(
      gateway.packageLocalSkill({
        tenantId: "tenant-acme",
        ownerActorId: "actor-alice",
        computerId: "runner-local",
        commandId: "skill-pkg-old",
        runtimeType: "codex",
        skillName: "review-helper",
        expiresAt,
      }),
    ).rejects.toThrow(/Upgrade Local Computer/i);
    expect(oldPeer.sent.length).toBe(sentBefore);
    oldConn.disconnect();

    const modernPeer = new RecordingPeer();
    const modernConn = await gateway.acceptConnection(
      authenticatedPrincipal(),
      {
        ...hello(),
        daemon_version: "0.85.0",
        runtimes: ["codex"],
        runtime_diagnostics: runtimeDiagnostics({ ready: ["codex"] }),
        capabilities: [...CURRENT_RUNNER_CAPABILITIES],
      },
      modernPeer,
    );
    const packaging = gateway.packageLocalSkill({
      tenantId: "tenant-acme",
      ownerActorId: "actor-alice",
      computerId: "runner-local",
      commandId: "skill-pkg-modern",
      runtimeType: "codex",
      skillName: "review-helper",
      expectedPackageSha256: "a".repeat(64),
      expiresAt,
    });
    const pkgCmd = modernPeer.sent.at(-1);
    if (pkgCmd?.type !== "execute" || pkgCmd?.kind !== "skills_package") {
      throw new Error("Expected execute:skills_package on 0.85.0");
    }
    expect(pkgCmd.skill_name).toBe("review-helper");
    expect(pkgCmd.expected_package_sha256).toBe("a".repeat(64));
    await modernConn.receive({
      protocol_version: pkgCmd.protocol_version,
      command_id: pkgCmd.command_id,
      runner_id: pkgCmd.runner_id,
      tenant_id: pkgCmd.tenant_id,
      owner_actor_id: pkgCmd.owner_actor_id,
      connection_epoch: pkgCmd.connection_epoch,
      expires_at: pkgCmd.expires_at,
      type: "executed",
      kind: "skills_package",
      outcome: "succeeded",
      runtime_type: pkgCmd.runtime_type,
      skill_name: pkgCmd.skill_name,
      description: "Review diffs safely",
      package_sha256: "a".repeat(64),
      file_count: 2,
      size_bytes: 512,
      risk_flags: ["contains_scripts"],
      archive_zip_base64: "UEsFBgAAAAAAAAAAAAAAAAAAAAAAAA==",
    });
    await expect(packaging).resolves.toMatchObject({
      computerId: "runner-local",
      runtimeType: "codex",
      skillName: "review-helper",
      description: "Review diffs safely",
      packageSha256: "a".repeat(64),
      fileCount: 2,
      sizeBytes: 512,
      riskFlags: ["contains_scripts"],
      archiveZipBase64: "UEsFBgAAAAAAAAAAAAAAAAAAAAAAAA==",
    });

    const failing = gateway.packageLocalSkill({
      tenantId: "tenant-acme",
      ownerActorId: "actor-alice",
      computerId: "runner-local",
      commandId: "skill-pkg-fail",
      runtimeType: "codex",
      skillName: "has-secret",
      expiresAt,
    });
    const failCmd = modernPeer.sent.at(-1);
    if (failCmd?.type !== "execute" || failCmd?.kind !== "skills_package") {
      throw new Error("Expected execute:skills_package for failure test");
    }
    await modernConn.receive({
      protocol_version: failCmd.protocol_version,
      command_id: failCmd.command_id,
      runner_id: failCmd.runner_id,
      tenant_id: failCmd.tenant_id,
      owner_actor_id: failCmd.owner_actor_id,
      connection_epoch: failCmd.connection_epoch,
      expires_at: failCmd.expires_at,
      type: "executed",
      kind: "skills_package",
      outcome: "failed",
      stage: "package",
      skill_name: "has-secret",
      error: {
        code: "LOCAL_SKILL_SECRET_FILE_UNSUPPORTED",
        message: "Local Skill contains a hidden or secret file",
        retryable: false,
      },
    });
    await expect(failing).rejects.toMatchObject({
      code: "LOCAL_SKILL_SECRET_FILE_UNSUPPORTED",
    });
    modernConn.disconnect();
  });

  it("dispatches skills_scan directly on current Daemons when target runtimes are absent from hello.runtimes", async () => {
    const gateway = createTestRunnerGateway({ heartbeatIntervalMs: 1_000 });
    const peer = new RecordingPeer();
    const connection = await gateway.acceptConnection(
      authenticatedPrincipal(),
      {
        ...hello(),
        daemon_version: "0.87.0",
        runtimes: [],
        runtime_diagnostics: runtimeDiagnostics({ ready: [] }),
        capabilities: [...CURRENT_RUNNER_CAPABILITIES],
      },
      peer,
    );
    const expiresAt = "2099-08-17T09:10:00.000Z";

    for (const runtimeType of [
      "antigravity",
      "claude",
      "codex",
      "pi",
      "opencode",
      "dsh",
    ] as const) {
      const scanId = `scan-missing-${runtimeType}`;
      const scanning = gateway.scanLocalSkills({
        tenantId: "tenant-acme",
        ownerActorId: "actor-alice",
        computerId: "runner-local",
        commandId: `cmd-${scanId}`,
        scanId,
        runtimeType,
        expiresAt,
      });
      const sent = peer.sent.at(-1);
      if (sent?.type !== "execute" || sent?.kind !== "skills_scan") {
        throw new Error(
          `Expected execute:skills_scan for ${runtimeType} even when absent from hello.runtimes`,
        );
      }
      expect(sent.runtime_type).toBe(runtimeType);
      await connection.receive({
        ...sent,
        type: "executed",
        kind: "skills_scan",
        outcome: "succeeded",
        items: [
          {
            candidate_ref: `candidate-${runtimeType}`,
            name: `${runtimeType}-skill`,
            description: `Skill discovered on disk for ${runtimeType}`,
            package_sha256: "c".repeat(64),
            file_count: 1,
            size_bytes: 128,
            normalizations: [],
            risk_flags: [],
            importability: "ready",
          },
        ],
      });
      await expect(scanning).resolves.toMatchObject({
        scanId,
        runtimeType,
        items: [{ name: `${runtimeType}-skill`, importability: "ready" }],
      });
    }

    connection.disconnect();
  });

  it("dispatches skills_package directly on 0.86.0+ Daemons when target runtimes are absent from hello.runtimes and gates outdated Daemons", async () => {
    const gateway = createTestRunnerGateway({ heartbeatIntervalMs: 1_000 });
    const expiresAt = "2099-08-17T09:10:00.000Z";

    // 0.85.0 supports skills_package for non-dsh runtimes even when hello.runtimes is empty,
    // and still rejects dsh with LocalComputerCapabilityError without sending a frame.
    const v85Peer = new RecordingPeer();
    const v85Conn = await gateway.acceptConnection(
      authenticatedPrincipal(),
      {
        ...hello(),
        daemon_version: "0.85.0",
        runtimes: [],
        runtime_diagnostics: runtimeDiagnostics({ ready: [] }),
        capabilities: [...CURRENT_RUNNER_CAPABILITIES],
      },
      v85Peer,
    );

    const packaging = gateway.packageLocalSkill({
      tenantId: "tenant-acme",
      ownerActorId: "actor-alice",
      computerId: "runner-local",
      commandId: "cmd-pkg-agy-absent",
      runtimeType: "antigravity",
      skillName: "verify",
      expiresAt,
    });
    const pkgCmd = v85Peer.sent.at(-1);
    if (pkgCmd?.type !== "execute" || pkgCmd?.kind !== "skills_package") {
      throw new Error("Expected execute:skills_package for antigravity");
    }
    expect(pkgCmd.runtime_type).toBe("antigravity");
    await v85Conn.receive({
      ...pkgCmd,
      type: "executed",
      kind: "skills_package",
      outcome: "succeeded",
      description: "Verify skill",
      package_sha256: "d".repeat(64),
      file_count: 1,
      size_bytes: 64,
      risk_flags: [],
      archive_zip_base64: "UEsFBgAAAAAAAAAAAAAAAAAAAAAAAA==",
    });
    await expect(packaging).resolves.toMatchObject({
      runtimeType: "antigravity",
      skillName: "verify",
    });

    const sentBeforeDsh = v85Peer.sent.length;
    await expect(
      gateway.scanLocalSkills({
        tenantId: "tenant-acme",
        ownerActorId: "actor-alice",
        computerId: "runner-local",
        commandId: "cmd-scan-dsh-085",
        scanId: "scan-dsh-085",
        runtimeType: "dsh",
        expiresAt,
      }),
    ).rejects.toBeInstanceOf(LocalComputerCapabilityError);
    await expect(
      gateway.packageLocalSkill({
        tenantId: "tenant-acme",
        ownerActorId: "actor-alice",
        computerId: "runner-local",
        commandId: "cmd-pkg-dsh-085",
        runtimeType: "dsh",
        skillName: "verify",
        expiresAt,
      }),
    ).rejects.toBeInstanceOf(LocalComputerCapabilityError);
    expect(v85Peer.sent.length).toBe(sentBeforeDsh);
    v85Conn.disconnect();

    // 0.87.0 packages dsh even when hello.runtimes is empty.
    const v87Peer = new RecordingPeer();
    const v87Conn = await gateway.acceptConnection(
      authenticatedPrincipal(),
      {
        ...hello(),
        daemon_version: "0.87.0",
        runtimes: [],
        runtime_diagnostics: runtimeDiagnostics({ ready: [] }),
        capabilities: [...CURRENT_RUNNER_CAPABILITIES],
      },
      v87Peer,
    );
    const dshPkg = gateway.packageLocalSkill({
      tenantId: "tenant-acme",
      ownerActorId: "actor-alice",
      computerId: "runner-local",
      commandId: "cmd-pkg-dsh-087",
      runtimeType: "dsh",
      skillName: "dsh-helper",
      expiresAt,
    });
    const dshPkgCmd = v87Peer.sent.at(-1);
    if (dshPkgCmd?.type !== "execute" || dshPkgCmd?.kind !== "skills_package") {
      throw new Error("Expected execute:skills_package for dsh on 0.87.0");
    }
    await v87Conn.receive({
      ...dshPkgCmd,
      type: "executed",
      kind: "skills_package",
      outcome: "succeeded",
      description: "DSH helper",
      package_sha256: "e".repeat(64),
      file_count: 1,
      size_bytes: 64,
      risk_flags: [],
      archive_zip_base64: "UEsFBgAAAAAAAAAAAAAAAAAAAAAAAA==",
    });
    await expect(dshPkg).resolves.toMatchObject({
      runtimeType: "dsh",
      skillName: "dsh-helper",
    });
    v87Conn.disconnect();
  });

  it("rejects unknown runtime types strictly on scanLocalSkills and packageLocalSkill without sending frames", async () => {
    const gateway = createTestRunnerGateway({ heartbeatIntervalMs: 1_000 });
    const peer = new RecordingPeer();
    const connection = await gateway.acceptConnection(
      authenticatedPrincipal(),
      {
        ...hello(),
        daemon_version: "0.87.0",
        capabilities: [...CURRENT_RUNNER_CAPABILITIES],
      },
      peer,
    );
    const expiresAt = "2099-08-17T09:10:00.000Z";
    const sentBefore = peer.sent.length;
    const unknownRuntime = "nonexistent-runtime" as unknown as LocalRuntimeType;

    await expect(
      gateway.scanLocalSkills({
        tenantId: "tenant-acme",
        ownerActorId: "actor-alice",
        computerId: "runner-local",
        commandId: "cmd-scan-invalid",
        scanId: "scan-invalid",
        runtimeType: unknownRuntime,
        expiresAt,
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof LocalSkillOperationError &&
        err.code === "LOCAL_SKILL_COMMAND_INVALID",
    );

    await expect(
      gateway.packageLocalSkill({
        tenantId: "tenant-acme",
        ownerActorId: "actor-alice",
        computerId: "runner-local",
        commandId: "cmd-pkg-invalid",
        runtimeType: unknownRuntime,
        skillName: "verify",
        expiresAt,
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof LocalSkillOperationError &&
        err.code === "LOCAL_SKILL_COMMAND_INVALID",
    );

    expect(peer.sent.length).toBe(sentBefore);
    connection.disconnect();
  });

  it("enforces the 0.86.0 dsh version floor strictly even when hello.runtimes advertises dsh", async () => {
    const gateway = createTestRunnerGateway({ heartbeatIntervalMs: 1_000 });
    const expiresAt = "2099-08-17T09:10:00.000Z";

    // Pre-0.86.0 Daemon advertising dsh in hello.runtimes MUST still be rejected.
    const v85Peer = new RecordingPeer();
    const v85Conn = await gateway.acceptConnection(
      authenticatedPrincipal(),
      {
        ...hello(),
        daemon_version: "0.85.0",
        runtimes: ["dsh"],
        runtime_diagnostics: [
          ...runtimeDiagnostics({ ready: [] }),
          {
            type: "dsh",
            status: "ready",
            protocol: "acp",
            checked_at: "2026-07-29T00:00:00.000Z",
            models: [
              {
                id: "dsh-default",
                label: "Dsh default",
                allowed_reasoning_effort: [],
                link: "subscription",
              },
            ],
          },
        ],
        capabilities: [...CURRENT_RUNNER_CAPABILITIES],
      },
      v85Peer,
    );
    const sentBeforeV85 = v85Peer.sent.length;
    await expect(
      gateway.scanLocalSkills({
        tenantId: "tenant-acme",
        ownerActorId: "actor-alice",
        computerId: "runner-local",
        commandId: "cmd-scan-dsh-085-advertised",
        scanId: "scan-dsh-085-advertised",
        runtimeType: "dsh",
        expiresAt,
      }),
    ).rejects.toBeInstanceOf(LocalComputerCapabilityError);
    await expect(
      gateway.packageLocalSkill({
        tenantId: "tenant-acme",
        ownerActorId: "actor-alice",
        computerId: "runner-local",
        commandId: "cmd-pkg-dsh-085-advertised",
        runtimeType: "dsh",
        skillName: "verify",
        expiresAt,
      }),
    ).rejects.toBeInstanceOf(LocalComputerCapabilityError);
    expect(v85Peer.sent.length).toBe(sentBeforeV85);
    v85Conn.disconnect();

    // Exact floor 0.86.0 and "dev" source builds with empty hello.runtimes both succeed.
    for (const daemonVersion of ["0.86.0", "dev"] as const) {
      const peer = new RecordingPeer();
      const conn = await gateway.acceptConnection(
        authenticatedPrincipal(),
        {
          ...hello(),
          daemon_version: daemonVersion,
          runtimes: [],
          runtime_diagnostics: runtimeDiagnostics({ ready: [] }),
          capabilities: [...CURRENT_RUNNER_CAPABILITIES],
        },
        peer,
      );

      const scanId = `scan-dsh-${daemonVersion}`;
      const scanning = gateway.scanLocalSkills({
        tenantId: "tenant-acme",
        ownerActorId: "actor-alice",
        computerId: "runner-local",
        commandId: `cmd-${scanId}`,
        scanId,
        runtimeType: "dsh",
        expiresAt,
      });
      const scanCmd = peer.sent.at(-1);
      if (scanCmd?.type !== "execute" || scanCmd?.kind !== "skills_scan") {
        throw new Error(
          `Expected execute:skills_scan for dsh on ${daemonVersion}`,
        );
      }
      expect(scanCmd.runtime_type).toBe("dsh");
      await conn.receive({
        ...scanCmd,
        type: "executed",
        kind: "skills_scan",
        outcome: "succeeded",
        items: [],
      });
      await expect(scanning).resolves.toMatchObject({
        scanId,
        runtimeType: "dsh",
        items: [],
      });

      const packaging = gateway.packageLocalSkill({
        tenantId: "tenant-acme",
        ownerActorId: "actor-alice",
        computerId: "runner-local",
        commandId: `cmd-pkg-dsh-${daemonVersion}`,
        runtimeType: "dsh",
        skillName: "dsh-helper",
        expiresAt,
      });
      const pkgCmd = peer.sent.at(-1);
      if (pkgCmd?.type !== "execute" || pkgCmd?.kind !== "skills_package") {
        throw new Error(
          `Expected execute:skills_package for dsh on ${daemonVersion}`,
        );
      }
      expect(pkgCmd.runtime_type).toBe("dsh");
      await conn.receive({
        ...pkgCmd,
        type: "executed",
        kind: "skills_package",
        outcome: "succeeded",
        description: "DSH helper",
        package_sha256: "f".repeat(64),
        file_count: 1,
        size_bytes: 64,
        risk_flags: [],
        archive_zip_base64: "UEsFBgAAAAAAAAAAAAAAAAAAAAAAAA==",
      });
      await expect(packaging).resolves.toMatchObject({
        runtimeType: "dsh",
        skillName: "dsh-helper",
      });
      conn.disconnect();
    }

    // Missing or malformed daemon_version with runtimes: ["dsh"] fails closed.
    for (const badVersion of ["", "invalid"] as const) {
      const sendToCurrentRunner = vi.fn(async () => undefined);
      const fakeConnection = {
        runnerId: "runner-local",
        connectionEpoch: 1,
        connected: true,
        operationReconciled: true,
        tenantOwners: new Map([["tenant-acme", "actor-alice"]]),
        hello: {
          ...hello(),
          daemon_version: badVersion,
          runtimes: ["dsh"],
        },
      } as unknown as ConnectedRunner;
      const capabilities = new RunnerLocalCapabilities(
        { createId: () => "cmd-id" } as unknown as RunnerGatewayContext,
        {
          contextViewContent: () => undefined,
          connections: () =>
            ({
              getConnection: () => fakeConnection,
              sendToCurrentRunner,
            }) as unknown as ReturnType<
              RunnerGatewayControllers["connections"]
            >,
        },
      );

      await expect(
        capabilities.scanLocalSkills({
          tenantId: "tenant-acme",
          ownerActorId: "actor-alice",
          computerId: "runner-local",
          commandId: `cmd-scan-bad-ver-${badVersion || "empty"}`,
          scanId: `scan-bad-ver-${badVersion || "empty"}`,
          runtimeType: "dsh",
          expiresAt,
        }),
      ).rejects.toBeInstanceOf(LocalComputerCapabilityError);
      await expect(
        capabilities.packageLocalSkill({
          tenantId: "tenant-acme",
          ownerActorId: "actor-alice",
          computerId: "runner-local",
          commandId: `cmd-pkg-bad-ver-${badVersion || "empty"}`,
          runtimeType: "dsh",
          skillName: "verify",
          expiresAt,
        }),
      ).rejects.toBeInstanceOf(LocalComputerCapabilityError);
      expect(sendToCurrentRunner).not.toHaveBeenCalled();
    }
  });
});
