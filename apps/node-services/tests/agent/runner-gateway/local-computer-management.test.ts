import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  FIRST_RUNTIME_DIAGNOSTICS_PENDING_COMPUTER_VERSION,
  isComputerVersionAtLeast,
  parseLocalPlacement,
} from "../../../src/agent/runner-gateway/local-computer-management.js";
import {
  RUNNER_GATEWAY_PROTOCOL_VERSION,
  parseAgentToDaemonEnvelope,
} from "@linger/wire-contracts/runner-gateway/validator";

const computerPackage = JSON.parse(
  readFileSync(
    new URL("../../../../computer/package.json", import.meta.url),
    "utf8",
  ),
) as { version?: unknown };

describe("Computer release gates", () => {
  it("ships a Daemon version that arms the initial diagnostics barrier", () => {
    expect(
      isComputerVersionAtLeast(
        computerPackage.version,
        FIRST_RUNTIME_DIAGNOSTICS_PENDING_COMPUTER_VERSION,
      ),
    ).toBe(true);
  });
});

describe("Local placement admission", () => {
  const placement = {
    type: "local",
    computerId: "computer",
    ownerActorId: "owner",
    tenantId: "tenant",
    workspaceGrantId: "grant",
    runtimeType: "codex",
    assignmentRevision: 1,
  };
  it.each([
    { runtimeType: "retired_acp" },
    { runtimeType: "invalid" },
    { computerId: "../other" },
    { assignmentRevision: 0 },
  ])("rejects an invalid placement %o", (change) => {
    expect(() => parseLocalPlacement({ ...placement, ...change })).toThrow(
      "invalid",
    );
  });
  it.each([
    "codex",
    "claude",
    "pi",
    "antigravity",
    "gemini",
    "cursor",
    "opencode",
    "hermes",
    "dsh",
  ])("keeps %s admission valid", (runtimeType) => {
    expect(parseLocalPlacement({ ...placement, runtimeType })).toEqual({
      ...placement,
      runtimeType,
    });
  });
});

describe("Local AI control wire contract", () => {
  it.each([
    "local_media_status",
    "local_media_models",
    "local_media_manage",
    "dsh_settings_get",
    "dsh_settings_set",
    "cli_tools_status",
    "cli_tools_start_job",
    "cli_tools_get_job",
    "cli_tools_cancel_job",
    "dsh_extensions_list",
    "dsh_extensions_set_enabled",
    "dsh_extensions_install",
    "dsh_extensions_uninstall",
    "dsh_extensions_probe",
    "dsh_extensions_refresh_market",
  ])("accepts %s in CapabilityLocalAiControl envelope", (action) => {
    const parsed = parseAgentToDaemonEnvelope({
      type: "execute",
      kind: "local_ai_control",
      protocol_version: RUNNER_GATEWAY_PROTOCOL_VERSION,
      command_id: "cmd-media-1",
      runner_id: "computer-1",
      tenant_id: "tenant-1",
      owner_actor_id: "actor-1",
      connection_epoch: 1,
      expires_at: "2026-12-13T12:00:00.000Z",
      action,
    });
    expect(parsed.type).toBe("execute");
    if (parsed.type === "execute" && parsed.kind === "local_ai_control") {
      expect(parsed.action).toBe(action);
    } else {
      throw new Error(`unexpected envelope: ${JSON.stringify(parsed)}`);
    }
  });
});
