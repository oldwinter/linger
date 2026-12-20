import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { seedNativeDocument } from "@/test/document-scenarios";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import {
  fileUploadBatch,
  resetTenantUploadsForTest,
  tenantUploads,
  type UploadBatch,
} from "./library-upload-queue";
import { useDocumentRename } from "./use-document-rename";
import { useMyDocumentsDocumentActions } from "./use-my-documents-document-actions";
import { useMyDocumentsFolderEdits } from "./use-my-documents-folder-edits";
import { useMyDocumentsTreeCreate } from "./use-my-documents-tree-create";
import { useMyDocumentsUploads } from "./use-my-documents-uploads";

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

describe("Library upload concurrency", () => {
  afterEach(resetTenantUploadsForTest);

  function setup() {
    const { Wrapper, runtime } = createWrapper();
    const send = vi
      .spyOn(runtime.client, "uploadPersonalWikiDocument")
      .mockRejectedValue(new Error("offline"));
    const view = (tenantId: string) =>
      renderHook(
        () =>
          useMyDocumentsUploads({
            creating: null,
            expandFolder: vi.fn(),
            items: [],
            onChanged: vi.fn(async () => undefined),
            setCreating: vi.fn(),
            setError: vi.fn(),
            tenantId,
          }),
        { wrapper: Wrapper },
      ).result;
    return { runtime, send, view };
  }

  it("reserves the tenant during drop reads, across views but not tenants", async () => {
    const { send, view } = setup();
    const first = view("one");
    const otherView = view("one");
    const otherTenant = view("two");
    const read = deferred<UploadBatch>();
    const batch = (name: string) => fileUploadBatch([new File([""], name)]);

    let pending!: Promise<void>;
    await act(async () => {
      pending = first.current.importDroppedDocuments(read.promise);
      await otherView.current.importDroppedDocuments(
        Promise.resolve(batch("second.md")),
      );
      await otherTenant.current.importDroppedDocuments(
        Promise.resolve(batch("other.md")),
      );
    });
    expect(otherView.current.uploadsActive).toBe(true);
    expect(otherTenant.current.uploadsActive).toBe(false);
    expect(send.mock.calls.map(([, input]) => input.file.name)).toEqual([
      "other.md",
    ]);

    await act(async () => {
      read.resolve(batch("first.md"));
      await pending;
    });
    expect(send.mock.calls.map(([, input]) => input.file.name)).toEqual([
      "other.md",
      "first.md",
    ]);
    expect(first.current.uploadsActive).toBe(false);
    expect(otherView.current.pendingUploads).toEqual([]);
  });

  it("releases the tenant when a drop fails to read", async () => {
    const { view, send } = setup();
    const uploads = view("read-error");
    await act(async () => {
      await uploads.current.importDroppedDocuments(
        Promise.reject(new Error("read failed")),
      );
    });
    expect(uploads.current.uploadError).toBe("read failed");
    expect(uploads.current.uploadsActive).toBe(false);
    await act(async () => {
      await uploads.current.importDocument(new File([""], "next.md"));
    });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])(
    "keeps a dismissed failure hidden when another retry finishes (success: %s)",
    async (succeeds) => {
      const { runtime, view, send } = setup();
      const uploads = view("one");
      const files = ["a.md", "b.md", "c.md"].map(
        (name) => new File([""], name),
      );
      await act(async () => {
        await uploads.current.importDocuments(
          fileUploadBatch(files),
          undefined,
          false,
        );
      });
      const [a, b, c] = uploads.current.failedUploads;
      const gate = deferred<void>();
      send.mockImplementationOnce(async () => {
        await gate.promise;
        if (!succeeds) throw new Error("still offline");
        return seedNativeDocument(runtime, "doc-a");
      });
      let retry!: Promise<void>;
      act(() => {
        retry = uploads.current.retryFailedUpload(a!.id!);
      });
      expect(uploads.current.failedUploads).toEqual([b, c]);
      act(() => uploads.current.dismissFailedUpload(b!.id!));
      expect(uploads.current.failedUploads).toEqual([c]);
      await act(async () => {
        gate.resolve();
        await retry;
      });
      expect(uploads.current.failedUploads).toEqual(
        succeeds
          ? [c]
          : [
              c,
              expect.objectContaining({
                filename: "a.md",
                message: "still offline",
              }),
            ],
      );
    },
  );

  it("does not retry dismissed folders or restore a cleared error during retry all", async () => {
    const { runtime, view, send } = setup();
    tenantUploads.setError("one", {
      failures: ["a", "b"].map((id) => ({
        filename: id,
        id,
        message: "offline",
        parentId: id,
        source: { file: new File([""], id), folderPath: [] },
      })),
    });
    const uploads = view("one");
    send.mockImplementationOnce(async () => {
      tenantUploads.setError("one", null);
      return seedNativeDocument(runtime, "doc-a");
    });
    await act(async () => {
      await uploads.current.retryAllFailedUploads();
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect(uploads.current.uploadError).toBeNull();
  });
});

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

  it("enforces single-flight useRef locks for folder rename, placement move, document rename, and document trash (#1406)", async () => {
    const runtime = createTestTeamHubRuntime();
    let patchPlacementCalls = 0;
    let patchDocCalls = 0;
    let deleteDocCalls = 0;
    const placementGate = deferred<Record<string, unknown>>();
    const docRenameGate = deferred<Record<string, unknown>>();
    const docTrashGate = deferred<Response>();

    runtime.server
      .on(
        "PATCH",
        "/v0/tenants/{tenantId}/me/document-placements/{placementId}",
        async () => {
          patchPlacementCalls += 1;
          return placementGate.promise;
        },
      )
      .on("PATCH", "/v0/documents/{documentId}", async () => {
        patchDocCalls += 1;
        return docRenameGate.promise;
      })
      .on("DELETE", "/v0/documents/{documentId}", async () => {
        deleteDocCalls += 1;
        return docTrashGate.promise;
      });

    const { Wrapper } = createWrapper(runtime);
    const { result: folderEdits } = renderHook(
      () =>
        useMyDocumentsFolderEdits({
          onChanged: vi.fn(async () => undefined),
          setError: vi.fn(),
          tenantId: runtime.seed.tenant.id,
        }),
      { wrapper: Wrapper },
    );

    const placement = {
      created_at: "2026-12-10T00:00:00Z",
      id: "folder-1",
      name: "Old Name",
      node_kind: "folder",
      sort_key: "folder-1",
      updated_at: "2026-12-10T00:00:00Z",
    } as never;

    await act(async () => {
      folderEdits.current.setRenamingFolder({
        id: "folder-1",
        name: "New Name",
      });
    });

    let r1!: Promise<void>;
    let r2!: Promise<void>;
    await act(async () => {
      r1 = folderEdits.current.renameFolder();
      r2 = folderEdits.current.renameFolder();
      await r2;
    });
    expect(patchPlacementCalls).toBe(1);

    let m1!: Promise<void>;
    let m2!: Promise<void>;
    await act(async () => {
      m1 = folderEdits.current.movePlacement(placement, "folder-dest");
      m2 = folderEdits.current.movePlacement(placement, "folder-dest");
      await m2;
    });
    expect(patchPlacementCalls).toBe(2);

    await act(async () => {
      placementGate.resolve({ id: "folder-1" });
      await Promise.all([r1, m1]);
    });

    const summary = {
      can_edit_native_content: false,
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
      created_at: "2026-12-10T00:00:00Z",
      format: "pdf",
      id: "doc-spec-1",
      representation_format: "binary",
      status: "active",
      title: "Spec.pdf",
      updated_at: "2026-12-10T00:00:00Z",
    } as never;

    const { result: docActions } = renderHook(
      () =>
        useMyDocumentsDocumentActions({
          items: [],
          onChanged: vi.fn(async () => undefined),
          setError: vi.fn(),
          tenantId: runtime.seed.tenant.id,
        }),
      { wrapper: Wrapper },
    );

    let t1!: Promise<void>;
    let t2!: Promise<void>;
    await act(async () => {
      t1 = docActions.current.trashDocument(summary);
      t2 = docActions.current.trashDocument(summary);
      await t2;
    });
    expect(deleteDocCalls).toBe(1);
    await act(async () => {
      docTrashGate.resolve(new Response(null, { status: 204 }));
      await t1;
    });

    const { result: docRename } = renderHook(
      () => useDocumentRename(runtime.seed.tenant.id),
      { wrapper: Wrapper },
    );
    await act(async () => {
      docRename.current.beginRename(summary);
    });
    expect(docRename.current.dialog).not.toBeNull();
    docRenameGate.resolve({ id: "doc-spec-1", title: "Spec-v2.pdf" });
    expect(patchDocCalls).toBe(0);
  });
});
