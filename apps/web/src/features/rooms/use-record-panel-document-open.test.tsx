import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { expect, it } from "vitest";

import { libraryDocumentsQueryKey } from "@/features/library/library-queries";
import { useLibraryDocuments } from "@/features/library/use-library-folder-level";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { useRecordPanelDocumentOpen } from "./use-record-panel-document-open";

it("refreshes only this tenant's Recent views when a panel open finishes after navigation", async () => {
  const runtime = createTestTeamHubRuntime();
  const client = new QueryClient();
  const week = libraryDocumentsQueryKey("one", "week");
  const other = libraryDocumentsQueryKey("two", "recent");
  const owned = libraryDocumentsQueryKey("one", "owned");
  for (const key of [week, other, owned]) client.setQueryData(key, {});
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>
      <TeamHubRuntimeProvider runtime={runtime}>
        {children}
      </TeamHubRuntimeProvider>
    </QueryClientProvider>
  );
  let finish!: () => void;
  let releaseStaleRead!: () => void;
  const opened = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const staleRead = new Promise<void>((resolve) => {
    releaseStaleRead = resolve;
  });
  let reads = 0;
  runtime.server.on(
    "POST",
    "/v0/documents/{documentId}/recent-open",
    () => opened,
  );
  runtime.server.on("GET", "/v0/library/documents", async () => {
    const stale = ++reads === 1;
    if (stale) await staleRead;
    return { items: stale ? [] : [{ id: "brief" }], page: { has_more: false } };
  });
  const panel = renderHook(() => useRecordPanelDocumentOpen("one"), {
    wrapper,
  });
  act(() => panel.result.current("brief"));
  panel.unmount();
  const recent = renderHook(() => useLibraryDocuments("one", "recent", true), {
    wrapper,
  });
  try {
    await waitFor(() => expect(reads).toBe(1));
    finish();
    await waitFor(() => expect(client.isMutating()).toBe(0));
    releaseStaleRead();
    await waitFor(() => expect(recent.result.current.isSuccess).toBe(true));
    expect(recent.result.current.data?.pages[0]?.items).toEqual([
      { id: "brief" },
    ]);
    expect(client.getQueryState(week)?.isInvalidated).toBe(true);
    expect(client.getQueryState(other)?.isInvalidated).toBe(false);
    expect(client.getQueryState(owned)?.isInvalidated).toBe(false);
  } finally {
    finish();
    releaseStaleRead();
    recent.unmount();
    client.clear();
  }
});
