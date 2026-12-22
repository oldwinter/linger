import { describe, expect, it } from "vitest";

import {
  needsGatewayStatusForChannel,
  needsModelSourceForChannel,
  resolvePrivacyChannelStatus,
} from "./privacy-channel";

describe("resolvePrivacyChannelStatus", () => {
  it("reports direct for Antigravity, Cursor, Hermes, and Gemini CLI", () => {
    for (const [runtimeType, label] of [
      ["antigravity", "Antigravity"],
      ["cursor", "Cursor CLI"],
      ["hermes", "Hermes"],
      ["gemini", "Gemini CLI"],
    ] as const) {
      const runtime = {
        model: "neon",
        placement: {
          computer_id: "comp_1",
          runtime_type: runtimeType,
          type: "local" as const,
        },
      };
      expect(needsGatewayStatusForChannel(runtime)).toBe(false);
      expect(needsModelSourceForChannel(runtime)).toBe(false);
      expect(
        resolvePrivacyChannelStatus({
          directAgentRuntime: runtime,
          gatewayStatus: {
            enabled: true,
            taken_over_runtimes: ["claude", "codex", "pi"],
          },
        }),
      ).toEqual({ kind: "direct", runtimeLabel: label });
    }
  });

  it("reports protected via gateway for DeepSeek Harness when taken over by Magpie", () => {
    const runtime = {
      model: "extgw-magpie/deepseek-chat",
      placement: {
        computer_id: "comp_1",
        runtime_type: "dsh" as const,
        type: "local" as const,
      },
    };
    expect(needsGatewayStatusForChannel(runtime)).toBe(true);
    expect(
      resolvePrivacyChannelStatus({
        directAgentRuntime: runtime,
        gatewayStatus: {
          enabled: true,
          taken_over_runtimes: ["dsh"],
        },
      }),
    ).toEqual({ kind: "protected", via: "gateway" });
    expect(
      resolvePrivacyChannelStatus({
        directAgentRuntime: runtime,
        gatewayStatus: {
          enabled: true,
          taken_over_runtimes: ["claude"],
        },
      }),
    ).toEqual({ kind: "direct", runtimeLabel: "DeepSeek Harness" });
  });

  it("reports local for Pi local library models without extra queries", () => {
    const runtime = {
      model: "localmodels-library/qwen3-8b",
      placement: {
        computer_id: "comp_1",
        runtime_type: "pi" as const,
        type: "local" as const,
      },
    };
    expect(needsGatewayStatusForChannel(runtime)).toBe(false);
    expect(needsModelSourceForChannel(runtime)).toBe(false);
    expect(
      resolvePrivacyChannelStatus({ directAgentRuntime: runtime }),
    ).toEqual({ kind: "local" });
  });

  it("reports protected via BYOK for Pi BYOK models", () => {
    const runtime = {
      model: "localmodels-byok",
      placement: {
        computer_id: "comp_1",
        runtime_type: "pi" as const,
        type: "local" as const,
      },
    };
    expect(needsGatewayStatusForChannel(runtime)).toBe(false);
    expect(
      resolvePrivacyChannelStatus({ directAgentRuntime: runtime }),
    ).toEqual({ kind: "protected", via: "byok" });
  });

  it("distinguishes gateway-proxied Claude/Codex from direct OAuth Claude/Codex", () => {
    const claudeRuntime = {
      model: "claude-sonnet-4-6",
      placement: {
        computer_id: "comp_1",
        runtime_type: "claude" as const,
        type: "local" as const,
      },
    };
    expect(needsGatewayStatusForChannel(claudeRuntime)).toBe(true);
    expect(
      resolvePrivacyChannelStatus({
        directAgentRuntime: claudeRuntime,
        gatewayStatus: {
          enabled: true,
          taken_over_runtimes: ["claude"],
        },
      }),
    ).toEqual({ kind: "protected", via: "gateway" });

    expect(
      resolvePrivacyChannelStatus({
        directAgentRuntime: claudeRuntime,
        gatewayStatus: {
          enabled: false,
          taken_over_runtimes: [],
        },
      }),
    ).toEqual({ kind: "direct", runtimeLabel: "Claude Code" });
  });

  it("returns mixed when no direct agent runtime is present", () => {
    expect(resolvePrivacyChannelStatus({})).toEqual({ kind: "mixed" });
  });
});
