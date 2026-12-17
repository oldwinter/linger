import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter, Route, Routes } from "react-router";
import { describe, expect, it, vi } from "vitest";
import * as Y from "yjs";

import { WorkspaceTreeContext } from "@/features/library/workspace-tree";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import type { RoomDocumentCollaborationSession } from "./room-document-collaboration";
import { useUnifiedDocumentPageModel } from "./use-unified-document-page-model";

vi.mock("./document-editor-preload", () => ({
  preloadDocumentEditor: vi.fn(async () => undefined),
}));

vi.mock("./room-document-collaboration", async (loadOriginal) => {
  const original =
    await loadOriginal<typeof import("./room-document-collaboration")>();
  return {
    ...original,
    openRoomDocumentSession: vi.fn(
      async (input: {
        readOnly: boolean;
      }): Promise<RoomDocumentCollaborationSession> => ({
        awareness: null,
        destroy: vi.fn(async () => undefined),
        document: new Y.Doc(),
        getSaveSnapshot: () => ({ canEdit: !input.readOnly, status: "Saved" }),
        readOnly: input.readOnly,
        subscribeSaveState: () => () => undefined,
        user: { actorId: "actor-jenny", color: "#000", name: "Jenny" },
      }),
    ),
  };
});

describe("useUnifiedDocumentPageModel null document.from safety (#1732)", () => {
  it("resolves room and wiki bindings when document.from contains null entries", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const actor = runtime.seed.humanActor;

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/me/document-tree", () => ({
        items: [],
      }))
      .on("POST", "/v0/documents/{documentId}/open", ({ params }) => ({
        collaboration_credential: {
          collaboration_credential: "cred-1",
          document_id: params.documentId,
          expires_at: "2099-01-01T00:00:00Z",
        },
        document: {
          can_edit_native_content: true,
          capabilities: {
            comment: true,
            delete: false,
            duplicate: true,
            export: true,
            manage: false,
            read: true,
            use_as_context: true,
            write: true,
          },
          created_at: "2026-12-16T00:00:00Z",
          creator: actor,
          current_version: null,
          draft_capability: "write",
          format: "blocknote",
          from:
            params.documentId === "doc-wiki"
              ? [null, { binding_kind: "wiki_page", context_id: "wiki-1" }]
              : [null, { binding_kind: "room", context_id: "room-42" }],
          id: params.documentId,
          owner: actor,
          representation_format: "markdown",
          status: "active",
          tenant_id: tenantId,
          title: "Null-Safe Doc",
          updated_at: "2026-12-16T00:00:00Z",
        },
      }));

    function renderModel(documentId: string) {
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const wrapper = ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <WorkspaceTreeContext.Provider
              value={{
                desktopSidebarVisible: true,
                hasList: true,
                open: false,
                setOpen: () => undefined,
              }}
            >
              <MemoryRouter
                initialEntries={[`/t/${tenantId}/documents/${documentId}`]}
              >
                <Routes>
                  <Route
                    element={<>{children}</>}
                    path="/t/:tenantId/documents/:documentId"
                  />
                </Routes>
              </MemoryRouter>
            </WorkspaceTreeContext.Provider>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      );
      return renderHook(() => useUnifiedDocumentPageModel(), { wrapper });
    }

    const roomDoc = renderModel("doc-room");
    await waitFor(() => expect(roomDoc.result.current.roomId).toBe("room-42"));
    expect(roomDoc.result.current.isEditing).toBe(true);

    const wikiDoc = renderModel("doc-wiki");
    await waitFor(() =>
      expect(wikiDoc.result.current.document?.id).toBe("doc-wiki"),
    );
    expect(wikiDoc.result.current.roomId).toBeUndefined();
    expect(wikiDoc.result.current.isEditing).toBe(false);
  });
});
