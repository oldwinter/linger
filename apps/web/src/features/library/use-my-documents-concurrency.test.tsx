import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { useMyDocumentsFolderEdits } from "./use-my-documents-folder-edits";
import { useMyDocumentsTreeCreate } from "./use-my-documents-tree-create";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, reject, resolve };
}

function createWrapper(runtime = createTestTeamHubRuntime()) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  function Wrapper({ children }: { children: ReactNode }) {
    return (
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            {children}
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>
    );
  }
  return { queryClient, runtime, Wrapper };
}

describe("Library synchronous useRef concurrency locks (#1194)", () => {
  it("fires only one POST when createFolder is invoked twice synchronously and unlocks in finally", async () => {
    const runtime = createTestTeamHubRuntime();
    let folderPosts = 0;
    const gate = deferred<{
      created_at: string;
      id: string;
      name: string;
      node_kind: "folder";
      sort_key: string;
      updated_at: string;
    }>();

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/me/document-folders",
      async () => {
        folderPosts += 1;
        if (folderPosts === 1) return gate.promise;
        return {
          created_at: "2026-12-10T00:00:00.000Z",
          id: `folder-${folderPosts}`,
          name: `Folder ${folderPosts}`,
          node_kind: "folder" as const,
          sort_key: `folder-${folderPosts}`,
          updated_at: "2026-12-10T00:00:00.000Z",
        };
      },
    );

    const { Wrapper } = createWrapper(runtime);
    const { result } = renderHook(
      () =>
        useMyDocumentsTreeCreate({
          expandFolder: vi.fn(),
          items: [],
          onChanged: vi.fn(async () => undefined),
          setError: vi.fn(),
          setFocusedNodeId: vi.fn(),
          setRenamingFolder: vi.fn(),
          tenantId: runtime.seed.tenant.id,
        }),
      { wrapper: Wrapper },
    );

    let firstCall!: Promise<void>;
    let secondCall!: Promise<void>;
    await act(async () => {
      firstCall = result.current.createFolder();
      secondCall = result.current.createFolder();
      await secondCall;
    });
    expect(folderPosts).toBe(1);

    await act(async () => {
      gate.resolve({
        created_at: "2026-12-10T00:00:00.000Z",
        id: "folder-1",
        name: "New Folder",
        node_kind: "folder",
        sort_key: "folder-1",
        updated_at: "2026-12-10T00:00:00.000Z",
      });
      await firstCall;
    });

    // Lock is released in finally so a follow-up creation succeeds.
    await act(async () => {
      await result.current.createFolder();
    });
    expect(folderPosts).toBe(2);
  });

  it("fires only one POST when createDocument is invoked twice synchronously and unlocks after error", async () => {
    const runtime = createTestTeamHubRuntime();
    let docPosts = 0;
    const gate = deferred<Response>();

    runtime.server
      .on("POST", "/v0/tenants/{tenantId}/documents", async () => {
        docPosts += 1;
        if (docPosts === 1) return gate.promise;
        return {
          can_edit_native_content: true,
          capabilities: {
            comment: true,
            delete: true,
            duplicate: true,
            export: true,
            manage: true,
            read: true,
            use_as_context: true,
            write: true,
          },
          created_at: "2026-12-10T00:00:00.000Z",
          format: "blocknote",
          id: "doc-2",
          owner: {
            display_name: "Owner",
            id: "actor-owner",
            kind: "human",
            tenant_id: runtime.seed.tenant.id,
          },
          representation_format: "markdown",
          status: "active",
          title: "Untitled",
          updated_at: "2026-12-10T00:00:00.000Z",
        };
      })
      .on(
        "PUT",
        "/v0/tenants/{tenantId}/personal-wiki/documents/{documentId}",
        () => ({ ok: true }),
      );

    const setError = vi.fn();
    const { Wrapper } = createWrapper(runtime);
    const { result } = renderHook(
      () =>
        useMyDocumentsTreeCreate({
          expandFolder: vi.fn(),
          items: [],
          onChanged: vi.fn(async () => undefined),
          setError,
          setFocusedNodeId: vi.fn(),
          setRenamingFolder: vi.fn(),
          tenantId: runtime.seed.tenant.id,
        }),
      { wrapper: Wrapper },
    );

    let firstCall!: Promise<void>;
    let secondCall!: Promise<void>;
    await act(async () => {
      firstCall = result.current.createDocument();
      secondCall = result.current.createDocument();
      await secondCall;
    });
    expect(docPosts).toBe(1);

    await act(async () => {
      gate.resolve(
        new Response(
          JSON.stringify({
            error: { code: "BAD_REQUEST", message: "create failed" },
          }),
          {
            headers: { "content-type": "application/json" },
            status: 400,
          },
        ),
      );
      await firstCall;
    });
    expect(setError).toHaveBeenCalledWith(
      expect.stringContaining("create failed"),
    );

    await act(async () => {
      await result.current.createDocument();
    });
    expect(docPosts).toBe(2);
  });

  it("fires only one DELETE when deleteFolder is invoked twice synchronously and unlocks in finally", async () => {
    const runtime = createTestTeamHubRuntime();
    let deleteCalls = 0;
    const gate = deferred<Response>();

    runtime.server.on(
      "DELETE",
      "/v0/tenants/{tenantId}/me/document-folders/{placementId}",
      async () => {
        deleteCalls += 1;
        if (deleteCalls === 1) return gate.promise;
        return new Response(null, { status: 204 });
      },
    );

    const { Wrapper } = createWrapper(runtime);
    const { result } = renderHook(
      () =>
        useMyDocumentsFolderEdits({
          onChanged: vi.fn(async () => undefined),
          setError: vi.fn(),
          tenantId: runtime.seed.tenant.id,
        }),
      { wrapper: Wrapper },
    );

    let firstCall!: Promise<void>;
    let secondCall!: Promise<void>;
    await act(async () => {
      firstCall = result.current.deleteFolder("folder-1");
      secondCall = result.current.deleteFolder("folder-1");
      await secondCall;
    });
    expect(deleteCalls).toBe(1);

    await act(async () => {
      gate.resolve(new Response(null, { status: 204 }));
      await firstCall;
    });

    await act(async () => {
      await result.current.deleteFolder("folder-2");
    });
    expect(deleteCalls).toBe(2);
  });
});
