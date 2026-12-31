import { materializeRoomDocument } from "@linger/document-model";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { UnifiedDocumentTimelineDialog } from "@/features/rooms/documents/unified-document-timeline-dialog";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubDocumentHistoryEntry,
  TeamHubDocumentTreeSummary,
} from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import {
  CopyToMyDocumentsDialog,
  useCopyToMyDocuments,
} from "./copy-to-my-documents-dialog";
import type { LibraryRowDocument } from "./library-document-results";
import { LibraryTrashDrawer } from "./library-trash-drawer";
import { useDocumentRename } from "./use-document-rename";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const TENANT_ID = "tenant-northstar";
const ENOENT_DETAIL = "ENOENT: open /var/run/secret.sock";

function createQueryClient() {
  return new QueryClient({
    defaultOptions: {
      mutations: { retry: false },
      queries: { retry: false },
    },
  });
}

function bytesToBase64(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes));
}

function RenameHarness({ doc }: { readonly doc: TeamHubDocumentTreeSummary }) {
  const { beginRename, dialog } = useDocumentRename(TENANT_ID);
  return (
    <>
      <button onClick={() => beginRename(doc)} type="button">
        Open rename
      </button>
      {dialog}
    </>
  );
}

function CopyHarness({
  client,
  doc,
}: {
  readonly client: ReturnType<typeof createTestTeamHubRuntime>["client"];
  readonly doc: LibraryRowDocument;
}) {
  const copy = useCopyToMyDocuments(client, TENANT_ID);
  return (
    <>
      <button onClick={() => copy.beginCopy(doc)} type="button">
        Open copy
      </button>
      {copy.copyingDocument ? (
        <CopyToMyDocumentsDialog
          document={copy.copyingDocument}
          error={copy.copyError}
          folders={[]}
          items={[]}
          onCancel={copy.cancelCopy}
          onCopy={(folderId) => void copy.copyToMyDocuments(folderId)}
          pending={copy.copyPending}
        />
      ) : null}
    </>
  );
}

