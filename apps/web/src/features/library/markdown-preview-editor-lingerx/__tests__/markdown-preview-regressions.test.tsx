import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { createRef } from "react";
import {
  createMemoryRouter,
  Link,
  MemoryRouter,
  RouterProvider,
} from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { DocumentVersionPreview } from "@/features/rooms/documents/document-version-preview";
import { loadArtifactPreview } from "@/features/rooms/files/artifact-preview-loader";
import { ArtifactPreviewSurface } from "@/features/rooms/files/artifact-preview-surface";
import { ConnectedFilePanelTab } from "@/features/rooms/task-sidebar/adapters/file-panel-tab";
import { openPanelTab } from "@/features/rooms/task-sidebar/panel-tab-store";
import { selectMountedTaskTabs } from "@/features/rooms/task-sidebar/task-keep-alive";
import { TaskSidebar } from "@/features/rooms/task-sidebar/task-sidebar";
import { digestBlobSha256 } from "@/features/teamhub/sha256-digest";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubDocument,
  TeamHubDocumentVersion,
} from "@/features/teamhub/teamhub-types";
import {
  createDocumentTestRuntime,
  documentSeeds,
  seedRoomUpload,
} from "@/test/document-scenarios";

import { markdownDirtyGuardRegistry } from "../dirty-guard-registry";
import {
  MarkdownPreviewEditor,
  type MarkdownEditorLeaveGuard,
} from "../markdown-preview-editor";
import { resolveMarkdownSaveFilename } from "../markdown-version-save";

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function seedNextMarkdownVersion(
  runtime: ReturnType<typeof createDocumentTestRuntime>,
  doc: TeamHubDocument,
  versionId: string,
  versionNumber: number,
  markdown: string,
  filename = doc.title,
): Promise<TeamHubDocumentVersion> {
  const file = new File([markdown], filename, { type: "text/markdown" });
  const version: TeamHubDocumentVersion = {
    created_at: "2026-12-22T12:00:00Z",
    created_by: doc.owner,
    document_id: doc.id,
    filename,
    id: versionId,
    media_type: "text/markdown",
    representation_format: "markdown",
    sha256: await digestBlobSha256(file),
    size_bytes: file.size,
    source: "replacement_upload",
    version_number: versionNumber,
  };
  documentSeeds(runtime).versions.set(version.id, version);
  documentSeeds(runtime).contents.set(version.id, file);
  return version;
}

