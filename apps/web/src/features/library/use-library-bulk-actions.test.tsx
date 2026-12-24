import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { createHttpTeamHubClient } from "@/features/teamhub/teamhub-client";
import type {
  TeamHubDocumentPlacementNode,
  TeamHubDocumentTreeSummary,
} from "@/features/teamhub/teamhub-types";
import {
  teamHubErrorResponse,
  TeamHubTestServer,
} from "@/test/teamhub-test-server";

import { useLibraryBulkActions } from "./use-library-bulk-actions";

const tenantId = "tenant-1";

function treeDocument(
  id: string,
  title: string,
  overrides: Partial<TeamHubDocumentTreeSummary> = {},
): TeamHubDocumentTreeSummary {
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
    format: "blocknote",
    id,
    owner: {
      display_name: "Alice",
      id: "actor-1",
      kind: "human",
      tenant_id: tenantId,
    },
    representation_format: "markdown",
    status: "active",
    title,
    updated_at: "2026-10-09T08:00:00.000Z",
    ...overrides,
  };
}

function placement(
  document: TeamHubDocumentTreeSummary,
): TeamHubDocumentPlacementNode {
  return {
    created_at: document.updated_at,
    document,
    document_id: document.id,
    id: `placement-${document.id}`,
    node_kind: "document",
    sort_key: document.id,
    updated_at: document.updated_at,
  };
}

function setup(
  routes: (server: TeamHubTestServer) => void,
  documents: TeamHubDocumentTreeSummary[],
) {
  const server = new TeamHubTestServer();
  routes(server);
  const client = createHttpTeamHubClient({
    fetchRequest: server.fetch,
    onAuthenticationRequired: () => undefined,
  });
  const onChanged = vi.fn(async () => undefined);
  const { result } = renderHook(() =>
    useLibraryBulkActions({
      client,
      documents,
      items: documents.map(placement),
      onChanged,
      resetKey: "owned:",
      tenantId,
    }),
  );
  return { onChanged, result };
}