describe("Documents & Library resilience (timeline, rename, copy lock, trash redaction)", () => {
  it("fails closed on 200 OK null history content and redacts restore 500 ENOENT in UnifiedDocumentTimelineDialog", async () => {
    const runtime = createTestTeamHubRuntime();
    const state = await materializeRoomDocument({
      materializationId: "history-resilience-1",
      schemaVersion: 1,
      sourceBytes: new TextEncoder().encode("# Notes\n\nRestorable version."),
      sourceKind: "markdown",
    });
    const actor = {
      display_name: "Jenny Bin",
      id: "actor-jenny",
      kind: "human" as const,
      tenant_id: TENANT_ID,
    };
    const latestEntry: TeamHubDocumentHistoryEntry = {
      contributors: [actor],
      created_at: "2026-12-20T12:01:00.000Z",
      created_by: actor,
      document_id: "doc-timeline-1",
      id: "history-latest",
      persisted_seq: 2,
      revision_id: "rev-2",
      trigger: "manual",
    };
    const olderEntry: TeamHubDocumentHistoryEntry = {
      ...latestEntry,
      created_at: "2026-12-20T12:00:00.000Z",
      id: "history-older",
      persisted_seq: 1,
      revision_id: "rev-1",
    };
    runtime.server.on("GET", "/v0/documents/{documentId}/history", () => ({
      items: [latestEntry, olderEntry],
      page: { has_more: false },
    }));
    runtime.server.on(
      "GET",
      "/v0/document-history/{historyEntryId}/content",
      ({ params }) => {
        if (params.historyEntryId === latestEntry.id) {
          return new Response("null", {
            headers: { "Content-Type": "application/json" },
            status: 200,
          });
        }
        return {
          asset_manifest: [],
          full_state_fingerprint: state.bytesSha256,
          history_entry: olderEntry,
          state_bytes: bytesToBase64(state.stateBytes),
          state_bytes_sha256: state.bytesSha256,
          state_vector: "",
        };
      },
    );
    runtime.server.on(
      "POST",
      "/v0/documents/{documentId}/history/{historyEntryId}/restore",
      () => teamHubErrorResponse(500, "STORAGE_UNAVAILABLE", ENOENT_DETAIL),
    );

    render(
      <QueryClientProvider client={createQueryClient()}>
        <UnifiedDocumentTimelineDialog
          client={runtime.client}
          documentId="doc-timeline-1"
          onClose={vi.fn()}
          tenantId={TENANT_ID}
        />
      </QueryClientProvider>,
    );

    // 200 OK null history content -> localized message, no V8 TypeError leak.
    const preview = screen.getByRole("region", { name: "History preview" });
    const contentAlert = await within(preview).findByRole("alert");
    expect(contentAlert).toHaveTextContent("This version couldn't be loaded.");
    expect(contentAlert.textContent).not.toMatch(
      /TypeError|Cannot read properties|history_entry/i,
    );

    // Switch to older checkpoint and trigger restore 500 ENOENT -> redacted alert.
    const list = screen.getByRole("complementary");
    const checkpoints = await within(list).findAllByRole("button");
    fireEvent.click(checkpoints[1]!);
    fireEvent.click(
      await within(preview).findByRole("button", {
        name: "Restore checkpoint",
      }),
    );
    const confirmDialog = await screen.findByRole("dialog", {
      name: "Restore checkpoint?",
    });
    fireEvent.click(
      within(confirmDialog).getByRole("button", { name: "Restore" }),
    );
    const restoreAlert = await within(confirmDialog).findByRole("alert");
    expect(restoreAlert).toHaveTextContent(
      "Something went wrong on the server.",
    );
    expect(restoreAlert.textContent).not.toMatch(/ENOENT|secret\.sock/i);
  });

  it("redacts ENOENT on useDocumentRename PATCH failure while preserving clean domain errors", async () => {
    const runtime = createTestTeamHubRuntime();
    let patchCalls = 0;
    runtime.server.on("PATCH", "/v0/documents/{documentId}", () => {
      patchCalls += 1;
      if (patchCalls === 1) {
        return teamHubErrorResponse(500, "STORAGE_UNAVAILABLE", ENOENT_DETAIL);
      }
      return teamHubErrorResponse(
        409,
        "CONFLICT",
        "A file with this name exists.",
      );
    });

    const doc: TeamHubDocumentTreeSummary = {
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
      format: "pdf",
      id: "doc-rename-1",
      owner: {
        display_name: "Owner",
        id: "actor-owner",
        kind: "human",
        tenant_id: TENANT_ID,
      },
      representation_format: "pdf",
      status: "active",
      title: "Report.pdf",
      updated_at: "2026-12-10T00:00:00Z",
    };

    render(
      <QueryClientProvider client={createQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <RenameHarness doc={doc} />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Open rename" }));
    const input = await screen.findByRole("textbox");
    fireEvent.change(input, { target: { value: "Updated.pdf" } });
    const renameBtn = screen.getByRole("button", { name: "Rename" });
    fireEvent.click(renameBtn);

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("The file could not be renamed.");
    expect(alert.textContent).not.toMatch(/ENOENT|secret\.sock/i);

    await waitFor(() => expect(renameBtn).toBeEnabled());
    fireEvent.click(renameBtn);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "A file with this name exists.",
    );
  });

  it("enforces sync useRef lock on CopyToMyDocumentsDialog, redacts ENOENT + 200 OK null, and allows retry", async () => {
    const runtime = createTestTeamHubRuntime();
    let calls = 0;
    let releaseFirst!: () => void;
    runtime.server.on(
      "POST",
      "/v0/documents/{documentId}/duplicates",
      async () => {
        calls += 1;
        if (calls === 1) {
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
          return teamHubErrorResponse(
            500,
            "STORAGE_UNAVAILABLE",
            ENOENT_DETAIL,
          );
        }
        if (calls === 2) {
          return new Response("null", {
            headers: { "Content-Type": "application/json" },
            status: 200,
          });
        }
        return { id: "doc-copied-1", title: "Shared Spec (Copy)" };
      },
    );

    const sharedDoc = {
      id: "doc-shared-1",
      title: "Shared Spec",
    } as LibraryRowDocument;

    render(
      <QueryClientProvider client={createQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <CopyHarness client={runtime.client} doc={sharedDoc} />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Open copy" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Copy to My Documents",
    });
    const copyBtn = within(dialog).getByRole("button", { name: "Copy" });

    // Same-tick double-click -> strictly 1 POST, ENOENT redacted.
    fireEvent.click(copyBtn);
    fireEvent.click(copyBtn);
    await waitFor(() => expect(calls).toBe(1));
    releaseFirst();
    const alert1 = await within(dialog).findByRole("alert");
    expect(alert1).toHaveTextContent("The Document could not be copied.");
    expect(alert1.textContent).not.toMatch(/ENOENT|secret\.sock/i);
    expect(calls).toBe(1);

    // 2nd attempt: 200 OK null -> fail-closed localized alert, zero TypeError leak.
    await waitFor(() => expect(copyBtn).toBeEnabled());
    fireEvent.click(copyBtn);
    await waitFor(() => expect(calls).toBe(2));
    const alert2 = await within(dialog).findByRole("alert");
    expect(alert2).toHaveTextContent("The Document could not be copied.");
    expect(alert2.textContent).not.toMatch(/TypeError|Cannot read properties/i);

    // 3rd attempt: retry succeeds and closes dialog.
    await waitFor(() => expect(copyBtn).toBeEnabled());
    fireEvent.click(copyBtn);
    await waitFor(() => expect(calls).toBe(3));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("redacts TeamHubError ENOENT on LibraryTrashDrawer restore and purge", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/library/trash", () => ({
      items: [
        {
          format: "plain_text",
          id: "doc-archived",
          owner: {
            display_name: "Ada",
            id: "actor-ada",
            kind: "human",
            tenant_id: TENANT_ID,
          },
          representation_format: "markdown",
          size_bytes: 2048,
          title: "Archived Report",
          trashed_at: "2026-12-20T08:00:00.000Z",
        },
      ],
      logical_size_bytes: 2048,
      page: { has_more: false },
      snapshot_token: "snap-trash",
      total_count: 1,
      total_size_bytes: 2048,
    }));
    runtime.server.on("POST", "/v0/documents/{documentId}/restore", () =>
      teamHubErrorResponse(500, "STORAGE_UNAVAILABLE", ENOENT_DETAIL),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/library/trash/purge",
      () => teamHubErrorResponse(500, "STORAGE_UNAVAILABLE", ENOENT_DETAIL),
    );

    render(
      <QueryClientProvider client={createQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <LibraryTrashDrawer
            client={runtime.client}
            onClose={vi.fn()}
            tenantId={TENANT_ID}
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const drawer = await screen.findByRole("dialog", { name: "Trash" });

    // Restore 500 TeamHubError ENOENT -> redacted localized fallback.
    fireEvent.click(
      await within(drawer).findByRole("button", {
        name: "Restore Archived Report",
      }),
    );
    const restoreAlert = await within(drawer).findByRole("alert");
    expect(restoreAlert).toHaveTextContent(
      "Could not restore Archived Report.",
    );
    expect(restoreAlert.textContent).not.toMatch(/ENOENT|secret\.sock/i);

    // Empty Trash 500 TeamHubError ENOENT -> redacted localized fallback.
    fireEvent.click(
      within(drawer).getByRole("button", { name: /Empty Trash/i }),
    );
    const confirm = await screen.findByRole("dialog", {
      name: "Empty Trash permanently?",
    });
    fireEvent.click(
      within(confirm).getByRole("button", { name: "Delete permanently" }),
    );
    const purgeAlert = await within(drawer).findByRole("alert");
    expect(purgeAlert).toHaveTextContent("Could not clear Trash.");
    expect(purgeAlert.textContent).not.toMatch(/ENOENT|secret\.sock/i);
  });
});
