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

import { LocalVaultsPanel } from "./local-vaults-panel";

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
});
