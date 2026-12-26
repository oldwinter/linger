import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import {
  createDocumentTestRuntime,
  seedRoomUpload,
} from "@/test/document-scenarios";
import { setRoomDocumentBlockNoteEditorForTest } from "./room-document-blocknote-editor-loader";
import type { RoomDocumentCollaborationSession } from "./room-document-collaboration";
import type { RoomDocumentSaveSnapshot } from "./room-document-save-tracker";
import type { UnifiedDocumentPageModel } from "./use-unified-document-page-model";
import { UnifiedDocumentBody } from "./unified-document-body";

beforeEach(() => {
  setRoomDocumentBlockNoteEditorForTest(() => (
    <div data-testid="mock-editor" />
  ));
});

function createMockSession(
  initial: RoomDocumentSaveSnapshot,
  readOnly = false,
) {
  let snapshot = initial;
  const listeners = new Set<() => void>();
  const doc = new Y.Doc();
  const session: RoomDocumentCollaborationSession = {
    awareness: null,
    destroy: async () => {
      doc.destroy();
    },
    document: doc,
    getSaveSnapshot: () => snapshot,
    readOnly,
    subscribeSaveState: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    user: { actorId: "actor-1", color: "#000000", name: "Owner" },
  };
  return {
    session,
    setSnapshot(next: RoomDocumentSaveSnapshot) {
      snapshot = next;
      for (const listener of listeners) listener();
    },
  };
}

