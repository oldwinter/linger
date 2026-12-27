import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ToastViewport, clearToasts } from "@/components/ui/toast";
import { ArtifactPreviewSurface } from "@/features/rooms/files/artifact-preview-surface";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubDocument,
  TeamHubDocumentVersion,
} from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import { digestBlobSha256 } from "@/features/teamhub/sha256-digest";
import {
  createDocumentTestRuntime,
  seedRoomUpload,
} from "@/test/document-scenarios";

import {
  clearArtifactLastViewedStorage,
  getArtifactLastViewed,
  setArtifactLastViewed,
} from "./artifact-last-viewed";
import { ArtifactDiffView } from "./artifact-diff-view";
import { ArtifactExportMenu } from "./artifact-export-menu";
import { ArtifactChangeBanner } from "./artifact-version-controls";

function installWorkingLocalStorage(): () => void {
  try {
    const existing = window.localStorage;
    if (
      existing &&
      typeof existing.getItem === "function" &&
      typeof existing.setItem === "function" &&
      typeof existing.removeItem === "function"
    ) {
      existing.setItem("__probe__", "1");
      existing.removeItem("__probe__");
      return () => undefined;
    }
  } catch {
    // Fall through to in-memory Storage shim under plain `vitest run`.
  }
  const store = new Map<string, string>();
  const original = Object.getOwnPropertyDescriptor(window, "localStorage");
  Object.defineProperty(window, "localStorage", {
    configurable: true,
    value: {
      clear: () => store.clear(),
      getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
      key: (i: number) => [...store.keys()][i] ?? null,
      get length() {
        return store.size;
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
      setItem: (k: string, v: string) => {
        store.set(k, String(v));
      },
    } satisfies Storage,
  });
  return () => {
    if (original) Object.defineProperty(window, "localStorage", original);
  };
}

let restoreStorage: (() => void) | null = null;

async function createMultiVersionMarkdownFixture() {
  const runtime = createDocumentTestRuntime();
  const v1File = new File(
    ["# Release Plan\n\nStatus: Draft\nOwner: Alice\n"],
    "release-plan.md",
    { type: "text/markdown" },
  );
  const baseDoc = await seedRoomUpload(runtime, "doc-release-plan", {
    file: v1File,
    representationFormat: "markdown",
  });

  const v1Id = baseDoc.current_version!.id;
  const v1 = runtime.seed.documentVersions.get(v1Id)!;

  // Seed v2 as a second immutable version alongside v1.
  const v2Content =
    "# Release Plan v2\n\nStatus: Approved\nOwner: Alice\n<img src=x onerror=alert(1)>\n";
  const v2Blob = new Blob([v2Content], { type: "text/markdown" });
  const v2: TeamHubDocumentVersion = {
    created_at: "2026-12-26T12:00:00Z",
    created_by: v1.created_by,
    document_id: baseDoc.id,
    filename: "release-plan.md",
    id: "version-doc-release-plan-v2",
    media_type: "text/markdown",
    representation_format: "markdown",
    sha256: await digestBlobSha256(v2Blob),
    size_bytes: v2Blob.size,
    source: "ordinary_upload",
    version_number: 2,
  };
  runtime.seed.documentVersions.set(v2.id, v2);
  runtime.seed.documentVersionContents.set(v2.id, v2Blob);

  // Stub uploadDocumentVersion to append a new lossless immutable version.
  vi.spyOn(runtime.client, "uploadDocumentVersion").mockImplementation(
    async (docId, input) => {
      const existing = [...runtime.seed.documentVersions.values()].filter(
        (entry) => entry.document_id === docId,
      );
      const nextNum =
        existing.reduce(
          (max, entry) => Math.max(max, entry.version_number),
          0,
        ) + 1;
      const blob = new Blob([await input.file.arrayBuffer()], {
        type: input.file.type || "text/markdown",
      });
      const created: TeamHubDocumentVersion = {
        created_at: "2026-12-26T13:00:00Z",
        created_by: v1.created_by,
        document_id: docId,
        filename: input.file.name,
        id: `version-${docId}-v${nextNum}`,
        media_type: input.file.type || "text/markdown",
        representation_format: input.representationFormat,
        sha256: await digestBlobSha256(blob),
        size_bytes: blob.size,
        source: "ordinary_upload",
        version_number: nextNum,
      };
      runtime.seed.documentVersions.set(created.id, created);
      runtime.seed.documentVersionContents.set(created.id, blob);
      return created;
    },
  );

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

  return { runtime, updatedDoc, v1, v2 };
}

describe("ArtifactPreviewSurface version diff, lossless restore, and offline export", () => {
  beforeEach(() => {
    restoreStorage = installWorkingLocalStorage();
    clearArtifactLastViewedStorage();
    clearToasts();
    resetLanguageForTest();
  });

  afterEach(() => {
    clearArtifactLastViewedStorage();
    clearToasts();
    resetLanguageForTest();
    restoreStorage?.();
    restoreStorage = null;
    delete (window as { lingerDesktop?: unknown }).lingerDesktop;
    vi.restoreAllMocks();
  });

  it("shows restrained change banner since last viewed, toggles XSS-safe Before/After diff, restores losslessly, and exports via Desktop toast", async () => {
    const { runtime, updatedDoc, v1, v2 } =
      await createMultiVersionMarkdownFixture();
    const docRoomId = updatedDoc.from?.find(
      (source) => source?.binding_kind === "room",
    )?.context_id;
    const scope = { roomId: docRoomId, tenantId: updatedDoc.tenant_id };

    // Simulate user previously viewed v1 in this tenant/room scope.
    setArtifactLastViewed(updatedDoc.id, 1, { ...scope, now: 1_000 });

    const saveExportedFile = vi.fn().mockResolvedValue({
      ok: true,
      path: "/Users/tester/Downloads/release-plan.docx",
      sizeBytes: 4096,
    });
    const revealExportedFile = vi.fn().mockResolvedValue({
      ok: true,
      path: "/Users/tester/Downloads/release-plan.docx",
    });
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      artifactFiles: {
        downloadFile: vi.fn(),
        openWithDefaultApp: vi.fn(),
        revealExportedFile,
        revealInFolder: vi.fn(),
        saveExportedFile,
      },
      platform: "darwin",
    };

    const savedVersions: TeamHubDocumentVersion[] = [];

    render(
      <TeamHubRuntimeProvider runtime={runtime}>
        <ArtifactPreviewSurface
          document={updatedDoc}
          node={updatedDoc}
          onVersionSaved={(saved) => savedVersions.push(saved)}
        />
        <ToastViewport />
      </TeamHubRuntimeProvider>,
    );

    // 1. Banner appears showing exact changed places since v1 without overwriting lastViewedVersion yet.
    const banner = await screen.findByTestId("artifact-change-banner");
    expect(banner).toBeVisible();
    await waitFor(() => {
      expect(banner.textContent).toContain("Changed in 3 places since v1");
    });
    expect(getArtifactLastViewed(updatedDoc.id, scope)?.versionNumber).toBe(1);

    // 2. Toggle Before / After comparison in-place.
    fireEvent.click(screen.getByTestId("artifact-banner-compare-btn"));
    const diffView = await screen.findByTestId("artifact-diff-view");
    expect(diffView).toBeVisible();
    await screen.findByTestId("artifact-diff-unified");

    // Verify red deletions and green insertions + strict XSS safety (no <img> injected).
    expect(diffView.querySelector("img")).toBeNull();
    expect(diffView.textContent).toContain("# Release Plan");
    expect(diffView.textContent).toContain("# Release Plan v2");
    expect(diffView.textContent).toContain("<img src=x onerror=alert(1)>");

    // 3. Switch to side-by-side split layout.
    fireEvent.click(screen.getByTestId("artifact-diff-layout-split"));
    expect(await screen.findByTestId("artifact-diff-split")).toBeVisible();

    // 4. Lossless version restore of v1 creates v3 while preserving v1 and v2 intact.
    fireEvent.click(screen.getByTestId("artifact-restore-version-btn"));
    await waitFor(() => {
      expect(savedVersions).toHaveLength(1);
    });
    expect(savedVersions[0]?.version_number).toBe(3);
    // Verify v1 and v2 remain intact in server history (lossless!).
    expect(runtime.seed.documentVersions.has(v1.id)).toBe(true);
    expect(runtime.seed.documentVersions.has(v2.id)).toBe(true);
    expect(runtime.seed.documentVersions.has(savedVersions[0]!.id)).toBe(true);
    expect(await screen.findByText(/Restored v1 as v3/)).toBeVisible();
    // Banner automatically cleared because restore marked latest viewed.
    expect(screen.queryByTestId("artifact-change-banner")).toBeNull();

    // 5. Open top Export menu and export .docx offline via Desktop IPC + Show in Finder toast.
    fireEvent.click(screen.getByTestId("artifact-export-trigger"));
    const docxOption = await screen.findByTestId("artifact-export-option-docx");
    expect(screen.getByTestId("artifact-export-option-md")).toBeVisible();
    expect(screen.getByTestId("artifact-export-option-pptx")).toBeVisible();
    expect(screen.getByTestId("artifact-export-option-pdf")).toBeVisible();
    expect(screen.getByTestId("artifact-export-option-png")).toBeVisible();

    fireEvent.click(docxOption);
    await waitFor(() => {
      expect(saveExportedFile).toHaveBeenCalledOnce();
    });

    const showInFinderBtn = await screen.findByRole("button", {
      name: "Show in Finder",
    });
    fireEvent.click(showInFinderBtn);
    await waitFor(() => {
      expect(revealExportedFile).toHaveBeenCalledWith(
        "/Users/tester/Downloads/release-plan.docx",
      );
    });
  });

  it("localizes change banner and diff controls cleanly in zh-CN", async () => {
    await setLanguage("zh-CN");
    const { runtime, updatedDoc } = await createMultiVersionMarkdownFixture();
    const docRoomId = updatedDoc.from?.find(
      (source) => source?.binding_kind === "room",
    )?.context_id;
    const scope = { roomId: docRoomId, tenantId: updatedDoc.tenant_id };
    setArtifactLastViewed(updatedDoc.id, 1, { ...scope, now: 1_000 });

    render(
      <TeamHubRuntimeProvider runtime={runtime}>
        <ArtifactPreviewSurface document={updatedDoc} node={updatedDoc} />
      </TeamHubRuntimeProvider>,
    );

    const banner = await screen.findByTestId("artifact-change-banner");
    await waitFor(() => {
      expect(banner.textContent).toContain(
        "\u81ea v1 \u4ee5\u6765\u6539\u4e86 3 \u5904",
      );
    });

    fireEvent.click(screen.getByTestId("artifact-banner-mark-read-btn"));
    expect(screen.queryByTestId("artifact-change-banner")).toBeNull();
    expect(getArtifactLastViewed(updatedDoc.id, scope)?.versionNumber).toBe(2);
  });

  it("prevents duplicate restore mutations when Restore is clicked twice synchronously", async () => {
    const { runtime, updatedDoc, v1 } =
      await createMultiVersionMarkdownFixture();
    const docRoomId = updatedDoc.from?.find(
      (source) => source?.binding_kind === "room",
    )?.context_id;
    setArtifactLastViewed(updatedDoc.id, 1, {
      now: 1_000,
      roomId: docRoomId,
      tenantId: updatedDoc.tenant_id,
    });

    let resolveUpload!: (version: TeamHubDocumentVersion) => void;
    const uploadSpy = vi
      .spyOn(runtime.client, "uploadDocumentVersion")
      .mockImplementation(
        () =>
          new Promise<TeamHubDocumentVersion>((resolve) => {
            resolveUpload = resolve;
          }),
      );

    render(
      <TeamHubRuntimeProvider runtime={runtime}>
        <ArtifactPreviewSurface document={updatedDoc} node={updatedDoc} />
      </TeamHubRuntimeProvider>,
    );

    fireEvent.click(await screen.findByTestId("artifact-banner-compare-btn"));
    await screen.findByTestId("artifact-diff-unified");

    const restoreBtn = screen.getByTestId("artifact-restore-version-btn");
    // Fire two synchronous back-to-back clicks before React re-renders.
    fireEvent.click(restoreBtn);
    fireEvent.click(restoreBtn);

    await waitFor(() => {
      expect(uploadSpy).toHaveBeenCalledTimes(1);
    });

    resolveUpload({
      ...v1,
      id: "version-restored-v3",
      version_number: 3,
    });

    await waitFor(() => {
      expect(screen.queryByTestId("artifact-diff-view")).toBeNull();
    });
    expect(uploadSpy).toHaveBeenCalledTimes(1);
  });

  it("renders calm fallback on versions [null] and diffs cleanly on [v2, null, v1] under StrictMode", async () => {
    const { runtime, updatedDoc, v1, v2 } =
      await createMultiVersionMarkdownFixture();
    const originalGet = runtime.client.api.GET.bind(runtime.client.api);

    // Case A: versions.items = [null] must not throw and renders calm empty fallback.
    runtime.client.api.GET = vi.fn(async (path: unknown, init: unknown) => {
      if (path === "/v0/documents/{documentId}/versions") {
        return {
          data: { items: [null] },
          response: new Response(null, { status: 200 }),
        };
      }
      return originalGet(path as never, init as never);
    }) as typeof originalGet;

    const { unmount } = render(
      <StrictMode>
        <ArtifactDiffView
          canRestore={false}
          client={runtime.client}
          currentVersion={v2}
          documentId={updatedDoc.id}
          fullDocument={updatedDoc}
        />
      </StrictMode>,
    );

    expect(await screen.findByTestId("artifact-diff-empty")).toBeVisible();
    expect(screen.queryByRole("alert")).toBeNull();
    unmount();

    // Case B: versions.items = [v2, null, v1] cleanly diffs v1 vs v2 and computes banner hunk count.
    runtime.client.api.GET = vi.fn(async (path: unknown, init: unknown) => {
      if (path === "/v0/documents/{documentId}/versions") {
        return {
          data: { items: [v2, null, v1] },
          response: new Response(null, { status: 200 }),
        };
      }
      return originalGet(path as never, init as never);
    }) as typeof originalGet;

    render(
      <StrictMode>
        <ArtifactChangeBanner
          baselineVersionNumber={1}
          client={runtime.client}
          currentVersion={v2}
          diffActive={false}
          diffable
          documentId={updatedDoc.id}
          onMarkAsRead={vi.fn()}
          onOpenDiff={vi.fn()}
        />
        <ArtifactDiffView
          canRestore={false}
          client={runtime.client}
          currentVersion={v2}
          documentId={updatedDoc.id}
          fullDocument={updatedDoc}
        />
      </StrictMode>,
    );

    const banner = await screen.findByTestId("artifact-change-banner");
    await waitFor(() => {
      expect(banner.textContent).toContain("Changed in 3 places since v1");
    });
    const diffView = await screen.findByTestId("artifact-diff-view");
    expect(await screen.findByTestId("artifact-diff-unified")).toBeVisible();
    expect(diffView.textContent).toContain("# Release Plan v2");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("blocks same-tick double-click on offline export and releases the lock after rejection under StrictMode", async () => {
    const { runtime, v2 } = await createMultiVersionMarkdownFixture();
    let resolveFirstExport!: (value: {
      ok: boolean;
      path: string;
      sizeBytes: number;
    }) => void;
    let rejectSecondExport!: (error: Error) => void;
    let exportCalls = 0;

    const saveExportedFile = vi.fn(() => {
      exportCalls += 1;
      if (exportCalls === 1) {
        return new Promise<{ ok: boolean; path: string; sizeBytes: number }>(
          (resolve) => {
            resolveFirstExport = resolve;
          },
        );
      }
      if (exportCalls === 2) {
        return new Promise<{ ok: boolean; path: string; sizeBytes: number }>(
          (_resolve, reject) => {
            rejectSecondExport = reject;
          },
        );
      }
      return Promise.resolve({
        ok: true,
        path: "/Users/tester/Downloads/release-plan.md",
        sizeBytes: 64,
      });
    });

    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      artifactFiles: {
        downloadFile: vi.fn(),
        openWithDefaultApp: vi.fn(),
        revealExportedFile: vi.fn(),
        revealInFolder: vi.fn(),
        saveExportedFile,
      },
      platform: "darwin",
    };

    const preview = {
      blob: new Blob(["# Release Plan v2\n"], { type: "text/markdown" }),
      decision: {
        kind: "markdown" as const,
        reason: "markdown",
      },
      textContent: "# Release Plan v2\n",
      version: v2,
    };

    render(
      <StrictMode>
        <ArtifactExportMenu
          client={runtime.client}
          displayName="release-plan.md"
          preview={preview as never}
        />
        <ToastViewport />
      </StrictMode>,
    );

    // 1. Same-tick double-click fires strictly 1 saveExportedFile IPC call and 1 Toast.
    fireEvent.click(screen.getByTestId("artifact-export-trigger"));
    const mdOption = await screen.findByTestId("artifact-export-option-md");
    await act(async () => {
      mdOption.click();
      mdOption.click();
    });
    await waitFor(() => {
      expect(saveExportedFile).toHaveBeenCalledTimes(1);
    });
    resolveFirstExport({
      ok: true,
      path: "/Users/tester/Downloads/release-plan.md",
      sizeBytes: 64,
    });
    await waitFor(() => {
      expect(screen.getAllByText(/Exported release-plan\.md/)).toHaveLength(1);
    });

    // 2. Rejected export releases exportInFlightRef cleanly so subsequent export works.
    clearToasts();
    fireEvent.click(screen.getByTestId("artifact-export-trigger"));
    const mdOption2 = await screen.findByTestId("artifact-export-option-md");
    fireEvent.click(mdOption2);
    await waitFor(() => {
      expect(saveExportedFile).toHaveBeenCalledTimes(2);
    });
    rejectSecondExport(new Error("disk full"));
    expect(await screen.findByText(/Export failed/)).toBeVisible();

    clearToasts();
    fireEvent.click(screen.getByTestId("artifact-export-trigger"));
    const mdOption3 = await screen.findByTestId("artifact-export-option-md");
    fireEvent.click(mdOption3);
    await waitFor(() => {
      expect(saveExportedFile).toHaveBeenCalledTimes(3);
    });
    expect(await screen.findByText(/Exported release-plan\.md/)).toBeVisible();
  });
});
