import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { Component, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { HubSearchDrawer } from "./hub-search-drawer";
import {
  localModelsHubSearchPath,
  localModelsHubSearchQueryKey,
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

  class CatchErrorBoundary extends Component<
    { readonly children: ReactNode; readonly onError: (error: Error) => void },
    { readonly hasError: boolean }
  > {
    override state = { hasError: false };

    static getDerivedStateFromError() {
      return { hasError: true };
    }

    override componentDidCatch(error: Error) {
      this.props.onError(error);
    }

    override render() {
      return this.state.hasError ? (
        <div data-testid="caught-render-error">Render crashed</div>
      ) : (
        this.props.children
      );
    }
  }

  it("serializes same-tick double-click and cross-repo clicks on Install to at most 1 concurrent POST and releases lock after success, failure, or close (#3475)", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", localModelsHubSearchPath, () =>
      makeHubSearchResponse(),
    );
    runtime.server.on("GET", localCustomModelsPath, () => ({
      computer_id: computerId,
      online: true,
      models: [],
    }));

    let installCalls = 0;
    let pendingResolvers: Array<(value: unknown) => void> = [];
    let shouldRejectNext = false;

    runtime.server.on("POST", localCustomModelsPath, () => {
      installCalls += 1;
      if (shouldRejectNext) {
        shouldRejectNext = false;
        return Promise.resolve(
          teamHubErrorResponse(
            502,
            "HUB_SEARCH_UPSTREAM_FAILED",
            "upstream temporary failure",
          ),
        );
      }
      return new Promise((resolve) => {
        pendingResolvers.push(resolve);
      });
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { baseElement, rerender } = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <HubSearchDrawer
            client={runtime.client}
            computerId={computerId}
            onClose={vi.fn()}
            open
            tenantId={tenantId}
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText("mlx-community/Qwen3-8B-4bit")).toBeVisible();
    });

    const firstInstallBtn = baseElement.querySelector<HTMLButtonElement>(
      '[data-hub-install-repo="mlx-community/Qwen3-8B-4bit"]',
    );
    const secondInstallBtn = baseElement.querySelector<HTMLButtonElement>(
      '[data-hub-install-repo="Qwen/Qwen3-14B-GGUF"]',
    );
    expect(firstInstallBtn).not.toBeNull();
    expect(secondInstallBtn).not.toBeNull();

    // 1. Same-tick double-click on the same repo must fire exactly 1 POST
    firstInstallBtn!.click();
    firstInstallBtn!.click();

    await waitFor(() => {
      expect(installCalls).toBeGreaterThan(0);
    });
    expect(installCalls).toBe(1);

    // 2. Clicking a second repo while the first install is pending must also stay serialized at 1
    secondInstallBtn!.click();
    fireEvent.click(secondInstallBtn!);
    await Promise.resolve();
    expect(installCalls).toBe(1);

    await waitFor(() => {
      expect(firstInstallBtn).toHaveAttribute(
        "data-hub-install-state",
        "starting",
      );
      expect(firstInstallBtn).toBeDisabled();
      expect(secondInstallBtn).toBeDisabled();
    });

    // 3. Resolve first install -> lock releases cleanly so next install can run
    const resolversBatch1 = pendingResolvers;
    pendingResolvers = [];
    for (const resolve of resolversBatch1) {
      resolve({
        accepted: true,
        computer_id: computerId,
        models: [],
      });
    }

    await waitFor(() => {
      expect(firstInstallBtn).toHaveAttribute(
        "data-hub-install-state",
        "available",
      );
      expect(firstInstallBtn).not.toBeDisabled();
    });

    // 4. Next install rejects -> lock must also release in finally so retry succeeds
    shouldRejectNext = true;
    firstInstallBtn!.click();
    await waitFor(() => {
      expect(installCalls).toBe(2);
    });
    await waitFor(() => {
      expect(firstInstallBtn).not.toBeDisabled();
    });

    // 5. Retry after rejection succeeds and locks synchronously again
    firstInstallBtn!.click();
    firstInstallBtn!.click();
    await waitFor(() => {
      expect(installCalls).toBe(3);
    });

    // 6. Closing and reopening the mounted drawer while an install is pending resets the lock without leaking a stuck ref
    rerender(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <HubSearchDrawer
            client={runtime.client}
            computerId={computerId}
            onClose={vi.fn()}
            open={false}
            tenantId={tenantId}
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    rerender(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <HubSearchDrawer
            client={runtime.client}
            computerId={computerId}
            onClose={vi.fn()}
            open
            tenantId={tenantId}
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const reopenedBtn = await waitFor(() => {
      const btn = baseElement.querySelector<HTMLButtonElement>(
        '[data-hub-install-repo="Qwen/Qwen3-14B-GGUF"]',
      );
      expect(btn).not.toBeNull();
      expect(btn).not.toBeDisabled();
      return btn!;
    });

    reopenedBtn.click();
    await waitFor(() => {
      expect(installCalls).toBe(4);
    });

    for (const resolve of pendingResolvers) {
      resolve({
        accepted: true,
        computer_id: computerId,
        models: [],
      });
    }
  });

  it("filters null and non-object entries in results and sanitizes malformed nested fields without crashing (#3475)", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", localCustomModelsPath, () => ({
      computer_id: computerId,
      online: true,
      models: [null, "bad-custom-entry"],
    }));

    let payloadVariant:
      | "null-in-results"
      | "mixed-malformed"
      | "null-results"
      | "object-results" = "null-in-results";

    runtime.server.on("GET", localModelsHubSearchPath, () => {
      if (payloadVariant === "null-in-results") {
        return {
          computer_id: computerId,
          online: true,
          supported: true,
          query: "Qwen3",
          hub: "all",
          format: "auto",
          results: [null, { hub: "huggingface", repo_id: "test/ok" }],
          warnings: [],
        };
      }
      if (payloadVariant === "null-results") {
        return {
          computer_id: computerId,
          online: true,
          supported: true,
          query: "Qwen3",
          hub: "all",
          format: "auto",
          results: null,
          warnings: null,
        };
      }
      if (payloadVariant === "object-results") {
        return {
          computer_id: computerId,
          online: true,
          supported: true,
          query: "Qwen3",
          hub: "all",
          format: "auto",
          results: { unexpected: true },
          warnings: { bad: true },
        };
      }
      return {
        computer_id: computerId,
        online: true,
        supported: true,
        query: "Qwen3",
        hub: "all",
        format: "auto",
        memory_budget: {
          total_bytes: Number.NaN,
          safe_budget_bytes: 15 * GiB,
          comfortable_bytes: 12 * GiB,
          system_reserve_bytes: 9 * GiB,
          constrained_24gb: "yes",
        },
        results: [
          null,
          undefined,
          42,
          "bad",
          [],
          {},
          { hub: "huggingface", repo_id: "   " },
          {
            hub: "huggingface",
            repo_id: "test/ok",
            title: 123,
            owner: null,
            format: null,
            quantization: 999,
            estimated_memory_bytes: Number.NaN,
            estimated_disk_bytes: Number.POSITIVE_INFINITY,
            downloads: Number.NaN,
            likes: -50,
            url: 123,
            tags: [null, 123, "gguf"],
            compatible_engines: [null, 42, "omlx"],
            fit: "invalid_fit",
            compatible: "yes",
            gated: null,
            license: 404,
          },
          {
            hub: "huggingface",
            repo_id: "test/ok",
            title: "Duplicate Repo Key Test",
            owner: "test",
            format: "gguf",
            downloads: 1200,
            likes: 35,
            url: "javascript:alert(1)",
            fit: "fits_comfortably",
            compatible: true,
            gated: false,
          },
        ],
        warnings: [
          null,
          "bad-warning",
          [],
          { hub: "modelscope", code: "RATE_LIMITED", detail: null },
        ],
      };
    });

    const mountWithBoundary = () => {
      let caughtError: Error | null = null;
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const view = render(
        <CatchErrorBoundary
          onError={(err) => {
            caughtError = err;
          }}
        >
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <HubSearchDrawer
                client={runtime.client}
                computerId={computerId}
                onClose={vi.fn()}
                open
                tenantId={tenantId}
              />
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </CatchErrorBoundary>,
      );
      return {
        ...view,
        getCaughtError: () => caughtError,
      };
    };

    // 1. Exact #3475 repro: results: [null, { hub: "huggingface", repo_id: "test/ok" }]
    const first = mountWithBoundary();
    await waitFor(() => {
      expect(
        first.getCaughtError() !== null ||
          first.baseElement.querySelectorAll("[data-hub-repo]").length > 0,
      ).toBe(true);
    });
    expect(first.getCaughtError()).toBeNull();
    expect(first.baseElement.querySelectorAll("[data-hub-repo]")).toHaveLength(
      1,
    );
    expect(screen.getByText("test/ok")).toBeVisible();
    first.unmount();

    // 2. Full adversarial matrix: [null, undefined, 42, "bad", [], {}, blank repo_id, malformed nested fields, duplicate repo_id]
    payloadVariant = "mixed-malformed";
    const second = mountWithBoundary();
    await waitFor(() => {
      expect(
        second.getCaughtError() !== null ||
          second.baseElement.querySelectorAll("[data-hub-repo]").length > 0,
      ).toBe(true);
    });
    expect(second.getCaughtError()).toBeNull();
    expect(second.baseElement.querySelectorAll("[data-hub-repo]")).toHaveLength(
      2,
    );
    expect(screen.getAllByText("test/ok")).toHaveLength(2);
    expect(screen.queryAllByRole("link", { name: /Open/u })).toHaveLength(0);
    expect(screen.getByText("0 downloads")).toBeVisible();
    expect(screen.getByText("0 likes")).toBeVisible();
    expect(screen.getByText(/RATE_LIMITED/u)).toBeVisible();
    second.unmount();

    // 3. Non-array results: null -> renders empty state without throwing
    payloadVariant = "null-results";
    const renderNull = mountWithBoundary();
    await waitFor(() => {
      expect(renderNull.getCaughtError()).toBeNull();
      expect(
        screen.getByText(/No repositories matched your search/u),
      ).toBeVisible();
    });
    renderNull.unmount();

    // 4. Non-array results: {} -> renders empty state without throwing
    payloadVariant = "object-results";
    const renderObj = mountWithBoundary();
    await waitFor(() => {
      expect(renderObj.getCaughtError()).toBeNull();
      expect(
        screen.getByText(/No repositories matched your search/u),
      ).toBeVisible();
    });
    renderObj.unmount();
  });

  it("defensively sanitizes pre-hydrated unnormalized cache data and deduplicates same-tick search form retries (#3475)", async () => {
    const runtime = createTestTeamHubRuntime();
    let searchHits = 0;
    let pendingSearchResolvers: Array<(value: unknown) => void> = [];

    runtime.server.on("GET", localCustomModelsPath, () => ({
      computer_id: computerId,
      online: true,
      models: [],
    }));
    runtime.server.on("GET", localModelsHubSearchPath, () => {
      searchHits += 1;
      return new Promise((resolve) => {
        pendingSearchResolvers.push(resolve);
      });
    });

    const queryClient = new QueryClient({
      defaultOptions: {
        queries: {
          retry: false,
          staleTime: 60_000,
        },
      },
    });
    // Pre-seed raw unnormalized data directly into QueryClient cache (bypassing queryFn)
    queryClient.setQueryData(
      localModelsHubSearchQueryKey(tenantId, computerId, {
        query: "Qwen3",
        hub: "all",
        format: "auto",
        modality: "all",
        limit: 20,
      }),
      {
        computer_id: computerId,
        online: true,
        supported: true,
        query: "Qwen3",
        hub: "all",
        format: "auto",
        results: [
          null,
          undefined,
          {},
          { hub: "huggingface", repo_id: "test/ok" },
        ],
        warnings: [null],
      },
    );

    let caughtError: Error | null = null;
    const { baseElement } = render(
      <CatchErrorBoundary
        onError={(err) => {
          caughtError = err;
        }}
      >
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <HubSearchDrawer
              client={runtime.client}
              computerId={computerId}
              onClose={vi.fn()}
              open
              tenantId={tenantId}
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </CatchErrorBoundary>,
    );

    await waitFor(() => {
      expect(baseElement.querySelectorAll("[data-hub-repo]")).toHaveLength(1);
    });
    expect(caughtError).toBeNull();
    expect(screen.getByText("test/ok")).toBeVisible();
    expect(searchHits).toBe(0);

    // Same-tick double-submit on the Search form for the current query fires at most 1 refetch
    const form = baseElement.querySelector("form");
    expect(form).not.toBeNull();
    fireEvent.submit(form!);
    fireEvent.submit(form!);

    await waitFor(() => {
      expect(searchHits).toBe(1);
    });

    for (const resolve of pendingSearchResolvers) {
      resolve(makeHubSearchResponse());
    }
    pendingSearchResolvers = [];
  });
});
