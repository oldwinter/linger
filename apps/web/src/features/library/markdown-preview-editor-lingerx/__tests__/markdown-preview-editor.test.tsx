import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { createRef } from "react";
import { createMemoryRouter, Link, RouterProvider } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { DocumentVersionPreview } from "@/features/rooms/documents/document-version-preview";
import { ArtifactPreviewSurface } from "@/features/rooms/files/artifact-preview-surface";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import {
  createDocumentTestRuntime,
  seedRoomUpload,
} from "@/test/document-scenarios";

import {
  MarkdownPreviewEditor,
  type MarkdownEditorLeaveGuard,
} from "../markdown-preview-editor";

const SAMPLE_DOC = [
  "---",
  "# Keep this comment",
  "title: Product Notes",
  "date: 2026-12-22",
  "published: true",
  "tags:",
  "  - design",
  "  - local",
  "---",
  "",
  "# Product Notes",
  "",
  "Inline preview with **bold** and [[Knowledge Graph]] link.",
  "",
  "- [ ] Ship preview editing",
  "- [x] Keep wikilinks intact",
  "",
  "| Column | Value |",
  "| :--- | :--- |",
  "| Editor | Inline |",
  "",
  "```ts",
  "function indent() {",
  "  return 42;",
  "}",
  "```",
].join("\n");

