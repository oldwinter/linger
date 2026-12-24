import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { HubSearchDrawer } from "./hub-search-drawer";
import {
  localModelsHubSearchPath,
  type LocalModelsHubSearchResponse,
} from "./local-models-queries";
import { localCustomModelsPath } from "./multi-angle/custom-models-queries";

const GiB = 1024 ** 3;
const tenantId = "tenant-northstar";
const computerId = "computer-mac-24";

afterEach(() => {
  cleanup();
  resetLanguageForTest();
});

function makeHubSearchResponse(
  overrides?: Partial<LocalModelsHubSearchResponse>,
): LocalModelsHubSearchResponse {
  return {
    computer_id: computerId,
    online: true,
    supported: true,
    query: "Qwen3",
    hub: "all",
    format: "auto",
    platform: "darwin",
    arch: "arm64",
    supported_formats: ["omlx", "mlx", "gguf"],
    memory_budget: {
      total_bytes: 24 * GiB,
      safe_budget_bytes: 15 * GiB,
      comfortable_bytes: 12 * GiB,
      system_reserve_bytes: 9 * GiB,
      constrained_24gb: true,
    },
    results: [
      {
        hub: "huggingface",
        repo_id: "mlx-community/Qwen3-8B-4bit",
        title: "Qwen3-8B-4bit",
        owner: "mlx-community",
        format: "mlx",
        quantization: "4bit",
        estimated_memory_bytes: 5.4 * GiB,
        downloads: 184_000,
        likes: 920,
        url: "https://huggingface.co/mlx-community/Qwen3-8B-4bit",
        fit: "fits_comfortably",
        compatible: true,
        gated: false,
        license: "apache-2.0",
      },
      {
        hub: "modelscope",
        repo_id: "Qwen/Qwen3-14B-GGUF",
        title: "Qwen3-14B-GGUF",
        owner: "Qwen",
        format: "gguf",
        quantization: "Q4_K_M",
        estimated_memory_bytes: 13.8 * GiB,
        downloads: 42_500,
        likes: 310,
        url: "https://modelscope.cn/models/Qwen/Qwen3-14B-GGUF",
        fit: "tight_fit",
        compatible: true,
        gated: false,
      },
      {
        hub: "huggingface",
        repo_id: "mlx-community/Qwen3-32B-8bit",
        title: "Qwen3-32B-8bit",
        owner: "mlx-community",
        format: "mlx",
        quantization: "8bit",
        estimated_memory_bytes: 34 * GiB,
        downloads: 12_100,
        likes: 180,
        url: "javascript:alert(1)",
        fit: "exceeds_budget",
        compatible: true,
        gated: true,
      },
    ],
    warnings: [],
    ...overrides,
  };
}

function renderDrawer(
  runtime: ReturnType<typeof createTestTeamHubRuntime>,
  open = true,
  onClose = vi.fn(),
) {
  runtime.server.on("GET", localCustomModelsPath, () => ({
    computer_id: computerId,
    online: true,
    models: [],
  }));
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return {
    onClose,
    ...render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <HubSearchDrawer
            client={runtime.client}
            computerId={computerId}
            onClose={onClose}
            open={open}
            tenantId={tenantId}
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    ),
  };
}

