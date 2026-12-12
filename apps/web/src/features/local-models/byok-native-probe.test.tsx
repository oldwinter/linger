import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { resetLanguageForTest } from "@/i18n/language";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { type ByokDraftState, ByokPanel, initialByokDraft } from "./byok-panel";
import type { ModelSourceStatus } from "./model-source-queries";

const GiB = 1024 ** 3;

function ByokTestHarness({
  runtime,
  status,
}: {
  readonly runtime: ReturnType<typeof createTestTeamHubRuntime>;
  readonly status: ModelSourceStatus;
}) {
  const [draft, setDraft] = useState<ByokDraftState | undefined>(() =>
    initialByokDraft(status),
  );
  const switcher = {
    clearFeedback: vi.fn(),
    failure: undefined,
    pending: undefined,
    request: vi.fn(),
    saveRevision: 0,
  };
  return (
    <TeamHubRuntimeProvider runtime={runtime}>
      <ByokPanel
        computerId="comp-1"
        disabled={false}
        draft={draft}
        onDraftChange={(next) => setDraft(next ?? undefined)}
        status={status}
        switcher={switcher}
        tenantId="tenant-1"
      />
    </TeamHubRuntimeProvider>
  );
}

function renderByok(
  runtime: ReturnType<typeof createTestTeamHubRuntime>,
  status: ModelSourceStatus,
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <ByokTestHarness runtime={runtime} status={status} />
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  resetLanguageForTest();
});

describe("ByokPanel native Ollama, LM Studio, and llama.cpp introspection", () => {
  it("renders Ollama loaded quick-select strip and native model specs after List models and Test", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server
      .on(
        "POST",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/model-source/models",
        () => ({
          detected_backend: "ollama" as const,
          models: [
            {
              id: "qwen3:14b",
              name: "qwen3:14b",
              detected_backend: "ollama" as const,
              state: "loaded" as const,
              loaded_context_window: 32_768,
              max_context_window: 131_072,
              size_bytes: 9 * GiB,
              vram_bytes: 8.5 * GiB,
              quantization: "Q4_K_M",
              architecture: "qwen3",
              parameter_size: "14.8B",
              capabilities: ["completion", "tools", "thinking"],
              expires_at: "2026-12-12T20:00:00Z",
            },
            {
              id: "llama3.2:latest",
              name: "llama3.2:latest",
              detected_backend: "ollama" as const,
              state: "not_loaded" as const,
              size_bytes: 2 * GiB,
              quantization: "Q4_K_M",
              architecture: "llama",
            },
          ],
        }),
      )
      .on(
        "POST",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/model-source/test",
        () => ({
          ok: true,
          detected_backend: "ollama" as const,
          model_info: {
            id: "qwen3:14b",
            detected_backend: "ollama" as const,
            state: "loaded" as const,
            loaded_context_window: 32_768,
            max_context_window: 131_072,
            size_bytes: 9 * GiB,
            vram_bytes: 8.5 * GiB,
            quantization: "Q4_K_M",
            architecture: "qwen3",
            parameter_size: "14.8B",
            capabilities: ["completion", "tools", "thinking"],
          },
        }),
      );

    const status: ModelSourceStatus = {
      mode: "byok",
      runtime: "pi",
      runtime_model: "localmodels-byok",
      byok: {
        configured: true,
        key_saved: false,
        base_url: "http://127.0.0.1:11434",
        path: "/v1",
        endpoint: "/chat/completions",
        protocol: "openai-chat",
        model_id: "qwen3:14b",
      },
    };

    const { container } = renderByok(runtime, status);

    fireEvent.click(screen.getByRole("button", { name: "List models" }));

    expect(await screen.findByText("Loaded in memory on Ollama")).toBeVisible();
    expect(
      container.querySelector('[data-byok-model-detail="qwen3:14b"]'),
    ).toBeVisible();
    expect(screen.getByText("VRAM 8.5 GB · Size 9.0 GB")).toBeVisible();
    expect(screen.getByText("32K loaded / 128K max")).toBeVisible();
    expect(screen.getByText("qwen3 · 14.8B · Q4_K_M")).toBeVisible();
    expect(screen.getByText("tools")).toBeVisible();
    expect(screen.getByText("thinking")).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Test" }));
    await waitFor(() => {
      expect(screen.getByText("Connected")).toBeVisible();
    });
  });

  it("renders LM Studio native metadata and llama.cpp build info cleanly", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/model-source/test",
      () => ({
        ok: true,
        detected_backend: "lmstudio" as const,
        model_info: {
          id: "qwen2.5-coder-14b-instruct",
          detected_backend: "lmstudio" as const,
          state: "loaded" as const,
          loaded_context_window: 32_768,
          max_context_window: 131_072,
          quantization: "Q4_K_M",
          architecture: "qwen2",
          publisher: "lmstudio-community",
          build_info: "b5120-abcdef",
        },
      }),
    );

    const status: ModelSourceStatus = {
      mode: "byok",
      runtime: "pi",
      runtime_model: "localmodels-byok",
      byok: {
        configured: true,
        key_saved: false,
        base_url: "http://127.0.0.1:1234",
        path: "/v1",
        endpoint: "/chat/completions",
        protocol: "openai-chat",
        model_id: "qwen2.5-coder-14b-instruct",
      },
    };

    renderByok(runtime, status);
    fireEvent.click(screen.getByRole("button", { name: "Test" }));

    expect(await screen.findByText("Connected")).toBeVisible();
    expect(screen.getAllByText("LM Studio").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("Loaded")).toBeVisible();
    expect(screen.getByText("32K loaded / 128K max")).toBeVisible();
    expect(
      screen.getByText("qwen2 · Q4_K_M · lmstudio-community"),
    ).toBeVisible();
    expect(screen.getByText("Build: b5120-abcdef")).toBeVisible();
  });
});