describe("Codex Round 1 regressions (P1-1 through P1-12 and P2-1, P2-2)", () => {
  it("P1-1: guards sidebar tab close, keeps dirty tabs mounted beyond keep-alive LRU, skips dirty tabs on tab-cap eviction, and coordinates multi-instance router blocking", async () => {
    // 1. selectMountedTaskTabs keeps pinned dirty tabs mounted beyond windowSize=3.
    const mounted = selectMountedTaskTabs({
      activeTabId: "tab-4",
      lastActivatedAt: {
        "tab-1": 1,
        "tab-2": 2,
        "tab-3": 3,
        "tab-4": 4,
      },
      openTabIds: ["tab-1", "tab-2", "tab-3", "tab-4"],
      pinnedTabIds: new Set(["tab-1"]),
      windowSize: 3,
    });
    expect(mounted).toContain("tab-1");
    expect(mounted).toContain("tab-4");

    // 2. openPanelTab LRU eviction (PANEL_TAB_CAP = 6) skips dirty tabs.
    const cleanupDirtyPin = markdownDirtyGuardRegistry.register({
      id: "test-dirty-tab-1",
      tabId: "file:doc-dirty",
      isDirty: () => true,
      requestLeave: () => undefined,
    });
    try {
      const scope = {
        accountId: "acc-1",
        roomId: "room-1",
        tenantId: "tenant-1",
        temporary: {},
      };
      openPanelTab(scope, {
        documentId: "doc-dirty",
        kind: "file",
        title: "Dirty.md",
      });
      for (let i = 1; i <= 6; i += 1) {
        openPanelTab(scope, {
          documentId: `doc-clean-${i}`,
          kind: "file",
          title: `Clean-${i}.md`,
        });
      }
      const stateAfterCap = openPanelTab(scope, {
        documentId: "doc-clean-7",
        kind: "file",
        title: "Clean-7.md",
      });
      expect(stateAfterCap.openTabIds).toContain("file:doc-dirty");
    } finally {
      cleanupDirtyPin();
    }

    // 3. TaskSidebar tab close button prompts when a mounted file tab is dirty.
    const runtime = createDocumentTestRuntime();
    const doc = await seedRoomUpload(
      runtime,
      "sidebar-dirty-close",
      {
        file: new File(["# Sidebar Doc\n\n- [ ] Task A"], "sidebar.md", {
          type: "text/markdown",
        }),
        representationFormat: "markdown",
      },
      "tenant-northstar",
    );
    const onCloseTab = vi.fn();
    const queryClient = new QueryClient();
    const tabId = `file:${doc.id}`;
    const view = render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <TaskSidebar
              accountId="acc-1"
              activeTabId={tabId}
              actors={[]}
              documents={[doc]}
              lastActivatedAt={{ [tabId]: Date.now() }}
              mentionOptions={[]}
              onActiveChange={vi.fn()}
              onCloseTab={onCloseTab}
              onCollapse={vi.fn()}
              onCreate={vi.fn()}
              roomId="room-1"
              roomMembers={[]}
              roomName="General"
              tabs={[
                {
                  documentId: doc.id,
                  id: tabId,
                  kind: "file",
                  lastActivatedAt: Date.now(),
                  previewCurrentVersion: true,
                  title: doc.title,
                },
              ]}
              tasksByMessageId={{}}
              tenantId="tenant-northstar"
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    const checkbox = await screen.findByTestId("md-task-checkbox", undefined, {
      timeout: 10_000,
    });
    fireEvent.click(checkbox);

    const closeButton = screen.getByRole("button", { name: /close/i });
    fireEvent.click(closeButton);

    const dialog = await screen.findByRole("dialog");
    expect(onCloseTab).not.toHaveBeenCalled();

    // Continue editing cancels close.
    fireEvent.click(within(dialog).getByTestId("md-unsaved-continue"));
    expect(onCloseTab).not.toHaveBeenCalled();

    // Closing again and clicking Discard proceeds to close tab.
    fireEvent.click(closeButton);
    const dialog2 = await screen.findByRole("dialog");
    fireEvent.click(within(dialog2).getByTestId("md-unsaved-discard"));
    expect(onCloseTab).toHaveBeenCalledWith(tabId);
    view.unmount();

    // 4. Two simultaneously mounted dirty editors coordinate via one router blocker.
    const router = createMemoryRouter(
      [
        {
          path: "/dual",
          element: (
            <div>
              <Link to="/other">Leave Dual</Link>
              <MarkdownPreviewEditor
                ariaLabel="first.md"
                initialMarkdown="- [ ] First"
                onSave={async () => undefined}
                resetKey="dual-1"
              />
              <MarkdownPreviewEditor
                ariaLabel="second.md"
                initialMarkdown="- [ ] Second"
                onSave={async () => undefined}
                resetKey="dual-2"
              />
            </div>
          ),
        },
        {
          path: "/other",
          element: <div data-testid="other-route">Other route</div>,
        },
      ],
      { initialEntries: ["/dual"] },
    );

    render(<RouterProvider router={router} />);
    const checkboxes = screen.getAllByTestId("md-task-checkbox");
    expect(checkboxes).toHaveLength(2);
    fireEvent.click(checkboxes[0]!);
    fireEvent.click(checkboxes[1]!);

    fireEvent.click(screen.getByRole("link", { name: "Leave Dual" }));
    // Prompts for Editor 1 -> discard -> automatically prompts for Editor 2!
    const firstDialog = await screen.findByRole("dialog");
    fireEvent.click(within(firstDialog).getByTestId("md-unsaved-discard"));

    const secondDialog = await screen.findByRole("dialog");
    expect(screen.queryByTestId("other-route")).toBeNull();
    fireEvent.click(within(secondDialog).getByTestId("md-unsaved-discard"));

    expect(await screen.findByTestId("other-route")).toBeVisible();
  }, 15_000);

  it("P1-2: refreshes expired preview URLs in place without unmounting dirty drafts and shows conflict banner on remote version arrival", async () => {
    const runtime = createDocumentTestRuntime();
    const doc = await seedRoomUpload(
      runtime,
      "dirty-refresh-conflict",
      {
        file: new File(
          ["# Live Note\n\n- [ ] Keep draft\n\n![Logo](./logo.png)"],
          "live.md",
          { type: "text/markdown" },
        ),
        representationFormat: "markdown",
      },
      "tenant-northstar",
    );

    let sessionNum = 0;
    const createSession = vi.fn(() => ({
      expires_at: new Date(Date.now() + 5_000).toISOString(),
      preview_url: `https://preview.example.test/v0/document-previews/token-${++sessionNum}/live.md`,
    }));
    runtime.server.on(
      "POST",
      "/v0/document-versions/{documentVersionId}/preview-sessions",
      createSession,
    );

    vi.useFakeTimers({ shouldAdvanceTime: true });
    const view = render(
      <DocumentVersionPreview client={runtime.client} document={doc} />,
    );

    const checkbox = await screen.findByTestId("md-task-checkbox", undefined, {
      timeout: 10_000,
    });
    fireEvent.click(checkbox);
    expect(screen.getByTestId("md-editor-unsaved")).toBeVisible();

    // Expire preview session and click Refresh preview -> token refreshes in place, draft stays dirty!
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6_000);
    });
    const refreshBtn = await screen.findByRole("button", {
      name: "Refresh preview",
    });
    fireEvent.click(refreshBtn);

    await waitFor(() => {
      expect(createSession).toHaveBeenCalledTimes(2);
      expect(screen.getByRole("img", { name: "Logo" })).toHaveAttribute(
        "src",
        "https://preview.example.test/v0/document-previews/token-2/logo.png",
      );
    });
    // Unsaved draft survived session refresh intact!
    expect(screen.getByTestId("md-editor-unsaved")).toBeVisible();
    expect(screen.getByTestId("md-task-checkbox")).toHaveAttribute(
      "aria-checked",
      "true",
    );

    vi.useRealTimers();

    // Now simulate a remote v2 arriving while the user still has unsaved edits!
    const v2 = await seedNextMarkdownVersion(
      runtime,
      doc,
      "version-remote-v2",
      2,
      "# Remote V2\n\n- [ ] Remote task",
      "live.md",
    );

    const updatedDoc = {
      ...doc,
      current_version: {
        id: v2.id,
        sha256: v2.sha256,
        version_number: v2.version_number,
      },
    };
    view.rerender(
      <DocumentVersionPreview client={runtime.client} document={updatedDoc} />,
    );

    // Editor did NOT unmount and shows actionable conflict banner!
    const conflictBanner = await screen.findByTestId(
      "md-editor-remote-conflict",
    );
    expect(conflictBanner).toBeVisible();
    expect(screen.getByTestId("md-editor-unsaved")).toBeVisible();

    // Overwrite & save uploads against remote v2 as expectedCurrentVersionId!
    const v3Result = await seedNextMarkdownVersion(
      runtime,
      doc,
      "version-overwrite-v3",
      3,
      "# Live Note\n\n- [x] Keep draft\n\n![Logo](./logo.png)",
      "live.md",
    );
    const uploadSpy = vi
      .spyOn(runtime.client, "uploadDocumentVersion")
      .mockResolvedValueOnce(v3Result);
    fireEvent.click(screen.getByTestId("md-conflict-overwrite"));

    await waitFor(() => expect(uploadSpy).toHaveBeenCalledTimes(1));
    expect(uploadSpy).toHaveBeenCalledWith(
      doc.id,
      expect.objectContaining({
        expectedCurrentVersionId: v2.id,
      }),
      expect.any(String),
    );
    await waitFor(() =>
      expect(screen.queryByTestId("md-editor-remote-conflict")).toBeNull(),
    );
    view.unmount();
  }, 15_000);

  it("P1-3: updates save baseline after external version loads and discards late save callbacks after document switch", async () => {
    const runtime = createDocumentTestRuntime();
    const docA = await seedRoomUpload(
      runtime,
      "doc-a-baseline",
      {
        file: new File(["- [ ] Alpha"], "alpha.md", { type: "text/markdown" }),
        representationFormat: "markdown",
      },
      "tenant-northstar",
    );
    const docB = await seedRoomUpload(
      runtime,
      "doc-b-baseline",
      {
        file: new File(["# Beta Body"], "beta.md", { type: "text/markdown" }),
        representationFormat: "markdown",
      },
      "tenant-northstar",
    );

    const v2Result = await seedNextMarkdownVersion(
      runtime,
      docA,
      "version-doc-a-v2",
      2,
      "- [x] Alpha",
      "alpha.md",
    );
    const uploadSpy = vi
      .spyOn(runtime.client, "uploadDocumentVersion")
      .mockResolvedValueOnce(v2Result);

    // Save v1 -> v2 on docA.
    const view = render(
      <DocumentVersionPreview client={runtime.client} document={docA} />,
    );
    fireEvent.click(
      await screen.findByTestId("md-task-checkbox", undefined, {
        timeout: 10_000,
      }),
    );
    fireEvent.click(screen.getByTestId("md-editor-save"));
    await screen.findByTestId("md-editor-saved");

    // External collaborator uploads v3 while docA is clean.
    const v3 = await seedNextMarkdownVersion(
      runtime,
      docA,
      "version-doc-a-v3",
      3,
      "- [ ] Remote V3",
      "alpha.md",
    );

    const docAv3 = {
      ...docA,
      current_version: {
        id: v3.id,
        sha256: v3.sha256,
        version_number: v3.version_number,
      },
    };
    view.rerender(
      <DocumentVersionPreview client={runtime.client} document={docAv3} />,
    );
    expect(await screen.findByText("Remote V3")).toBeVisible();

    // Next save must use v3 as expectedCurrentVersionId (not stale v2), and
    // switching to docB while save is in flight must discard the late callback!
    let resolveLateSave!: (version: TeamHubDocumentVersion) => void;
    uploadSpy.mockImplementationOnce(
      () =>
        new Promise<TeamHubDocumentVersion>((resolve) => {
          resolveLateSave = resolve;
        }),
    );

    fireEvent.click(screen.getByTestId("md-task-checkbox"));
    fireEvent.click(screen.getByTestId("md-editor-save"));

    await waitFor(() => expect(uploadSpy).toHaveBeenCalledTimes(2));
    expect(uploadSpy).toHaveBeenLastCalledWith(
      docA.id,
      expect.objectContaining({ expectedCurrentVersionId: v3.id }),
      expect.any(String),
    );

    // Switch to docB BEFORE docA's upload settles.
    view.rerender(
      <DocumentVersionPreview client={runtime.client} document={docB} />,
    );
    expect(await screen.findByText("Beta Body")).toBeVisible();

    // Now resolve docA's late save -> docB MUST remain displayed untouched!
    await act(async () => {
      resolveLateSave({
        created_at: "2026-12-22T12:00:00Z",
        created_by: docA.owner,
        document_id: docA.id,
        filename: "alpha.md",
        id: "late-version-4",
        media_type: "text/markdown",
        representation_format: "markdown",
        sha256: "abc123",
        size_bytes: 20,
        source: "replacement_upload",
        version_number: 4,
      });
      await Promise.resolve();
    });

    expect(screen.getByText("Beta Body")).toBeVisible();
    expect(screen.queryByText("Remote V3")).toBeNull();
    view.unmount();
  }, 15_000);

  it("P1-4: keeps pinned version tabs strictly read-only even when pinned to current version and preserves characters typed during an in-flight save", async () => {
    const runtime = createDocumentTestRuntime();
    const doc = await seedRoomUpload(
      runtime,
      "pinned-readonly-check",
      {
        file: new File(["# Pinned Heading\n\n- [ ] Pinned task"], "pinned.md", {
          type: "text/markdown",
        }),
        representationFormat: "markdown",
      },
      "tenant-northstar",
    );

    // Pinned tab pointing at the CURRENT version id (`previewCurrentVersion` false) MUST be read-only!
    const pinnedView = render(
      <MemoryRouter>
        <QueryClientProvider client={new QueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <ConnectedFilePanelTab
              documentId={doc.id}
              previewCurrentVersion={false}
              tenantId={doc.tenant_id}
              versionId={doc.current_version!.id}
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );
    expect(
      await screen.findByText("Pinned Heading", undefined, { timeout: 10_000 }),
    ).toBeVisible();
    expect(screen.queryByTestId("md-preview-editor")).toBeNull();
    expect(screen.queryByTestId("md-editor-save")).toBeNull();
    pinnedView.unmount();

    // Characters typed while onSave is in flight remain dirty and intact after upload resolves.
    let resolveSave!: () => void;
    const savedPayloads: string[] = [];
    const onSave = vi.fn((nextMarkdown: string) => {
      savedPayloads.push(nextMarkdown);
      return new Promise<void>((resolve) => {
        resolveSave = resolve;
      });
    });

    render(
      <MarkdownPreviewEditor
        ariaLabel="inflight.md"
        initialMarkdown="Initial text"
        onSave={onSave}
        resetKey="inflight-1"
      />,
    );

    fireEvent.click(screen.getByRole("tab", { name: "Source" }));
    const textarea = screen.getByTestId("md-source-textarea");
    fireEvent.change(textarea, { target: { value: "Saved part" } });
    fireEvent.click(screen.getByTestId("md-editor-save"));
    expect(onSave).toHaveBeenCalledTimes(1);

    // User keeps typing while upload is in flight!
    fireEvent.change(textarea, {
      target: { value: "Saved part + typed live" },
    });

    await act(async () => {
      resolveSave();
      await Promise.resolve();
    });

    expect(savedPayloads).toEqual(["Saved part"]);
    expect(screen.getByTestId("md-source-textarea")).toHaveValue(
      "Saved part + typed live",
    );
    expect(screen.getByTestId("md-editor-unsaved")).toBeVisible();
  }, 15_000);

  it("P1-5: uses latest renamed document title when saving instead of reverting to old version filename", async () => {
    expect(
      resolveMarkdownSaveFilename({ title: "Q4 Launch Plan" }, "old-draft.md"),
    ).toBe("Q4 Launch Plan.md");
    expect(
      resolveMarkdownSaveFilename({ title: "Handbook" }, "old-guide.markdown"),
    ).toBe("Handbook.markdown");
    expect(
      resolveMarkdownSaveFilename({ title: "Exact.md" }, "old-draft.md"),
    ).toBe("Exact.md");

    const runtime = createDocumentTestRuntime();
    const doc = await seedRoomUpload(
      runtime,
      "renamed-doc-save",
      {
        file: new File(["- [ ] Rename test"], "old-draft.md", {
          type: "text/markdown",
        }),
        representationFormat: "markdown",
      },
      "tenant-northstar",
    );
    const savedRenamed = await seedNextMarkdownVersion(
      runtime,
      doc,
      "version-renamed-v2",
      2,
      "- [x] Rename test",
      "Q4 Launch Plan.md",
    );
    const uploadSpy = vi
      .spyOn(runtime.client, "uploadDocumentVersion")
      .mockResolvedValueOnce(savedRenamed);

    render(
      <DocumentVersionPreview
        client={runtime.client}
        document={{ ...doc, title: "Q4 Launch Plan" }}
      />,
    );
    fireEvent.click(
      await screen.findByTestId("md-task-checkbox", undefined, {
        timeout: 10_000,
      }),
    );
    fireEvent.click(screen.getByTestId("md-editor-save"));

    await waitFor(() => expect(uploadSpy).toHaveBeenCalledTimes(1));
    const uploadInput = uploadSpy.mock.calls[0]![1];
    expect(uploadInput.file.name).toBe("Q4 Launch Plan.md");
  }, 15_000);

  it("P1-6: preserves UTF-8 BOM & CRLF on decode/save, degrades invalid UTF-8 to read-only with notice, and formats CRLF source text without offset drift", async () => {
    const runtime = createDocumentTestRuntime();
    const bomCrlfBytes = new TextEncoder().encode(
      "\uFEFF# BOM Heading\r\n\r\nLine two\r\nSelect target here\r\n",
    );
    const bomDoc = await seedRoomUpload(
      runtime,
      "bom-crlf-doc",
      {
        file: new File([bomCrlfBytes], "bom.md", { type: "text/markdown" }),
        representationFormat: "markdown",
      },
      "tenant-northstar",
    );

    const loadedBom = await loadArtifactPreview({
      client: runtime.client,
      documentId: bomDoc.id,
      signal: new AbortController().signal,
      versionId: bomDoc.current_version!.id,
    });
    expect(loadedBom.utf8Valid).toBe(true);
    expect(loadedBom.textContent?.startsWith("\uFEFF")).toBe(true);
    expect(loadedBom.textContent).toContain("\r\n");

    // Source formatting on CRLF + BOM aligns 1:1 and preserves BOM + CRLF on save.
    const savedSnapshots: string[] = [];
    const editorView = render(
      <MarkdownPreviewEditor
        ariaLabel="bom.md"
        initialMarkdown={loadedBom.textContent!}
        onSave={async (next) => {
          savedSnapshots.push(next);
        }}
        resetKey="bom-editor"
      />,
    );
    fireEvent.click(screen.getByRole("tab", { name: "Source" }));
    const sourceBox =
      screen.getByTestId<HTMLTextAreaElement>("md-source-textarea");
    const start = sourceBox.value.indexOf("target");
    sourceBox.setSelectionRange(start, start + 6);
    fireEvent.keyDown(sourceBox, { ctrlKey: true, key: "b" });
    fireEvent.click(screen.getByTestId("md-editor-save"));
    await waitFor(() => expect(savedSnapshots).toHaveLength(1));
    expect(savedSnapshots[0]).toBe(
      "\uFEFF# BOM Heading\r\n\r\nLine two\r\nSelect **target** here\r\n",
    );
    editorView.unmount();

    // Invalid UTF-8 bytes must degrade to read-only with a friendly notice.
    const invalidBytes = new Uint8Array([
      0xff, 0xfe, 0x23, 0x20, 0x42, 0x61, 0x64,
    ]);
    const invalidDoc = await seedRoomUpload(
      runtime,
      "invalid-utf8-doc",
      {
        file: new File([invalidBytes], "bad-encoding.md", {
          type: "text/markdown",
        }),
        representationFormat: "markdown",
      },
      "tenant-northstar",
    );

    const loadedInvalid = await loadArtifactPreview({
      client: runtime.client,
      documentId: invalidDoc.id,
      signal: new AbortController().signal,
      versionId: invalidDoc.current_version!.id,
    });
    expect(loadedInvalid.utf8Valid).toBe(false);

    const invalidView = render(
      <DocumentVersionPreview client={runtime.client} document={invalidDoc} />,
    );
    expect(
      await screen.findByTestId("md-invalid-utf8-notice", undefined, {
        timeout: 10_000,
      }),
    ).toBeVisible();
    expect(screen.queryByTestId("md-preview-editor")).toBeNull();
    invalidView.unmount();

    const invalidSurfaceView = render(
      <TeamHubRuntimeProvider runtime={runtime}>
        <ArtifactPreviewSurface document={invalidDoc} node={invalidDoc} />
      </TeamHubRuntimeProvider>,
    );
    expect(
      await screen.findByTestId("md-invalid-utf8-notice", undefined, {
        timeout: 10_000,
      }),
    ).toBeVisible();
    expect(screen.queryByTestId("md-preview-editor")).toBeNull();
    invalidSurfaceView.unmount();
  }, 15_000);

  it("P1-9: flushes unblurred property key renames and pending tags on Cmd/Ctrl+S and keeps Cmd/Ctrl+Z local inside property inputs", async () => {
    const savedSnapshots: string[] = [];
    render(
      <MarkdownPreviewEditor
        ariaLabel="props-flush.md"
        initialMarkdown={
          "---\nauthor: Alice\ntags:\n  - core\n---\n\n- [ ] Body task"
        }
        onSave={async (next) => {
          savedSnapshots.push(next);
        }}
        resetKey="props-flush-1"
      />,
    );

    // 1. Edit body task so body has an undoable change.
    fireEvent.click(screen.getByTestId("md-task-checkbox"));
    expect(screen.getByTestId("md-task-checkbox")).toHaveAttribute(
      "aria-checked",
      "true",
    );

    // 2. Focus tag input, type a tag without pressing Enter, press Cmd/Ctrl+Z -> must NOT undo body task!
    const tagInput = screen.getByTestId("md-prop-tag-input-tags");
    fireEvent.focus(tagInput);
    fireEvent.change(tagInput, { target: { value: "urgent" } });
    fireEvent.keyDown(tagInput, { ctrlKey: true, key: "z" });
    expect(screen.getByTestId("md-task-checkbox")).toHaveAttribute(
      "aria-checked",
      "true",
    );

    // 3. Edit property key without blurring AND keep pending tag unblurred, then hit Ctrl+S -> both flushed & saved!
    const keyInput = screen.getByTestId("md-prop-key-author");
    fireEvent.change(keyInput, { target: { value: "owner" } });
    fireEvent.keyDown(keyInput, { ctrlKey: true, key: "s" });

    await waitFor(() => expect(savedSnapshots).toHaveLength(1));
    expect(savedSnapshots[0]).toContain("owner: Alice");
    expect(savedSnapshots[0]).not.toContain("author: Alice");
    expect(savedSnapshots[0]).toContain("  - urgent");
  });

  it("P1-10: keeps empty-document textarea mounted after first character and preserves trailing Enter & heading/table trailing spaces while editing", () => {
    // 1. Empty document first character does not unmount textarea.
    const emptyView = render(
      <MarkdownPreviewEditor
        ariaLabel="empty.md"
        initialMarkdown=""
        onSave={async () => undefined}
        resetKey="empty-doc-1"
      />,
    );
    fireEvent.click(screen.getByTestId("md-preview-empty-trigger"));
    const firstInput = screen.getByTestId("md-inline-block-input");
    fireEvent.change(firstInput, { target: { value: "H" } });
    const afterFirstChar = screen.getByTestId("md-inline-block-input");
    expect(afterFirstChar).toBe(firstInput);
    expect(afterFirstChar).toHaveValue("H");
    fireEvent.change(afterFirstChar, { target: { value: "Hello\nWorld" } });
    expect(screen.getByTestId("md-inline-block-input")).toBe(firstInput);
    expect(firstInput).toHaveValue("Hello\nWorld");
    emptyView.unmount();

    // 2. Paragraph trailing Enter + heading trailing space + table cell trailing space.
    render(
      <MarkdownPreviewEditor
        ariaLabel="typing.md"
        initialMarkdown={
          "# Title\n\nFirst paragraph\n\n| Col1 | Col2 |\n| --- | --- |\n| Alpha | Beta |"
        }
        onSave={async () => undefined}
        resetKey="typing-doc-1"
      />,
    );

    // Paragraph trailing Enter
    fireEvent.click(screen.getByTestId("md-preview-block-paragraph"));
    const paraInput = screen.getByTestId("md-inline-block-input");
    fireEvent.change(paraInput, { target: { value: "First paragraph\n" } });
    expect(screen.getByTestId("md-inline-block-input")).toBe(paraInput);
    expect(paraInput).toHaveValue("First paragraph\n");
    fireEvent.blur(paraInput);

    // Heading trailing space
    fireEvent.click(screen.getByTestId("md-preview-block-h1"));
    const headingInput = screen.getByTestId("md-inline-block-input");
    fireEvent.change(headingInput, { target: { value: "Title " } });
    expect(headingInput).toHaveValue("Title ");
    fireEvent.change(headingInput, { target: { value: "Title Two" } });
    expect(headingInput).toHaveValue("Title Two");
    fireEvent.blur(headingInput);

    // Table cell trailing space
    fireEvent.click(screen.getByTestId("md-table-cell-0-0"));
    const cellInput = screen.getByTestId("md-inline-block-input");
    fireEvent.change(cellInput, { target: { value: "Alpha " } });
    expect(cellInput).toHaveValue("Alpha ");
    fireEvent.blur(cellInput);
  });

  it("P1-12: renders offline privacy placeholder for external http(s) images with zero outbound <img> tags", () => {
    render(
      <MarkdownPreviewEditor
        ariaLabel="privacy.md"
        initialMarkdown={
          "# Privacy Check\n\n![Customer tracker](https://tracker.example.test/pixel.png)"
        }
        onSave={async () => undefined}
        resetKey="privacy-doc-1"
      />,
    );

    expect(screen.queryByRole("img")).toBeNull();
    const placeholder = screen.getByTestId("md-external-image-placeholder");
    expect(placeholder).toBeVisible();
    expect(placeholder).toHaveTextContent("Customer tracker");
  });

  it("P2-1 & P2-2: aborts delayed leave navigation when cancelled mid-save and rejects unsafe link protocols in toolbar", async () => {
    // P2-1: Cancel during in-flight save-and-leave must NOT invoke proceed().
    let resolveSave!: () => void;
    const onSave = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveSave = resolve;
        }),
    );
    const proceed = vi.fn();
    const cancel = vi.fn();
    const leaveGuardRef = createRef<MarkdownEditorLeaveGuard | null>();

    render(
      <MarkdownPreviewEditor
        ariaLabel="p2-checks.md"
        initialMarkdown={"- [ ] Task\n\nSelect linkword here"}
        leaveGuardRef={leaveGuardRef}
        onSave={onSave}
        resetKey="p2-doc-1"
      />,
    );

    // P2-2: Link toolbar rejects javascript: URL with inline error and leaves markdown clean.
    fireEvent.click(screen.getByTestId("md-preview-block-paragraph"));
    const blockInput = screen.getByTestId<HTMLTextAreaElement>(
      "md-inline-block-input",
    );
    const idx = blockInput.value.indexOf("linkword");
    blockInput.setSelectionRange(idx, idx + 8);
    fireEvent.select(blockInput);
    fireEvent.click(screen.getByTestId("md-format-link"));

    const linkInput = screen.getByTestId("md-format-link-input");
    fireEvent.change(linkInput, { target: { value: "javascript:alert(1)" } });
    fireEvent.click(screen.getByTestId("md-format-link-apply"));

    expect(screen.getByTestId("md-format-link-error")).toBeVisible();
    expect(blockInput.value).not.toContain("javascript:");
    fireEvent.keyDown(linkInput, { key: "Escape" });
    fireEvent.blur(blockInput);

    // Now test P2-1: make dirty -> requestLeave -> click Save -> cancel mid-save -> resolve save -> proceed NOT called!
    fireEvent.click(screen.getByTestId("md-task-checkbox"));
    act(() => {
      leaveGuardRef.current?.requestLeave(proceed, cancel);
    });
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByTestId("md-unsaved-save"));
    expect(onSave).toHaveBeenCalledTimes(1);

    // User cancels mid-save!
    fireEvent.click(within(dialog).getByTestId("md-unsaved-continue"));
    expect(cancel).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveSave();
      await Promise.resolve();
    });
    expect(proceed).not.toHaveBeenCalled();
  });
});