describe("useLibraryBulkActions", () => {
  it("moves every selected document atomically and rereads once", async () => {
    const scripts = treeDocument("document-1", "Alpha");
    const notes = treeDocument("document-2", "Bravo");
    const movePlacement = vi.fn(() => undefined);
    const { onChanged, result } = setup(
      (server) =>
        server.on(
          "POST",
          "/v0/tenants/{tenantId}/me/library/documents/move",
          movePlacement,
        ),
      [scripts, notes],
    );

    act(() => result.current.toggle(scripts.id));
    act(() => result.current.toggle(notes.id));
    expect(result.current.count).toBe(2);

    act(() => result.current.beginMove());
    expect(result.current.moving).toHaveLength(2);
    await act(async () => {
      await result.current.moveTo("folder-1");
    });

    expect(movePlacement).toHaveBeenCalledTimes(1);
    expect(movePlacement).toHaveBeenCalledWith(
      expect.objectContaining({
        body: {
          selection: { view: "owned", document_ids: [scripts.id, notes.id] },
          destination: { parent_id: "folder-1" },
        },
        params: { tenantId },
      }),
    );
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(result.current.selectedDocumentIds.size).toBe(0);
    expect(result.current.outcome).toEqual({
      failed: false,
      message: "Moved 2 documents.",
    });
  });

  it("keeps the entire selection and dialog on an atomic move failure", async () => {
    const scripts = treeDocument("document-1", "Alpha");
    const notes = treeDocument("document-2", "Bravo");
    const { onChanged, result } = setup(
      (server) =>
        server.on(
          "POST",
          "/v0/tenants/{tenantId}/me/library/documents/move",
          () =>
            teamHubErrorResponse(503, "PLACEMENT_UNAVAILABLE", "Please retry"),
        ),
      [scripts, notes],
    );

    act(() => result.current.toggle(scripts.id));
    act(() => result.current.toggle(notes.id));
    act(() => result.current.beginMove());
    await act(async () => {
      await result.current.moveTo("folder-1");
    });

    expect(onChanged).toHaveBeenCalledTimes(1);
    expect([...result.current.selectedDocumentIds]).toEqual([
      scripts.id,
      notes.id,
    ]);
    expect(result.current.moving).toEqual([scripts, notes]);
    expect(result.current.conflictError).toBeTruthy();
    expect(result.current.outcome).toBeNull();
  });

  it("allows exactly 500 files and blocks oversized submissions without truncating", async () => {
    const docs = Array.from({ length: 501 }, (_, i) =>
      treeDocument(String(i), String(i)),
    );
    const move = vi.fn(() => undefined);
    const { result } = setup(
      (server) =>
        server.on(
          "POST",
          "/v0/tenants/{tenantId}/me/library/documents/move",
          move,
        ),
      docs,
    );
    act(() =>
      result.current.selectAll(
        [],
        docs.map((doc) => doc.id),
      ),
    );
    expect(result.current.count).toBe(501);
    expect(result.current.selectionWarning).toContain("500");
    expect(result.current.canMove).toBe(false);
    expect(result.current.canTrash).toBe(false);
    act(() => {
      result.current.beginMove();
      result.current.beginTrash();
    });
    expect(result.current.moving).toBeNull();
    expect(result.current.trashing).toBeNull();
    expect(move).not.toHaveBeenCalled();
    act(() => result.current.toggle("500"));
    expect(result.current.canMove).toBe(true);
    expect(result.current.canTrash).toBe(true);
    act(() => result.current.beginMove());
    await act(async () => {
      await result.current.moveTo("folder-1");
    });
    expect(move).toHaveBeenCalledTimes(1);
    expect(move).toHaveBeenCalledWith(
      expect.objectContaining({
        body: {
          selection: {
            view: "owned",
            document_ids: docs.slice(0, 500).map((doc) => doc.id),
          },
          destination: { parent_id: "folder-1" },
        },
      }),
    );
  });

  it("trashes selected documents and reports the count", async () => {
    const scripts = treeDocument("document-1", "Alpha");
    const trash = vi.fn(() => undefined);
    const { result } = setup(
      (server) =>
        server.on(
          "POST",
          "/v0/tenants/{tenantId}/me/library/documents/trash",
          trash,
        ),
      [scripts],
    );

    act(() => result.current.toggle(scripts.id));
    expect(result.current.canTrash).toBe(true);
    act(() => result.current.beginTrash());
    await act(async () => {
      await result.current.trash();
    });

    expect(trash).toHaveBeenCalledWith(
      expect.objectContaining({
        params: { tenantId },
        body: { view: "owned", document_ids: [scripts.id] },
      }),
    );
    await waitFor(() =>
      expect(result.current.outcome).toEqual({
        failed: false,
        message: "Deleted 1 document.",
      }),
    );
    expect(result.current.selectedDocumentIds.size).toBe(0);
  });

  it("starts a newly opened folder or view with an empty selection", () => {
    const alpha = treeDocument("document-1", "Alpha");
    const client = createHttpTeamHubClient({
      fetchRequest: new TeamHubTestServer().fetch,
      onAuthenticationRequired: () => undefined,
    });
    const { result, rerender } = renderHook(
      ({ resetKey }) =>
        useLibraryBulkActions({
          client,
          documents: [alpha],
          items: [placement(alpha)],
          onChanged: async () => undefined,
          resetKey,
          tenantId,
        }),
      { initialProps: { resetKey: "owned:" } },
    );

    act(() => result.current.toggle(alpha.id));
    expect(result.current.count).toBe(1);

    rerender({ resetKey: "owned:folder-1" });

    expect(result.current.count).toBe(0);
    expect(result.current.selectedDocumentIds.size).toBe(0);
  });

  it("does not offer a move for a document without a personal placement", () => {
    const shared = treeDocument("document-3", "Shared", {
      capabilities: {
        comment: true,
        delete: false,
        duplicate: true,
        export: true,
        manage: false,
        read: true,
        use_as_context: true,
        write: false,
      },
    });
    const { result } = renderHook(() => {
      const client = createHttpTeamHubClient({
        fetchRequest: new TeamHubTestServer().fetch,
        onAuthenticationRequired: () => undefined,
      });
      return useLibraryBulkActions({
        client,
        documents: [shared],
        items: [],
        onChanged: async () => undefined,
        resetKey: "owned:",
        tenantId,
      });
    });

    act(() => result.current.toggle(shared.id));

    expect(result.current.canMove).toBe(false);
    expect(result.current.canTrash).toBe(false);
  });

  it("deduplicates same-frame double clicks on bulk delete and bulk move (#1768)", async () => {
    const alpha = treeDocument("document-1", "Alpha");
    const bravo = treeDocument("document-2", "Bravo");
    const deleteResolvers: Array<() => void> = [];
    const trashSpy = vi.fn(
      () =>
        new Promise<undefined>((resolve) => {
          deleteResolvers.push(() => resolve(undefined));
        }),
    );
    const moveResolvers: Array<() => void> = [];
    const moveSpy = vi.fn(
      () =>
        new Promise<Record<string, unknown>>((resolve) => {
          moveResolvers.push(() => resolve({ id: "placement-1" }));
        }),
    );

    const { result } = setup(
      (server) => {
        server.on(
          "POST",
          "/v0/tenants/{tenantId}/me/library/documents/trash",
          trashSpy,
        );
        server.on(
          "POST",
          "/v0/tenants/{tenantId}/me/library/documents/move",
          moveSpy,
        );
      },
      [alpha, bravo],
    );

    act(() => {
      result.current.toggle(alpha.id);
      result.current.toggle(bravo.id);
    });
    act(() => result.current.beginTrash());

    let trashRun1!: Promise<void>;
    let trashRun2!: Promise<void>;
    act(() => {
      trashRun1 = result.current.trash();
      trashRun2 = result.current.trash();
    });
    await waitFor(() => expect(trashSpy).toHaveBeenCalledTimes(1));
    for (const resolve of deleteResolvers) resolve();
    await act(async () => {
      await Promise.all([trashRun1, trashRun2]);
    });
    expect(trashSpy).toHaveBeenCalledTimes(1);

    act(() => {
      result.current.toggle(alpha.id);
      result.current.toggle(bravo.id);
    });
    act(() => result.current.beginMove());

    let moveRun1!: Promise<void>;
    let moveRun2!: Promise<void>;
    act(() => {
      moveRun1 = result.current.moveTo("folder-1");
      moveRun2 = result.current.moveTo("folder-1");
    });
    await waitFor(() => expect(moveSpy).toHaveBeenCalledTimes(1));
    for (const resolve of moveResolvers) resolve();
    await act(async () => {
      await Promise.all([moveRun1, moveRun2]);
    });
    expect(moveSpy).toHaveBeenCalledTimes(1);
  });
});
