import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AirgapProvider } from "@/features/airgap/airgap-context";
import {
  localModelsQueryKey,
  type LocalModelsView,
} from "@/features/local-models/local-models-queries";
import type {
  TeamHubMessage,
  TeamHubRoom,
  TeamHubRunStatus,
  TeamHubTenantAgent,
  TeamHubTenantAgentUpdateInput,
} from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCnShard from "@/i18n/locales/lingerx/model-recovery-lingerx.zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import type { LocalComputer } from "../../members/agent-move-target";
import { modelRecoveryLingerxMessages } from "./model-recovery-lingerx.messages";
import {
  ModelRecoveryStrip,
  type ModelRecoveryStripProps,
} from "./model-recovery-strip";

const TENANT_ID = "tenant-northstar";
const ROOM_ID = "room-direct-1";
const HUMAN_ID = "actor-alice";
const AGENT_ID = "actor-sol";

function makeRoom(overrides: Partial<TeamHubRoom> = {}): TeamHubRoom {
  return {
    created_at: "2026-12-23T08:00:00Z",
    created_by: {
      display_name: "Alice",
      id: HUMAN_ID,
      kind: "human",
      tenant_id: TENANT_ID,
    },
    direct_peer: {
      display_name: "Sol",
      id: AGENT_ID,
      kind: "agent",
      tenant_id: TENANT_ID,
    },
    id: ROOM_ID,
    kind: "direct",
    name: "Sol",
    participation: "joined",
    tenant_id: TENANT_ID,
    updated_at: "2026-12-23T08:00:00Z",
    ...overrides,
  };
}

function makeAgent(
  overrides: Partial<TeamHubTenantAgent> = {},
): TeamHubTenantAgent {
  return {
    actor: {
      created_at: "2026-12-23T08:00:00Z",
      display_name: "Sol",
      id: AGENT_ID,
      kind: "agent",
      tenant_id: TENANT_ID,
    },
    agent_management_id: "mgmt-sol",
    agent_type: "general",
    configuration_revision: 7,
    created_at: "2026-12-23T08:00:00Z",
    created_by: {
      display_name: "Alice",
      id: HUMAN_ID,
      kind: "human",
      tenant_id: TENANT_ID,
    },
    description: "Test assistant",
    instructions: "",
    runtime: {
      model: "claude-opus-4-6",
      placement: {
        computer_id: "comp-1",
        runtime_type: "claude",
        type: "local",
        workspace_grant_id: "grant-1",
      },
      reasoning_effort: "medium",
    },
    skill_bindings: [],
    status: "active",
    updated_at: "2026-12-23T08:00:00Z",
    visibility_scope: "sponsor",
    ...overrides,
  };
}

function makeComputer(): LocalComputer {
  return {
    active_operations: 0,
    computer_id: "comp-1",
    display_name: "Studio Mac",
    runtimes: [
      {
        models: [
          { id: "claude-opus-4-6", is_default: true, label: "Claude Opus 4.6" },
        ],
        status: "ready",
        type: "claude",
      },
      {
        models: [
          {
            id: "localmodels-library/qwen3-coder-30b",
            label: "Qwen3 Coder 30B",
          },
        ],
        status: "ready",
        type: "pi",
      },
      {
        models: [
          {
            allowed_reasoning_effort: ["low", "medium", "high"],
            default_reasoning_effort: "medium",
            id: "gpt-5.4",
            is_default: true,
            label: "GPT-5.4",
          },
        ],
        status: "ready",
        type: "codex",
      },
      {
        models: [
          { id: "gemini-2.5-pro", is_default: true, label: "Gemini 2.5 Pro" },
        ],
        status: "ready",
        type: "gemini",
      },
    ],
    status: "online",
    upgrade_required: false,
    workspace_grants: [
      { grant_id: "grant-1", label: "Workspace", mode: "workspace-write" },
    ],
  };
}

