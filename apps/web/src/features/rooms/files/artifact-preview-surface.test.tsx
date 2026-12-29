import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { clearArtifactLastViewedStorage } from "@/features/artifacts/artifact-last-viewed";
import { digestBlobSha256 } from "@/features/teamhub/sha256-digest";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubDocument,
  TeamHubDocumentVersion,
} from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import {
  createDocumentTestRuntime,
  seedRoomUpload,
} from "@/test/document-scenarios";

import { ArtifactPreviewSurface } from "./artifact-preview-surface";

async function createSidebarMultiVersionFixture() {
  const runtime = createDocumentTestRuntime();
  const v1File = new File(
    ["# Launch Checklist\n\n- Step 1: Draft notes\n- Step 2: QA review\n"],
    "launch-checklist.md",
    { type: "text/markdown" },
  );
  const baseDoc = await seedRoomUpload(runtime, "doc-sidebar-diff", {
    file: v1File,
    representationFormat: "markdown",
  });
  const v1Id = baseDoc.current_version!.id;
  const v1 = runtime.seed.documentVersions.get(v1Id)!;

  const v2Content =
    "# Launch Checklist\n\n- Step 1: Finalized notes\n- Step 2: QA signed off\n- Step 3: Ship\n";
  const v2Blob = new Blob([v2Content], { type: "text/markdown" });
  const v2: TeamHubDocumentVersion = {
    created_at: "2026-12-26T15:00:00Z",
    created_by: v1.created_by,
    document_id: baseDoc.id,
    filename: "launch-checklist.md",
    id: "version-doc-sidebar-diff-v2",
    media_type: "text/markdown",
    representation_format: "markdown",
    sha256: await digestBlobSha256(v2Blob),
    size_bytes: v2Blob.size,
    source: "ordinary_upload",
    version_number: 2,
  };
  runtime.seed.documentVersions.set(v2.id, v2);
  runtime.seed.documentVersionContents.set(v2.id, v2Blob);

  const updatedDoc: TeamHubDocument = {
    ...baseDoc,
    capabilities: { ...baseDoc.capabilities, write: true },
    current_version: {
      id: v2.id,
      sha256: v2.sha256,
      version_number: v2.version_number,
    },
    format: "markdown",
    status: "active",
  };

  return { runtime, updatedDoc, v2 };
}

