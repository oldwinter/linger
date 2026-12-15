import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import type { TeamHubDocumentPlacementNode } from "@/features/teamhub/teamhub-types";

import {
  folderDescendantDocuments,
  folderDescendantFolders,
  folderTrail,
  NewFolderDialog,
  RenameFolderDialog,
} from "./library-folder-browser";
import { isFolderMoveCycle } from "./my-documents-tree-helpers";

describe("Library folder dialogs IME guards", () => {
  it("prevents Enter from submitting NewFolderDialog while IME composition is active", () => {
    const onCreate = vi.fn().mockResolvedValue(undefined);
    render(
      <NewFolderDialog
        defaultName="Untitled"
        onCancel={vi.fn()}
        onCreate={onCreate}
      />,
    );

    const input = screen.getByLabelText("Folder name");
    const composingByKeyCode = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      key: "Enter",
      keyCode: 229,
    });
    fireEvent(input, composingByKeyCode);
    expect(composingByKeyCode.defaultPrevented).toBe(true);

    const composingNative = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      isComposing: true,
      key: "Enter",
    });
    fireEvent(input, composingNative);
    expect(composingNative.defaultPrevented).toBe(true);
    expect(onCreate).not.toHaveBeenCalled();

    // Non-composing Enter is not blocked.
    const plainEnter = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      key: "Enter",
    });
    fireEvent(input, plainEnter);
    expect(plainEnter.defaultPrevented).toBe(false);
  });

  it("prevents Enter from submitting RenameFolderDialog while IME composition is active", () => {
    const onSubmit = vi.fn();
    const parentKeyDown = vi.fn();
    document.addEventListener("keydown", parentKeyDown);
    try {
      render(
        <RenameFolderDialog
          error={null}
          name="Notes"
          onCancel={vi.fn()}
          onChange={vi.fn()}
          onSubmit={onSubmit}
        />,
      );

      const input = screen.getByLabelText("Folder name");
      const composingByKeyCode = new KeyboardEvent("keydown", {
        bubbles: true,
        cancelable: true,
        key: "Enter",
        keyCode: 229,
      });
      fireEvent(input, composingByKeyCode);
      expect(composingByKeyCode.defaultPrevented).toBe(true);
      expect(parentKeyDown).not.toHaveBeenCalled();
      expect(onSubmit).not.toHaveBeenCalled();

      // Plain form submit works normally.
      fireEvent.submit(input.closest("form")!);
      expect(onSubmit).toHaveBeenCalledOnce();
    } finally {
      document.removeEventListener("keydown", parentKeyDown);
    }
  });

  it("blocks synchronous rapid double-submits in NewFolderDialog and releases lock on failure (#1194)", async () => {
    let rejectFirst!: (reason?: unknown) => void;
    let resolveSecond!: () => void;
    const onCreate = vi
      .fn<(name: string) => Promise<void>>()
      .mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectFirst = reject;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveSecond = resolve;
          }),
      );

    render(
      <NewFolderDialog
        defaultName="Architecture Notes"
        onCancel={vi.fn()}
        onCreate={onCreate}
      />,
    );

    const createButton = screen.getByRole("button", { name: "Create" });
    const form = screen.getByLabelText("Folder name").closest("form")!;

    // Fire two submissions synchronously before React re-renders pending state.
    fireEvent.click(createButton);
    fireEvent.submit(form);
    fireEvent.click(createButton);
    expect(onCreate).toHaveBeenCalledTimes(1);

    // Rejecting releases the synchronous lock in finally so a retry succeeds.
    rejectFirst(new Error("Temporary network failure"));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Temporary network failure",
    );

    fireEvent.click(createButton);
    fireEvent.click(createButton);
    expect(onCreate).toHaveBeenCalledTimes(2);
    resolveSecond();
    await waitFor(() => {
      expect(screen.queryByRole("alert")).toBeNull();
    });
  });
});

function cyclicFolderNode(
  id: string,
  name: string,
  parentId?: string,
): TeamHubDocumentPlacementNode {
  return {
    created_at: "2026-12-10T00:00:00.000Z",
    id,
    name,
    node_kind: "folder",
    ...(parentId ? { parent_id: parentId } : {}),
    sort_key: id,
    updated_at: "2026-12-10T00:00:00.000Z",
  };
}

describe("Library folder cycle guards (#1194)", () => {
  it("terminates cleanly on circular parent_id chains in folderTrail, descendants, and move-cycle checks", () => {
    const mutualCycle: TeamHubDocumentPlacementNode[] = [
      cyclicFolderNode("folder-a", "Folder A", "folder-b"),
      cyclicFolderNode("folder-b", "Folder B", "folder-a"),
    ];
    const selfCycle: TeamHubDocumentPlacementNode[] = [
      cyclicFolderNode("folder-self", "Self Folder", "folder-self"),
    ];

    expect(folderTrail(mutualCycle, "folder-a").map((f) => f.id)).toEqual([
      "folder-b",
      "folder-a",
    ]);
    expect(folderTrail(selfCycle, "folder-self").map((f) => f.id)).toEqual([
      "folder-self",
    ]);
    expect(
      folderDescendantFolders(mutualCycle, "folder-a").map((f) => f.id),
    ).toEqual(["folder-b"]);
    expect(folderDescendantDocuments(mutualCycle, "folder-a")).toEqual([]);
    expect(isFolderMoveCycle("folder-other", "folder-a", mutualCycle)).toBe(
      false,
    );
    expect(isFolderMoveCycle("folder-b", "folder-a", mutualCycle)).toBe(true);
  });
});

describe("Library mobile grid & tab row CSS guards (#1191)", () => {
  it("pins column 1 first-child wrapper and column 2 action menu under <=620px and allows tab row wrapping", () => {
    const librarySurfaceCss = readFileSync(
      resolve(import.meta.dirname, "../../app/library-surface.css"),
      "utf8",
    );
    expect(librarySurfaceCss).toMatch(
      /\.workspace-tab-row\s*\{[^}]*flex-wrap:\s*wrap;/su,
    );
    expect(librarySurfaceCss).toMatch(
      /@container\s*\(max-width:\s*620px\)\s*\{[^@]*\.workspace-file-row\s*>\s*:first-child,\s*\.workspace-file-row\s*>\s*\.workspace-file-name\s*\{[^}]*grid-column:\s*1;[^}]*grid-row:\s*1;[^}]*min-width:\s*0;/su,
    );
    expect(librarySurfaceCss).toMatch(
      /@container\s*\(max-width:\s*620px\)\s*\{[^@]*\.workspace-file-row\s*>\s*button:not\(\.workspace-file-name\)\s*\{[^}]*grid-column:\s*2;[^}]*grid-row:\s*1\s*\/\s*span\s*2;/su,
    );
  });
});