describe("HubSearchDrawer", () => {
  it("renders host 24GB memory budget strip, fit grading badges, source/format toggles, and safe external links", async () => {
    const runtime = createTestTeamHubRuntime();
    const seenQueries: {
      hub?: string;
      format?: string;
      q?: string;
    }[] = [];

    runtime.server.on("GET", localModelsHubSearchPath, ({ query }) => {
      const q = query.get("q") ?? "";
      const hub = query.get("hub") ?? "all";
      const format = query.get("format") ?? "auto";
      seenQueries.push({ format, hub, q });
      return makeHubSearchResponse({
        format: format as LocalModelsHubSearchResponse["format"],
        hub: hub as LocalModelsHubSearchResponse["hub"],
        query: q,
        warnings:
          hub === "modelscope"
            ? [
                {
                  code: "RATE_LIMITED",
                  detail: "ModelScope throttled",
                  hub: "modelscope",
                },
              ]
            : [],
      });
    });

    const { baseElement } = renderDrawer(runtime);

    await waitFor(() => {
      expect(screen.getByText("mlx-community/Qwen3-8B-4bit")).toBeVisible();
    });

    // Host 24 GB memory budget strip
    expect(baseElement.querySelector("[data-hub-memory-budget]")).toBeVisible();
    expect(screen.getByText("24 GB Guard")).toBeVisible();
    expect(
      screen.getByRole("group", { name: "Model fit guide" }),
    ).toBeVisible();
    expect(screen.getByText("Model limit · 15 GB")).toBeVisible();
    expect(screen.getByText("Comfortable fit ≤ 12 GB")).toBeVisible();
    expect(screen.queryByText(/Available for LLM/u)).toBeNull();

    // 24GB Fit Grading badges
    expect(
      baseElement.querySelector('[data-hub-fit-badge="fits_comfortably"]'),
    ).toHaveTextContent("Fits comfortably");
    expect(
      baseElement.querySelector('[data-hub-fit-badge="tight_fit"]'),
    ).toHaveTextContent("Tight fit");
    expect(
      baseElement.querySelector('[data-hub-fit-badge="exceeds_budget"]'),
    ).toHaveTextContent("Exceeds budget");
    expect(screen.getByText("Gated")).toBeVisible();

    // Unsafe javascript: URL must NOT render an anchor tag, while https:// links open safely.
    const links = screen.getAllByRole("link", { name: /Open/u });
    expect(links).toHaveLength(2);
    expect(links[0]).toHaveAttribute(
      "href",
      "https://huggingface.co/mlx-community/Qwen3-8B-4bit",
    );
    expect(links[0]).toHaveAttribute("rel", "noopener noreferrer");

    // Toggle source to ModelScope and format to GGUF; verify query params & warning banner.
    fireEvent.click(
      baseElement.querySelector('[data-hub-source="modelscope"]')!,
    );
    fireEvent.click(baseElement.querySelector('[data-hub-format="gguf"]')!);

    await waitFor(() => {
      expect(screen.getByText(/ModelScope throttled/u)).toBeVisible();
    });
    expect(
      seenQueries.some(
        (entry) => entry.hub === "modelscope" && entry.format === "gguf",
      ),
    ).toBe(true);

    // Quick query chip updates submitted search term.
    fireEvent.click(screen.getByRole("button", { name: "Gemma 3" }));
    await waitFor(() => {
      expect(seenQueries.some((entry) => entry.q === "Gemma 3")).toBe(true);
    });
  });

  it("renders offline and unsupported messages cleanly without crashing", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", localModelsHubSearchPath, () =>
      makeHubSearchResponse({
        memory_budget: undefined,
        online: false,
        results: [],
      }),
    );

    const { unmount } = renderDrawer(runtime);
    await waitFor(() => {
      expect(screen.getByText(/This computer is offline/u)).toBeVisible();
    });
    unmount();

    const runtime2 = createTestTeamHubRuntime();
    runtime2.server.on("GET", localModelsHubSearchPath, () =>
      makeHubSearchResponse({
        memory_budget: undefined,
        online: true,
        results: [],
        supported: false,
      }),
    );
    renderDrawer(runtime2);
    await waitFor(() => {
      expect(
        screen.getByText(/Update Local Computer to browse/u),
      ).toBeVisible();
    });
  });

  it("localizes structured hub search errors in zh-CN instead of dumping raw Go URL errors (#1756)", async () => {
    await setLanguage("zh-CN");

    const cases: readonly {
      readonly code: string;
      readonly expected: string;
      readonly status: number;
    }[] = [
      {
        code: "HUB_SEARCH_NETWORK_BLOCKED",
        expected: zhCN.localModels.hubSearchErrorNetworkBlocked,
        status: 502,
      },
      {
        code: "AIRGAP_BLOCKED",
        expected: zhCN.localModels.hubSearchErrorAirgap,
        status: 409,
      },
      {
        code: "HUB_SEARCH_AIRGAP_BLOCKED",
        expected: zhCN.localModels.hubSearchErrorAirgap,
        status: 409,
      },
      {
        code: "HUB_SEARCH_RATE_LIMITED",
        expected: zhCN.localModels.hubSearchErrorRateLimited,
        status: 429,
      },
      {
        code: "HUB_SEARCH_TIMEOUT",
        expected: zhCN.localModels.hubSearchErrorTimeout,
        status: 504,
      },
      {
        code: "HUB_SEARCH_UPSTREAM_FAILED",
        expected: zhCN.localModels.hubSearchErrorUpstream,
        status: 502,
      },
    ];

    for (const testCase of cases) {
      const runtime = createTestTeamHubRuntime();
      runtime.server.on("GET", localModelsHubSearchPath, () =>
        teamHubErrorResponse(
          testCase.status,
          testCase.code,
          'modelscope: Put "https://modelscope.cn/api/v1/dolphin/models": hub dial to a private address is not allowed',
        ),
      );
      const { unmount } = renderDrawer(runtime);
      const banner = await screen.findByTestId("hub-search-error");
      expect(banner).toHaveTextContent(testCase.expected);
      expect(banner.textContent).not.toContain('Put "https://modelscope.cn');
      unmount();
    }
  });
});
