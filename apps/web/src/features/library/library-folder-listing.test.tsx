import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import type { RoomDocumentMenuActions } from "@/features/rooms/documents/room-document-actions-menu";
import { translate } from "@/i18n/language";

import {
  filterLibraryDocuments,
  LibraryFolderListing,
} from "./library-folder-listing";
import { libraryMessages as m } from "./library.messages";

const noop = () => {};

function renderListing(
  overrides: Partial<Parameters<typeof LibraryFolderListing>[0]> = {},
) {
  render(
    <LibraryFolderListing
      activeView={{ empty: "Empty", label: "My pages" }}
      browsedError={null}
      browsedPending={false}
      documentActions={() => ({}) as RoomDocumentMenuActions}
      documents={[]}
      error={null}
      folderId={undefined}
      folders={[]}
      onClearFilters={noop}
      onCopy={noop}
      onDismissError={noop}
      onOpenFolder={noop}
      onSearchQueryChange={noop}
      onToggleSelected={noop}
      pendingUploads={[]}
      searchQuery=""
      selectedDocumentIds={new Set()}
      sortBy="updated"
      tab="owned"
      tenantId="tenant-northstar"
      trail={[]}
      {...overrides}
    />,
  );
}

describe("LibraryFolderListing controls", () => {
  it("sizes the folder search clear control at 32px", () => {
    renderListing({ searchQuery: "notes" });
    const clear = screen.getByRole("button", {
      name: translate(m.clearSearch),
    });
    expect(clear).toHaveClass(
      "size-8",
      "focus-visible:ring-2",
      "focus-visible:ring-app-focus",
    );
    expect(clear).not.toHaveClass("size-5");
  });

  it("gives upload dismiss controls a 32px target and a visible focus ring", () => {
    renderListing({
      error: "Upload failed.",
      failedUploads: [
        { filename: "a.md", id: "fail-a", message: "too large" },
        { filename: "b.md", id: "fail-b", message: "too large" },
      ],
      onDismissFailedUpload: vi.fn(),
    });
    const dismisses = screen.getAllByRole("button", {
      name: translate(m.dismiss),
    });
    expect(dismisses).toHaveLength(3);
    for (const button of dismisses) {
      expect(button).toHaveClass(
        "min-h-8",
        "focus-visible:ring-2",
        "focus-visible:ring-app-focus",
      );
      expect(button).toHaveAttribute("data-voice-close", "");
      expect(button).not.toHaveClass("min-h-7");
    }
  });

  it("sorts documents and folders with null updated_at without throwing (#1406)", () => {
    const docs = [
      {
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
        created_at: "2026-12-01T00:00:00Z",
        format: "blocknote",
        from: [],
        id: "doc-null-updated",
        representation_format: "markdown",
        status: "active",
        title: "Alpha",
        updated_at: null as unknown as string,
      },
      {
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
        created_at: "2026-12-02T00:00:00Z",
        format: "blocknote",
        from: [],
        id: "doc-valid-updated",
        representation_format: "markdown",
        status: "active",
        title: "Beta",
        updated_at: "2026-12-02T00:00:00Z",
      },
    ] as Parameters<typeof filterLibraryDocuments>[0];

    expect(
      filterLibraryDocuments(docs, { sortBy: "updated" }).map((d) => d.id),
    ).toEqual(["doc-valid-updated", "doc-null-updated"]);
  });
});