describe("ArtifactPreviewSurface sidebar diff toolbar layout", () => {
  beforeEach(() => {
    clearArtifactLastViewedStorage();
    resetLanguageForTest();
  });

  afterEach(() => {
    clearArtifactLastViewedStorage();
    resetLanguageForTest();
    vi.restoreAllMocks();
  });

  it("docks sidebar artifact actions in-flow during diff mode so layout toggles stay unobstructed and restores floating mode on preview", async () => {
    const { runtime, updatedDoc, v2 } =
      await createSidebarMultiVersionFixture();

    render(
      <StrictMode>
        <TeamHubRuntimeProvider runtime={runtime}>
          <ArtifactPreviewSurface
            document={updatedDoc}
            node={updatedDoc}
            openDocumentHref="/t/ten-1/library/doc-sidebar-diff"
            variant="sidebar"
            versionId={v2.id}
          />
        </TeamHubRuntimeProvider>
      </StrictMode>,
    );

    const diffToggle = await screen.findByTestId("artifact-diff-toggle");
    const floatingActions = screen.getByTestId("artifact-sidebar-actions");
    expect(floatingActions).toHaveAttribute("data-layout", "floating");
    expect(floatingActions.className).toContain("absolute");
    expect(floatingActions.className).toContain("right-2");
    expect(floatingActions.className).toContain("top-2");

    // Enter diff mode: sidebar actions dock into an in-flow top utility strip.
    fireEvent.click(diffToggle);

    const diffView = await screen.findByTestId("artifact-diff-view");
    expect(diffView).toBeVisible();
    await screen.findByTestId("artifact-diff-unified");

    const dockedActions = screen.getByTestId("artifact-sidebar-actions");
    expect(dockedActions).toHaveAttribute("data-layout", "docked");
    expect(dockedActions.className).not.toContain("absolute");
    expect(dockedActions.className).not.toContain("right-2");
    expect(dockedActions.className).not.toContain("top-2");

    // Docked bar precedes diff view in document flow rather than overlaying it.
    expect(
      dockedActions.compareDocumentPosition(diffView) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    // Diff layout toggles remain interactive and switch cleanly to split and back.
    const splitButton = screen.getByTestId("artifact-diff-layout-split");
    const unifiedButton = screen.getByTestId("artifact-diff-layout-unified");
    fireEvent.click(splitButton);
    expect(await screen.findByTestId("artifact-diff-split")).toBeVisible();
    expect(splitButton).toHaveAttribute("aria-pressed", "true");

    fireEvent.click(unifiedButton);
    expect(await screen.findByTestId("artifact-diff-unified")).toBeVisible();
    expect(unifiedButton).toHaveAttribute("aria-pressed", "true");

    // Return to preview mode via the docked mode switch -> floating pill restored.
    fireEvent.click(screen.getByTestId("artifact-mode-preview"));
    await waitFor(() => {
      expect(screen.queryByTestId("artifact-diff-view")).toBeNull();
    });
    const restoredActions = screen.getByTestId("artifact-sidebar-actions");
    expect(restoredActions).toHaveAttribute("data-layout", "floating");
    expect(restoredActions.className).toContain("absolute");
  });

  it("renders docked diff actions cleanly in zh-CN alongside the current version badge", async () => {
    await setLanguage("zh-CN");
    const { runtime, updatedDoc, v2 } =
      await createSidebarMultiVersionFixture();

    render(
      <StrictMode>
        <TeamHubRuntimeProvider runtime={runtime}>
          <ArtifactPreviewSurface
            document={updatedDoc}
            node={updatedDoc}
            variant="sidebar"
            versionId={v2.id}
          />
        </TeamHubRuntimeProvider>
      </StrictMode>,
    );

    fireEvent.click(await screen.findByTestId("artifact-diff-toggle"));
    await screen.findByTestId("artifact-diff-unified");

    const dockedActions = screen.getByTestId("artifact-sidebar-actions");
    expect(dockedActions).toHaveAttribute("data-layout", "docked");
    expect(dockedActions.className).not.toContain("absolute");
    expect(screen.getByText("v2\uff08\u5f53\u524d\uff09")).toBeVisible();
  });
});

async function createSidebarHtmlFixture(options?: { multiVersion?: boolean }) {
  const runtime = createDocumentTestRuntime();
  const v1Html =
    "<!doctype html><html><body><h1>Prototype v1</h1><p>Initial draft</p></body></html>";
  const v1File = new File([v1Html], "prototype.html", {
    type: "text/html",
  });
  const baseDoc = await seedRoomUpload(runtime, "doc-sidebar-html", {
    file: v1File,
    representationFormat: "html",
  });
  const v1Id = baseDoc.current_version!.id;
  const v1 = runtime.seed.documentVersions.get(v1Id)!;

  if (!options?.multiVersion) {
    return { doc: baseDoc, runtime, versionId: v1.id };
  }

  const v2Html =
    "<!doctype html><html><body><h1>Prototype v2</h1><p>Refined layout</p></body></html>";
  const v2Blob = new Blob([v2Html], { type: "text/html" });
  const v2: TeamHubDocumentVersion = {
    created_at: "2026-12-27T12:00:00Z",
    created_by: v1.created_by,
    document_id: baseDoc.id,
    filename: "prototype.html",
    id: "version-doc-sidebar-html-v2",
    media_type: "text/html",
    representation_format: "html",
    sha256: await digestBlobSha256(v2Blob),
    size_bytes: v2Blob.size,
    source: "ordinary_upload",
    version_number: 2,
  };
  runtime.seed.documentVersions.set(v2.id, v2);
  runtime.seed.documentVersionContents.set(v2.id, v2Blob);

  const updatedDoc: TeamHubDocument = {
    ...baseDoc,
    capabilities: { ...baseDoc.capabilities, write: true },
    current_version: {
      id: v2.id,
      sha256: v2.sha256,
      version_number: v2.version_number,
    },
    format: "html",
    status: "active",
  };

  return { doc: updatedDoc, runtime, versionId: v2.id };
}

describe("ArtifactPreviewSurface sidebar HTML workbench docked layout", () => {
  beforeEach(() => {
    clearArtifactLastViewedStorage();
    resetLanguageForTest();
  });

  afterEach(() => {
    clearArtifactLastViewedStorage();
    resetLanguageForTest();
    vi.restoreAllMocks();
  });

  it("docks sidebar artifact actions in-flow above HtmlArtifactWorkbench for single-version HTML previews with zero duplicate controls", async () => {
    const { doc, runtime, versionId } = await createSidebarHtmlFixture();

    render(
      <StrictMode>
        <TeamHubRuntimeProvider runtime={runtime}>
          <ArtifactPreviewSurface
            document={doc}
            node={doc}
            openDocumentHref="/t/ten-1/library/doc-sidebar-html"
            variant="sidebar"
            versionId={versionId}
          />
        </TeamHubRuntimeProvider>
      </StrictMode>,
    );

    const workbench = await screen.findByTestId("html-artifact-workbench");
    const toolbar = screen.getByRole("toolbar");
    const dockedActions = screen.getByTestId("artifact-sidebar-actions");

    expect(dockedActions).toHaveAttribute("data-layout", "docked");
    expect(dockedActions.className).not.toContain("absolute");
    expect(dockedActions.className).not.toContain("right-2");
    expect(dockedActions.className).not.toContain("top-2");

    // Docked utility strip precedes the HTML workbench toolbar in document flow.
    expect(
      dockedActions.compareDocumentPosition(workbench) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      dockedActions.compareDocumentPosition(toolbar) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    // No duplicate top-bar controls across docked actions and WorkbenchToolbar.
    expect(screen.getAllByTestId("artifact-export-trigger")).toHaveLength(1);
    expect(screen.getAllByRole("link", { name: "Open document" })).toHaveLength(
      1,
    );
    expect(
      screen.getAllByRole("button", { name: "Download prototype.html" }),
    ).toHaveLength(1);
    expect(screen.queryByTestId("artifact-mode-diff")).toBeNull();

    // WorkbenchToolbar mode toggle remains directly interactive.
    const annotateButton = screen.getByTestId("html-workbench-mode-annotate");
    fireEvent.click(annotateButton);
    expect(annotateButton).toHaveAttribute("aria-checked", "true");
    expect(workbench).toHaveAttribute("data-html-workbench-mode", "annotate");
  });

  it("keeps sidebar actions docked across HTML preview and Before/After diff transitions", async () => {
    const { doc, runtime, versionId } = await createSidebarHtmlFixture({
      multiVersion: true,
    });

    render(
      <StrictMode>
        <TeamHubRuntimeProvider runtime={runtime}>
          <ArtifactPreviewSurface
            document={doc}
            node={doc}
            openDocumentHref="/t/ten-1/library/doc-sidebar-html"
            variant="sidebar"
            versionId={versionId}
          />
        </TeamHubRuntimeProvider>
      </StrictMode>,
    );

    const workbench = await screen.findByTestId("html-artifact-workbench");
    const dockedActions = screen.getByTestId("artifact-sidebar-actions");
    expect(dockedActions).toHaveAttribute("data-layout", "docked");
    expect(dockedActions.className).not.toContain("absolute");
    expect(
      dockedActions.compareDocumentPosition(workbench) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    const previewTab = screen.getByTestId("artifact-mode-preview");
    const diffTab = screen.getByTestId("artifact-mode-diff");
    expect(previewTab).toHaveAttribute("aria-pressed", "true");
    expect(diffTab).toHaveAttribute("aria-pressed", "false");

    // Switch to diff mode: stays docked in-flow above the diff view.
    fireEvent.click(diffTab);
    const diffView = await screen.findByTestId("artifact-diff-view");
    expect(diffView).toBeVisible();
    expect(screen.getByTestId("artifact-sidebar-actions")).toHaveAttribute(
      "data-layout",
      "docked",
    );

    // Return to HTML preview: stays docked above HtmlArtifactWorkbench (never floating).
    fireEvent.click(screen.getByTestId("artifact-mode-preview"));
    const restoredWorkbench = await screen.findByTestId(
      "html-artifact-workbench",
    );
    const restoredActions = screen.getByTestId("artifact-sidebar-actions");
    expect(restoredActions).toHaveAttribute("data-layout", "docked");
    expect(restoredActions.className).not.toContain("absolute");
    expect(
      restoredActions.compareDocumentPosition(restoredWorkbench) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("renders docked HTML sidebar actions cleanly in zh-CN alongside WorkbenchToolbar", async () => {
    await setLanguage("zh-CN");
    const { doc, runtime, versionId } = await createSidebarHtmlFixture({
      multiVersion: true,
    });

    render(
      <StrictMode>
        <TeamHubRuntimeProvider runtime={runtime}>
          <ArtifactPreviewSurface
            document={doc}
            node={doc}
            variant="sidebar"
            versionId={versionId}
          />
        </TeamHubRuntimeProvider>
      </StrictMode>,
    );

    const workbench = await screen.findByTestId("html-artifact-workbench");
    const dockedActions = screen.getByTestId("artifact-sidebar-actions");
    expect(dockedActions).toHaveAttribute("data-layout", "docked");
    expect(dockedActions.className).not.toContain("absolute");
    expect(
      dockedActions.compareDocumentPosition(workbench) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(screen.getByTestId("html-workbench-mode-annotate")).toBeVisible();
  });
});
