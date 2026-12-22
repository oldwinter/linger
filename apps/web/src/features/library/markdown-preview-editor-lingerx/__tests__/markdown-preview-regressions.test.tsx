import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { createRef, type ReactNode } from "react";
import {
  createMemoryRouter,
  Link,
  MemoryRouter,
  RouterProvider,
} from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { useRoomChatNavigation } from "@/features/rooms/chat/use-room-chat-navigation";
import { DocumentVersionPreview } from "@/features/rooms/documents/document-version-preview";
import { UnifiedDocumentBody } from "@/features/rooms/documents/unified-document-body";
import type { UnifiedDocumentPageModel } from "@/features/rooms/documents/use-unified-document-page-model";
import { loadArtifactPreview } from "@/features/rooms/files/artifact-preview-loader";
import { ArtifactPreviewSurface } from "@/features/rooms/files/artifact-preview-surface";
import {
  RoomChromeProvider,
  type RoomOutletContext,
} from "@/features/rooms/room-connectivity";
import { documentQueryKey } from "@/features/rooms/room-queries";
import { ConnectedFilePanelTab } from "@/features/rooms/task-sidebar/adapters/file-panel-tab";
import { openPanelTab } from "@/features/rooms/task-sidebar/panel-tab-store";
import { selectMountedTaskTabs } from "@/features/rooms/task-sidebar/task-keep-alive";
import { TaskSidebar } from "@/features/rooms/task-sidebar/task-sidebar";
import { digestBlobSha256 } from "@/features/teamhub/sha256-digest";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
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

import {
  markdownDirtyGuardRegistry,
  PanelTabGuardProvider,
} from "../dirty-guard-registry";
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

