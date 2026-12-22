/* oxlint-disable react-doctor/no-create-object-url-without-revoke -- Preview URLs are revoked on effect cleanup and late-response races. */
import {
  Alert02Icon,
  Download04Icon,
  FileNotFoundIcon,
  InformationCircleIcon,
  RefreshIcon,
} from "@hugeicons/core-free-icons";
import { Spinner } from "@/components/ui/spinner";
import { Icon } from "@/components/ui/icon";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { Button } from "@/components/ui/button";
import { documentFileName } from "@/features/library/document-display-name";
import {
  MarkdownPreviewEditorLoader,
  type MarkdownEditorLeaveGuard,
  type MarkdownRemoteConflict,
} from "@/features/library/markdown-preview-editor-lingerx/markdown-preview-editor-loader";
import { markdownPreviewGuardMessages } from "@/features/library/markdown-preview-editor-lingerx/markdown-preview-guard.messages";
import {
  resolveMarkdownSaveFilename,
  saveMarkdownDocumentVersion,
} from "@/features/library/markdown-preview-editor-lingerx/markdown-version-save";
import { resolveWikiPageReference } from "@/features/wiki/wiki-document-links";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import type {
  TeamHubDocument,
  TeamHubDocumentVersion,
} from "@/features/teamhub/teamhub-types";
import {
  ArtifactContentRendererLoader,
  type ArtifactContentRendererLoaderProps,
} from "@/features/rooms/files/artifact-content-renderer-loader";
import {
  type ArtifactRendererDecision,
  resolveArtifactPreviewMediaType,
} from "@/features/rooms/files/artifact-renderer-policy";
import {
  loadArtifactPreview,
  refreshArtifactPreviewSession,
  triggerArtifactDownload,
} from "@/features/rooms/files/artifact-preview-loader";
import { ArtifactReadingViewport } from "../files/artifact-reading-viewport";
import type { ArtifactReadingPosition } from "../files/artifact-preview-cache";
import { PreviewSessionExpiryNotice } from "../files/preview-session-expiry-notice";
import { libraryMessages } from "@/features/library/library.messages";
import { translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";

import { documentPageMessages as m } from "./document-page.messages";

interface LoadedDocumentPreview {
  blob?: Blob;
  readingPosition?: ArtifactReadingPosition;
  sourceSizeBytes?: number;
  dispose?: () => void;
  decision: ArtifactRendererDecision;
  objectUrl?: string;
  previewUrl?: string;
  expiresAt?: string;
  textContent?: string;
  utf8Valid?: boolean;
  version: Pick<TeamHubDocumentVersion, "media_type"> & {
    id?: string;
    filename?: string;
    version_number?: number;
  };
}

interface PendingRemoteDocumentPreview {
  readonly documentId: string;
  readonly preview: LoadedDocumentPreview;
  readonly versionId: string;
  readonly versionNumber?: number;
}

function disposeLoadedPreview(loaded: LoadedDocumentPreview | null) {
  if (!loaded) return;
  loaded.dispose?.();
  if (!loaded.dispose && loaded.objectUrl) {
    URL.revokeObjectURL(loaded.objectUrl);
  }
}

export function DocumentVersionPreview({
  client,
  document,
  documentTitle,
  knownVersion,
  onRequestLintFix,
  onVersionSaved,
  pageResource,
}: {
  client: TeamHubClient;
  document: TeamHubDocument;
  documentTitle?: string;
  knownVersion?: TeamHubDocumentVersion;
  onRequestLintFix?: ArtifactContentRendererLoaderProps["onRequestLintFix"];
  onVersionSaved?: (version: TeamHubDocumentVersion) => void;
  pageResource?: string;
}) {
  const t = useT();
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<LoadedDocumentPreview | null>(null);
  const [remoteUpdate, setRemoteUpdate] =
    useState<PendingRemoteDocumentPreview | null>(null);
  const [downloading, setDownloading] = useState(false);

  const mountedRef = useRef(true);
  const transferRef = useRef<AbortController | null>(null);
  const leaveGuardRef = useRef<MarkdownEditorLeaveGuard | null>(null);
  const isDirtyRef = useRef(false);
  const currentDocIdRef = useRef(document.id);
  const previewRef = useRef<LoadedDocumentPreview | null>(null);
  const remoteUpdateRef = useRef<PendingRemoteDocumentPreview | null>(null);

  useLayoutEffect(() => {
    currentDocIdRef.current = document.id;
  }, [document.id]);

  useLayoutEffect(() => {
    previewRef.current = preview;
  }, [preview]);
  const loadedScopeRef = useRef<{
    readonly documentId: string;
    readonly versionId?: string;
  } | null>(null);
  const scopeGenRef = useRef(0);
  const loadGenRef = useRef(0);
  const sessionRefreshGenRef = useRef(0);
  const lastSavedRef = useRef<{
    readonly documentId: string;
    readonly markdown: string;
    readonly version: TeamHubDocumentVersion;
  } | null>(null);

  const versionId = document.current_version?.id;
  const previewFilename =
    preview?.version.filename ?? documentFileName(document);
  const wikiPage = Array.isArray(document.from)
    ? document.from.find((source) => source?.binding_kind === "wiki_page")
    : undefined;
  const pageKey = wikiPage?.page_key;
  // Keep page references intact for useWikiDocumentLinks before the file
  // preview can rewrite them as assets or drop links to sibling directories.
  const resolveLink = useCallback(
    (reference: string) =>
      pageKey && resolveWikiPageReference(reference, pageKey)
        ? reference
        : undefined,
    [pageKey],
  );

  const replaceActivePreview = useCallback(
    (next: LoadedDocumentPreview | null) => {
      const previous = previewRef.current;
      if (previous && previous !== next) {
        disposeLoadedPreview(previous);
      }
      previewRef.current = next;
      setPreview(next);
    },
    [],
  );

  const replaceRemoteUpdate = useCallback(
    (next: PendingRemoteDocumentPreview | null, adoptExisting = false) => {
      const previous = remoteUpdateRef.current;
      if (previous && previous !== next && !adoptExisting) {
        disposeLoadedPreview(previous.preview);
      }
      remoteUpdateRef.current = next;
      setRemoteUpdate(next);
    },
    [],
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      disposeLoadedPreview(previewRef.current);
      previewRef.current = null;
      if (remoteUpdateRef.current) {
        disposeLoadedPreview(remoteUpdateRef.current.preview);
        remoteUpdateRef.current = null;
      }
    };
  }, []);

  const hasUnsavedDraft = useCallback(
    () =>
      Boolean(isDirtyRef.current || leaveGuardRef.current?.hasUnsavedChanges()),
    [],
  );

  useEffect(() => {
    const saved = lastSavedRef.current;
    if (
      saved &&
      saved.documentId === document.id &&
      saved.version.id === versionId &&
      previewRef.current &&
      loadedScopeRef.current?.documentId === document.id
    ) {
      loadedScopeRef.current = { documentId: document.id, versionId };
      replaceRemoteUpdate(null);
      setPreview((current) =>
        current
          ? {
              ...current,
              textContent: saved.markdown,
              version: saved.version,
            }
          : current,
      );
      return;
    }

    const sameLoadedDocument =
      loadedScopeRef.current?.documentId === document.id &&
      previewRef.current !== null;
    const isExternalVersionUpdate =
      sameLoadedDocument &&
      Boolean(versionId) &&
      loadedScopeRef.current?.versionId !== versionId;
    const preserveDirtyEditor =
      isExternalVersionUpdate &&
      previewRef.current?.decision.kind === "markdown" &&
      hasUnsavedDraft();

    const controller = new AbortController();
    let active = true;
    const loadGen = ++loadGenRef.current;
    transferRef.current = controller;

    if (!preserveDirtyEditor) {
      lastSavedRef.current = null;
      replaceRemoteUpdate(null);
      setError(null);
      if (!sameLoadedDocument) {
        isDirtyRef.current = false;
        scopeGenRef.current += 1;
        loadedScopeRef.current = null;
        replaceActivePreview(null);
      }
    }

    if (!versionId && document.representation_format !== "html") {
      if (!preserveDirtyEditor) {
        scopeGenRef.current += 1;
        loadedScopeRef.current = null;
        replaceActivePreview(null);
        setError(translate(m.noPublishedVersion));
      }
      transferRef.current = null;
      return () => controller.abort();
    }

    void (async () => {
      try {
        const loaded = await loadDocumentPreview(
          client,
          document.id,
          versionId,
          knownVersion,
          controller.signal,
        );
        if (!active || !mountedRef.current || loadGen !== loadGenRef.current) {
          disposeLoadedPreview(loaded);
          return;
        }
        if (transferRef.current === controller) transferRef.current = null;

        // Re-check dirty state right before applying: user may have started
        // typing while the background fetch was in flight.
        const stillDirtySameDoc =
          loadedScopeRef.current?.documentId === document.id &&
          previewRef.current?.decision.kind === "markdown" &&
          Boolean(versionId) &&
          loadedScopeRef.current?.versionId !== versionId &&
          hasUnsavedDraft();

        if (stillDirtySameDoc && versionId) {
          replaceRemoteUpdate({
            documentId: document.id,
            preview: loaded,
            versionId,
            versionNumber: loaded.version.version_number,
          });
          return;
        }

        lastSavedRef.current = null;
        replaceRemoteUpdate(null);
        scopeGenRef.current += 1;
        loadedScopeRef.current = {
          documentId: document.id,
          versionId: loaded.version.id ?? versionId,
        };
        replaceActivePreview(loaded);
      } catch (loadError) {
        if (active && !controller.signal.aborted && !preserveDirtyEditor) {
          setError(
            loadError instanceof Error
              ? loadError.message
              : translate(m.previewLoadFailed),
          );
        }
        if (transferRef.current === controller) transferRef.current = null;
      }
    })();

    return () => {
      active = false;
      controller.abort();
      if (transferRef.current === controller) transferRef.current = null;
    };
  }, [
    attempt,
    client,
    document.id,
    document.representation_format,
    hasUnsavedDraft,
    knownVersion,
    replaceActivePreview,
    replaceRemoteUpdate,
    versionId,
  ]);

  const probeRemoteConflictVersion = useCallback(
    async (targetDocId: string) => {
      try {
        const latestDoc = await teamHubData(
          client.api.GET("/v0/documents/{documentId}", {
            params: { path: { documentId: targetDocId } },
          }),
        );
        const latestVersionId = latestDoc.current_version?.id;
        if (
          !mountedRef.current ||
          currentDocIdRef.current !== targetDocId ||
          !latestVersionId ||
          latestVersionId === loadedScopeRef.current?.versionId
        ) {
          return;
        }
        const controller = new AbortController();
        const loaded = await loadArtifactPreview({
          client,
          documentId: targetDocId,
          signal: controller.signal,
          versionId: latestVersionId,
        });
        if (
          !mountedRef.current ||
          currentDocIdRef.current !== targetDocId ||
          !hasUnsavedDraft()
        ) {
          disposeLoadedPreview(loaded);
          return;
        }
        replaceRemoteUpdate({
          documentId: targetDocId,
          preview: loaded,
          versionId: latestVersionId,
          versionNumber: loaded.version.version_number,
        });
      } catch {
        // Best-effort background refresh; editor keeps showing the 409 error and draft.
      }
    },
    [client, hasUnsavedDraft, replaceRemoteUpdate],
  );

  async function download() {
    const downloadVersionId = preview?.version.id ?? versionId;
    if ((!downloadVersionId && !preview?.blob) || downloading) return;
    const controller = new AbortController();
    transferRef.current = controller;
    setDownloading(true);
    setError(null);
    try {
      const content = await client.downloadLatestDocument(document.id, {
        signal: controller.signal,
      });
      triggerArtifactDownload(content.blob, previewFilename);
    } catch (downloadError) {
      if (!controller.signal.aborted) {
        setError(
          downloadError instanceof Error
            ? downloadError.message
            : translate(m.downloadFailed),
        );
      }
    } finally {
      if (transferRef.current === controller) transferRef.current = null;
      setDownloading(false);
    }
  }

  if (error) {
    return (
      <div
        className="flex min-h-full items-center justify-center p-6 text-center"
        role="alert"
      >
        <div className="max-w-md">
          <Icon
            icon={Alert02Icon}
            size={20}
            className="mx-auto text-app-danger"
          />
          <p className="mt-3 text-sm text-app-danger">{error}</p>
          <div className="mt-4 flex justify-center gap-2">
            {versionId ? (
              <Button
                onClick={() => setAttempt((value) => value + 1)}
                tone="secondary"
              >
                <Icon icon={RefreshIcon} size={14} /> {t(m.retryPreview)}
              </Button>
            ) : null}
          </div>
        </div>
      </div>
    );
  }
  if (!preview) {
    return (
      <div
        className="flex min-h-full items-center justify-center gap-2 text-sm text-app-muted"
        role="status"
      >
        <Spinner size={16} /> {t(m.loadingPreview)}
      </div>
    );
  }
  if (preview.decision.kind === "download") {
    return (
      <div className="flex min-h-full items-center justify-center p-6 text-center">
        <div className="max-w-sm">
          <Icon
            icon={FileNotFoundIcon}
            size={24}
            className="mx-auto text-app-muted"
          />
          <p className="mt-3 text-sm text-app-muted">
            {preview.decision.reason ?? t(m.previewUnavailable)}
          </p>
          <Button
            className="mt-4"
            disabled={downloading}
            onClick={() => void download()}
            tone="secondary"
          >
            {downloading ? (
              <Spinner size={14} />
            ) : (
              <Icon icon={Download04Icon} size={14} />
            )}
            {t(libraryMessages.download)}
          </Button>
        </div>
      </div>
    );
  }
  const activeVersionId = preview.version.id ?? versionId;
  const isInvalidUtf8 = preview.utf8Valid === false;
  const canEditMarkdownPreview =
    preview.decision.kind === "markdown" &&
    !isInvalidUtf8 &&
    !wikiPage &&
    document.status === "active" &&
    Boolean(document.capabilities?.write) &&
    document.format === "markdown" &&
    Boolean(activeVersionId);

  const handleRefreshPreviewSession = () => {
    if (preview.decision.kind === "markdown" && activeVersionId) {
      const targetDocId = document.id;
      const targetVerId = activeVersionId;
      const refreshGen = ++sessionRefreshGenRef.current;
      void refreshArtifactPreviewSession(client, targetVerId)
        .then((session) => {
          if (
            !mountedRef.current ||
            refreshGen !== sessionRefreshGenRef.current ||
            loadedScopeRef.current?.documentId !== targetDocId ||
            loadedScopeRef.current?.versionId !== targetVerId
          ) {
            return;
          }
          setPreview((current) => {
            if (!current || current.version.id !== targetVerId) return current;
            return {
              ...current,
              expiresAt: session.expires_at,
              previewUrl: session.preview_url,
            };
          });
        })
        .catch(() => {
          if (!hasUnsavedDraft()) {
            lastSavedRef.current = null;
            setAttempt((value) => value + 1);
          }
        });
      return;
    }
    lastSavedRef.current = null;
    setAttempt((value) => value + 1);
  };

  const performSaveMarkdown = async (
    nextMarkdown: string,
    overrideExpectedVersionId?: string,
  ) => {
    const targetDocId = document.id;
    const startScopeGen = scopeGenRef.current;
    const expectedCurrentVersionId =
      overrideExpectedVersionId ??
      (loadedScopeRef.current?.documentId === targetDocId
        ? loadedScopeRef.current.versionId
        : undefined) ??
      activeVersionId;
    if (!expectedCurrentVersionId) {
      throw new Error(translate(m.noPublishedVersion));
    }
    const saveFilename = resolveMarkdownSaveFilename(
      document,
      preview.version.filename,
    );
    let savedVersion: TeamHubDocumentVersion;
    try {
      savedVersion = await saveMarkdownDocumentVersion({
        client,
        documentId: targetDocId,
        expectedCurrentVersionId,
        filename: saveFilename,
        markdown: nextMarkdown,
        representationFormat: document.format,
      });
    } catch (saveError) {
      if (
        saveError instanceof TeamHubError &&
        (saveError.status === 409 || saveError.code === "VERSION_CONFLICT")
      ) {
        void probeRemoteConflictVersion(targetDocId);
      }
      throw saveError;
    }

    // Discard stale/late callbacks if document switched, unmounted, or another
    // version was explicitly adopted while this save was in flight.
    if (
      !mountedRef.current ||
      currentDocIdRef.current !== targetDocId ||
      scopeGenRef.current !== startScopeGen
    ) {
      return;
    }

    loadedScopeRef.current = {
      documentId: targetDocId,
      versionId: savedVersion.id,
    };
    lastSavedRef.current = {
      documentId: targetDocId,
      markdown: nextMarkdown,
      version: savedVersion,
    };
    replaceRemoteUpdate(null);
    setPreview((current) =>
      current
        ? {
            ...current,
            textContent: nextMarkdown,
            version: savedVersion,
          }
        : current,
    );
    onVersionSaved?.(savedVersion);
  };

  const remoteConflict: MarkdownRemoteConflict | undefined =
    remoteUpdate && remoteUpdate.documentId === document.id
      ? {
          latestMarkdown: remoteUpdate.preview.textContent ?? "",
          latestVersionId: remoteUpdate.versionId,
          latestVersionNumber: remoteUpdate.versionNumber,
          onAdoptLatest: () => {
            const adopted = remoteUpdateRef.current;
            if (!adopted || adopted.documentId !== document.id) return;
            replaceRemoteUpdate(null, true);
            lastSavedRef.current = null;
            isDirtyRef.current = false;
            scopeGenRef.current += 1;
            loadedScopeRef.current = {
              documentId: document.id,
              versionId: adopted.versionId,
            };
            replaceActivePreview(adopted.preview);
          },
          onOverwriteSave: (nextMarkdown: string) =>
            performSaveMarkdown(nextMarkdown, remoteUpdate.versionId),
        }
      : undefined;

  return (
    <div className="flex h-full min-h-0 flex-col" data-document-version-preview>
      <PreviewSessionExpiryNotice
        expiresAt={preview.expiresAt}
        onRefresh={handleRefreshPreviewSession}
      />
      {preview.decision.kind === "markdown" && isInvalidUtf8 ? (
        <div
          className="flex shrink-0 items-center gap-2 border-b border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] px-4 py-2 text-xs text-app-warning"
          data-testid="md-invalid-utf8-notice"
          role="status"
        >
          <Icon className="shrink-0" icon={InformationCircleIcon} size={14} />
          <span>{t(markdownPreviewGuardMessages.invalidEncodingReadOnly)}</span>
        </div>
      ) : null}
      <ArtifactReadingViewport
        position={
          ["text", "markdown"].includes(preview.decision.kind)
            ? preview.readingPosition
            : undefined
        }
      >
        {canEditMarkdownPreview ? (
          <MarkdownPreviewEditorLoader
            ariaLabel={previewFilename}
            assetBaseUrl={preview.previewUrl}
            initialMarkdown={preview.textContent ?? ""}
            leaveGuardRef={leaveGuardRef}
            onDirtyChange={(dirty) => {
              isDirtyRef.current = dirty;
            }}
            onSave={(nextMarkdown) => performSaveMarkdown(nextMarkdown)}
            remoteConflict={remoteConflict}
            resetKey={document.id}
          />
        ) : (
          <ArtifactContentRendererLoader
            blob={preview.blob}
            documentTitle={documentTitle}
            filename={previewFilename}
            kind={preview.decision.kind}
            mediaType={resolveArtifactPreviewMediaType(
              previewFilename,
              preview.version.media_type,
            )}
            objectUrl={preview.objectUrl}
            onError={setError}
            onRequestLintFix={onRequestLintFix}
            pageResource={
              pageResource ??
              (wikiPage ? (pageKey ?? document.title) : undefined)
            }
            previewUrl={preview.previewUrl}
            presentation={wikiPage ? "knowledge" : "default"}
            resolveLink={wikiPage ? resolveLink : undefined}
            sourceSizeBytes={preview.sourceSizeBytes ?? preview.blob?.size}
            readingPosition={preview.readingPosition}
            textContent={preview.textContent}
          />
        )}
      </ArtifactReadingViewport>
    </div>
  );
}

async function loadDocumentPreview(
  client: TeamHubClient,
  documentId: string,
  versionId: string | undefined,
  knownVersion: TeamHubDocumentVersion | undefined,
  signal: AbortSignal,
): Promise<LoadedDocumentPreview> {
  if (!versionId) {
    // A native HTML Document shows its latest HTML snapshot, the same bytes
    // Download returns.
    const content = await client.downloadLatestDocument(documentId, {
      signal,
    });
    const objectUrl = URL.createObjectURL(content.blob);
    return {
      blob: content.blob,
      objectUrl,
      previewUrl: objectUrl,
      decision: { kind: "html" },
      version: {
        media_type: content.mediaType,
      },
    };
  }
  return loadArtifactPreview({
    client,
    documentId,
    knownVersion,
    versionId,
    signal,
  });
}
