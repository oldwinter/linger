// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";

import type { TeamHubTenantAgent } from "@/features/teamhub/teamhub-types";
import { clearAccountPreferenceKeys } from "@/lib/local-preference-keys";

import { resolveDefaultRuntimeModel } from "./agent-move-target";
import {
  AGENT_MODEL_REASONING_EFFORT_PREFIX,
  canonicalizeReasoningEffortModelId,
  clearRememberedAgentModelReasoningEfforts,
  getRememberedAgentModelReasoningEffort,
  hasRememberedAgentModelReasoningEfforts,
  MAX_REMEMBERED_EFFORT_ENTRIES,
  rememberAgentModelReasoningEffort,
  rememberConfirmedAgentRuntimeTransition,
  subscribeRememberedAgentModelReasoningEfforts,
} from "./model-reasoning-effort-memory";

function makeAgent(
  overrides: Partial<TeamHubTenantAgent["runtime"]> = {},
): TeamHubTenantAgent {
  return {
    actor: {
      display_name: "Codex",
      id: "agent-1",
      kind: "agent",
      tenant_id: "tenant-1",
    },
    agent_management_id: "mgmt-1",
    agent_type: "general",
    configuration_revision: 1,
    created_by: {
      display_name: "Owner",
      id: "human-1",
      kind: "human",
      tenant_id: "tenant-1",
    },
    instructions: "",
    runtime: {
      model: "codex-a",
      placement: {
        computer_id: "comp-1",
        runtime_type: "codex",
        type: "local",
        workspace_grant_id: "grant-1",
      },
      reasoning_effort: "high",
      ...overrides,
    },
  } as TeamHubTenantAgent;
}

