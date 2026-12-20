import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { RoomDocumentMenuActions } from "@/features/rooms/documents/room-document-actions-menu";
import { resetLanguageForTest, setLanguage, translate } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import {
  filterLibraryDocuments,
  LibraryFolderListing,
} from "./library-folder-listing";
import { libraryMessages as m } from "./library.messages";

afterEach(() => {
  resetLanguageForTest();
});

const noop = () => {};

function renderListing(
  overrides: Partial<Parameters<typeof LibraryFolderListing>[0]> = {},
) {
  render(
    <MemoryRouter>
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
      />
    </MemoryRouter>,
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
        format: "blocknote",
        from: [],
        id: "doc-valid-updated",
        representation_format: "markdown",
        status: "active",
        title: "Beta",
        updated_at: "2026-12-02T00:00:00Z",
      },
    ] as unknown as Parameters<typeof filterLibraryDocuments>[0];

    expect(
      filterLibraryDocuments(docs, { sortBy: "updated" }).map((d) => d.id),
    ).toEqual(["doc-valid-updated", "doc-null-updated"]);
  });

  it("lays out the filter toolbar cleanly and labels the link-list copy action with a descriptive tooltip", async () => {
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
        format: "blocknote",
        from: [],
        id: "doc-one",
        representation_format: "markdown",
        status: "active",
        title: "Alpha",
        updated_at: "2026-12-02T00:00:00Z",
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
        format: "blocknote",
        from: [],
        id: "doc-two",
        representation_format: "markdown",
        status: "active",
        title: "Beta",
        updated_at: "2026-12-03T00:00:00Z",
      },
    ] as unknown as Parameters<typeof LibraryFolderListing>[0]["documents"];

    renderListing({ documents: docs });
    const search = screen.getByRole("searchbox", {
      name: translate(m.searchDocumentsAndFolders),
    });
    const filterBar = search.closest(".workspace-file-filters");
    expect(filterBar).toHaveClass(
      "mb-4",
      "flex",
      "flex-wrap",
      "items-center",
      "justify-between",
      "gap-2.5",
    );

    const copyButton = screen.getByRole("button", { name: "Copy link list" });
    expect(copyButton).toHaveAttribute(
      "title",
      "Copy all 2 visible document links as a Markdown list",
    );
    expect(copyButton).toHaveClass("border-transparent");
    expect(copyButton.querySelector("svg")).not.toBeNull();

    await setLanguage("zh-CN");
    const zhButton = await screen.findByRole("button", {
      name: zhCN.library.copyLinkList,
    });
    expect(zhButton).toHaveAttribute(
      "title",
      zhCN.library.copyLinkListHint.other.replace("{count}", "2"),
    );
  });
});