function makeFailedRun(
  overrides: Partial<TeamHubRunStatus> = {},
): TeamHubRunStatus {
  return {
    agent: { display_name: "Sol", id: AGENT_ID, kind: "agent" },
    created_at: "2026-12-23T12:00:05Z",
    failure: { code: "rate_limited", runtime_type: "claude" },
    finished_at: "2026-12-23T12:00:09Z",
    id: "rs-fail-1",
    replied: false,
    revision: 2,
    room_id: ROOM_ID,
    run_id: "run-fail-1",
    status: "aborted",
    updated_at: "2026-12-23T12:00:09Z",
    ...overrides,
  };
}

function makePromptMessage(
  text = "Draft the Q4 launch checklist",
): TeamHubMessage {
  return {
    attachments: [],
    author: {
      display_name: "Alice",
      id: HUMAN_ID,
      kind: "human",
      tenant_id: TENANT_ID,
    },
    created_at: "2026-12-23T12:00:00Z",
    id: "msg-user-1",
    message_kind: "conversation",
    raw_message: text,
    room_id: ROOM_ID,
    segments: [{ content: text, type: "text" }],
    tenant_id: TENANT_ID,
  };
}

function seedLocalModels(
  queryClient: QueryClient,
  state: "loaded" | "idle" | "absent",
) {
  const view: LocalModelsView = {
    available: true,
    computer: {
      computer_id: "comp-1",
      display_name: "Studio Mac",
      status: "online",
    },
    models: [
      {
        model: {
          context_tokens: 32768,
          display_name: "Qwen3 Coder 30B",
          engine: "omlx",
          id: "qwen3-coder-30b",
          name: "Qwen3 Coder 30B",
          pi_model: "localmodels-library/qwen3-coder-30b",
          quant: "Q4_K_M",
          state,
        } as unknown as LocalModelsView["models"][number]["model"],
        used_by: [],
      },
    ],
    pools: [],
    viewer_is_owner: true,
  } as unknown as LocalModelsView;
  queryClient.setQueryData(localModelsQueryKey(TENANT_ID, "comp-1"), view);
}

function renderStrip(options: {
  airgapEnabled?: boolean;
  localModelState?: "loaded" | "idle" | "absent";
  overrides?: Partial<ModelRecoveryStripProps>;
  patchHandler?: (args: {
    body: unknown;
    params: Record<string, string>;
  }) => unknown;
}) {
  const runtime = createTestTeamHubRuntime();
  const patchSpy = vi.fn(
    options.patchHandler ??
      (({ body }: { body: unknown }) => ({
        ...makeAgent(),
        configuration_revision: 8,
        runtime: (body as TeamHubTenantAgentUpdateInput).runtime!,
      })),
  );
  const presenceSpy = vi.fn(() => undefined);
  runtime.server.on(
    "PATCH",
    "/v0/tenants/{tenantId}/agents/{agentId}",
    patchSpy,
  );
  runtime.server.on("POST", "/v0/rooms/{roomId}/presence", presenceSpy);

  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  if (options.localModelState) {
    seedLocalModels(queryClient, options.localModelState);
  }

  const onResendPrompt = vi.fn().mockResolvedValue(undefined);
  const onOpenModelSwitcher = vi.fn();
  const onOpenLocalModels = vi.fn();

  const props: ModelRecoveryStripProps = {
    agentWorking: false,
    client: runtime.client,
    computers: [makeComputer()],
    currentActorId: HUMAN_ID,
    directAgentRegistration: makeAgent(),
    onOpenLocalModels,
    onOpenModelSwitcher,
    onResendPrompt,
    orderedMessages: [makePromptMessage()],
    room: makeRoom(),
    runStatuses: [makeFailedRun()],
    tenantId: TENANT_ID,
    ...options.overrides,
  };

  const result = render(
    <QueryClientProvider client={queryClient}>
      <AirgapProvider
        initialState={{
          available: true,
          enabled: options.airgapEnabled ?? false,
        }}
      >
        <ModelRecoveryStrip {...props} />
      </AirgapProvider>
    </QueryClientProvider>,
  );

  return {
    ...result,
    onOpenLocalModels,
    onOpenModelSwitcher,
    onResendPrompt,
    patchSpy,
    queryClient,
    runtime,
  };
}