function renderBody(session: RoomDocumentCollaborationSession | null) {
  const queryClient = new QueryClient();
  const model = {
    actor: {
      display_name: "Owner",
      id: "actor-1",
      kind: "human",
      tenant_id: "tenant-1",
    },
    autoFocusTitle: false,
    canRetryLoad: false,
    canvasTarget: undefined,
    client: {} as UnifiedDocumentPageModel["client"],
    commentsOpen: false,
    commentsPortalTarget: null,
    consumeAutoFocusTitle: vi.fn(),
    currentVersion: undefined,
    document: {
      capabilities: { comment: true, write: true },
      format: "blocknote",
      from: [],
      id: "doc-1",
      owner: { display_name: "Owner", id: "actor-1", kind: "human" },
      representation_format: "blocknote",
      status: "active",
      title: "Draft notes",
    },
    documentActionError: null,
    editorRef: { current: null },
    error: null,
    exportError: null,
    isEditing: true,
    onCanvasSentChange: vi.fn(),
    onCanvasTargetChange: vi.fn(),
    queryClient,
    resyncSession: vi.fn(),
    retryLoad: vi.fn(),
    roomId: "room-1",
    session,
    setCommentsOpen: vi.fn(),
    setHeadings: vi.fn(),
    tenantId: "tenant-1",
  } as unknown as UnifiedDocumentPageModel;

  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <UnifiedDocumentBody
          documentContentRef={{ current: null }}
          isWikiPage={false}
          knowledgeTitle={undefined}
          model={model}
          wikiLinks={{ error: null, openLink: vi.fn(), pending: false }}
        />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

function dispatchBeforeUnload() {
  const event = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(event);
  return event;
}

describe("UnifiedDocumentBody beforeunload protection", () => {
  it("warns before closing the tab while local or offline edits are unsaved and stops once saved or unmounted", () => {
    const { session, setSnapshot } = createMockSession({
      canEdit: true,
      durableSequence: 1,
      status: "Saved",
    });
    const view = renderBody(session);

    expect(dispatchBeforeUnload().defaultPrevented).toBe(false);

    act(() => {
      setSnapshot({
        canEdit: true,
        durableSequence: 1,
        status: "Local pending",
      });
    });
    expect(dispatchBeforeUnload().defaultPrevented).toBe(true);

    act(() => {
      setSnapshot({
        canEdit: true,
        durableSequence: 1,
        status: "Offline pending",
      });
    });
    expect(dispatchBeforeUnload().defaultPrevented).toBe(true);

    act(() => {
      setSnapshot({
        canEdit: false,
        durableSequence: 1,
        protocolError: "durable_save_failed",
        status: "Synced",
      });
    });
    expect(dispatchBeforeUnload().defaultPrevented).toBe(true);

    act(() => {
      setSnapshot({
        canEdit: true,
        durableSequence: 2,
        status: "Saved",
      });
    });
    expect(dispatchBeforeUnload().defaultPrevented).toBe(false);

    act(() => {
      setSnapshot({
        canEdit: true,
        durableSequence: 2,
        status: "Offline pending",
      });
    });
    expect(dispatchBeforeUnload().defaultPrevented).toBe(true);

    view.unmount();
    expect(dispatchBeforeUnload().defaultPrevented).toBe(false);
  });

  it("does not warn for read-only sessions", () => {
    const { session } = createMockSession(
      { canEdit: false, status: "Offline pending" },
      true,
    );
    renderBody(session);
    expect(dispatchBeforeUnload().defaultPrevented).toBe(false);
  });

  it("renders shared Skeleton placeholders while the document session is loading", () => {
    renderBody(null);
    const status = screen.getByRole("status", { name: "Opening document" });
    expect(status.querySelectorAll(".town-skeleton").length).toBeGreaterThan(0);
    expect(status.querySelector(".animate-pulse")).toBeNull();
  });

  it("wires published Wiki lint fix requests to TeamHub correction annotations and targeted refresh", async () => {
    localStorage.clear();
    const runtime = createDocumentTestRuntime();
    const markdown = [
      "---",
      'type: "Project"',
      'title: "Alpha"',
      "lint_warnings:",
      "  - id: lint_pub_fix",
      '    claim: "Date mismatch"',
      '    concern: "May 1 vs July 9"',
      '    source_ref: "projects/alpha.md:L3"',
      "    source_line: 3",
      "    severity: high",
      '    checked_by: "qwen3-14b (heterogeneous)"',
      "---",
      "",
      "# Alpha",
      "",
      "Published Wiki body.",
    ].join("\n");
    const uploaded = await seedRoomUpload(
      runtime,
      "unified-wiki-lint-fix",
      {
        file: new File([markdown], "alpha.md", { type: "text/markdown" }),
        representationFormat: "markdown",
      },
      "tenant-northstar",
    );
    const wikiDoc = {
      ...uploaded,
      from: [
        {
          binding_kind: "wiki_page" as const,
          context_id: "wiki-1",
          page_key: "projects/alpha.md",
        },
      ],
      title: "Alpha",
    };

    const createdAnnotations: unknown[] = [];
    const refreshBodies: unknown[] = [];
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-wiki/annotations",
      () => ({ items: [] }),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/personal-wiki/annotations",
      ({ body }) => {
        createdAnnotations.push(body);
        return {
          created_at: "2026-12-13T00:00:00Z",
          created_by_actor_id: "actor-1",
          id: "ann_1",
          owner_actor_id: "actor-1",
          tenant_id: "tenant-northstar",
          updated_at: "2026-12-13T00:00:00Z",
          ...(body as Record<string, unknown>),
        };
      },
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/personal-wiki/refresh",
      ({ body }) => {
        refreshBodies.push(body);
        return { refresh_status: "accepted", wiki_id: "wiki-1" };
      },
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-wiki/display-states",
      () => ({ states: [] }),
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-wiki/graph",
      () => ({ edges: [], nodes: [] }),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const model = {
      actor: {
        display_name: "Owner",
        id: "actor-1",
        kind: "human",
        tenant_id: "tenant-northstar",
      },
      autoFocusTitle: false,
      canRetryLoad: false,
      canvasTarget: undefined,
      client: runtime.client,
      commentsOpen: false,
      commentsPortalTarget: null,
      consumeAutoFocusTitle: vi.fn(),
      currentVersion: wikiDoc.current_version,
      document: wikiDoc,
      documentActionError: null,
      editorRef: { current: null },
      error: null,
      exportError: null,
      isEditing: false,
      onCanvasSentChange: vi.fn(),
      onCanvasTargetChange: vi.fn(),
      queryClient,
      resyncSession: vi.fn(),
      retryLoad: vi.fn(),
      roomId: "room-1",
      session: null,
      setCommentsOpen: vi.fn(),
      setHeadings: vi.fn(),
      tenantId: "tenant-northstar",
    } as unknown as UnifiedDocumentPageModel;

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <UnifiedDocumentBody
              documentContentRef={{ current: null }}
              isWikiPage
              knowledgeTitle="Alpha"
              model={model}
              wikiLinks={{ error: null, openLink: vi.fn(), pending: false }}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const fixButton = await screen.findByRole(
      "button",
      { name: /^Request fix for / },
      { timeout: 15_000 },
    );
    fireEvent.click(fixButton);

    await waitFor(() => {
      expect(createdAnnotations).toHaveLength(1);
    });
    expect(createdAnnotations[0]).toMatchObject({
      kind: "correction",
      page_key: "projects/alpha",
      target_section: "projects/alpha.md:L3",
    });
    await waitFor(() => {
      expect(refreshBodies).toHaveLength(1);
    });
    expect(refreshBodies[0]).toEqual({ page_keys: ["projects/alpha.md"] });
    expect(await screen.findByText("Fix requested")).toBeVisible();
  }, 20_000);
});