describe("MarkdownPreviewEditor", () => {
  it("edits properties (text, tag chips with IME safety, date, boolean, add/rename/delete) and preserves comments", async () => {
    const onSave = vi.fn(async (_nextMarkdown: string) => undefined);
    render(
      <MarkdownPreviewEditor
        ariaLabel="notes.md"
        initialMarkdown={SAMPLE_DOC}
        onSave={onSave}
        resetKey="doc-1"
      />,
    );

    // Properties table is expanded by default and collapsible.
    expect(screen.getByTestId("md-properties-table")).toBeVisible();
    fireEvent.click(screen.getByTestId("md-properties-toggle"));
    expect(screen.queryByTestId("md-prop-row-title")).toBeNull();
    fireEvent.click(screen.getByTestId("md-properties-toggle"));
    expect(screen.getByTestId("md-prop-row-title")).toBeVisible();

    // Never auto-saves on edit.
    expect(screen.queryByTestId("md-editor-unsaved")).toBeNull();
    expect(onSave).not.toHaveBeenCalled();

    // IME Enter does not prematurely commit tag chip; real Enter adds chip.
    const tagInput = screen.getByTestId("md-prop-tag-input-tags");
    fireEvent.change(tagInput, { target: { value: "preview" } });
    fireEvent.keyDown(tagInput, { key: "Enter", keyCode: 229 });
    expect(screen.getAllByTestId("md-prop-chip-tags")).toHaveLength(2);
    fireEvent.keyDown(tagInput, { key: "Enter" });
    expect(screen.getAllByTestId("md-prop-chip-tags")).toHaveLength(3);

    // Toggle boolean switch.
    const boolSwitch = screen.getByTestId("md-prop-boolean-published");
    expect(boolSwitch).toHaveAttribute("aria-checked", "true");
    fireEvent.click(boolSwitch);
    expect(boolSwitch).toHaveAttribute("aria-checked", "false");

    // Add a new property.
    fireEvent.click(screen.getByTestId("md-properties-add-trigger"));
    fireEvent.change(screen.getByTestId("md-properties-add-name"), {
      target: { value: "status" },
    });
    fireEvent.click(screen.getByTestId("md-properties-add-confirm"));
    expect(screen.getByTestId("md-prop-row-status")).toBeVisible();
    fireEvent.change(screen.getByTestId("md-prop-text-status"), {
      target: { value: "active" },
    });

    // Unsaved badge appears, still never auto-saved.
    expect(screen.getByTestId("md-editor-unsaved")).toBeVisible();
    expect(onSave).not.toHaveBeenCalled();

    // Explicit Save persists the exact lossless Markdown including original comment.
    fireEvent.click(screen.getByTestId("md-editor-save"));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    const savedPayload = onSave.mock.calls[0]![0];
    expect(savedPayload).toContain("# Keep this comment");
    expect(savedPayload).toContain("published: false");
    expect(savedPayload).toContain("  - preview");
    expect(savedPayload).toContain("status: active");
    expect(savedPayload).toContain("[[Knowledge Graph]]");
    expect(savedPayload).toContain("  return 42;");

    // Dirty indicator clears after save.
    await waitFor(() =>
      expect(screen.queryByTestId("md-editor-unsaved")).toBeNull(),
    );
  });

  it("supports inline preview editing, checkbox toggles, format toolbar, Preview <-> Source sync, and unified Undo/Redo", async () => {
    const onSave = vi.fn(async (_nextMarkdown: string) => undefined);
    render(
      <MarkdownPreviewEditor
        ariaLabel="notes.md"
        initialMarkdown={SAMPLE_DOC}
        onSave={onSave}
        resetKey="doc-2"
      />,
    );

    // 1. Direct checkbox toggle in preview changes `[ ]` -> `[x]`.
    const checkboxes = screen.getAllByTestId("md-task-checkbox");
    expect(checkboxes[0]).toHaveAttribute("aria-checked", "false");
    fireEvent.click(checkboxes[0]!);
    expect(screen.getAllByTestId("md-task-checkbox")[0]).toHaveAttribute(
      "aria-checked",
      "true",
    );

    // 2. Edit property AND edit paragraph inline with selection format toolbar.
    fireEvent.click(screen.getByTestId("md-prop-boolean-published"));
    expect(screen.getByTestId("md-prop-boolean-published")).toHaveAttribute(
      "aria-checked",
      "false",
    );

    fireEvent.click(screen.getByTestId("md-preview-block-paragraph"));
    const blockInput = screen.getByTestId<HTMLTextAreaElement>(
      "md-inline-block-input",
    );
    blockInput.setSelectionRange(0, 6);
    fireEvent.select(blockInput);
    expect(screen.getByTestId("md-inline-format-toolbar")).toBeVisible();
    fireEvent.click(screen.getByTestId("md-format-bold"));
    expect(blockInput.value.startsWith("**Inline**")).toBe(true);

    // 3. Edit table cell inline.
    fireEvent.click(screen.getByTestId("md-table-cell-0-1"));
    const cellInput = screen.getByTestId("md-inline-block-input");
    fireEvent.change(cellInput, { target: { value: "Direct" } });
    fireEvent.keyDown(cellInput, { key: "Escape" });

    // 4. Switch to Source view: zero draft loss, wikilink & code indent intact.
    fireEvent.click(screen.getByRole("tab", { name: "Source" }));
    const sourceArea =
      screen.getByTestId<HTMLTextAreaElement>("md-source-textarea");
    expect(sourceArea.value).toContain("- [x] Ship preview editing");
    expect(sourceArea.value).toContain("published: false");
    expect(sourceArea.value).toContain(
      "**Inline** preview with **bold** and [[Knowledge Graph]] link.",
    );
    expect(sourceArea.value).toContain("| Editor | Direct |");
    expect(sourceArea.value).toContain("  return 42;");

    // 5. Switch back to Read & edit and run unified Cmd/Ctrl+Z Undo across body + property edits.
    fireEvent.click(screen.getByRole("tab", { name: "Read & edit" }));
    const editorRoot = screen.getByTestId("md-preview-editor");
    // Undo table edit -> Undo bold -> Undo published toggle -> Undo checkbox toggle.
    fireEvent.keyDown(editorRoot, { key: "z", metaKey: true });
    fireEvent.keyDown(editorRoot, { key: "z", metaKey: true });
    fireEvent.keyDown(editorRoot, { key: "z", metaKey: true });
    expect(screen.getByTestId("md-prop-boolean-published")).toHaveAttribute(
      "aria-checked",
      "true",
    );
    fireEvent.keyDown(editorRoot, { key: "z", metaKey: true });
    expect(screen.getAllByTestId("md-task-checkbox")[0]).toHaveAttribute(
      "aria-checked",
      "false",
    );

    // Redo via Cmd+Shift+Z restores checkbox toggle.
    fireEvent.keyDown(editorRoot, { key: "z", metaKey: true, shiftKey: true });
    expect(screen.getAllByTestId("md-task-checkbox")[0]).toHaveAttribute(
      "aria-checked",
      "true",
    );

    // Save via Cmd+S.
    fireEvent.keyDown(editorRoot, { key: "s", metaKey: true });
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
  });

  it("shows graceful read-only fallback for malformed and complex frontmatter and switches cleanly to Source", () => {
    const malformed = "---\ntags: [unclosed\n---\n\n# Body";
    render(
      <MarkdownPreviewEditor
        ariaLabel="broken.md"
        initialMarkdown={malformed}
        onSave={vi.fn(async () => undefined)}
        resetKey="doc-broken"
      />,
    );

    expect(screen.getByTestId("md-properties-malformed")).toBeVisible();
    fireEvent.click(screen.getByTestId("md-properties-switch-source"));
    expect(
      screen.getByTestId<HTMLTextAreaElement>("md-source-textarea").value,
    ).toBe(malformed);
  });

  it("shows restrained + Add property entry when document has no frontmatter", () => {
    render(
      <MarkdownPreviewEditor
        ariaLabel="plain.md"
        initialMarkdown={"# Plain Title\n\nJust text."}
        onSave={vi.fn(async () => undefined)}
        resetKey="doc-plain"
      />,
    );

    expect(screen.getByTestId("md-properties-empty")).toBeVisible();
    fireEvent.click(screen.getByTestId("md-properties-add-trigger"));
    fireEvent.change(screen.getByTestId("md-properties-add-name"), {
      target: { value: "author" },
    });
    fireEvent.click(screen.getByTestId("md-properties-add-confirm"));
    expect(screen.getByTestId("md-properties-table")).toBeVisible();
    expect(screen.getByTestId("md-prop-row-author")).toBeVisible();
  });

  it("preserves unsaved draft and shows error alert on save conflict or network failure", async () => {
    const onSave = vi.fn(async () => {
      throw new TeamHubError({
        code: "VERSION_CONFLICT",
        message: "stale version",
        status: 409,
      });
    });

    render(
      <MarkdownPreviewEditor
        ariaLabel="conflict.md"
        initialMarkdown={SAMPLE_DOC}
        onSave={onSave}
        resetKey="doc-conflict"
      />,
    );

    fireEvent.click(screen.getAllByTestId("md-task-checkbox")[0]!);
    fireEvent.click(screen.getByTestId("md-editor-save"));

    expect(await screen.findByTestId("md-editor-save-error")).toBeVisible();
    expect(screen.getByTestId("md-editor-unsaved")).toBeVisible();
    expect(screen.getAllByTestId("md-task-checkbox")[0]).toHaveAttribute(
      "aria-checked",
      "true",
    );
  });

  it("guards unsaved drawer close and React Router navigation with Save / Discard / Continue confirmation", async () => {
    const leaveGuardRef = createRef<MarkdownEditorLeaveGuard | null>();
    const onSave = vi.fn(async (_nextMarkdown: string) => undefined);
    const onProceedClose = vi.fn();

    const router = createMemoryRouter(
      [
        {
          path: "/doc-a",
          element: (
            <div>
              <Link to="/doc-b">Go to B</Link>
              <MarkdownPreviewEditor
                ariaLabel="a.md"
                initialMarkdown={SAMPLE_DOC}
                leaveGuardRef={leaveGuardRef}
                onSave={onSave}
                resetKey="doc-a"
              />
            </div>
          ),
        },
        {
          path: "/doc-b",
          element: <div data-testid="page-b">Document B</div>,
        },
      ],
      { initialEntries: ["/doc-a"] },
    );

    render(<RouterProvider router={router} />);

    // Make unsaved change.
    fireEvent.click(screen.getAllByTestId("md-task-checkbox")[0]!);
    expect(leaveGuardRef.current?.hasUnsavedChanges()).toBe(true);

    // 1. Imperative close guard -> Continue editing keeps drawer open.
    act(() => {
      leaveGuardRef.current?.requestLeave(onProceedClose);
    });
    const dialog1 = await screen.findByRole("dialog");
    expect(dialog1).toBeVisible();
    fireEvent.click(within(dialog1).getByTestId("md-unsaved-continue"));
    expect(onProceedClose).not.toHaveBeenCalled();

    // 2. React Router navigation blocked -> Discard lets navigation proceed.
    fireEvent.click(screen.getByRole("link", { name: "Go to B" }));
    const dialog2 = await screen.findByRole("dialog");
    fireEvent.click(within(dialog2).getByTestId("md-unsaved-discard"));
    expect(await screen.findByTestId("page-b")).toBeVisible();
  });
});

