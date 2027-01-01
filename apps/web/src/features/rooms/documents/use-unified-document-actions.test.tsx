import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { TeamHubDocument } from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { useUnifiedDocumentActions } from "./use-unified-document-actions";

afterEach(() => {
  vi.restoreAllMocks();
});

const DOC: TeamHubDocument = {
  capabilities: {
    comment: true,
    delete: true,
    duplicate: true,
    edit: true,
    export: true,
    rename: true,
    share: true,
  },
  created_at: "2026-12-30T10:00:00Z",
  current_version: {
    content_type: "text/markdown",
    created_at: "2026-12-30T10:00:00Z",
    document_id: "doc-1",
    id: "ver-1",
    size_bytes: 42,
    version_number: 1,
  },
  draft_capability: "none",
  format: "markdown",
  from: [],
  id: "doc-1",
  owner: {
    display_name: "Alex",
    handle: "@alex",
    id: "actor-1",
    kind: "human",
  },
  representation_format: "markdown",
  status: "active",
  tenant_id: "tenant-1",
  title: "Runbook",
  updated_at: "2026-12-30T10:00:00Z",
} as unknown as TeamHubDocument;

function createWrapper(queryClient: QueryClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
  };
}

describe("useUnifiedDocumentActions sync locks and error sanitization", () => {
  it("blocks same-tick double duplicate, handles 200 OK null without leaking TypeError, and allows retry", async () => {
    const runtime = createTestTeamHubRuntime();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const closeSession = vi.fn();
    const navigate = vi.fn();
    let postCount = 0;
    let releaseFirst!: () => void;

    runtime.server.on(
      "POST",
      "/v0/documents/{documentId}/duplicates",
      async () => {
        postCount += 1;
        if (postCount === 1) {
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
          return new Response("null", {
            headers: { "Content-Type": "application/json" },
            status: 200,
          });
        }
        return { ...DOC, id: "doc-copy-2" };
      },
    );

    const { result } = renderHook(
      () =>
        useUnifiedDocumentActions({
          client: runtime.client,
          closeSession,
          document: DOC,
          navigate,
          queryClient,
          tenantId: "tenant-1",
        }),
      { wrapper: createWrapper(queryClient) },
    );

    // Same-tick double invocation fires strictly 1 POST.
    let p1!: Promise<void>;
    let p2!: Promise<void>;
    act(() => {
      p1 = result.current.duplicateDocument();
      p2 = result.current.duplicateDocument();
    });
    await waitFor(() => expect(postCount).toBe(1));
    releaseFirst();
    await act(async () => {
      await Promise.all([p1, p2]);
    });

    expect(postCount).toBe(1);
    expect(closeSession).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
    expect(result.current.documentActionError).toBe(
      "The Document could not be duplicated.",
    );
    expect(result.current.documentActionError).not.toMatch(
      /TypeError|Cannot read properties/i,
    );

    // Lock released -> retry succeeds and navigates cleanly.
    await act(async () => {
      await result.current.duplicateDocument();
    });
    expect(postCount).toBe(2);
    expect(closeSession).toHaveBeenCalledTimes(1);
    expect(navigate).toHaveBeenCalledWith("/t/tenant-1/documents/doc-copy-2");
  });

  it("blocks same-tick double trash, redacts ENOENT/socket details, preserves domain errors, and unlocks for retry", async () => {
    const runtime = createTestTeamHubRuntime();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const closeSession = vi.fn();
    const navigate = vi.fn();
    let deleteCount = 0;
    let releaseFirst!: () => void;

    runtime.server.on("DELETE", "/v0/documents/{documentId}", async () => {
      deleteCount += 1;
      if (deleteCount === 1) {
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
        return teamHubErrorResponse(
          500,
          "STORAGE_UNAVAILABLE",
          "ENOENT: open /var/run/secret.sock",
        );
      }
      if (deleteCount === 2) {
        return teamHubErrorResponse(
          409,
          "CONFLICT",
          "Document is locked by administrator.",
        );
      }
      return undefined;
    });

    const { result } = renderHook(
      () =>
        useUnifiedDocumentActions({
          client: runtime.client,
          closeSession,
          document: DOC,
          navigate,
          queryClient,
          tenantId: "tenant-1",
        }),
      { wrapper: createWrapper(queryClient) },
    );

    let p1!: Promise<void>;
    let p2!: Promise<void>;
    act(() => {
      p1 = result.current.trashDocument();
      p2 = result.current.trashDocument();
    });
    await waitFor(() => expect(deleteCount).toBe(1));
    releaseFirst();
    await act(async () => {
      await Promise.all([p1, p2]);
    });

    expect(deleteCount).toBe(1);
    expect(result.current.trashError).toBe(
      "The Document could not be moved to trash.",
    );
    expect(result.current.trashError).not.toMatch(/ENOENT|secret\.sock/i);

    // 2nd attempt: clean domain error is preserved.
    await act(async () => {
      await result.current.trashDocument();
    });
    expect(deleteCount).toBe(2);
    expect(result.current.trashError).toBe(
      "Document is locked by administrator.",
    );

    // 3rd attempt: succeeds and navigates back to library.
    await act(async () => {
      await result.current.trashDocument();
    });
    expect(deleteCount).toBe(3);
    expect(closeSession).toHaveBeenCalledTimes(1);
    expect(navigate).toHaveBeenCalledWith("/t/tenant-1/library", {
      replace: true,
    });
  });

  it("blocks same-tick double export and sanitizes TypeError/ENOENT errors", async () => {
    const runtime = createTestTeamHubRuntime();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    let downloadCalls = 0;
    let releaseFirst!: () => void;

    runtime.server.on(
      "GET",
      "/v0/documents/{documentId}/downloads",
      async () => {
        downloadCalls += 1;
        if (downloadCalls === 1) {
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
          return teamHubErrorResponse(
            500,
            "STORAGE_UNAVAILABLE",
            "ENOENT: open /var/run/secret.sock",
          );
        }
        throw new TypeError("Cannot read properties of null (reading 'blob')");
      },
    );

    const { result } = renderHook(
      () =>
        useUnifiedDocumentActions({
          client: runtime.client,
          closeSession: vi.fn(),
          document: DOC,
          navigate: vi.fn(),
          queryClient,
          tenantId: "tenant-1",
        }),
      { wrapper: createWrapper(queryClient) },
    );

    let p1!: Promise<void>;
    let p2!: Promise<void>;
    act(() => {
      p1 = result.current.exportDocument();
      p2 = result.current.exportDocument();
    });
    await waitFor(() => expect(downloadCalls).toBe(1));
    releaseFirst();
    await act(async () => {
      await Promise.all([p1, p2]);
    });

    expect(downloadCalls).toBe(1);
    expect(result.current.exportError).toBe(
      "The Document could not be exported.",
    );
    expect(result.current.exportError).not.toMatch(/ENOENT|secret\.sock/i);

    await act(async () => {
      await result.current.exportDocument();
    });
    expect(downloadCalls).toBe(2);
    expect(result.current.exportError).toBe(
      "The Document could not be exported.",
    );
    expect(result.current.exportError).not.toMatch(/TypeError|Cannot read/i);
  });
});
