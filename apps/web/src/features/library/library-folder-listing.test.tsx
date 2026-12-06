import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import type { RoomDocumentMenuActions } from "@/features/rooms/documents/room-document-actions-menu";
import { translate } from "@/i18n/language";

import { LibraryFolderListing } from "./library-folder-listing";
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
      fileType=""
      folderId={undefined}
      folders={[]}
      onClearFilters={noop}
      onCopy={noop}
      onDismissError={noop}
      onFileTypeChange={noop}
      onOpenFolder={noop}
      onSearchQueryChange={noop}
      onSortByChange={noop}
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

  it("sizes file type and sort dropdown triggers at >=36px on mobile and >=32px on desktop", () => {
    renderListing();
    const fileType = screen.getByRole("combobox", {
      name: translate(m.fileType),
    });
    const sort = screen.getByRole("combobox", {
      name: translate(m.sortDocuments),
    });
    for (const trigger of [fileType, sort]) {
      expect(trigger).toHaveClass("h-9!", "min-h-9!", "sm:h-8!", "sm:min-h-8!");
    }
  });
});