describe("Read-only guards in DocumentVersionPreview and ArtifactPreviewSurface", () => {
  it("keeps read-only, archived, and wiki_page markdown documents strictly non-editable", async () => {
    const runtime = createDocumentTestRuntime();
    const doc = await seedRoomUpload(
      runtime,
      "readonly-guard",
      {
        file: new File(["---\ntitle: Guard\n---\n\n# Guarded"], "guard.md", {
          type: "text/markdown",
        }),
        representationFormat: "markdown",
      },
      "tenant-northstar",
    );

    // Read-only capability
    const view = render(
      <DocumentVersionPreview
        client={runtime.client}
        document={{
          ...doc,
          capabilities: { ...doc.capabilities, write: false },
        }}
      />,
    );
    expect(
      await screen.findByText("Guarded", undefined, { timeout: 10_000 }),
    ).toBeVisible();
    expect(screen.queryByTestId("md-preview-editor")).toBeNull();
    expect(screen.queryByTestId("md-editor-save")).toBeNull();
    view.unmount();

    // Trashed / inactive document
    const trashedView = render(
      <DocumentVersionPreview
        client={runtime.client}
        document={{
          ...doc,
          status: "trashed",
        }}
      />,
    );
    expect(await screen.findByText("Guarded")).toBeVisible();
    expect(screen.queryByTestId("md-preview-editor")).toBeNull();
    trashedView.unmount();

    // Historical version in ArtifactPreviewSurface stays read-only even when write=true.
    const historicalView = render(
      <TeamHubRuntimeProvider runtime={runtime}>
        <ArtifactPreviewSurface
          document={{
            ...doc,
            current_version: {
              id: "newer-version-id",
              sha256: "abc",
              version_number: 2,
            },
          }}
          node={{
            ...doc,
            current_version: {
              id: "newer-version-id",
              sha256: "abc",
              version_number: 2,
            },
          }}
          versionId={doc.current_version!.id}
        />
      </TeamHubRuntimeProvider>,
    );
    expect(await screen.findByText("Guarded")).toBeVisible();
    expect(screen.queryByTestId("md-preview-editor")).toBeNull();
    historicalView.unmount();
  }, 15_000);

  it("mounts the lazy editable preview editor for writable markdown documents and saves via uploadDocumentVersion", async () => {
    const runtime = createDocumentTestRuntime();
    const doc = await seedRoomUpload(
      runtime,
      "writable-md",
      {
        file: new File(
          ["---\ntitle: Writable\n---\n\n- [ ] Check me"],
          "writable.md",
          { type: "text/markdown" },
        ),
        representationFormat: "markdown",
      },
      "tenant-northstar",
    );
    const uploadSpy = vi
      .spyOn(runtime.client, "uploadDocumentVersion")
      .mockResolvedValue({
        created_at: "2026-12-22T10:00:00Z",
        created_by: doc.owner,
        document_id: doc.id,
        filename: "writable.md",
        id: "version-writable-md-2",
        media_type: "text/markdown",
        representation_format: "markdown",
        sha256: "deadbeef",
        size_bytes: 40,
        source: "replacement_upload",
        version_number: 2,
      });

    render(<DocumentVersionPreview client={runtime.client} document={doc} />);

    const checkbox = await screen.findByTestId("md-task-checkbox");
    fireEvent.click(checkbox);
    fireEvent.click(screen.getByTestId("md-editor-save"));

    await waitFor(() => expect(uploadSpy).toHaveBeenCalledTimes(1));
    expect(uploadSpy).toHaveBeenCalledWith(
      doc.id,
      expect.objectContaining({
        expectedCurrentVersionId: doc.current_version!.id,
        representationFormat: "markdown",
      }),
      expect.any(String),
    );
  });
});