afterEach(() => {
  clearRememberedAgentModelReasoningEfforts();
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("model-reasoning-effort-memory", () => {
  it("canonicalizes pi and dsh model identifiers cleanly", () => {
    expect(
      canonicalizeReasoningEffortModelId(
        "pi",
        "localmodels-library/localmodels-lib-qwen3-4b/Qwen3-4B",
      ),
    ).toBe("localmodels-lib-qwen3-4b/Qwen3-4B");
    expect(
      canonicalizeReasoningEffortModelId(
        "dsh",
        '["deepseek-official","deepseek-v4-flash"]',
      ),
    ).toBe("deepseek-official/deepseek-flash");
    expect(canonicalizeReasoningEffortModelId("codex", "  gpt-5.3  ")).toBe(
      "gpt-5.3",
    );
  });

  it("enforces bounded LRU(64) eviction per tenant and agent without prototype pollution", () => {
    const scope = {
      agentId: "agent-lru",
      runtimeType: "codex" as const,
      tenantId: "tenant-lru",
    };

    for (let index = 0; index < MAX_REMEMBERED_EFFORT_ENTRIES; index += 1) {
      rememberAgentModelReasoningEffort({
        ...scope,
        effort: index % 2 === 0 ? "high" : "low",
        modelId: `model-${index}`,
      });
    }

    // Refresh model-0 so model-1 becomes oldest.
    rememberAgentModelReasoningEffort({
      ...scope,
      effort: "medium",
      modelId: "model-0",
    });

    // Adding a 65th unique entry evicts model-1 while keeping refreshed model-0.
    rememberAgentModelReasoningEffort({
      ...scope,
      effort: "high",
      modelId: "model-64",
    });

    expect(
      getRememberedAgentModelReasoningEffort({ ...scope, modelId: "model-1" }),
    ).toBeUndefined();
    expect(
      getRememberedAgentModelReasoningEffort({ ...scope, modelId: "model-0" }),
    ).toBe("medium");
    expect(
      getRememberedAgentModelReasoningEffort({ ...scope, modelId: "model-64" }),
    ).toBe("high");

    // Prototype pollution keys remain isolated inside Map storage.
    for (const evil of ["__proto__", "constructor", "prototype"]) {
      rememberAgentModelReasoningEffort({
        ...scope,
        effort: "low",
        modelId: evil,
      });
      expect(
        getRememberedAgentModelReasoningEffort({ ...scope, modelId: evil }),
      ).toBe("low");
    }
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("degrades to in-memory storage when localStorage throws and clears on logout prefix sweep", () => {
    const setItemSpy = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation(() => {
        throw new DOMException("Quota exceeded", "QuotaExceededError");
      });

    expect(() =>
      rememberAgentModelReasoningEffort({
        agentId: "agent-quota",
        effort: "xhigh",
        modelId: "gpt-5.4",
        runtimeType: "codex",
        tenantId: "tenant-quota",
      }),
    ).not.toThrow();
    expect(setItemSpy).toHaveBeenCalled();
    expect(
      getRememberedAgentModelReasoningEffort({
        agentId: "agent-quota",
        modelId: "gpt-5.4",
        runtimeType: "codex",
        tenantId: "tenant-quota",
      }),
    ).toBe("xhigh");
    expect(hasRememberedAgentModelReasoningEfforts()).toBe(true);

    setItemSpy.mockRestore();
    clearRememberedAgentModelReasoningEfforts();
    expect(hasRememberedAgentModelReasoningEfforts()).toBe(false);

    // Confirm logout auto-clear via ACCOUNT_PREFERENCE_KEY_PREFIXES.
    rememberAgentModelReasoningEffort({
      agentId: "agent-logout",
      effort: "high",
      modelId: "gpt-5.3",
      runtimeType: "codex",
      tenantId: "tenant-logout",
    });
    expect(
      localStorage.getItem(
        `${AGENT_MODEL_REASONING_EFFORT_PREFIX}tenant-logout:agent-logout`,
      ),
    ).toBeTruthy();

    clearAccountPreferenceKeys();
    expect(
      localStorage.getItem(
        `${AGENT_MODEL_REASONING_EFFORT_PREFIX}tenant-logout:agent-logout`,
      ),
    ).toBeNull();
    expect(hasRememberedAgentModelReasoningEfforts()).toBe(false);
  });

  it("stashes outgoing confirmed effort and saves incoming confirmed effort on transition", () => {
    const listener = vi.fn();
    const stop = subscribeRememberedAgentModelReasoningEfforts(listener);

    const previous = makeAgent({ model: "codex-a", reasoning_effort: "high" });
    const updated = makeAgent({ model: "codex-b", reasoning_effort: "low" });
    rememberConfirmedAgentRuntimeTransition({
      previousRegistration: previous,
      tenantId: "tenant-1",
      updated,
    });

    expect(
      getRememberedAgentModelReasoningEffort({
        agentId: "agent-1",
        modelId: "codex-a",
        runtimeType: "codex",
        tenantId: "tenant-1",
      }),
    ).toBe("high");
    expect(
      getRememberedAgentModelReasoningEffort({
        agentId: "agent-1",
        modelId: "codex-b",
        runtimeType: "codex",
        tenantId: "tenant-1",
      }),
    ).toBe("low");
    expect(listener).toHaveBeenCalled();
    stop();
  });
});

describe("resolveDefaultRuntimeModel", () => {
  it("follows strict precedence: is_default > ${runtimeType}-default > default > null", () => {
    expect(
      resolveDefaultRuntimeModel(
        [
          { id: "default" },
          { id: "codex-default" },
          { id: "gpt-5.3-codex", is_default: true },
        ],
        "codex",
      )?.id,
    ).toBe("gpt-5.3-codex");

    expect(
      resolveDefaultRuntimeModel(
        [{ id: "default" }, { id: "codex-default" }, { id: "codex-fast" }],
        "codex",
      )?.id,
    ).toBe("codex-default");

    expect(
      resolveDefaultRuntimeModel(
        [{ id: "codex-fast" }, { id: "default" }],
        "codex",
      )?.id,
    ).toBe("default");

    // Never blindly falls back to models[0] or empty string.
    expect(
      resolveDefaultRuntimeModel(
        [{ id: "codex-fast" }, { id: "codex-pro" }],
        "codex",
      ),
    ).toBeNull();
    expect(resolveDefaultRuntimeModel([], "codex")).toBeNull();
    expect(resolveDefaultRuntimeModel([{ id: "default" }], "")).toBeNull();
  });
});
