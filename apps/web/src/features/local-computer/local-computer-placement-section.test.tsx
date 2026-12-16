import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";
import { useLocalComputerPlacement } from "./local-computer-placement-section";

const host = {
  computerId: "computer-jenny-mac",
  workspaceGrantId: "grant-linger-workspace",
  runtimeType: "codex",
  model: "openai/gpt-5.4",
  reasoningEffort: "medium",
};
const preferred = {
  computerId: "computer-secondary",
  workspaceGrantId: "grant-secondary-custom",
  runtimeType: "antigravity",
  model: "gemini-4-neon",
  reasoningEffort: "xhigh",
} as const;

function setup() {
  const runtime = createTestTeamHubRuntime();
  const first = runtime.seed.localComputers[0]!;
  const agent = runtime.seed.tenantAgents.find(
    (item) => item.agent_type === "anotherme",
  )!;
  agent.runtime = {
    placement: {
      type: "local",
      computer_id: preferred.computerId,
      workspace_grant_id: preferred.workspaceGrantId,
      runtime_type: preferred.runtimeType,
    },
    model: preferred.model,
    reasoning_effort: preferred.reasoningEffort,
  };
  runtime.seed.localComputers = [
    first,
    {
      ...first,
      computer_id: preferred.computerId,
      workspace_grants: [
        { ...first.workspace_grants[0]!, grant_id: "grant-secondary-default" },
        { ...first.workspace_grants[0]!, grant_id: preferred.workspaceGrantId },
      ],
      runtimes: [
        ...first.runtimes,
        {
          type: preferred.runtimeType,
          status: "ready",
          models: [
            {
              id: "flash",
              label: "Flash",
              is_default: true,
              allowed_reasoning_effort: ["low"],
            },
            {
              id: preferred.model,
              label: "Gemini 4 Neon",
              default_reasoning_effort: "high",
              allowed_reasoning_effort: ["high", "xhigh"],
            },
          ],
        },
      ],
    },
  ];
  const queryClient = new QueryClient();
  function mount(enabled = true) {
    return renderHook(
      () =>
        useLocalComputerPlacement({
          client: runtime.client,
          enabled,
          tenantId: "tenant-northstar",
        }),
      {
        wrapper: ({ children }) => (
          <QueryClientProvider client={queryClient}>
            {children}
          </QueryClientProvider>
        ),
      },
    ).result;
  }
  return { agent, mount, runtime };
}

describe("useLocalComputerPlacement", () => {
  it("inherits all five choices and lets explicit selections win", async () => {
    const { mount } = setup();
    const result = mount();
    await waitFor(() =>
      expect(result.current.resolvedPlacement).toEqual(preferred),
    );
    act(() => result.current.setEffort("high"));
    expect(result.current.selectedEffort).toBe("high");
    act(() => result.current.setModelId("flash"));
    expect(result.current.resolvedPlacement).toEqual({
      ...preferred,
      model: "flash",
      reasoningEffort: "low",
    });
    act(() => {
      result.current.setRuntimeType("codex");
      result.current.setModelId("");
      result.current.setEffort(undefined);
    });
    expect(result.current.resolvedPlacement).toEqual({
      ...host,
      computerId: preferred.computerId,
      workspaceGrantId: preferred.workspaceGrantId,
    });
    act(() => result.current.setComputerId(host.computerId));
    expect(result.current.resolvedPlacement).toEqual(host);
  });

  it("does not submit the host default before Another Me resolves", async () => {
    const { agent, mount, runtime } = setup();
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    runtime.server.on("GET", "/v0/tenants/{tenantId}/another-me", async () => {
      await pending;
      return { agent_actor_id: agent.actor.id };
    });
    const result = mount();
    await waitFor(() => expect(result.current.computers.isSuccess).toBe(true));
    expect(result.current.placementReady).toBe(false);
    expect(result.current.resolvedPlacement).toBeUndefined();
    release();
    await waitFor(() =>
      expect(result.current.resolvedPlacement).toEqual(preferred),
    );
  });

  it("falls back to the selected computer's available grant and model", async () => {
    const { runtime, mount } = setup();
    const computer = runtime.seed.localComputers[1]!;
    computer.workspace_grants.pop();
    computer.runtimes[1]!.models.pop();
    const result = mount();
    await waitFor(() =>
      expect(result.current.resolvedPlacement).toEqual({
        ...preferred,
        workspaceGrantId: "grant-secondary-default",
        model: "flash",
        reasoningEffort: "low",
      }),
    );
  });

  it("uses host defaults if the inherited computer cannot run any model", async () => {
    const { runtime, mount } = setup();
    runtime.seed.localComputers[1]!.runtimes = [];
    const result = mount();
    await waitFor(() => expect(result.current.resolvedPlacement).toEqual(host));
  });

  it("uses host defaults if the identity lookup fails", async () => {
    const { runtime, mount } = setup();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/another-me", () =>
      teamHubErrorResponse(503, "UNAVAILABLE", "Unavailable"),
    );
    const result = mount();
    await waitFor(() => expect(result.current.resolvedPlacement).toEqual(host));
  });

  it("leaves placement disabled for edits", () => {
    const { runtime, mount } = setup();
    const result = mount(false);
    expect(result.current.placementReady).toBe(true);
    expect(result.current.resolvedPlacement).toBeUndefined();
    expect(
      runtime.server.requestsTo("GET", "/v0/tenants/{tenantId}/another-me"),
    ).toHaveLength(0);
  });
});
