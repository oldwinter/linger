import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { PropsWithChildren } from "react";
import { describe, expect, it, vi } from "vitest";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { useComposerDocumentOptions } from "./use-composer-document-options";

function wrapper({ children }: PropsWithChildren) {
  return (
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      {children}
    </QueryClientProvider>
  );
}

describe("Composer Document catalog", () => {
  it("loads the catalog when the picker opens, without blocking an ordinary draft", async () => {
    const runtime = createTestTeamHubRuntime();
    const listLibraryDocuments = vi.fn(() => ({
      items: [],
      page: { has_more: false },
    }));
    runtime.server.on("GET", "/v0/library/documents", listLibraryDocuments);
    const { result } = renderHook(
      () =>
        useComposerDocumentOptions({
          accountId: "account",
          roomId: "room",
          client: runtime.client,
          draftDocumentIds: [],
          roomDocuments: [],
          tenantId: "tenant",
        }),
      { wrapper },
    );
    expect(listLibraryDocuments).not.toHaveBeenCalled();
    expect(result.current.draftDocumentIssues.size).toBe(0);
    act(() => result.current.onDocumentQueryChange(""));
    await waitFor(() => expect(listLibraryDocuments).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(result.current.shareableDocuments.isSuccess).toBe(true),
    );
    act(() => result.current.onDocumentQueryChange(null));
    act(() => result.current.onDocumentQueryChange(""));
    expect(listLibraryDocuments).toHaveBeenCalledTimes(1);
  });

  it("loads the next shareable page when the list reaches its end", async () => {
    const runtime = createTestTeamHubRuntime();
    const document = (id: string) => ({
      capabilities: { manage: true },
      from: [],
      id,
      tenant_id: "tenant",
      title: id,
      updated_at: "2026-11-26T00:00:00Z",
    });
    runtime.server.on("GET", "/v0/library/documents", ({ query }) =>
      query.get("cursor") === "next"
        ? { items: [document("second")], page: { has_more: false } }
        : {
            items: [document("first")],
            page: { has_more: true, next_cursor: "next" },
          },
    );
    const { result } = renderHook(
      () =>
        useComposerDocumentOptions({
          accountId: "account",
          roomId: "room",
          client: runtime.client,
          draftDocumentIds: [],
          roomDocuments: [],
          tenantId: "tenant",
        }),
      { wrapper },
    );
    act(() => result.current.onDocumentQueryChange(""));
    await waitFor(() =>
      expect(result.current.documents.map(({ id }) => id)).toEqual(["first"]),
    );
    act(() => result.current.onLoadMoreDocuments());
    await waitFor(() =>
      expect(result.current.documents.map(({ id }) => id)).toEqual([
        "first",
        "second",
      ]),
    );
    // The last page has nothing after it.
    act(() => result.current.onLoadMoreDocuments());
    expect(
      runtime.server.requestsTo("GET", "/v0/library/documents"),
    ).toHaveLength(2);
  });

  it("isolates late draft lookups by Room and Account even for the same ID", async () => {
    const runtime = createTestTeamHubRuntime();
    let resolve!: (value: unknown) => void;
    const stale = new Promise((done) => {
      resolve = done;
    });
    const doc = { id: "doc", tenant_id: "tenant" };
    const lookup = vi
      .fn()
      .mockReturnValueOnce(stale)
      .mockReturnValueOnce({ ...doc, title: "Room B" })
      .mockReturnValueOnce({ ...doc, title: "Account B" });
    runtime.server.on("GET", "/v0/documents/{documentId}", lookup);
    const { result, rerender } = renderHook(
      (scope) =>
        useComposerDocumentOptions({
          ...scope,
          client: runtime.client,
          draftDocumentIds: ["doc", "doc"],
          roomDocuments: [],
          tenantId: "tenant",
        }),
      { wrapper, initialProps: { accountId: "a", roomId: "a" } },
    );
    await waitFor(() => expect(lookup).toHaveBeenCalledOnce());
    expect(result.current.draftDocumentIssues.get("doc")?.kind).toBe("loading");
    rerender({ accountId: "a", roomId: "b" });
    await waitFor(() =>
      expect(result.current.documents[0]?.title).toBe("Room B"),
    );
    rerender({ accountId: "b", roomId: "b" });
    await waitFor(() =>
      expect(result.current.documents[0]?.title).toBe("Account B"),
    );
    await act(async () => resolve({ ...doc, title: "Room A" }));
    expect(result.current.documents[0]?.title).toBe("Account B");
    expect(lookup).toHaveBeenCalledTimes(3);
  });

  it("resolves references from a restored draft even before the picker opens", async () => {
    let resolve!: (value: unknown) => void;
    const getDocument = vi.fn(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/documents/{documentId}", getDocument);
    const { result } = renderHook(
      () =>
        useComposerDocumentOptions({
          accountId: "account",
          roomId: "room",
          client: runtime.client,
          draftDocumentIds: ["doc"],
          roomDocuments: [],
          tenantId: "tenant",
        }),
      { wrapper },
    );
    expect(result.current.draftDocumentIssues.get("doc")?.kind).toBe("loading");
    await waitFor(() => expect(getDocument).toHaveBeenCalledOnce());
    await act(async () =>
      resolve({ id: "doc", tenant_id: "tenant", title: "Restored" }),
    );
    await waitFor(() =>
      expect(result.current.draftDocumentIssues.size).toBe(0),
    );
    expect(result.current.documents).toEqual([
      expect.objectContaining({ id: "doc" }),
    ]);
    expect(
      runtime.server.requestsTo("GET", "/v0/library/documents"),
    ).toHaveLength(0);
  });

  it("handles page: null and items: null from shareable documents without crashing", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/library/documents", () => ({
      items: [],
      page: null,
    }));
    const { result } = renderHook(
      () =>
        useComposerDocumentOptions({
          accountId: "account",
          roomId: "room",
          client: runtime.client,
          draftDocumentIds: [],
          roomDocuments: [],
          tenantId: "tenant",
        }),
      { wrapper },
    );

    act(() => result.current.onDocumentQueryChange(""));
    await waitFor(() =>
      expect(result.current.shareableDocuments.isSuccess).toBe(true),
    );
    expect(result.current.shareableDocuments.hasNextPage).toBe(false);
    expect(result.current.documents).toEqual([]);

    act(() => result.current.onLoadMoreDocuments());
    expect(
      runtime.server.requestsTo("GET", "/v0/library/documents"),
    ).toHaveLength(1);
  });

  it("filters null items and handles null search results gracefully", async () => {
    const runtime = createTestTeamHubRuntime();
    const validDoc = {
      capabilities: { manage: true },
      from: [null, { binding_kind: "room" }],
      id: "doc-valid",
      tenant_id: "tenant",
      title: "Valid Doc",
      updated_at: "2026-12-26T00:00:00Z",
    };
    runtime.server
      .on("GET", "/v0/library/documents", () => ({
        items: [null, validDoc],
        page: null,
      }))
      .on("GET", "/v0/library/documents/search", () => ({
        items: null,
      }));
    const { result } = renderHook(
      () =>
        useComposerDocumentOptions({
          accountId: "account",
          roomId: "room",
          client: runtime.client,
          draftDocumentIds: [],
          roomDocuments: [],
          tenantId: "tenant",
        }),
      { wrapper },
    );

    act(() => result.current.onDocumentQueryChange("valid"));
    await waitFor(() =>
      expect(result.current.shareableDocuments.isSuccess).toBe(true),
    );
    await waitFor(() =>
      expect(
        runtime.server.requestsTo("GET", "/v0/library/documents/search"),
      ).toHaveLength(1),
    );
    expect(result.current.documents.map(({ id }) => id)).toEqual(["doc-valid"]);
  });
});