describe("Codex Round 2 regressions (all 11 P1 + 4 P2 findings)", () => {
  it("P1-1a: consecutive A -> B -> C router navigation still prompts on B -> C after discarding A", async () => {
    const router = createMemoryRouter(
      [
        {
          path: "/doc-a",
          element: (
            <div>
              <Link data-testid="nav-to-b" to="/doc-b">
                Go B
              </Link>
              <MarkdownPreviewEditor
                ariaLabel="a.md"
                initialMarkdown={"- [ ] Task A"}
                onSave={async () => undefined}
                resetKey="route-doc-a"
              />
            </div>
          ),
        },
        {
          path: "/doc-b",
          element: (
            <div>
              <Link data-testid="nav-to-c" to="/doc-c">
                Go C
              </Link>
              <MarkdownPreviewEditor
                ariaLabel="b.md"
                initialMarkdown={"- [ ] Task B"}
                onSave={async () => undefined}
                resetKey="route-doc-b"
              />
            </div>
          ),
        },
        {
          path: "/doc-c",
          element: <div data-testid="arrived-c">Arrived C</div>,
        },
      ],
      { initialEntries: ["/doc-a"] },
    );

    render(<RouterProvider router={router} />);

    // Edit A -> navigate to B -> confirm Discard -> lands on B.
    fireEvent.click(screen.getByTestId("md-task-checkbox"));
    fireEvent.click(screen.getByTestId("nav-to-b"));
    const dialogA = await screen.findByRole("dialog");
    fireEvent.click(within(dialogA).getByTestId("md-unsaved-discard"));
    expect(await screen.findByTestId("nav-to-c")).toBeVisible();

    // Edit B -> navigate to C -> MUST STILL BLOCK and prompt (no leaked bypass flag).
    fireEvent.click(screen.getByTestId("md-task-checkbox"));
    fireEvent.click(screen.getByTestId("nav-to-c"));
    const dialogB = await screen.findByRole("dialog");
    expect(dialogB).toBeVisible();
    expect(screen.queryByTestId("arrived-c")).toBeNull();

    // Discarding B now allows reaching C.
    fireEvent.click(within(dialogB).getByTestId("md-unsaved-discard"));
    expect(await screen.findByTestId("arrived-c")).toBeVisible();
  });

  it("P1-1b: reopening the same dirty document from chat card or file list preserves tab open mode and cached query", async () => {
    const runtime = createDocumentTestRuntime();
    const doc = await seedRoomUpload(
      runtime,
      "reopen-dirty-doc",
      {
        file: new File(["# Shared Doc\n\nInitial"], "shared.md", {
          type: "text/markdown",
        }),
        representationFormat: "markdown",
      },
      "tenant-northstar",
    );

    const scope = {
      accountId: "acc-r2",
      roomId: "room-r2",
      tenantId: doc.tenant_id,
      temporary: {},
    };
    const openedFromChat = openPanelTab(scope, {
      documentId: doc.id,
      kind: "file",
      previewCurrentVersion: true,
      title: doc.title,
    });
    const tabId = `file:${doc.id}`;
    expect(openedFromChat.tabs[tabId]?.previewCurrentVersion).toBe(true);

    // Mark the tab dirty in the unified registry (as mounted MarkdownPreviewEditor does).
    const unregister = markdownDirtyGuardRegistry.register({
      id: "dirty-reopen-editor",
      documentId: doc.id,
      tabId,
      isDirty: () => true,
      requestLeave: () => undefined,
    });
    try {
      // 1. Reopening from file list (no previewCurrentVersion) must NOT flip mount mode.
      const reopenedFromList = openPanelTab(scope, {
        documentId: doc.id,
        kind: "file",
        title: doc.title,
      });
      expect(reopenedFromList.tabs[tabId]?.previewCurrentVersion).toBe(true);

      // 2. Reopening from chat card must NOT remove the cached React Query detail.
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      queryClient.setQueryData(documentQueryKey(doc.tenant_id, doc.id), doc);
      const removeQueriesSpy = vi.spyOn(queryClient, "removeQueries");
      const openTabMock = vi.fn();
      const chromeValue = {
        openPanelTab: openTabMock,
      } as unknown as RoomOutletContext;

      const wrapper = ({ children }: { children: ReactNode }) => (
        <MemoryRouter>
          <QueryClientProvider client={queryClient}>
            <RoomChromeProvider value={chromeValue}>
              {children}
            </RoomChromeProvider>
          </QueryClientProvider>
        </MemoryRouter>
      );

      const { result } = renderHook(
        () => useRoomChatNavigation(runtime.client, doc.tenant_id, "room-r2"),
        { wrapper },
      );

      await act(async () => {
        await result.current.openMessageFile({
          type: "file",
          document_id: doc.id,
          document_version_id: doc.current_version!.id,
          filename: doc.title,
          content: doc.title,
        });
      });

      expect(removeQueriesSpy).not.toHaveBeenCalled();
      expect(
        queryClient.getQueryData(documentQueryKey(doc.tenant_id, doc.id)),
      ).toEqual(doc);
      expect(openTabMock).toHaveBeenCalledWith(
        expect.objectContaining({
          documentId: doc.id,
          kind: "file",
        }),
      );
    } finally {
      unregister();
    }
  });

  it("P1-1/9: unblurred property key rename and pending tag draft count as dirty, guard leaving, block clean sync overwrite, and reset on discard", async () => {
    const onDirtyChange = vi.fn();
    const leaveGuardRef = createRef<MarkdownEditorLeaveGuard | null>();
    const initial = "---\nauthor: Alice\ntags:\n  - alpha\n---\n\nBody text";

    const view = render(
      <PanelTabGuardProvider value="file:doc-pending-prop">
        <MarkdownPreviewEditor
          ariaLabel="pending.md"
          documentId="doc-pending-prop"
          initialMarkdown={initial}
          leaveGuardRef={leaveGuardRef}
          onDirtyChange={onDirtyChange}
          onSave={async () => undefined}
          resetKey="doc-pending-prop"
        />
      </PanelTabGuardProvider>,
    );

    expect(screen.queryByTestId("md-editor-unsaved")).toBeNull();

    // Type an unblurred tag draft -> must immediately mark dirty & guard leave.
    const tagInput = screen.getByTestId("md-prop-tag-input-tags");
    fireEvent.change(tagInput, { target: { value: "unblurred-tag" } });

    await waitFor(() => {
      expect(screen.getByTestId("md-editor-unsaved")).toBeVisible();
    });
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);
    expect(markdownDirtyGuardRegistry.isTabDirty("file:doc-pending-prop")).toBe(
      true,
    );
    expect(leaveGuardRef.current?.hasUnsavedChanges()).toBe(true);

    // External initialMarkdown prop refresh must NOT silently clobber while pending.
    view.rerender(
      <PanelTabGuardProvider value="file:doc-pending-prop">
        <MarkdownPreviewEditor
          ariaLabel="pending.md"
          documentId="doc-pending-prop"
          initialMarkdown={
            "---\nauthor: Remote\ntags:\n  - alpha\n---\n\nRemote"
          }
          leaveGuardRef={leaveGuardRef}
          onDirtyChange={onDirtyChange}
          onSave={async () => undefined}
          resetKey="doc-pending-prop"
        />
      </PanelTabGuardProvider>,
    );
    expect(screen.getByTestId("md-prop-tag-input-tags")).toHaveValue(
      "unblurred-tag",
    );
    expect(screen.getByTestId("md-prop-text-author")).toHaveValue("Alice");

    // Requesting leave while unblurred tag input is present must open the dialog.
    const proceed = vi.fn();
    act(() => {
      leaveGuardRef.current?.requestLeave(proceed);
    });
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByTestId("md-unsaved-continue"));
    expect(proceed).not.toHaveBeenCalled();

    // Clicking Discard clears the unblurred tag input and dirty state.
    fireEvent.click(screen.getByTestId("md-editor-discard"));
    await waitFor(() => {
      expect(screen.queryByTestId("md-editor-unsaved")).toBeNull();
    });
    expect(screen.getByTestId("md-prop-tag-input-tags")).toHaveValue("");

    // Now test unblurred key rename alone also counts as dirty.
    const keyInput = screen.getByTestId("md-prop-key-author");
    fireEvent.change(keyInput, { target: { value: "maintainer" } });
    await waitFor(() => {
      expect(screen.getByTestId("md-editor-unsaved")).toBeVisible();
    });
    expect(leaveGuardRef.current?.hasUnsavedChanges()).toBe(true);
  });

  it("P1-2a & P2-4: clean-started background refresh failure after user starts typing preserves dirty draft with localized inline error banner across all hosts", async () => {
    // 1. DocumentVersionPreview: v1 loads -> v2 fetch starts while clean -> user types -> v2 fails with raw English error.
    const runtime = createDocumentTestRuntime();
    const docV1 = await seedRoomUpload(
      runtime,
      "dirty-fail-doc",
      {
        file: new File(["# Title\n\nOriginal"], "notes.md", {
          type: "text/markdown",
        }),
        representationFormat: "markdown",
      },
      "tenant-northstar",
    );
    const v2 = await seedNextMarkdownVersion(
      runtime,
      docV1,
      "ver-dirty-fail-2",
      2,
      "# Title\n\nRemote v2",
    );
    const docV2: TeamHubDocument = { ...docV1, current_version: v2 };

    let rejectV2!: (error: Error) => void;
    const downloadSpy = vi.spyOn(runtime.client, "downloadDocumentVersion");
    const docView = render(
      <MemoryRouter>
        <TeamHubRuntimeProvider runtime={runtime}>
          <DocumentVersionPreview client={runtime.client} document={docV1} />
        </TeamHubRuntimeProvider>
      </MemoryRouter>,
    );

    expect(await screen.findByTestId("md-preview-editor")).toBeVisible();

    // Next download (for v2) hangs while user starts typing.
    downloadSpy.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectV2 = reject;
        }),
    );

    docView.rerender(
      <MemoryRouter>
        <TeamHubRuntimeProvider runtime={runtime}>
          <DocumentVersionPreview client={runtime.client} document={docV2} />
        </TeamHubRuntimeProvider>
      </MemoryRouter>,
    );

    // User edits while v2 fetch is in flight -> now dirty!
    await waitFor(() => expect(rejectV2).toBeTypeOf("function"));
    fireEvent.click(screen.getByTestId("md-preview-block-paragraph"));
    fireEvent.change(screen.getByTestId("md-inline-block-input"), {
      target: { value: "Draft typed during v2 fetch" },
    });
    expect(screen.getByTestId("md-editor-unsaved")).toBeVisible();

    // v2 fetch fails with raw JS exception -> editor MUST stay mounted with draft & localized banner!
    await act(async () => {
      rejectV2(new Error("ECONNRESET raw socket error"));
      await Promise.resolve();
    });

    const refreshBanner = await screen.findByTestId("md-preview-refresh-error");
    expect(refreshBanner).toBeVisible();
    expect(refreshBanner).not.toHaveTextContent("ECONNRESET");
    expect(screen.getByTestId("md-preview-editor")).toBeVisible();
    expect(screen.getByTestId("md-inline-block-input")).toHaveValue(
      "Draft typed during v2 fetch",
    );
    docView.unmount();

    // 2. ArtifactPreviewSurface: same clean-started fetch failure after user starts typing.
    const surfaceDocV1 = await seedRoomUpload(
      runtime,
      "dirty-fail-surface",
      {
        file: new File(["# Surface\n\nStart"], "surface.md", {
          type: "text/markdown",
        }),
        representationFormat: "markdown",
      },
      "tenant-northstar",
    );
    const sv2 = await seedNextMarkdownVersion(
      runtime,
      surfaceDocV1,
      "ver-surface-fail-2",
      2,
      "# Surface\n\nRemote v2",
    );
    const surfaceDocV2: TeamHubDocument = {
      ...surfaceDocV1,
      current_version: sv2,
    };
    let rejectSurfaceV2!: (error: Error) => void;

    const surfaceView = render(
      <MemoryRouter>
        <TeamHubRuntimeProvider runtime={runtime}>
          <ArtifactPreviewSurface document={surfaceDocV1} node={surfaceDocV1} />
        </TeamHubRuntimeProvider>
      </MemoryRouter>,
    );
    expect(await screen.findByTestId("md-preview-editor")).toBeVisible();

    downloadSpy.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectSurfaceV2 = reject;
        }),
    );

    surfaceView.rerender(
      <MemoryRouter>
        <TeamHubRuntimeProvider runtime={runtime}>
          <ArtifactPreviewSurface document={surfaceDocV2} node={surfaceDocV2} />
        </TeamHubRuntimeProvider>
      </MemoryRouter>,
    );

    await waitFor(() => expect(rejectSurfaceV2).toBeTypeOf("function"));
    fireEvent.click(screen.getByTestId("md-preview-block-paragraph"));
    fireEvent.change(screen.getByTestId("md-inline-block-input"), {
      target: { value: "Surface draft kept safe" },
    });

    await act(async () => {
      rejectSurfaceV2(new Error("socket hang up"));
      await Promise.resolve();
    });

    const surfaceBanner = await screen.findByTestId("md-preview-refresh-error");
    expect(surfaceBanner).toBeVisible();
    expect(surfaceBanner).not.toHaveTextContent("socket hang up");
    expect(screen.getByTestId("md-inline-block-input")).toHaveValue(
      "Surface draft kept safe",
    );
    surfaceView.unmount();

    // 3. ConnectedFilePanelTab: query error while editor is dirty keeps FilePanelTab mounted with draft.
    const tabDoc = await seedRoomUpload(
      runtime,
      "dirty-panel-tab-err",
      {
        file: new File(["# Panel Tab\n\nBody"], "panel.md", {
          type: "text/markdown",
        }),
        representationFormat: "markdown",
      },
      "tenant-northstar",
    );
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const panelTabId = `file:${tabDoc.id}`;
    const panelView = render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <PanelTabGuardProvider value={panelTabId}>
              <ConnectedFilePanelTab
                documentId={tabDoc.id}
                previewCurrentVersion
                tenantId={tabDoc.tenant_id}
              />
            </PanelTabGuardProvider>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );
    expect(await screen.findByTestId("md-preview-editor")).toBeVisible();

    fireEvent.click(screen.getByTestId("md-preview-block-paragraph"));
    fireEvent.change(screen.getByTestId("md-inline-block-input"), {
      target: { value: "Panel draft survives refetch error" },
    });
    expect(screen.getByTestId("md-editor-unsaved")).toBeVisible();

    // Force the next document GET to fail and refetch.
    runtime.server.on("GET", "/v0/documents/{documentId}", () => {
      throw new Error("gateway timeout");
    });
    await act(async () => {
      await queryClient.refetchQueries({
        queryKey: documentQueryKey(tabDoc.tenant_id, tabDoc.id),
      });
    });

    expect(
      await screen.findByTestId("file-panel-dirty-error-banner"),
    ).toBeVisible();
    expect(screen.getByTestId("md-inline-block-input")).toHaveValue(
      "Panel draft survives refetch error",
    );
    panelView.unmount();

    // 4. UnifiedDocumentBody: model.error while dirty keeps DocumentVersionPreview mounted with inline banner.
    const unifiedDoc = await seedRoomUpload(
      runtime,
      "dirty-unified-body-err",
      {
        file: new File(["# Unified\n\nKeep me"], "unified.md", {
          type: "text/markdown",
        }),
        representationFormat: "markdown",
      },
      "tenant-northstar",
    );
    const makeModel = (error: string | null): UnifiedDocumentPageModel =>
      ({
        actor: undefined,
        canRetryLoad: true,
        client: runtime.client,
        currentVersion: unifiedDoc.current_version,
        document: error ? undefined : unifiedDoc,
        documentActionError: null,
        documentId: unifiedDoc.id,
        error,
        exportError: null,
        retryLoad: vi.fn(),
        session: null,
        tenantId: unifiedDoc.tenant_id,
      }) as unknown as UnifiedDocumentPageModel;

    const wikiLinks = {
      error: null,
      openLink: vi.fn(),
      pending: false,
    } as unknown as Parameters<typeof UnifiedDocumentBody>[0]["wikiLinks"];
    const contentRef = createRef<HTMLDivElement | null>();

    const unifiedView = render(
      <MemoryRouter>
        <QueryClientProvider client={new QueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <UnifiedDocumentBody
              documentContentRef={contentRef}
              isWikiPage={false}
              knowledgeTitle={unifiedDoc.title}
              model={makeModel(null)}
              wikiLinks={wikiLinks}
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );
    expect(await screen.findByTestId("md-preview-editor")).toBeVisible();

    fireEvent.click(screen.getByTestId("md-preview-block-paragraph"));
    fireEvent.change(screen.getByTestId("md-inline-block-input"), {
      target: { value: "Unified draft intact" },
    });
    expect(screen.getByTestId("md-editor-unsaved")).toBeVisible();

    // Trigger model.error even with model.document becoming undefined.
    unifiedView.rerender(
      <MemoryRouter>
        <QueryClientProvider client={new QueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <UnifiedDocumentBody
              documentContentRef={contentRef}
              isWikiPage={false}
              knowledgeTitle={unifiedDoc.title}
              model={makeModel("Temporary load error")}
              wikiLinks={wikiLinks}
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    expect(
      await screen.findByTestId("unified-document-dirty-error-banner"),
    ).toBeVisible();
    expect(screen.getByTestId("md-inline-block-input")).toHaveValue(
      "Unified draft intact",
    );
    unifiedView.unmount();

    // 5. P2-4: clean preview load failure does not leak raw low-level English exception strings.
    const cleanErrDoc = await seedRoomUpload(
      runtime,
      "clean-localized-error",
      {
        file: new File(["# Clean"], "clean.md", { type: "text/markdown" }),
        representationFormat: "markdown",
      },
      "tenant-northstar",
    );
    downloadSpy.mockRejectedValueOnce(new Error("ECONNRESET raw socket error"));
    const cleanErrView = render(
      <MemoryRouter>
        <TeamHubRuntimeProvider runtime={runtime}>
          <DocumentVersionPreview
            client={runtime.client}
            document={cleanErrDoc}
          />
        </TeamHubRuntimeProvider>
      </MemoryRouter>,
    );
    const alert = await screen.findByRole("alert");
    expect(alert).not.toHaveTextContent("ECONNRESET");
    expect(alert).toHaveTextContent("Document preview could not be loaded.");
    cleanErrView.unmount();
  });

  it("P1-3 & P1-5: late v2 save response never clears known v3 conflict banner, and 409 overwrite save preserves remote renamed filename", async () => {
    const runtime = createDocumentTestRuntime();
    const docV1 = await seedRoomUpload(
      runtime,
      "out-of-order-save-and-rename",
      {
        file: new File(["# Spec\n\nOriginal v1"], "old-spec.md", {
          type: "text/markdown",
        }),
        representationFormat: "markdown",
      },
      "tenant-northstar",
    );
    const v2 = await seedNextMarkdownVersion(
      runtime,
      docV1,
      "ver-ooo-2",
      2,
      "# Spec\n\nSaved v2",
      "old-spec.md",
    );
    const v3 = await seedNextMarkdownVersion(
      runtime,
      docV1,
      "ver-ooo-3",
      3,
      "# Spec\n\nRemote v3",
      "renamed-remote-spec.md",
    );
    const docV3: TeamHubDocument = {
      ...docV1,
      title: "renamed-remote-spec.md",
      current_version: v3,
    };

    // Part A (P1-3): Late v2 save response arrives AFTER v3 conflict banner is already shown.
    let resolveLateV2!: (ver: TeamHubDocumentVersion) => void;
    const onVersionSaved = vi.fn();
    const uploadSpy = vi.spyOn(runtime.client, "uploadDocumentVersion");
    uploadSpy.mockImplementationOnce(
      () =>
        new Promise<TeamHubDocumentVersion>((resolve) => {
          resolveLateV2 = resolve;
        }),
    );

    const view = render(
      <MemoryRouter>
        <TeamHubRuntimeProvider runtime={runtime}>
          <DocumentVersionPreview
            client={runtime.client}
            document={docV1}
            onVersionSaved={onVersionSaved}
          />
        </TeamHubRuntimeProvider>
      </MemoryRouter>,
    );
    expect(await screen.findByTestId("md-preview-editor")).toBeVisible();

    fireEvent.click(screen.getByTestId("md-preview-block-paragraph"));
    fireEvent.change(screen.getByTestId("md-inline-block-input"), {
      target: { value: "My edited draft" },
    });
    fireEvent.click(screen.getByTestId("md-editor-save"));
    await waitFor(() => expect(uploadSpy).toHaveBeenCalledTimes(1));

    // Remote v3 arrives while v2 save HTTP response is still in flight.
    view.rerender(
      <MemoryRouter>
        <TeamHubRuntimeProvider runtime={runtime}>
          <DocumentVersionPreview
            client={runtime.client}
            document={docV3}
            onVersionSaved={onVersionSaved}
          />
        </TeamHubRuntimeProvider>
      </MemoryRouter>,
    );
    expect(
      await screen.findByTestId("md-editor-remote-conflict"),
    ).toBeVisible();

    // Now the stale v2 save response finally resolves -> MUST NOT clear v3 banner or notify v2!
    await act(async () => {
      resolveLateV2(v2);
      await Promise.resolve();
    });
    expect(screen.getByTestId("md-editor-remote-conflict")).toBeVisible();
    expect(screen.getByTestId("md-editor-unsaved")).toBeVisible();
    expect(onVersionSaved).not.toHaveBeenCalled();
    view.unmount();

    // Part B (P1-5): 409 probe discovers remote rename + new version; overwrite save uploads the NEW filename!
    const renamedDocV1 = await seedRoomUpload(
      runtime,
      "conflict-rename-probe",
      {
        file: new File(["# Plan\n\nBody v1"], "old-plan.md", {
          type: "text/markdown",
        }),
        representationFormat: "markdown",
      },
      "tenant-northstar",
    );
    const remoteRenamedV2 = await seedNextMarkdownVersion(
      runtime,
      renamedDocV1,
      "ver-probe-renamed-2",
      2,
      "# Plan\n\nRemote v2",
      "quarterly-plan-renamed.md",
    );
    const remoteRenamedDoc: TeamHubDocument = {
      ...renamedDocV1,
      title: "quarterly-plan-renamed.md",
      current_version: remoteRenamedV2,
    };

    runtime.server.on(
      "GET",
      "/v0/documents/{documentId}",
      () => remoteRenamedDoc,
    );

    const capturedFilenames: string[] = [];
    const capturedExpectedVersions: (string | undefined)[] = [];
    uploadSpy.mockReset();
    uploadSpy.mockImplementationOnce(async () => {
      throw new TeamHubError({
        code: "VERSION_CONFLICT",
        message: "Version conflict",
        status: 409,
      });
    });
    uploadSpy.mockImplementationOnce(async (_docId, payload) => {
      capturedFilenames.push(payload.file.name);
      capturedExpectedVersions.push(payload.expectedCurrentVersionId);
      return seedNextMarkdownVersion(
        runtime,
        remoteRenamedDoc,
        "ver-probe-renamed-3",
        3,
        await payload.file.text(),
        payload.file.name,
      );
    });

    const surfaceView = render(
      <MemoryRouter>
        <TeamHubRuntimeProvider runtime={runtime}>
          <ArtifactPreviewSurface document={renamedDocV1} node={renamedDocV1} />
        </TeamHubRuntimeProvider>
      </MemoryRouter>,
    );
    expect(await screen.findByTestId("md-preview-editor")).toBeVisible();

    fireEvent.click(screen.getByTestId("md-preview-block-paragraph"));
    fireEvent.change(screen.getByTestId("md-inline-block-input"), {
      target: { value: "Overwrite keeping remote rename" },
    });

    // First save hits 409 -> probes remote doc (renamed to quarterly-plan-renamed.md).
    fireEvent.click(screen.getByTestId("md-editor-save"));
    expect(
      await screen.findByTestId("md-editor-remote-conflict"),
    ).toBeVisible();

    // User clicks "Overwrite & save" -> MUST upload with the remotely renamed filename!
    fireEvent.click(screen.getByTestId("md-conflict-overwrite"));
    await waitFor(() => expect(capturedFilenames).toHaveLength(1));
    expect(capturedExpectedVersions[0]).toBe(remoteRenamedV2.id);
    expect(capturedFilenames[0]).toBe("quarterly-plan-renamed.md");
    surfaceView.unmount();

    // Part C (P1-3): Out-of-order 409 conflict probes (slow probe returns v2 AFTER fast v3 already landed) never downgrade v3 to v2.
    const probeDocV1 = await seedRoomUpload(
      runtime,
      "ooo-409-probe",
      {
        file: new File(["# Probe\n\nBody v1"], "probe.md", {
          type: "text/markdown",
        }),
        representationFormat: "markdown",
      },
      "tenant-northstar",
    );
    const probeV2 = await seedNextMarkdownVersion(
      runtime,
      probeDocV1,
      "ver-probe-ooo-2",
      2,
      "# Probe\n\nRemote v2",
    );
    const probeV3 = await seedNextMarkdownVersion(
      runtime,
      probeDocV1,
      "ver-probe-ooo-3",
      3,
      "# Probe\n\nRemote v3",
    );
    const probeDocV2: TeamHubDocument = {
      ...probeDocV1,
      current_version: probeV2,
    };
    const probeDocV3: TeamHubDocument = {
      ...probeDocV1,
      current_version: probeV3,
    };

    let resolveSlowProbe!: (doc: TeamHubDocument) => void;
    let probeCallCount = 0;
    runtime.server.on("GET", "/v0/documents/{documentId}", () => {
      probeCallCount += 1;
      if (probeCallCount === 1) {
        return new Promise<TeamHubDocument>((resolve) => {
          resolveSlowProbe = resolve;
        });
      }
      return probeDocV3;
    });

    uploadSpy.mockReset();
    uploadSpy.mockRejectedValue(
      new TeamHubError({
        code: "VERSION_CONFLICT",
        message: "Version conflict",
        status: 409,
      }),
    );

    const probeView = render(
      <MemoryRouter>
        <TeamHubRuntimeProvider runtime={runtime}>
          <DocumentVersionPreview
            client={runtime.client}
            document={probeDocV1}
          />
        </TeamHubRuntimeProvider>
      </MemoryRouter>,
    );
    expect(await screen.findByTestId("md-preview-editor")).toBeVisible();

    fireEvent.click(screen.getByTestId("md-preview-block-paragraph"));
    fireEvent.change(screen.getByTestId("md-inline-block-input"), {
      target: { value: "Draft during dual 409 probes" },
    });

    // Save #1 -> 409 -> fires slow Probe #1 (will return v2 later).
    fireEvent.click(screen.getByTestId("md-editor-save"));
    await waitFor(() => expect(resolveSlowProbe).toBeTypeOf("function"));

    // Save #2 -> 409 -> fires fast Probe #2 (immediately returns v3).
    fireEvent.click(screen.getByTestId("md-editor-save"));
    expect(
      await screen.findByTestId("md-editor-remote-conflict"),
    ).toBeVisible();

    // Now slow Probe #1 resolves with stale v2 -> MUST be ignored; v3 stays active!
    await act(async () => {
      resolveSlowProbe(probeDocV2);
      await Promise.resolve();
    });

    // Clicking Adopt Latest must adopt v3, NOT stale v2!
    fireEvent.click(screen.getByTestId("md-conflict-adopt"));
    expect(await screen.findByText("Remote v3")).toBeVisible();
    probeView.unmount();
  });

  it("P1-2b: when clipboard API is unavailable or fails, never reports fake copy success and shows manual copy textarea", async () => {
    const originalClipboard = navigator.clipboard;
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: undefined,
    });

    try {
      const view = render(
        <MarkdownPreviewEditor
          ariaLabel="conflict-copy.md"
          initialMarkdown={"# Notes\n\nOriginal"}
          onSave={async () => undefined}
          remoteConflict={{
            latestMarkdown: "# Notes\n\nRemote newer",
            latestVersionId: "ver-2",
            latestVersionNumber: 2,
            onAdoptLatest: vi.fn(),
            onOverwriteSave: vi.fn().mockResolvedValue(undefined),
          }}
          resetKey="clipboard-fallback-doc"
        />,
      );

      fireEvent.click(screen.getByTestId("md-preview-block-paragraph"));
      fireEvent.change(screen.getByTestId("md-inline-block-input"), {
        target: { value: "Precious unique draft" },
      });

      const copyBtn = screen.getByTestId("md-conflict-copy");
      fireEvent.click(copyBtn);

      const manualBox = await screen.findByTestId("md-conflict-manual-copy");
      expect(manualBox).toBeVisible();
      expect(copyBtn).not.toHaveTextContent("Draft copied");
      expect(
        screen.getByTestId("md-conflict-manual-copy-textarea"),
      ).toHaveValue("# Notes\n\nPrecious unique draft");

      // Closing manual copy box hides it cleanly.
      fireEvent.click(screen.getByTestId("md-conflict-manual-copy-close"));
      expect(screen.queryByTestId("md-conflict-manual-copy")).toBeNull();

      // Also verify rejecting clipboard.writeText shows manual fallback instead of fake success.
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: vi
            .fn()
            .mockRejectedValue(new Error("Clipboard permission denied")),
        },
      });
      fireEvent.click(copyBtn);
      expect(
        await screen.findByTestId("md-conflict-manual-copy"),
      ).toBeVisible();
      expect(copyBtn).not.toHaveTextContent("Draft copied");
      view.unmount();
    } finally {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: originalClipboard,
      });
    }
  });

  it("P1-6/10, P1-10, P2-1, P2-2: CRLF Enter keeps focus, table unpaired backtick preserves right cell, clearing only paragraph keeps focus, and focus-blur no-op stays clean", async () => {
    // 1. P1-6/10: CRLF frontmatter + single-line body without trailing newline + Enter.
    const crlfSnapshots: string[] = [];
    const crlfView = render(
      <MarkdownPreviewEditor
        ariaLabel="crlf.md"
        initialMarkdown={"---\r\ntitle: CRLF\r\n---\r\n\r\nSingle line"}
        onSave={async (next) => {
          crlfSnapshots.push(next);
        }}
        resetKey="crlf-enter-doc"
      />,
    );
    fireEvent.click(screen.getByTestId("md-preview-block-paragraph"));
    const crlfInput = screen.getByTestId("md-inline-block-input");
    fireEvent.change(crlfInput, { target: { value: "Single line\n" } });
    // Textarea must stay mounted (exact same DOM node, never unmounted by LF vs CRLF mismatch).
    expect(screen.getByTestId("md-inline-block-input")).toBe(crlfInput);
    expect(crlfInput).toHaveValue("Single line\n");
    fireEvent.click(screen.getByTestId("md-editor-save"));
    await waitFor(() => expect(crlfSnapshots).toHaveLength(1));
    expect(crlfSnapshots[0]).toBe(
      "---\r\ntitle: CRLF\r\n---\r\n\r\nSingle line\r\n",
    );
    crlfView.unmount();

    // 2. P1-10: Table cell keystroke-by-keystroke unpaired backtick never overwrites right cell.
    const tableSnapshots: string[] = [];
    const tableView = render(
      <MarkdownPreviewEditor
        ariaLabel="table-backtick.md"
        initialMarkdown={"| Col1 | Col2 |\n| --- | --- |\n| Alpha | `Beta` |"}
        onSave={async (next) => {
          tableSnapshots.push(next);
        }}
        resetKey="table-backtick-doc"
      />,
    );
    fireEvent.click(screen.getByTestId("md-table-cell-0-0"));
    const cellInput = screen.getByTestId("md-inline-block-input");
    fireEvent.change(cellInput, { target: { value: "Alpha`" } });
    fireEvent.change(cellInput, { target: { value: "Alpha`x" } });
    fireEvent.change(cellInput, { target: { value: "Alpha`x`" } });
    fireEvent.blur(cellInput);
    fireEvent.click(screen.getByTestId("md-editor-save"));
    await waitFor(() => expect(tableSnapshots).toHaveLength(1));
    expect(tableSnapshots[0]).toContain("| Alpha`x` | `Beta` |");
    tableView.unmount();

    // 3. P2-1: Clearing the ONLY paragraph keeps the textarea mounted & focused.
    const clearView = render(
      <MarkdownPreviewEditor
        ariaLabel="single-para.md"
        initialMarkdown="Only paragraph"
        onSave={async () => undefined}
        resetKey="single-para-doc"
      />,
    );
    fireEvent.click(screen.getByTestId("md-preview-block-paragraph"));
    const onlyInput = screen.getByTestId("md-inline-block-input");
    fireEvent.change(onlyInput, { target: { value: "" } });
    expect(screen.getByTestId("md-inline-block-input")).toBe(onlyInput);
    expect(onlyInput).toHaveValue("");
    expect(screen.queryByTestId("md-preview-empty-trigger")).toBeNull();
    clearView.unmount();

    // 4. P2-2: Focus then blur without edits on `# Heading ###` and `|A|B|` leaves editor clean & untouched.
    const noopView = render(
      <MarkdownPreviewEditor
        ariaLabel="blur-noop.md"
        initialMarkdown={"# Heading ###\n\n|A|B|\n|---|---|\n|1|2|"}
        onSave={async () => undefined}
        resetKey="blur-noop-doc"
      />,
    );
    fireEvent.click(screen.getByTestId("md-preview-block-h1"));
    fireEvent.blur(screen.getByTestId("md-inline-block-input"));
    expect(screen.queryByTestId("md-editor-unsaved")).toBeNull();

    fireEvent.click(screen.getByTestId("md-table-cell-0-0"));
    fireEvent.blur(screen.getByTestId("md-inline-block-input"));
    expect(screen.queryByTestId("md-editor-unsaved")).toBeNull();

    // Switch to Source view to verify raw syntax stayed byte-for-byte intact.
    fireEvent.click(screen.getByRole("tab", { name: "Source" }));
    expect(screen.getByTestId("md-source-textarea")).toHaveValue(
      "# Heading ###\n\n|A|B|\n|---|---|\n|1|2|",
    );
    noopView.unmount();
  });

  it("resets PreviewSessionExpiryNotice after manual refresh even when renewed session shares the same expires_at second", async () => {
    const runtime = createDocumentTestRuntime();
    const doc = await seedRoomUpload(
      runtime,
      "same-second-expiry-refresh",
      {
        file: new File(["# Title\n\nBody text"], "readme.md", {
          type: "text/markdown",
        }),
        representationFormat: "markdown",
      },
      "tenant-northstar",
    );

    const sameExpiresAt = new Date(Date.now() + 60_000).toISOString();
    let sessionCount = 0;
    runtime.server.on(
      "POST",
      "/v0/document-versions/{documentVersionId}/preview-sessions",
      () => {
        sessionCount += 1;
        return {
          expires_at: sameExpiresAt,
          preview_url: `https://preview.example.test/v0/document-previews/tok-${sessionCount}/readme.md`,
        };
      },
    );

    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const view = render(
        <MemoryRouter>
          <TeamHubRuntimeProvider runtime={runtime}>
            <DocumentVersionPreview client={runtime.client} document={doc} />
          </TeamHubRuntimeProvider>
        </MemoryRouter>,
      );

      expect(await screen.findByTestId("md-preview-editor")).toBeVisible();

      // Edit draft so editor is dirty before session expires.
      fireEvent.click(screen.getByTestId("md-preview-block-paragraph"));
      fireEvent.change(screen.getByTestId("md-inline-block-input"), {
        target: { value: "Dirty draft kept across same-second refresh" },
      });

      // Advance clock past expires_at so the Refresh preview notice appears.
      act(() => {
        vi.advanceTimersByTime(61_000);
      });
      const refreshButton = await screen.findByRole("button", {
        name: "Refresh preview",
      });
      expect(refreshButton).toBeVisible();

      // Re-align system time (simulating real server time before expires_at) and click Refresh preview.
      vi.setSystemTime(Date.parse(sameExpiresAt) - 30_000);
      fireEvent.click(refreshButton);

      await waitFor(() => {
        expect(
          screen.queryByRole("button", { name: "Refresh preview" }),
        ).toBeNull();
      });
      expect(sessionCount).toBeGreaterThanOrEqual(2);
      expect(screen.getByTestId("md-inline-block-input")).toHaveValue(
        "Dirty draft kept across same-second refresh",
      );
      view.unmount();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("Codex Round 3 regressions (final 4 P1 + 2 P2 findings)", () => {
  it("Round 3 P1-1: Ctrl+S flush of unblurred property tag/key never emits a transient clean window and survives active query errors", async () => {
    const dirtyTransitions: boolean[] = [];
    const setDirtyCalls: boolean[] = [];
    const originalSetDirty = markdownDirtyGuardRegistry.setDirty.bind(
      markdownDirtyGuardRegistry,
    );
    const setDirtySpy = vi
      .spyOn(markdownDirtyGuardRegistry, "setDirty")
      .mockImplementation((id, dirty) => {
        setDirtyCalls.push(dirty);
        originalSetDirty(id, dirty);
      });

    let resolveSave!: () => void;
    const savedSnapshots: string[] = [];
    const onSave = vi.fn(
      (next: string) =>
        new Promise<void>((resolve) => {
          savedSnapshots.push(next);
          resolveSave = resolve;
        }),
    );

    try {
      const view = render(
        <PanelTabGuardProvider value="file:doc-atomic-flush">
          <MarkdownPreviewEditor
            ariaLabel="atomic.md"
            documentId="doc-atomic-flush"
            initialMarkdown={
              "---\nauthor: Alice\ntags:\n  - alpha\n---\n\nBody"
            }
            onDirtyChange={(dirty) => dirtyTransitions.push(dirty)}
            onSave={onSave}
            resetKey="doc-atomic-flush"
          />
        </PanelTabGuardProvider>,
      );

      // Type ONLY an unblurred tag draft (draftMarkdown still equals savedMarkdown).
      const tagInput = screen.getByTestId("md-prop-tag-input-tags");
      fireEvent.change(tagInput, { target: { value: "urgent" } });
      await waitFor(() => {
        expect(
          markdownDirtyGuardRegistry.isTabDirty("file:doc-atomic-flush"),
        ).toBe(true);
      });

      // Reset history right before Ctrl+S so we observe every single transition during flush.
      dirtyTransitions.length = 0;
      setDirtyCalls.length = 0;

      fireEvent.keyDown(tagInput, { ctrlKey: true, key: "s" });
      await waitFor(() => expect(savedSnapshots).toHaveLength(1));

      // Neither onDirtyChange nor the dirty guard registry may ever dip to false while saving!
      expect(dirtyTransitions).not.toContain(false);
      expect(setDirtyCalls).not.toContain(false);
      expect(
        markdownDirtyGuardRegistry.isTabDirty("file:doc-atomic-flush"),
      ).toBe(true);
      expect(savedSnapshots[0]).toContain("  - urgent");

      await act(async () => {
        resolveSave();
        await Promise.resolve();
      });
      view.unmount();
    } finally {
      setDirtySpy.mockRestore();
    }
  });

  it("Round 3 P1-2: late v2 save resolving while v3 body is still loading never downgrades query cache or cancels v3 fetch", async () => {
    const runtime = createDocumentTestRuntime();
    const docV1 = await seedRoomUpload(
      runtime,
      "pending-v3-late-v2",
      {
        file: new File(["# Doc\n\nBody v1"], "spec.md", {
          type: "text/markdown",
        }),
        representationFormat: "markdown",
      },
      "tenant-northstar",
    );
    const v2 = await seedNextMarkdownVersion(
      runtime,
      docV1,
      "ver-pending-v3-2",
      2,
      "# Doc\n\nSaved v2",
    );
    const v3 = await seedNextMarkdownVersion(
      runtime,
      docV1,
      "ver-pending-v3-3",
      3,
      "# Doc\n\nRemote v3",
    );
    const docV3: TeamHubDocument = { ...docV1, current_version: v3 };

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(
      documentQueryKey(docV1.tenant_id, docV1.id),
      docV1,
    );

    let resolveLateV2!: (ver: TeamHubDocumentVersion) => void;
    const uploadSpy = vi
      .spyOn(runtime.client, "uploadDocumentVersion")
      .mockImplementationOnce(
        () =>
          new Promise<TeamHubDocumentVersion>((resolve) => {
            resolveLateV2 = resolve;
          }),
      );

    const onVersionSaved = vi.fn();
    const view = render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <DocumentVersionPreview
              client={runtime.client}
              document={docV1}
              onVersionSaved={onVersionSaved}
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );
    expect(await screen.findByTestId("md-preview-editor")).toBeVisible();

    // Edit & trigger save (in-flight v2).
    fireEvent.click(screen.getByTestId("md-preview-block-paragraph"));
    fireEvent.change(screen.getByTestId("md-inline-block-input"), {
      target: { value: "Draft edited on v1" },
    });
    fireEvent.click(screen.getByTestId("md-editor-save"));
    await waitFor(() => expect(uploadSpy).toHaveBeenCalledTimes(1));

    // Hold v3 body download pending while v3 metadata arrives.
    let resolveV3Body!: (res: { blob: Blob; mediaType: string }) => void;
    let capturedV3Signal: AbortSignal | undefined;
    const downloadSpy = vi
      .spyOn(runtime.client, "downloadDocumentVersion")
      .mockImplementationOnce(
        (_verId, options) =>
          new Promise((resolve) => {
            capturedV3Signal = options?.signal;
            resolveV3Body = resolve;
          }),
      );

    queryClient.setQueryData(
      documentQueryKey(docV1.tenant_id, docV1.id),
      docV3,
    );
    view.rerender(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <DocumentVersionPreview
              client={runtime.client}
              document={docV3}
              onVersionSaved={onVersionSaved}
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );
    await waitFor(() => expect(resolveV3Body).toBeTypeOf("function"));

    // Late v2 save resolves BEFORE v3 body finishes loading -> must be rejected as conflict!
    await act(async () => {
      resolveLateV2(v2);
      await Promise.resolve();
    });

    expect(onVersionSaved).not.toHaveBeenCalled();
    expect(capturedV3Signal?.aborted).toBe(false);
    expect(
      queryClient.getQueryData<TeamHubDocument>(
        documentQueryKey(docV1.tenant_id, docV1.id),
      )?.current_version?.id,
    ).toBe(v3.id);

    // Finish v3 body download -> conflict banner renders cleanly for v3!
    const v3Blob = documentSeeds(runtime).contents.get(v3.id)!;
    await act(async () => {
      resolveV3Body({ blob: v3Blob, mediaType: "text/markdown" });
      await Promise.resolve();
    });
    expect(
      await screen.findByTestId("md-editor-remote-conflict"),
    ).toBeVisible();
    expect(downloadSpy).toHaveBeenCalled();
    view.unmount();
  });

  it("Round 3 P1-3: preserves 409-probed v2 filename after Adopt Latest and prefers fresher same-version rename on Overwrite Save", async () => {
    const runtime = createDocumentTestRuntime();
    const docV1 = await seedRoomUpload(
      runtime,
      "adopt-probed-rename",
      {
        file: new File(["# Spec\n\nBody v1"], "v1-old-title.md", {
          type: "text/markdown",
        }),
        representationFormat: "markdown",
      },
      "tenant-northstar",
    );
    const v2 = await seedNextMarkdownVersion(
      runtime,
      docV1,
      "ver-adopt-rename-2",
      2,
      "# Spec\n\nRemote v2 body",
      "v2-remote-renamed.md",
    );
    const remoteDocV2: TeamHubDocument = {
      ...docV1,
      title: "v2-remote-renamed.md",
      current_version: v2,
    };

    runtime.server.on("GET", "/v0/documents/{documentId}", () => remoteDocV2);

    const uploadedFilenames: string[] = [];
    const uploadSpy = vi.spyOn(runtime.client, "uploadDocumentVersion");
    uploadSpy.mockImplementationOnce(async () => {
      throw new TeamHubError({
        code: "VERSION_CONFLICT",
        message: "Version conflict",
        status: 409,
      });
    });
    uploadSpy.mockImplementationOnce(async (_docId, payload) => {
      uploadedFilenames.push(payload.file.name);
      return seedNextMarkdownVersion(
        runtime,
        remoteDocV2,
        "ver-adopt-rename-3",
        3,
        await payload.file.text(),
        payload.file.name,
      );
    });

    // Part A: Adopt latest v2 (while parent prop still holds v1-old-title.md), edit, and save.
    const viewA = render(
      <MemoryRouter>
        <TeamHubRuntimeProvider runtime={runtime}>
          <DocumentVersionPreview client={runtime.client} document={docV1} />
        </TeamHubRuntimeProvider>
      </MemoryRouter>,
    );
    expect(await screen.findByTestId("md-preview-editor")).toBeVisible();

    fireEvent.click(screen.getByTestId("md-preview-block-paragraph"));
    fireEvent.change(screen.getByTestId("md-inline-block-input"), {
      target: { value: "Stale edit triggering 409" },
    });
    fireEvent.click(screen.getByTestId("md-editor-save"));
    expect(
      await screen.findByTestId("md-editor-remote-conflict"),
    ).toBeVisible();

    // Adopt latest v2, edit it, and save while prop `document` still has `v1-old-title.md`.
    fireEvent.click(screen.getByTestId("md-conflict-adopt"));
    expect(await screen.findByText("Remote v2 body")).toBeVisible();
    fireEvent.click(screen.getByTestId("md-preview-block-paragraph"));
    fireEvent.change(screen.getByTestId("md-inline-block-input"), {
      target: { value: "Edited on top of adopted v2" },
    });
    fireEvent.click(screen.getByTestId("md-editor-save"));

    await waitFor(() => expect(uploadedFilenames).toHaveLength(1));
    expect(uploadedFilenames[0]).toBe("v2-remote-renamed.md");
    viewA.unmount();

    // Part B: Same v2 is renamed AGAIN in props before user clicks Overwrite & save.
    const docB1 = await seedRoomUpload(
      runtime,
      "same-version-rename-overwrite",
      {
        file: new File(["# Plan\n\nBody v1"], "plan-v1.md", {
          type: "text/markdown",
        }),
        representationFormat: "markdown",
      },
      "tenant-northstar",
    );
    const bV2 = await seedNextMarkdownVersion(
      runtime,
      docB1,
      "ver-same-rename-2",
      2,
      "# Plan\n\nRemote v2",
      "plan-v2-first.md",
    );
    const remoteDocB2First: TeamHubDocument = {
      ...docB1,
      title: "plan-v2-first.md",
      current_version: bV2,
    };
    const remoteDocB2Second: TeamHubDocument = {
      ...remoteDocB2First,
      title: "plan-v2-second.md",
    };

    runtime.server.on(
      "GET",
      "/v0/documents/{documentId}",
      () => remoteDocB2First,
    );

    const overwriteFilenames: string[] = [];
    uploadSpy.mockReset();
    uploadSpy.mockImplementationOnce(async () => {
      throw new TeamHubError({
        code: "VERSION_CONFLICT",
        message: "Version conflict",
        status: 409,
      });
    });
    uploadSpy.mockImplementationOnce(async (_docId, payload) => {
      overwriteFilenames.push(payload.file.name);
      return seedNextMarkdownVersion(
        runtime,
        remoteDocB2Second,
        "ver-same-rename-3",
        3,
        await payload.file.text(),
        payload.file.name,
      );
    });

    const viewB = render(
      <MemoryRouter>
        <TeamHubRuntimeProvider runtime={runtime}>
          <ArtifactPreviewSurface document={docB1} node={docB1} />
        </TeamHubRuntimeProvider>
      </MemoryRouter>,
    );
    expect(await screen.findByTestId("md-preview-editor")).toBeVisible();

    fireEvent.click(screen.getByTestId("md-preview-block-paragraph"));
    fireEvent.change(screen.getByTestId("md-inline-block-input"), {
      target: { value: "Local overwrite draft" },
    });
    fireEvent.click(screen.getByTestId("md-editor-save"));
    expect(
      await screen.findByTestId("md-editor-remote-conflict"),
    ).toBeVisible();

    // Same v2 receives a newer rename in props before clicking Overwrite & save!
    viewB.rerender(
      <MemoryRouter>
        <TeamHubRuntimeProvider runtime={runtime}>
          <ArtifactPreviewSurface
            document={remoteDocB2Second}
            node={remoteDocB2Second}
          />
        </TeamHubRuntimeProvider>
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByTestId("md-conflict-overwrite"));

    await waitFor(() => expect(overwriteFilenames).toHaveLength(1));
    expect(overwriteFilenames[0]).toBe("plan-v2-second.md");
    viewB.unmount();
  });

  it("Round 3 P1-4: typing a single backtick in left table cell, blurring, reopening, and replacing preserves right `Beta` cell", async () => {
    const savedSnapshots: string[] = [];
    render(
      <MarkdownPreviewEditor
        ariaLabel="table-reopen-backtick.md"
        initialMarkdown={"| Col1 | Col2 |\n| --- | --- |\n| Alpha | `Beta` |"}
        onSave={async (next) => {
          savedSnapshots.push(next);
        }}
        resetKey="table-reopen-backtick-doc"
      />,
    );

    // 1. Open left cell, type a lone unpaired backtick, and blur.
    fireEvent.click(screen.getByTestId("md-table-cell-0-0"));
    const firstInput = screen.getByTestId("md-inline-block-input");
    fireEvent.change(firstInput, { target: { value: "Alpha`" } });
    fireEvent.blur(firstInput);

    // Verify both cells remain distinct after blur re-render.
    expect(screen.getByTestId("md-table-cell-0-0")).toHaveTextContent("Alpha`");
    expect(screen.getByTestId("md-table-cell-0-1")).toHaveTextContent("Beta");

    // 2. Reopen left cell, replace all text with "Gamma", blur, and save.
    fireEvent.click(screen.getByTestId("md-table-cell-0-0"));
    const secondInput = screen.getByTestId("md-inline-block-input");
    expect(secondInput).toHaveValue("Alpha`");
    fireEvent.change(secondInput, { target: { value: "Gamma" } });
    fireEvent.blur(secondInput);

    fireEvent.click(screen.getByTestId("md-editor-save"));
    await waitFor(() => expect(savedSnapshots).toHaveLength(1));
    expect(savedSnapshots[0]).toContain("| Gamma | `Beta` |");
  });

  it("Round 3 P2-1 & P2-2: UnifiedDocumentBody localizes plain session errors and successful manual session renewal clears prior refresh error banner", async () => {
    const runtime = createDocumentTestRuntime();
    const doc = await seedRoomUpload(
      runtime,
      "p2-unified-and-renewal",
      {
        file: new File(["# Title\n\nBody text"], "p2.md", {
          type: "text/markdown",
        }),
        representationFormat: "markdown",
      },
      "tenant-northstar",
    );

    // P2-1: UnifiedDocumentBody dirty error banner hides raw English session error strings.
    const makeModel = (error: string | null): UnifiedDocumentPageModel =>
      ({
        actor: undefined,
        canRetryLoad: true,
        client: runtime.client,
        currentVersion: doc.current_version,
        document: doc,
        documentActionError: null,
        documentId: doc.id,
        error,
        exportError: null,
        retryLoad: vi.fn(),
        session: null,
        tenantId: doc.tenant_id,
      }) as unknown as UnifiedDocumentPageModel;
    const wikiLinks = {
      error: null,
      openLink: vi.fn(),
      pending: false,
    } as unknown as Parameters<typeof UnifiedDocumentBody>[0]["wikiLinks"];
    const contentRef = createRef<HTMLDivElement | null>();

    const unifiedView = render(
      <MemoryRouter>
        <QueryClientProvider client={new QueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <UnifiedDocumentBody
              documentContentRef={contentRef}
              isWikiPage={false}
              knowledgeTitle={doc.title}
              model={makeModel(null)}
              wikiLinks={wikiLinks}
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );
    expect(await screen.findByTestId("md-preview-editor")).toBeVisible();
    fireEvent.click(screen.getByTestId("md-preview-block-paragraph"));
    fireEvent.change(screen.getByTestId("md-inline-block-input"), {
      target: { value: "Dirty before session metadata error" },
    });

    unifiedView.rerender(
      <MemoryRouter>
        <QueryClientProvider client={new QueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <UnifiedDocumentBody
              documentContentRef={contentRef}
              isWikiPage={false}
              knowledgeTitle={doc.title}
              model={makeModel(
                "TeamHub returned inconsistent Document session metadata.",
              )}
              wikiLinks={wikiLinks}
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );
    const dirtyBanner = await screen.findByTestId(
      "unified-document-dirty-error-banner",
    );
    expect(dirtyBanner).not.toHaveTextContent(
      "TeamHub returned inconsistent Document session metadata.",
    );
    expect(dirtyBanner).toHaveTextContent(
      "Could not refresh the latest preview. Your unsaved draft is safely kept.",
    );
    unifiedView.unmount();

    // P2-2: Manual session renewal failing once shows refresh error banner; subsequent renewal succeeding clears it.
    const renewDoc = await seedRoomUpload(
      runtime,
      "p2-manual-renew-clears-error",
      {
        file: new File(["# Title\n\nOriginal"], "renew.md", {
          type: "text/markdown",
        }),
        representationFormat: "markdown",
      },
      "tenant-northstar",
    );

    const firstExpiresAt = new Date(Date.now() + 60_000).toISOString();
    let sessionCall = 0;
    runtime.server.on(
      "POST",
      "/v0/document-versions/{documentVersionId}/preview-sessions",
      () => {
        sessionCall += 1;
        if (sessionCall === 1) {
          return {
            expires_at: firstExpiresAt,
            preview_url:
              "https://preview.example.test/v0/document-previews/tok-1/renew.md",
          };
        }
        if (sessionCall === 2) {
          throw new Error("Temporary network error");
        }
        return {
          expires_at: new Date(
            Date.parse(firstExpiresAt) + 120_000,
          ).toISOString(),
          preview_url:
            "https://preview.example.test/v0/document-previews/tok-3/renew.md",
        };
      },
    );

    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const view = render(
        <MemoryRouter>
          <TeamHubRuntimeProvider runtime={runtime}>
            <DocumentVersionPreview
              client={runtime.client}
              document={renewDoc}
            />
          </TeamHubRuntimeProvider>
        </MemoryRouter>,
      );
      expect(await screen.findByTestId("md-preview-editor")).toBeVisible();

      // Make dirty so failed manual session refresh shows inline error banner.
      fireEvent.click(screen.getByTestId("md-preview-block-paragraph"));
      fireEvent.change(screen.getByTestId("md-inline-block-input"), {
        target: { value: "Dirty draft during renewal retry" },
      });

      act(() => {
        vi.advanceTimersByTime(61_000);
      });
      const refreshBtn = await screen.findByRole("button", {
        name: "Refresh preview",
      });

      // Attempt 1 fails -> inline refresh error banner appears.
      fireEvent.click(refreshBtn);
      expect(
        await screen.findByTestId("md-preview-refresh-error"),
      ).toBeVisible();

      // Attempt 2 succeeds -> stale refresh error banner AND expiry notice both clear!
      fireEvent.click(screen.getByRole("button", { name: "Refresh preview" }));
      await waitFor(() => {
        expect(screen.queryByTestId("md-preview-refresh-error")).toBeNull();
        expect(
          screen.queryByRole("button", { name: "Refresh preview" }),
        ).toBeNull();
      });
      expect(screen.getByTestId("md-inline-block-input")).toHaveValue(
        "Dirty draft during renewal retry",
      );
      view.unmount();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("Codex Round 4 regressions (final 2 P1 + 2 P2 findings)", () => {
  it("Round 4 P1-3: same-version rename arriving while 409 probe body is downloading is never rolled back on overwrite or adopt-then-save", async () => {
    const runtime = createDocumentTestRuntime();

    // Part A (DocumentVersionPreview): overwrite save preserves live rename that arrived during probe body download.
    const docV1 = await seedRoomUpload(
      runtime,
      "r4-p1-3-doc-preview",
      {
        file: new File(["# Doc\n\nBody v1"], "doc-v1.md", {
          type: "text/markdown",
        }),
        representationFormat: "markdown",
      },
      "tenant-northstar",
    );
    const v2 = await seedNextMarkdownVersion(
      runtime,
      docV1,
      "ver-r4-p1-3-doc-2",
      2,
      "# Doc\n\nRemote v2 body",
      "doc-v2-old.md",
    );
    const remoteDocV2Old: TeamHubDocument = {
      ...docV1,
      title: "doc-v2-old.md",
      current_version: v2,
    };
    const remoteDocV2LiveRename: TeamHubDocument = {
      ...remoteDocV2Old,
      title: "doc-v2-live-rename.md",
    };

    runtime.server.on(
      "GET",
      "/v0/documents/{documentId}",
      () => remoteDocV2Old,
    );

    const overwriteFilenames: string[] = [];
    const uploadSpy = vi.spyOn(runtime.client, "uploadDocumentVersion");
    uploadSpy.mockImplementationOnce(async () => {
      throw new TeamHubError({
        code: "VERSION_CONFLICT",
        message: "Version conflict",
        status: 409,
      });
    });
    uploadSpy.mockImplementationOnce(async (_docId, payload) => {
      overwriteFilenames.push(payload.file.name);
      return seedNextMarkdownVersion(
        runtime,
        remoteDocV2LiveRename,
        "ver-r4-p1-3-doc-3",
        3,
        await payload.file.text(),
        payload.file.name,
      );
    });

    const viewA = render(
      <MemoryRouter>
        <TeamHubRuntimeProvider runtime={runtime}>
          <DocumentVersionPreview client={runtime.client} document={docV1} />
        </TeamHubRuntimeProvider>
      </MemoryRouter>,
    );
    expect(await screen.findByTestId("md-preview-editor")).toBeVisible();

    // Hold v2 body downloads pending so we can inject a live same-version rename mid-download.
    const pendingDownloads: Array<
      (res: { blob: Blob; mediaType: string }) => void
    > = [];
    const originalDownload = runtime.client.downloadDocumentVersion.bind(
      runtime.client,
    );
    const downloadSpy = vi
      .spyOn(runtime.client, "downloadDocumentVersion")
      .mockImplementation((verId, options) => {
        if (verId === v2.id) {
          return new Promise((resolve) => {
            pendingDownloads.push(resolve);
          });
        }
        return originalDownload(verId, options);
      });

    fireEvent.click(screen.getByTestId("md-preview-block-paragraph"));
    fireEvent.change(screen.getByTestId("md-inline-block-input"), {
      target: { value: "Dirty edit before 409 probe" },
    });
    fireEvent.click(screen.getByTestId("md-editor-save"));

    // Wait until probe GET has resolved and started downloading v2 bytes.
    await waitFor(() =>
      expect(pendingDownloads.length).toBeGreaterThanOrEqual(1),
    );

    // Same v2 receives a live prop rename WHILE probe body bytes are still downloading!
    viewA.rerender(
      <MemoryRouter>
        <TeamHubRuntimeProvider runtime={runtime}>
          <DocumentVersionPreview
            client={runtime.client}
            document={remoteDocV2LiveRename}
          />
        </TeamHubRuntimeProvider>
      </MemoryRouter>,
    );

    // Resolve ONLY the probe's v2 body download (index 0) while leaving any effect refetch pending.
    const v2Blob = documentSeeds(runtime).contents.get(v2.id)!;
    await act(async () => {
      pendingDownloads[0]!({ blob: v2Blob, mediaType: "text/markdown" });
      await Promise.resolve();
    });

    expect(
      await screen.findByTestId("md-editor-remote-conflict"),
    ).toBeVisible();

    // Overwrite save MUST upload with the live renamed title, never rolling back to doc-v2-old.md!
    fireEvent.click(screen.getByTestId("md-conflict-overwrite"));
    await waitFor(() => expect(overwriteFilenames).toHaveLength(1));
    expect(overwriteFilenames[0]).toBe("doc-v2-live-rename.md");
    viewA.unmount();

    // Part B (ArtifactPreviewSurface): adopt-latest then save preserves live rename from during probe download.
    const artV1 = await seedRoomUpload(
      runtime,
      "r4-p1-3-art-surface",
      {
        file: new File(["# Art\n\nBody v1"], "art-v1.md", {
          type: "text/markdown",
        }),
        representationFormat: "markdown",
      },
      "tenant-northstar",
    );
    const artV2 = await seedNextMarkdownVersion(
      runtime,
      artV1,
      "ver-r4-p1-3-art-2",
      2,
      "# Art\n\nRemote art v2",
      "art-v2-old.md",
    );
    const remoteArtV2Old: TeamHubDocument = {
      ...artV1,
      title: "art-v2-old.md",
      current_version: artV2,
    };
    const remoteArtV2LiveRename: TeamHubDocument = {
      ...remoteArtV2Old,
      title: "art-v2-live-rename.md",
    };

    runtime.server.on(
      "GET",
      "/v0/documents/{documentId}",
      () => remoteArtV2Old,
    );

    const artFilenames: string[] = [];
    uploadSpy.mockReset();
    uploadSpy.mockImplementationOnce(async () => {
      throw new TeamHubError({
        code: "VERSION_CONFLICT",
        message: "Version conflict",
        status: 409,
      });
    });
    uploadSpy.mockImplementationOnce(async (_docId, payload) => {
      artFilenames.push(payload.file.name);
      return seedNextMarkdownVersion(
        runtime,
        remoteArtV2LiveRename,
        "ver-r4-p1-3-art-3",
        3,
        await payload.file.text(),
        payload.file.name,
      );
    });

    const artPendingDownloads: Array<
      (res: { blob: Blob; mediaType: string }) => void
    > = [];
    downloadSpy.mockImplementation((verId, options) => {
      if (verId === artV2.id) {
        return new Promise((resolve) => {
          artPendingDownloads.push(resolve);
        });
      }
      return originalDownload(verId, options);
    });

    const viewB = render(
      <MemoryRouter>
        <TeamHubRuntimeProvider runtime={runtime}>
          <ArtifactPreviewSurface document={artV1} node={artV1} />
        </TeamHubRuntimeProvider>
      </MemoryRouter>,
    );
    expect(await screen.findByTestId("md-preview-editor")).toBeVisible();

    fireEvent.click(screen.getByTestId("md-preview-block-paragraph"));
    fireEvent.change(screen.getByTestId("md-inline-block-input"), {
      target: { value: "Dirty art draft before 409" },
    });
    fireEvent.click(screen.getByTestId("md-editor-save"));

    await waitFor(() =>
      expect(artPendingDownloads.length).toBeGreaterThanOrEqual(1),
    );

    // Live rename arrives in props while probe bytes are downloading.
    viewB.rerender(
      <MemoryRouter>
        <TeamHubRuntimeProvider runtime={runtime}>
          <ArtifactPreviewSurface
            document={remoteArtV2LiveRename}
            node={remoteArtV2LiveRename}
          />
        </TeamHubRuntimeProvider>
      </MemoryRouter>,
    );

    const artV2Blob = documentSeeds(runtime).contents.get(artV2.id)!;
    await act(async () => {
      artPendingDownloads[0]!({ blob: artV2Blob, mediaType: "text/markdown" });
      await Promise.resolve();
    });

    expect(
      await screen.findByTestId("md-editor-remote-conflict"),
    ).toBeVisible();

    // Adopt latest v2, edit it, and save -> MUST preserve live rename art-v2-live-rename.md!
    fireEvent.click(screen.getByTestId("md-conflict-adopt"));
    expect(await screen.findByText("Remote art v2")).toBeVisible();
    fireEvent.click(screen.getByTestId("md-preview-block-paragraph"));
    fireEvent.change(screen.getByTestId("md-inline-block-input"), {
      target: { value: "Edited after adopting v2" },
    });
    fireEvent.click(screen.getByTestId("md-editor-save"));

    await waitFor(() => expect(artFilenames).toHaveLength(1));
    expect(artFilenames[0]).toBe("art-v2-live-rename.md");
    downloadSpy.mockRestore();
    viewB.unmount();
  });

  it("Round 4 P1-4: editing left cell with single backtick next to escaped pipe code cell (`B\\|eta`), blurring, reopening, and replacing preserves right cell verbatim", async () => {
    const savedSnapshots: string[] = [];
    render(
      <MarkdownPreviewEditor
        ariaLabel="table-escaped-pipe.md"
        initialMarkdown={
          "| Col1 | Col2 |\n| --- | --- |\n| Alpha | `B\\|eta` |"
        }
        onSave={async (next) => {
          savedSnapshots.push(next);
        }}
        resetKey="table-escaped-pipe-doc"
      />,
    );

    expect(screen.getByTestId("md-table-cell-0-1")).toHaveTextContent("B|eta");

    // 1. Open left cell, type lone backtick, blur.
    fireEvent.click(screen.getByTestId("md-table-cell-0-0"));
    const firstInput = screen.getByTestId("md-inline-block-input");
    fireEvent.change(firstInput, { target: { value: "Alpha`" } });
    fireEvent.blur(firstInput);

    expect(screen.getByTestId("md-table-cell-0-0")).toHaveTextContent("Alpha`");
    expect(screen.getByTestId("md-table-cell-0-1")).toHaveTextContent("B|eta");

    // Confirm raw source kept `B\|eta` escaped verbatim (never unescaped to `B|eta`).
    fireEvent.click(screen.getByRole("tab", { name: "Source" }));
    expect(screen.getByTestId("md-source-textarea")).toHaveValue(
      "| Col1 | Col2 |\n| --- | --- |\n| Alpha` | `B\\|eta` |",
    );
    fireEvent.click(screen.getByRole("tab", { name: "Read & edit" }));

    // 2. Reopen left cell, replace with "Gamma", blur, and save.
    fireEvent.click(screen.getByTestId("md-table-cell-0-0"));
    const secondInput = screen.getByTestId("md-inline-block-input");
    expect(secondInput).toHaveValue("Alpha`");
    fireEvent.change(secondInput, { target: { value: "Gamma" } });
    fireEvent.blur(secondInput);

    fireEvent.click(screen.getByTestId("md-editor-save"));
    await waitFor(() => expect(savedSnapshots).toHaveLength(1));
    expect(savedSnapshots[0]).toBe(
      "| Col1 | Col2 |\n| --- | --- |\n| Gamma | `B\\|eta` |",
    );
  });

  it("Round 4 P2-1: UnifiedDocumentBody preserves structured TeamHub business errors (RESOURCE_NOT_FOUND, FORBIDDEN) while localizing raw unstructured JS errors", async () => {
    const runtime = createDocumentTestRuntime();
    const doc = await seedRoomUpload(
      runtime,
      "r4-p2-1-structured-error",
      {
        file: new File(["# Spec\n\nBody text"], "spec.md", {
          type: "text/markdown",
        }),
        representationFormat: "markdown",
      },
      "tenant-northstar",
    );

    const makeModel = (
      error: string | null,
      errorCode?: string,
    ): UnifiedDocumentPageModel =>
      ({
        actor: undefined,
        canRetryLoad: errorCode === undefined,
        client: runtime.client,
        currentVersion: doc.current_version,
        document: doc,
        documentActionError: null,
        documentId: doc.id,
        error,
        errorCode,
        exportError: null,
        retryLoad: vi.fn(),
        session: null,
        tenantId: doc.tenant_id,
      }) as unknown as UnifiedDocumentPageModel;
    const wikiLinks = {
      error: null,
      openLink: vi.fn(),
      pending: false,
    } as unknown as Parameters<typeof UnifiedDocumentBody>[0]["wikiLinks"];
    const contentRef = createRef<HTMLDivElement | null>();

    const view = render(
      <MemoryRouter>
        <QueryClientProvider client={new QueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <UnifiedDocumentBody
              documentContentRef={contentRef}
              isWikiPage={false}
              knowledgeTitle={doc.title}
              model={makeModel(null)}
              wikiLinks={wikiLinks}
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );
    expect(await screen.findByTestId("md-preview-editor")).toBeVisible();
    fireEvent.click(screen.getByTestId("md-preview-block-paragraph"));
    fireEvent.change(screen.getByTestId("md-inline-block-input"), {
      target: { value: "Dirty draft while structured error arrives" },
    });

    // Structured TeamHub RESOURCE_NOT_FOUND message must NOT be masked by generic fallback.
    view.rerender(
      <MemoryRouter>
        <QueryClientProvider client={new QueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <UnifiedDocumentBody
              documentContentRef={contentRef}
              isWikiPage={false}
              knowledgeTitle={doc.title}
              model={makeModel(
                "This resource is no longer available.",
                "RESOURCE_NOT_FOUND",
              )}
              wikiLinks={wikiLinks}
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );
    const notFoundBanner = await screen.findByTestId(
      "unified-document-dirty-error-banner",
    );
    expect(notFoundBanner).toHaveTextContent(
      "This resource is no longer available.",
    );

    // Structured FORBIDDEN business error is preserved verbatim.
    view.rerender(
      <MemoryRouter>
        <QueryClientProvider client={new QueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <UnifiedDocumentBody
              documentContentRef={contentRef}
              isWikiPage={false}
              knowledgeTitle={doc.title}
              model={makeModel(
                "You do not have permission to view this document.",
                "FORBIDDEN",
              )}
              wikiLinks={wikiLinks}
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );
    expect(
      screen.getByTestId("unified-document-dirty-error-banner"),
    ).toHaveTextContent("You do not have permission to view this document.");

    // Unstructured plain JS Error.message (no errorCode) still uses localized fallback.
    view.rerender(
      <MemoryRouter>
        <QueryClientProvider client={new QueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <UnifiedDocumentBody
              documentContentRef={contentRef}
              isWikiPage={false}
              knowledgeTitle={doc.title}
              model={makeModel("ECONNRESET socket hang up", undefined)}
              wikiLinks={wikiLinks}
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );
    const rawBanner = screen.getByTestId("unified-document-dirty-error-banner");
    expect(rawBanner).not.toHaveTextContent("ECONNRESET socket hang up");
    expect(rawBanner).toHaveTextContent(
      "Could not refresh the latest preview. Your unsaved draft is safely kept.",
    );
    view.unmount();
  });

  it("Round 4 P2-2: successful manual preview session renewal never clears an active newer-version load error banner or its Retry button", async () => {
    const runtime = createDocumentTestRuntime();

    const runScenario = async (surface: "document" | "artifact") => {
      const docV1 = await seedRoomUpload(
        runtime,
        `r4-p2-2-${surface}`,
        {
          file: new File(["# Notes\n\nBody v1"], `${surface}.md`, {
            type: "text/markdown",
          }),
          representationFormat: "markdown",
        },
        "tenant-northstar",
      );
      const v2 = await seedNextMarkdownVersion(
        runtime,
        docV1,
        `ver-r4-p2-2-${surface}-2`,
        2,
        "# Notes\n\nRemote v2 body",
      );
      const docV2: TeamHubDocument = { ...docV1, current_version: v2 };

      const firstExpiresAt = new Date(Date.now() + 60_000).toISOString();
      let sessionCall = 0;
      runtime.server.on(
        "POST",
        "/v0/document-versions/{documentVersionId}/preview-sessions",
        () => {
          sessionCall += 1;
          if (sessionCall === 1) {
            return {
              expires_at: firstExpiresAt,
              preview_url: `https://preview.example.test/v0/document-previews/${surface}-tok-1/${surface}.md`,
            };
          }
          return {
            expires_at: new Date(
              Date.parse(firstExpiresAt) + 180_000,
            ).toISOString(),
            preview_url: `https://preview.example.test/v0/document-previews/${surface}-tok-${sessionCall}/${surface}.md`,
          };
        },
      );

      let failV2Download = true;
      const originalDownload = runtime.client.downloadDocumentVersion.bind(
        runtime.client,
      );
      const downloadSpy = vi
        .spyOn(runtime.client, "downloadDocumentVersion")
        .mockImplementation((verId, options) => {
          if (verId === v2.id && failV2Download) {
            return Promise.reject(new Error("Temporary v2 fetch failure"));
          }
          return originalDownload(verId, options);
        });

      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        const renderTree = (doc: TeamHubDocument) => (
          <MemoryRouter>
            <TeamHubRuntimeProvider runtime={runtime}>
              {surface === "document" ? (
                <DocumentVersionPreview
                  client={runtime.client}
                  document={doc}
                />
              ) : (
                <ArtifactPreviewSurface document={doc} node={doc} />
              )}
            </TeamHubRuntimeProvider>
          </MemoryRouter>
        );

        const view = render(renderTree(docV1));
        expect(await screen.findByTestId("md-preview-editor")).toBeVisible();

        // Make editor dirty on v1.
        fireEvent.click(screen.getByTestId("md-preview-block-paragraph"));
        fireEvent.change(screen.getByTestId("md-inline-block-input"), {
          target: { value: `Dirty draft on ${surface}` },
        });

        // External v2 arrives -> v2 download fails -> version-load error banner appears!
        view.rerender(renderTree(docV2));
        const errBanner = await screen.findByTestId("md-preview-refresh-error");
        expect(errBanner).toHaveAttribute("data-error-source", "version-load");
        expect(
          within(errBanner).getByRole("button", { name: "Retry" }),
        ).toBeVisible();

        // Expire v1's preview session -> "Refresh preview" appears.
        act(() => {
          vi.advanceTimersByTime(61_000);
        });
        const refreshBtn = await screen.findByRole("button", {
          name: "Refresh preview",
        });

        // Manual session renewal SUCCEEDS -> expiry notice clears, but version-load error banner & Retry STAY!
        fireEvent.click(refreshBtn);
        await waitFor(() => {
          expect(
            screen.queryByRole("button", { name: "Refresh preview" }),
          ).toBeNull();
        });
        const preservedBanner = screen.getByTestId("md-preview-refresh-error");
        expect(preservedBanner).toHaveAttribute(
          "data-error-source",
          "version-load",
        );
        const retryBtn = within(preservedBanner).getByRole("button", {
          name: "Retry",
        });
        expect(retryBtn).toBeVisible();

        // Clicking Retry retries loading v2 -> succeeds, clears banner, and surfaces v2 conflict!
        failV2Download = false;
        fireEvent.click(retryBtn);
        expect(
          await screen.findByTestId("md-editor-remote-conflict"),
        ).toBeVisible();
        expect(screen.queryByTestId("md-preview-refresh-error")).toBeNull();
        view.unmount();
      } finally {
        downloadSpy.mockRestore();
        vi.useRealTimers();
      }
    };

    await runScenario("document");
    await runScenario("artifact");
  });
});

describe("Codex Round 5 regressions (final 1 P1 + 1 P2 findings)", () => {
  it("Round 5 P1: stale-prop regular load finishing AFTER 409 probe metadata preserves same-version probed title on overwrite save (both DocumentVersionPreview and ArtifactPreviewSurface)", async () => {
    const runtime = createDocumentTestRuntime();

    const runOrderScenario = async (surface: "document" | "artifact") => {
      const docV1 = await seedRoomUpload(
        runtime,
        `r5-p1-${surface}`,
        {
          file: new File(["# Plan\n\nBody v1"], `${surface}-v1.md`, {
            type: "text/markdown",
          }),
          representationFormat: "markdown",
        },
        "tenant-northstar",
      );
      const v2 = await seedNextMarkdownVersion(
        runtime,
        docV1,
        `ver-r5-p1-${surface}-2`,
        2,
        "# Plan\n\nRemote v2 body",
        `${surface}-v2-old.md`,
      );
      const stalePropDocV2: TeamHubDocument = {
        ...docV1,
        title: `${surface}-v2-old.md`,
        current_version: v2,
      };
      const serverRenamedDocV2: TeamHubDocument = {
        ...stalePropDocV2,
        title: `${surface}-v2-renamed-on-server.md`,
      };

      let probeGetCount = 0;
      runtime.server.on("GET", "/v0/documents/{documentId}", () => {
        probeGetCount += 1;
        return serverRenamedDocV2;
      });

      let sessionCallCount = 0;
      let probeSessionHeld = false;
      runtime.server.on(
        "POST",
        "/v0/document-versions/{documentVersionId}/preview-sessions",
        () => {
          sessionCallCount += 1;
          if (sessionCallCount === 3) {
            // Call 1 = initial v1 load; Call 2 = earlier stale-prop regular v2 load;
            // Call 3 = 409 probe's v2 load (held indefinitely so ONLY the regular load completes).
            probeSessionHeld = true;
            return new Promise(() => undefined);
          }
          return {
            expires_at: new Date(Date.now() + 300_000).toISOString(),
            preview_url: `https://preview.example.test/v0/document-previews/r5-${surface}-${sessionCallCount}/${surface}.md`,
          };
        },
      );

      const uploadedFilenames: string[] = [];
      const uploadSpy = vi.spyOn(runtime.client, "uploadDocumentVersion");
      uploadSpy.mockImplementationOnce(async () => {
        throw new TeamHubError({
          code: "VERSION_CONFLICT",
          message: "Version conflict",
          status: 409,
        });
      });
      uploadSpy.mockImplementationOnce(async (_docId, payload) => {
        uploadedFilenames.push(payload.file.name);
        return seedNextMarkdownVersion(
          runtime,
          serverRenamedDocV2,
          `ver-r5-p1-${surface}-3`,
          3,
          await payload.file.text(),
          payload.file.name,
        );
      });

      const pendingV2Downloads: Array<
        (res: { blob: Blob; mediaType: string }) => void
      > = [];
      const originalDownload = runtime.client.downloadDocumentVersion.bind(
        runtime.client,
      );
      const downloadSpy = vi
        .spyOn(runtime.client, "downloadDocumentVersion")
        .mockImplementation((verId, options) => {
          if (verId === v2.id) {
            return new Promise((resolve) => {
              pendingV2Downloads.push(resolve);
            });
          }
          return originalDownload(verId, options);
        });

      const renderTree = (doc: TeamHubDocument) => (
        <MemoryRouter>
          <TeamHubRuntimeProvider runtime={runtime}>
            {surface === "document" ? (
              <DocumentVersionPreview client={runtime.client} document={doc} />
            ) : (
              <ArtifactPreviewSurface document={doc} node={doc} />
            )}
          </TeamHubRuntimeProvider>
        </MemoryRouter>
      );

      try {
        const view = render(renderTree(docV1));
        expect(await screen.findByTestId("md-preview-editor")).toBeVisible();

        // 1. User makes dirty edits on v1.
        fireEvent.click(screen.getByTestId("md-preview-block-paragraph"));
        fireEvent.change(screen.getByTestId("md-inline-block-input"), {
          target: { value: `Dirty draft on ${surface}` },
        });

        // 2. Regular load starts FIRST using stale v2 props (`v2-old.md`) and stays pending.
        view.rerender(renderTree(stalePropDocV2));
        await waitFor(() => expect(pendingV2Downloads).toHaveLength(1));

        // 3. User clicks Save -> 409 -> probe GET metadata arrives with same-version renamed
        //    title (`v2-renamed-on-server.md`) and records probedVersionFilenameRef.
        fireEvent.click(screen.getByTestId("md-editor-save"));
        await waitFor(() => expect(probeGetCount).toBe(1));
        // Allow probe's continuation after GET /v0/documents/{id} to write probedVersionFilenameRef
        // and join the shared in-flight v2 download before we resolve it.
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 20));
        });

        // 4. Resolve shared v2 download: call #2 (earlier stale-prop regular load) completes,
        //    while call #3 (409 probe's own load) is held indefinitely!
        const v2Blob = documentSeeds(runtime).contents.get(v2.id)!;
        await act(async () => {
          pendingV2Downloads[0]!({ blob: v2Blob, mediaType: "text/markdown" });
          await Promise.resolve();
        });

        expect(
          await screen.findByTestId("md-editor-remote-conflict"),
        ).toBeVisible();
        await waitFor(() => expect(probeSessionHeld).toBe(true));

        // 5. Overwrite & save MUST preserve the 409-probed same-version new title!
        fireEvent.click(screen.getByTestId("md-conflict-overwrite"));
        await waitFor(() => expect(uploadedFilenames).toHaveLength(1));
        expect(uploadedFilenames[0]).toBe(`${surface}-v2-renamed-on-server.md`);
        view.unmount();
      } finally {
        downloadSpy.mockRestore();
        uploadSpy.mockRestore();
      }
    };

    await runOrderScenario("document");
    await runOrderScenario("artifact");
  });

  it("Round 5 P2: renders two-column table with closed piped code span (`| `foo|`. | Beta |`) keeping Beta visible and editable", async () => {
    const savedSnapshots: string[] = [];
    render(
      <MarkdownPreviewEditor
        ariaLabel="table-closed-pipe-punct.md"
        initialMarkdown={"| Col1 | Col2 |\n| --- | --- |\n| `foo|`. | Beta |"}
        onSave={async (next) => {
          savedSnapshots.push(next);
        }}
        resetKey="table-closed-pipe-punct-doc"
      />,
    );

    expect(screen.getByTestId("md-table-cell-0-0")).toHaveTextContent("foo|.");
    expect(screen.getByTestId("md-table-cell-0-1")).toHaveTextContent("Beta");

    // Editing Beta preserves the left cell verbatim.
    fireEvent.click(screen.getByTestId("md-table-cell-0-1"));
    const input = screen.getByTestId("md-inline-block-input");
    fireEvent.change(input, { target: { value: "Beta updated" } });
    fireEvent.blur(input);

    fireEvent.click(screen.getByTestId("md-editor-save"));
    await waitFor(() => expect(savedSnapshots).toHaveLength(1));
    expect(savedSnapshots[0]).toBe(
      "| Col1 | Col2 |\n| --- | --- |\n| `foo|`. | Beta updated |",
    );
  });
});

describe("Codex Round 6 regression (final 5-line P1 table code-span boundary matrix)", () => {
  it("Round 6 P1: verifies all 4 table invariants across blur, reopen, and save without ever losing sibling cell prefixes", async () => {
    const runLeftCellRoundTrip = async (options: {
      readonly resetKey: string;
      readonly initialRow: string;
      readonly firstEdit: string;
      readonly expectedRightCellText: string;
      readonly expectedFinalRow: string;
    }) => {
      const savedSnapshots: string[] = [];
      const view = render(
        <MarkdownPreviewEditor
          ariaLabel={`${options.resetKey}.md`}
          initialMarkdown={`| Col1 | Col2 |\n| --- | --- |\n${options.initialRow}`}
          onSave={async (next) => {
            savedSnapshots.push(next);
          }}
          resetKey={options.resetKey}
        />,
      );

      // Step 1: Open left cell, apply first edit (e.g. leading/trailing unclosed backtick), blur.
      fireEvent.click(screen.getByTestId("md-table-cell-0-0"));
      const firstInput = screen.getByTestId("md-inline-block-input");
      fireEvent.change(firstInput, { target: { value: options.firstEdit } });
      fireEvent.blur(firstInput);

      expect(screen.getByTestId("md-table-cell-0-0")).toHaveTextContent(
        options.firstEdit,
      );
      expect(screen.getByTestId("md-table-cell-0-1")).toHaveTextContent(
        options.expectedRightCellText,
      );

      // Step 2: Reopen left cell, replace with "Gamma", blur, and save.
      fireEvent.click(screen.getByTestId("md-table-cell-0-0"));
      const secondInput = screen.getByTestId("md-inline-block-input");
      expect(secondInput).toHaveValue(options.firstEdit);
      fireEvent.change(secondInput, { target: { value: "Gamma" } });
      fireEvent.blur(secondInput);

      fireEvent.click(screen.getByTestId("md-editor-save"));
      await waitFor(() => expect(savedSnapshots).toHaveLength(1));
      expect(savedSnapshots[0]).toBe(
        `| Col1 | Col2 |\n| --- | --- |\n${options.expectedFinalRow}`,
      );
      view.unmount();
    };

    // Invariant 1: `| `Alpha | `B|eta` |` -> blur/reopen left cell -> Gamma preserves `B|eta` verbatim.
    await runLeftCellRoundTrip({
      resetKey: "r6-inv-1-leading-tick-piped",
      initialRow: "| Alpha | `B|eta` |",
      firstEdit: "`Alpha",
      expectedRightCellText: "B|eta",
      expectedFinalRow: "| Gamma | `B|eta` |",
    });

    // Also verify starting directly from `| `Alpha | `B|eta` |` on initial render!
    const directSnapshots: string[] = [];
    const directView = render(
      <MarkdownPreviewEditor
        ariaLabel="r6-inv-1-direct.md"
        initialMarkdown={"| Col1 | Col2 |\n| --- | --- |\n| `Alpha | `B|eta` |"}
        onSave={async (next) => {
          directSnapshots.push(next);
        }}
        resetKey="r6-inv-1-direct"
      />,
    );
    expect(screen.getByTestId("md-table-cell-0-0")).toHaveTextContent("`Alpha");
    expect(screen.getByTestId("md-table-cell-0-1")).toHaveTextContent("B|eta");
    fireEvent.click(screen.getByTestId("md-table-cell-0-0"));
    const directInput = screen.getByTestId("md-inline-block-input");
    expect(directInput).toHaveValue("`Alpha");
    fireEvent.change(directInput, { target: { value: "Gamma" } });
    fireEvent.blur(directInput);
    fireEvent.click(screen.getByTestId("md-editor-save"));
    await waitFor(() => expect(directSnapshots).toHaveLength(1));
    expect(directSnapshots[0]).toBe(
      "| Col1 | Col2 |\n| --- | --- |\n| Gamma | `B|eta` |",
    );
    directView.unmount();

    // Invariant 2: `| `foo|`. | Beta |` -> splits into 2 intact cells (`foo|`. and Beta).
    const inv2View = render(
      <MarkdownPreviewEditor
        ariaLabel="r6-inv-2.md"
        initialMarkdown={"| Col1 | Col2 |\n| --- | --- |\n| `foo|`. | Beta |"}
        onSave={async () => undefined}
        resetKey="r6-inv-2"
      />,
    );
    expect(screen.getByTestId("md-table-cell-0-0")).toHaveTextContent("foo|.");
    expect(screen.getByTestId("md-table-cell-0-1")).toHaveTextContent("Beta");
    inv2View.unmount();

    // Invariant 3: `| Alpha | `B\|eta` |` -> single backtick -> blur/reopen -> Gamma preserves `B\|eta`.
    await runLeftCellRoundTrip({
      resetKey: "r6-inv-3-escaped-pipe",
      initialRow: "| Alpha | `B\\|eta` |",
      firstEdit: "`Alpha",
      expectedRightCellText: "B|eta",
      expectedFinalRow: "| Gamma | `B\\|eta` |",
    });

    // Invariant 4: `| Alpha | `Beta` |` -> single backtick -> blur/reopen -> Gamma preserves `Beta`.
    await runLeftCellRoundTrip({
      resetKey: "r6-inv-4-balanced-beta",
      initialRow: "| Alpha | `Beta` |",
      firstEdit: "`Alpha",
      expectedRightCellText: "Beta",
      expectedFinalRow: "| Gamma | `Beta` |",
    });

    // Round 7 Invariant 5: compact `|`foo|`bar|(`c|d`)|` -> edit right cell to Gamma preserves left cell suffix `bar` verbatim.
    const compactSnapshots: string[] = [];
    const compactView = render(
      <MarkdownPreviewEditor
        ariaLabel="r7-compact-multispan.md"
        initialMarkdown={"| Col1 | Col2 |\n| --- | --- |\n|`foo|`bar|(`c|d`)|"}
        onSave={async (next) => {
          compactSnapshots.push(next);
        }}
        resetKey="r7-compact-multispan"
      />,
    );
    expect(screen.getByTestId("md-table-cell-0-0")).toHaveTextContent(
      "foo|bar",
    );
    expect(screen.getByTestId("md-table-cell-0-1")).toHaveTextContent("(c|d)");
    fireEvent.click(screen.getByTestId("md-table-cell-0-1"));
    const compactRightInput = screen.getByTestId("md-inline-block-input");
    expect(compactRightInput).toHaveValue("(`c|d`)");
    fireEvent.change(compactRightInput, { target: { value: "Gamma" } });
    fireEvent.blur(compactRightInput);
    fireEvent.click(screen.getByTestId("md-editor-save"));
    await waitFor(() => expect(compactSnapshots).toHaveLength(1));
    expect(compactSnapshots[0]).toBe(
      "| Col1 | Col2 |\n| --- | --- |\n| `foo|`bar | Gamma |",
    );
    compactView.unmount();

    // Round 7 Invariant 6: multi-backtick span `| ``a|b`` | c |` -> edit right cell preserves ``a|b`` verbatim.
    const multiTickSnapshots: string[] = [];
    const multiTickView = render(
      <MarkdownPreviewEditor
        ariaLabel="r7-multitick.md"
        initialMarkdown={"| Col1 | Col2 |\n| --- | --- |\n| ``a|b`` | c |"}
        onSave={async (next) => {
          multiTickSnapshots.push(next);
        }}
        resetKey="r7-multitick"
      />,
    );
    expect(screen.getByTestId("md-table-cell-0-0")).toHaveTextContent("a|b");
    expect(screen.getByTestId("md-table-cell-0-1")).toHaveTextContent("c");
    fireEvent.click(screen.getByTestId("md-table-cell-0-1"));
    const multiTickRightInput = screen.getByTestId("md-inline-block-input");
    fireEvent.change(multiTickRightInput, { target: { value: "updated" } });
    fireEvent.blur(multiTickRightInput);
    fireEvent.click(screen.getByTestId("md-editor-save"));
    await waitFor(() => expect(multiTickSnapshots).toHaveLength(1));
    expect(multiTickSnapshots[0]).toBe(
      "| Col1 | Col2 |\n| --- | --- |\n| ``a|b`` | updated |",
    );
    multiTickView.unmount();
  });
});
