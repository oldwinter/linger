// @vitest-environment jsdom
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
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { LocalVaultSearchBox } from "./local-vault-search-box";
import { LocalVaultsPanel } from "./local-vaults-panel";
import type { LocalVaultStatus } from "./types";

afterEach(() => {
  cleanup();
  delete (window as { lingerDesktop?: unknown }).lingerDesktop;
  vi.restoreAllMocks();
});

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe("LocalVaultsPanel synchronous concurrency locks (#1283)", () => {
  it("deduplicates same-frame double-clicks on Reindex and Mount", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;

    const mountDeferred = createDeferred<unknown>();
    const reindexDeferred = createDeferred<unknown>();
    const pickAndMount = vi.fn(() => mountDeferred.promise);
    const reindexSpy = vi.fn(() => reindexDeferred.promise);
    const unmount = vi.fn(async () => ({ ok: true }));
    const list = vi.fn(async () => [
      {
        vault_id: "vault-1",
        vault_name: "notes",
        label: "Engineering Notes",
        is_obsidian_vault: true,
        access_mode: "read_only" as const,
        status: "ready" as const,
        note_count: 12,
        link_count: 4,
        tag_count: 3,
      },
    ]);
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      localVaults: { list, pickAndMount, reindex: reindexSpy, unmount },
    };

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <LocalVaultsPanel showSearchBox={false} tenantId={tenantId} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    await screen.findByText("Engineering Notes");

    // Same-frame double-click on Mount -> single IPC call.
    const mountBtn = document.querySelector(
      '[data-local-vault-mount-btn="true"]',
    ) as HTMLButtonElement;
    fireEvent.click(mountBtn);
    fireEvent.click(mountBtn);
    expect(pickAndMount).toHaveBeenCalledTimes(1);
    mountDeferred.resolve(null);
    await waitFor(() => expect(mountBtn).toBeEnabled());

    // Same-frame double-click on Reindex -> single POST.
    const reindexBtn = document.querySelector(
      '[data-vault-reindex="vault-1"]',
    ) as HTMLButtonElement;
    fireEvent.click(reindexBtn);
    fireEvent.click(reindexBtn);
    await waitFor(() => expect(reindexSpy).toHaveBeenCalledTimes(1));
    reindexDeferred.resolve([]);
    await waitFor(() => expect(reindexBtn).toBeEnabled());
    expect(reindexSpy).toHaveBeenCalledTimes(1);
  });

  it("deduplicates same-frame double-clicks on LocalVaultSearchBox submit and unlocks after reset (#1750)", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const firstSearch = createDeferred<{
      query: string;
      total_hits: number;
      duration_ms: number;
      hits: unknown[];
    }>();
    const secondSearch = createDeferred<{
      query: string;
      total_hits: number;
      duration_ms: number;
      hits: unknown[];
    }>();
    const searchPost = vi
      .fn()
      .mockImplementationOnce(() => firstSearch.promise)
      .mockImplementationOnce(() => secondSearch.promise);

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/local-vaults/search",
      searchPost,
    );

    const vault: LocalVaultStatus = {
      vault_id: "vault-1",
      vault_name: "notes",
      label: "Engineering Notes",
      is_obsidian_vault: true,
      access_mode: "read_only",
      status: "ready",
      note_count: 12,
      chunk_count: 24,
      link_count: 4,
      tag_count: 3,
      index_size_bytes: 1024,
      watcher_mode: "adaptive_stat",
      created_at: "2026-12-13T09:00:00Z",
      updated_at: "2026-12-13T10:00:00Z",
    };

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <LocalVaultSearchBox
            computerId="comp-1"
            tenantId={tenantId}
            vaults={[vault]}
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const input = document.querySelector(
      '[data-local-vault-search-input="true"]',
    ) as HTMLInputElement;
    const submitBtn = document.querySelector(
      '[data-local-vault-search-submit="true"]',
    ) as HTMLButtonElement;

    fireEvent.change(input, { target: { value: "architecture" } });
    // Same-frame double-click on submit must emit strictly 1x POST search.
    fireEvent.click(submitBtn);
    fireEvent.click(submitBtn);

    await waitFor(() => expect(searchPost).toHaveBeenCalledTimes(1));

    // Editing the query resets the in-flight lock so a new search can be issued.
    fireEvent.change(input, { target: { value: "security" } });
    fireEvent.click(submitBtn);
    fireEvent.click(submitBtn);

    await waitFor(() => expect(searchPost).toHaveBeenCalledTimes(2));

    firstSearch.resolve({
      query: "architecture",
      total_hits: 0,
      duration_ms: 2,
      hits: [],
    });
    secondSearch.resolve({
      query: "security",
      total_hits: 1,
      duration_ms: 3,
      hits: [
        {
          vault_id: "vault-1",
          vault_name: "notes",
          is_obsidian_vault: true,
          rel_path: "Security.md",
          title: "Security Notes",
          start_line: 1,
          end_line: 5,
          snippet: "Zero-trust notes.",
          score: -1,
        },
      ],
    });

    expect(await screen.findByText("Security Notes")).toBeVisible();
    expect(searchPost).toHaveBeenCalledTimes(2);
  });
});