describe("ModelRecoveryStrip", () => {
  afterEach(() => {
    resetLanguageForTest();
  });

  it("switches model with source_room_id, resends the last prompt, and enforces a synchronous re-entrancy lock on rapid clicks", async () => {
    let resolvePatch!: (value: unknown) => void;
    const { onResendPrompt, patchSpy } = renderStrip({
      localModelState: "loaded",
      patchHandler: () =>
        new Promise((resolve) => {
          resolvePatch = resolve;
        }),
    });

    const strip = screen.getByTestId("model-recovery-strip");
    expect(strip).toBeVisible();

    const localChip = screen.getByTestId(
      "model-recovery-chip-pi:localmodels-library/qwen3-coder-30b",
    );
    const codexChip = screen.getByTestId("model-recovery-chip-codex:gpt-5.4");

    // Rapid double-click and click on second chip while in-flight must only trigger 1 PATCH and 1 resend.
    fireEvent.click(localChip);
    fireEvent.click(localChip);
    fireEvent.click(codexChip);

    await waitFor(() => expect(patchSpy).toHaveBeenCalledTimes(1));
    expect(patchSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.objectContaining({
          expected_configuration_revision: 7,
          runtime: expect.objectContaining({
            model: "localmodels-library/qwen3-coder-30b",
            placement: expect.objectContaining({
              computer_id: "comp-1",
              runtime_type: "pi",
              type: "local",
              workspace_grant_id: "grant-1",
            }),
          }),
          source_room_id: ROOM_ID,
        }),
        params: { agentId: AGENT_ID, tenantId: TENANT_ID },
      }),
    );

    await act(async () => {
      resolvePatch({
        ...makeAgent(),
        configuration_revision: 8,
        runtime: {
          model: "localmodels-library/qwen3-coder-30b",
          placement: {
            computer_id: "comp-1",
            runtime_type: "pi",
            type: "local",
            workspace_grant_id: "grant-1",
          },
        },
      });
    });

    await waitFor(() => expect(onResendPrompt).toHaveBeenCalledTimes(1));
    expect(onResendPrompt).toHaveBeenCalledWith(
      "Draft the Q4 launch checklist",
    );
    // Strip collapses automatically after successful switch + resend.
    await waitFor(() =>
      expect(screen.queryByTestId("model-recovery-strip")).toBeNull(),
    );
  });

  it("supports Switch only mode without resending the last prompt", async () => {
    const { onResendPrompt, patchSpy } = renderStrip({
      localModelState: "loaded",
    });

    fireEvent.click(screen.getByTestId("model-recovery-mode-only"));
    fireEvent.click(screen.getByTestId("model-recovery-chip-codex:gpt-5.4"));

    await waitFor(() => expect(patchSpy).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(screen.queryByTestId("model-recovery-strip")).toBeNull(),
    );
    expect(onResendPrompt).not.toHaveBeenCalled();
  });

  it("keeps strip visible with plain-language error when model switch fails", async () => {
    const { onResendPrompt } = renderStrip({
      localModelState: "loaded",
      patchHandler: () => {
        throw new Error("HTTP 503 upstream failure");
      },
    });

    fireEvent.click(screen.getByTestId("model-recovery-chip-codex:gpt-5.4"));

    const alert = await screen.findByTestId("model-recovery-error");
    expect(alert).toBeVisible();
    expect(alert.textContent).not.toMatch(/503|upstream/i);
    expect(screen.getByTestId("model-recovery-strip")).toBeVisible();
    expect(onResendPrompt).not.toHaveBeenCalled();
  });

  it("enforces Air-Gap local-only guard with 0 cloud options, 0 extra fetches, and Open Local Models CTA when empty", () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    try {
      const first = renderStrip({
        airgapEnabled: true,
        localModelState: "loaded",
      });
      const chips = screen.getAllByRole("button", { name: /Qwen3 Coder 30B/i });
      expect(chips).toHaveLength(1);
      expect(
        screen.queryByTestId("model-recovery-chip-codex:gpt-5.4"),
      ).toBeNull();
      expect(
        screen.queryByTestId("model-recovery-chip-gemini:gemini-2.5-pro"),
      ).toBeNull();
      expect(fetchSpy).not.toHaveBeenCalled();
      first.unmount();

      // When Air-Gap has 0 ready local models, offer Open Local Models guidance button.
      const second = renderStrip({
        airgapEnabled: true,
        localModelState: "absent",
        overrides: {
          runStatuses: [
            makeFailedRun({
              failure: { code: "airgap_cloud_model_blocked" },
            }),
          ],
        },
      });
      const openModelsBtn = screen.getByTestId(
        "model-recovery-open-local-models",
      );
      expect(openModelsBtn).toBeVisible();
      fireEvent.click(openModelsBtn);
      expect(second.onOpenLocalModels).toHaveBeenCalledTimes(1);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("explicitly discloses Cloud · <Provider> when a local model fails and never auto-switches", () => {
    const { patchSpy } = renderStrip({
      localModelState: "absent",
      overrides: {
        directAgentRegistration: makeAgent({
          runtime: {
            model: "localmodels-library/qwen3-coder-30b",
            placement: {
              computer_id: "comp-1",
              runtime_type: "pi",
              type: "local",
              workspace_grant_id: "grant-1",
            },
          },
        }),
        runStatuses: [
          makeFailedRun({
            failure: { code: "local_model_unavailable", runtime_type: "pi" },
          }),
        ],
      },
    });

    expect(screen.getByTestId("model-recovery-cloud-disclosure")).toBeVisible();
    const codexChip = screen.getByTestId("model-recovery-chip-codex:gpt-5.4");
    expect(codexChip).toHaveAttribute("data-cloud-disclosure", "true");
    expect(codexChip).toHaveTextContent("Cloud · OpenAI");
    // Must never switch silently on render.
    expect(patchSpy).not.toHaveBeenCalled();
  });

  it("dismisses for current failed turn and triggers More models switcher", () => {
    const { onOpenModelSwitcher } = renderStrip({ localModelState: "loaded" });

    fireEvent.click(screen.getByTestId("model-recovery-more-models"));
    expect(onOpenModelSwitcher).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId("model-recovery-dismiss"));
    expect(screen.queryByTestId("model-recovery-strip")).toBeNull();
  });

  it("keeps both English and zh-CN copy completely free of forbidden developer jargon", async () => {
    await setLanguage("zh-CN");
    const forbiddenJargon =
      /\b(?:429|rate_limit|provider|fallback|timeout|http|502|503|401|oom|byok|api\s+key)\b/i;

    for (const [key, msg] of Object.entries(modelRecoveryLingerxMessages)) {
      const sourceText = (
        typeof msg.source === "string"
          ? msg.source
          : Object.values(msg.source).join(" ")
      ).replace(/\{\w+\}/g, "");
      expect(sourceText, `en.${key}`).not.toMatch(forbiddenJargon);
    }

    for (const [key, value] of Object.entries(zhCnShard.modelRecoveryLingerx)) {
      const text = (
        typeof value === "string" ? value : Object.values(value).join(" ")
      ).replace(/\{\w+\}/g, "");
      expect(text, `zh-CN.${key}`).not.toMatch(forbiddenJargon);
      expect(text, `zh-CN.${key} no polite you`).not.toContain("\u60a8");
      expect(text, `zh-CN.${key} no ASCII ellipsis`).not.toContain("...");
    }
  });
});
