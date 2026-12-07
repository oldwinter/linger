import { describe, expect, it } from "vitest";

import { libraryFolderBackPath } from "./library-folder-back";

describe("libraryFolderBackPath", () => {
  it("returns the folder that holds the open file", () => {
    expect(
      libraryFolderBackPath(
        "tenant-northstar",
        [
          { node_kind: "folder" },
          {
            document_id: "document-plan",
            node_kind: "document",
            parent_id: "folder-notes",
          },
        ],
        "document-plan",
      ),
    ).toBe("/t/tenant-northstar/library?folder=folder-notes");
  });

  it("returns the library home when the file sits at the root or is not in the tree", () => {
    expect(
      libraryFolderBackPath(
        "tenant-northstar",
        [{ document_id: "document-plan", node_kind: "document" }],
        "document-plan",
      ),
    ).toBe("/t/tenant-northstar/library");
    expect(libraryFolderBackPath("tenant-northstar", [], "document-plan")).toBe(
      "/t/tenant-northstar/library",
    );
    expect(libraryFolderBackPath("tenant-northstar", [], undefined)).toBe(
      "/t/tenant-northstar/library",
    );
  });

  it("returns to the shared tab or shared folder for shared documents", () => {
    expect(
      libraryFolderBackPath("tenant-northstar", [], "doc-shared-nested", {
        sharedItems: [
          { node_kind: "folder" },
          {
            document_id: "doc-shared-nested",
            node_kind: "document",
            parent_id: "shared-folder-design",
          },
        ],
      }),
    ).toBe(
      "/t/tenant-northstar/library?tab=shared&folder=shared-folder-design",
    );

    expect(
      libraryFolderBackPath("tenant-northstar", [], "doc-shared-root", {
        sharedItems: [
          {
            document_id: "doc-shared-root",
            node_kind: "document",
          },
        ],
      }),
    ).toBe("/t/tenant-northstar/library?tab=shared");
  });

  it("returns to the meetings tab for meeting routes", () => {
    expect(
      libraryFolderBackPath("tenant-northstar", [], undefined, {
        pathname: "/t/tenant-northstar/library/meetings",
      }),
    ).toBe("/t/tenant-northstar/library?tab=meetings");

    expect(
      libraryFolderBackPath("tenant-northstar", [], undefined, {
        pathname: "/t/tenant-northstar/library/meeting-reminders",
      }),
    ).toBe("/t/tenant-northstar/library?tab=meetings");

    expect(
      libraryFolderBackPath("tenant-northstar", [], undefined, {
        pathname: "/t/tenant-northstar/library/meeting-story",
      }),
    ).toBe("/t/tenant-northstar/library?tab=meetings");

    expect(
      libraryFolderBackPath("tenant-northstar", [], undefined, {
        pathname: "/t/tenant-northstar/library/carry-decision",
      }),
    ).toBe("/t/tenant-northstar/library?tab=meetings");

    expect(
      libraryFolderBackPath("tenant-northstar", [], undefined, {
        pathname: "/t/tenant-northstar/library/up-next",
      }),
    ).toBe("/t/tenant-northstar/library?tab=meetings");
  });
});
