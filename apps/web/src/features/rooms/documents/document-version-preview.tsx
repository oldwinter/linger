/* oxlint-disable react-doctor/no-create-object-url-without-revoke -- Preview URLs are revoked on effect cleanup and late-response races. */
import {
  Alert02Icon,
  CheckmarkCircle02Icon,
  Download04Icon,
  File01Icon,
  FileNotFoundIcon,
  Folder01Icon,
  InformationCircleIcon,
  LinkSquare02Icon,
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
import { createPortal } from "react-dom";

import { useTheme } from "@/app/theme";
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
import type { HtmlPreviewEngine } from "@/features/rooms/files/artifact-content-renderer";
import {
  ArtifactContentRendererLoader,
  type ArtifactContentRendererLoaderProps,
} from "@/features/rooms/files/artifact-content-renderer-loader";
import {
  type ArtifactRendererDecision,
  resolveArtifactPreviewMediaType,
} from "@/features/rooms/files/artifact-renderer-policy";
import {
  formatSafePreviewLoadError,
  loadArtifactPreview,
  refreshArtifactPreviewSession,
  triggerArtifactDownload,
} from "@/features/rooms/files/artifact-preview-loader";
import { useDesktopArtifactFileActions } from "@/features/rooms/files/desktop-artifact-files";
import { FileDownloadProgressBar } from "@/features/rooms/files/file-download-control";
import { filePreviewMessages } from "@/features/rooms/files/file-preview.messages";
import {
  desktopArtifactPreview,
  isHttpDocumentPreviewUrl,
  type DesktopArtifactPreviewMenuItem,
  type DesktopArtifactPreviewOverlayButton,
  type DesktopArtifactPreviewOverlaySpec,
} from "@/features/rooms/files/native-artifact-preview";
import { ArtifactReadingViewport } from "../files/artifact-reading-viewport";
import type { ArtifactReadingPosition } from "../files/artifact-preview-cache";
import { PreviewSessionExpiryNotice } from "../files/preview-session-expiry-notice";
import { libraryMessages } from "@/features/library/library.messages";
import { commonMessages } from "@/i18n/common.messages";
import { translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";

import { DocumentBodySkeleton } from "./document-body-skeleton";
import { documentPageMessages as m } from "./document-page.messages";
import { DocumentActionsMenu } from "./room-document-actions-menu";

export interface DocumentSidebarHtmlActions {
  readonly busy: boolean;
  readonly canDelete: boolean;
  readonly canDuplicate: boolean;
  readonly canExport: boolean;
  readonly canRename: boolean;
  readonly onCopyLink: () => void;
  readonly onDelete: () => void;
  readonly onDuplicate: () => void;
  readonly onExport: () => void;
  readonly onOpenDocument: () => void;
  readonly onRename: () => void;
  readonly onShowHistory: () => void;
  readonly openDocumentHref: string;
}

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
  readonly latestFilename: string;
  readonly observedPropTitle: string;
  readonly preview: LoadedDocumentPreview;
  readonly versionId: string;
  readonly versionNumber?: number;
}

interface BackgroundPreviewError {
  readonly message: string;
  readonly source: "version-load" | "session-refresh";
}

function disposeLoadedPreview(loaded: LoadedDocumentPreview | null) {
  if (!loaded) return;
  loaded.dispose?.();
  if (!loaded.dispose && loaded.objectUrl) {
    URL.revokeObjectURL(loaded.objectUrl);
  }
}

// ratchet-ok: upstream Batch 2A document version preview component preserved intact for future merges
export function DocumentVersionPreview({
  client,
  document,
  documentTitle,
  hidden = false,
  knownVersion,
  onRequestLintFix,
  onVersionSaved,
  pageResource,
  sidebarHtmlActions,
}: {
  client: TeamHubClient;
  document: TeamHubDocument;
  documentTitle?: string;
  hidden?: boolean;
  knownVersion?: TeamHubDocumentVersion;
  onRequestLintFix?: ArtifactContentRendererLoaderProps["onRequestLintFix"];
  onVersionSaved?: (version: TeamHubDocumentVersion) => void;
  pageResource?: string;
  sidebarHtmlActions?: DocumentSidebarHtmlActions;
}) {
  const t = useT();
  const isDarkTheme = useTheme().resolved === "dark";
  const [attempt, setAttempt] = useState(0);
  const [appliedRefreshAttempt, setAppliedRefreshAttempt] = useState(0);
  const [sessionRefreshCount, setSessionRefreshCount] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [backgroundLoadError, setBackgroundLoadError] =
    useState<BackgroundPreviewError | null>(null);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const [preview, setPreview] = useState<LoadedDocumentPreview | null>(null);
  const [remoteUpdate, setRemoteUpdate] =
    useState<PendingRemoteDocumentPreview | null>(null);
  const [downloading, setDownloading] = useState(false);
  const htmlEngineScopeKey = `${document.id}:${knownVersion?.id ?? document.current_version?.id ?? ""}`;
  const [htmlEngineState, setHtmlEngineState] = useState<{
    readonly scopeKey: string;
    readonly engine: HtmlPreviewEngine;
  }>({ scopeKey: htmlEngineScopeKey, engine: "workbench" });
  const htmlPreviewEngine: HtmlPreviewEngine =
    htmlEngineState.scopeKey === htmlEngineScopeKey
      ? htmlEngineState.engine
      : "workbench";
  const setHtmlPreviewEngine = useCallback(
    (next: HtmlPreviewEngine) => {
      setHtmlEngineState({ scopeKey: htmlEngineScopeKey, engine: next });
    },
    [htmlEngineScopeKey],
  );

  const mountedRef = useRef(true);
  const transferRef = useRef<AbortController | null>(null);
  const leaveGuardRef = useRef<MarkdownEditorLeaveGuard | null>(null);
  const isDirtyRef = useRef(false);
  const currentDocIdRef = useRef(document.id);
  const currentDocumentRef = useRef(document);
  const previewRef = useRef<LoadedDocumentPreview | null>(null);
  const remoteUpdateRef = useRef<PendingRemoteDocumentPreview | null>(null);
  const loadedScopeRef = useRef<{
    readonly documentId: string;
    readonly versionId?: string;
  } | null>(null);
  const highestKnownVersionRef = useRef<{
    readonly documentId: string;
    readonly versionId: string;
    readonly versionNumber: number;
  } | null>(null);
  const probedVersionFilenameRef = useRef<{
    readonly documentId: string;
    readonly versionId: string;
    readonly filename: string;
    readonly observedPropTitle: string;
  } | null>(null);
  const scopeGenRef = useRef(0);
  const loadGenRef = useRef(0);
  const probeGenRef = useRef(0);
  const sessionRefreshGenRef = useRef(0);
  const lastSavedRef = useRef<{
    readonly documentId: string;
    readonly markdown: string;
    readonly version: TeamHubDocumentVersion;
  } | null>(null);

  const versionId = document.current_version?.id;
  const incomingVersionNumber =
    versionId !== undefined && knownVersion && knownVersion.id === versionId
      ? knownVersion.version_number
      : versionId !== undefined &&
          document.current_version &&
          document.current_version.id === versionId
        ? document.current_version.version_number
        : undefined;

  const recordKnownVersion = useCallback(
    (docId: string, verId: string | undefined, verNum: number | undefined) => {
      if (!verId) return;
      const numeric = verNum ?? 0;
      const current = highestKnownVersionRef.current;
      if (
        !current ||
        current.documentId !== docId ||
        numeric >= current.versionNumber
      ) {
        highestKnownVersionRef.current = {
          documentId: docId,
          versionId: verId,
          versionNumber: numeric,
        };
      }
    },
    [],
  );

  useLayoutEffect(() => {
    currentDocIdRef.current = document.id;
    currentDocumentRef.current = document;
    // Record incoming remote version metadata immediately (before body loads)
    // so an in-flight older save response can never downgrade cached state or
    // cancel the pending newer version load.
    if (versionId && incomingVersionNumber !== undefined) {
      recordKnownVersion(document.id, versionId, incomingVersionNumber);
    }
  }, [document, incomingVersionNumber, recordKnownVersion, versionId]);

  useLayoutEffect(() => {
    previewRef.current = preview;
  }, [preview]);

  const previewFilename =
    preview?.version.filename ?? documentFileName(document);
  const canExportDocument = sidebarHtmlActions
    ? sidebarHtmlActions.canExport
    : Boolean(document.capabilities?.export);
  const desktopActions = useDesktopArtifactFileActions({
    disabled: !sidebarHtmlActions || (!preview && !versionId),
    documentId: document.id,
    filename: previewFilename,
    mediaType: preview?.version.media_type,
  });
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

  const isStaleVersion = useCallback(
    (docId: string, verId: string | undefined, verNum: number | undefined) => {
      if (!verId || verNum === undefined) return false;
      const current = highestKnownVersionRef.current;
      return Boolean(
        current &&
        current.documentId === docId &&
        current.versionId !== verId &&
        verNum < current.versionNumber,
      );
    },
    [],
  );

  const replaceActivePreview = useCallback(
    (next: LoadedDocumentPreview | null) => {
      const previous = previewRef.current;
      if (previous && previous !== next) {
        disposeLoadedPreview(previous);
      }
      sessionRefreshGenRef.current += 1;
      previewRef.current = next;
      setPreview(next);
      if (next) {
        setSessionRefreshCount((count) => count + 1);
      }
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
      recordKnownVersion(
        document.id,
        saved.version.id,
        saved.version.version_number,
      );
      setBackgroundLoadError(null);
      // Do not clear a newer remote conflict that arrived ahead of this sync.
      const activeRemote = remoteUpdateRef.current;
      if (
        !activeRemote ||
        activeRemote.documentId !== document.id ||
        (activeRemote.versionNumber ?? 0) <= saved.version.version_number
      ) {
        replaceRemoteUpdate(null);
      }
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
      sameLoadedDocument &&
      previewRef.current?.decision.kind === "markdown" &&
      hasUnsavedDraft();

    const controller = new AbortController();
    let active = true;
    const loadGen = ++loadGenRef.current;
    transferRef.current = controller;
    if (!preserveDirtyEditor) {
      lastSavedRef.current = null;
      setBackgroundLoadError(null);
      setError(null);
      setDownloadError(null);
      if (!sameLoadedDocument) {
        isDirtyRef.current = false;
        if (highestKnownVersionRef.current?.documentId !== document.id) {
          highestKnownVersionRef.current = null;
        }
        if (probedVersionFilenameRef.current?.documentId !== document.id) {
          probedVersionFilenameRef.current = null;
        }
        probeGenRef.current += 1;
        scopeGenRef.current += 1;
        loadedScopeRef.current = null;
        replaceRemoteUpdate(null);
        replaceActivePreview(null);
      } else if (!isExternalVersionUpdate) {
        replaceRemoteUpdate(null);
      }
    }

    if (!versionId && document.representation_format !== "html") {
      if (!preserveDirtyEditor && !hasUnsavedDraft()) {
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

        const loadedVerId = loaded.version.id ?? versionId;
        const loadedVerNum = loaded.version.version_number;
        if (isStaleVersion(document.id, loadedVerId, loadedVerNum)) {
          disposeLoadedPreview(loaded);
          return;
        }

        const currentDoc = currentDocumentRef.current;
        const existingProbed = probedVersionFilenameRef.current;
        const probedMatchesLoadedVersion = Boolean(
          existingProbed &&
          existingProbed.documentId === document.id &&
          loadedVerId !== undefined &&
          existingProbed.versionId === loadedVerId,
        );
        const propHasFresherSameVersionTitle = Boolean(
          probedMatchesLoadedVersion &&
          existingProbed &&
          currentDoc.current_version?.id === loadedVerId &&
          currentDoc.title !== existingProbed.observedPropTitle,
        );
        const preserveProbedTitle =
          probedMatchesLoadedVersion && !propHasFresherSameVersionTitle;
        if (
          existingProbed?.documentId === document.id &&
          (!probedMatchesLoadedVersion || propHasFresherSameVersionTitle)
        ) {
          probedVersionFilenameRef.current = null;
        }

        // Re-check dirty state live right before applying: user may have
        // started typing while the background fetch was in flight.
        const stillDirtySameDoc =
          loadedScopeRef.current?.documentId === document.id &&
          previewRef.current?.decision.kind === "markdown" &&
          hasUnsavedDraft();

        if (stillDirtySameDoc) {
          setBackgroundLoadError((current) =>
            current?.source === "version-load" ? null : current,
          );
          if (
            loadedVerId &&
            loadedScopeRef.current?.versionId !== loadedVerId
          ) {
            recordKnownVersion(document.id, loadedVerId, loadedVerNum);
            replaceRemoteUpdate({
              documentId: document.id,
              latestFilename:
                preserveProbedTitle && existingProbed
                  ? existingProbed.filename
                  : resolveMarkdownSaveFilename(
                      currentDoc,
                      loaded.version.filename,
                    ),
              observedPropTitle:
                preserveProbedTitle && existingProbed
                  ? existingProbed.observedPropTitle
                  : currentDoc.title,
              preview: loaded,
              versionId: loadedVerId,
              versionNumber: loadedVerNum,
            });
          } else {
            disposeLoadedPreview(loaded);
          }
          return;
        }

        probeGenRef.current += 1;
        setBackgroundLoadError(null);
        lastSavedRef.current = null;
        replaceRemoteUpdate(null);
        scopeGenRef.current += 1;
        recordKnownVersion(document.id, loadedVerId, loadedVerNum);
        loadedScopeRef.current = {
          documentId: document.id,
          versionId: loadedVerId,
        };
        setAppliedRefreshAttempt(attempt);
        replaceActivePreview(loaded);
      } catch (loadError) {
        if (active && !controller.signal.aborted) {
          // Always re-check live dirty state on failure so a background refresh
          // started while clean never unmounts a draft typed in the meantime.
          if (
            loadedScopeRef.current?.documentId === document.id &&
            previewRef.current !== null &&
            hasUnsavedDraft()
          ) {
            setBackgroundLoadError({
              message: translate(
                markdownPreviewGuardMessages.backgroundRefreshFailed,
              ),
              source: "version-load",
            });
          } else {
            setError(
              formatSafePreviewLoadError(
                loadError,
                translate(m.previewLoadFailed),
              ),
            );
          }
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
    isStaleVersion,
    knownVersion,
    recordKnownVersion,
    replaceActivePreview,
    replaceRemoteUpdate,
    versionId,
  ]);

  const probeRemoteConflictVersion = useCallback(
    async (targetDocId: string) => {
      const probeGen = ++probeGenRef.current;
      try {
        const latestDoc = await teamHubData(
          client.api.GET("/v0/documents/{documentId}", {
            params: { path: { documentId: targetDocId } },
          }),
        );
        const latestVersionId = latestDoc.current_version?.id;
        const latestVersionNumber = latestDoc.current_version?.version_number;
        if (
          !mountedRef.current ||
          probeGen !== probeGenRef.current ||
          currentDocIdRef.current !== targetDocId ||
          !latestVersionId ||
          isStaleVersion(targetDocId, latestVersionId, latestVersionNumber)
        ) {
          return;
        }
        recordKnownVersion(targetDocId, latestVersionId, latestVersionNumber);
        // Snapshot the current prop title when metadata arrives (before the
        // async body download) so a same-version rename arriving while bytes
        // are downloading is recognized as fresher than this probe.
        const observedPropTitleAtProbe = currentDocumentRef.current.title;
        const existingRemoteForVersion =
          remoteUpdateRef.current &&
          remoteUpdateRef.current.documentId === targetDocId &&
          remoteUpdateRef.current.versionId === latestVersionId
            ? remoteUpdateRef.current
            : null;
        const probedFilename = resolveMarkdownSaveFilename(
          latestDoc,
          existingRemoteForVersion?.preview.version.filename ??
            previewRef.current?.version.filename,
        );
        probedVersionFilenameRef.current = {
          documentId: targetDocId,
          versionId: latestVersionId,
          filename: probedFilename,
          observedPropTitle: observedPropTitleAtProbe,
        };
        if (existingRemoteForVersion) {
          const updatedRemote: PendingRemoteDocumentPreview = {
            ...existingRemoteForVersion,
            latestFilename: probedFilename,
            observedPropTitle: observedPropTitleAtProbe,
          };
          remoteUpdateRef.current = updatedRemote;
          setRemoteUpdate(updatedRemote);
          return;
        }
        if (latestVersionId === loadedScopeRef.current?.versionId) {
          return;
        }
        const controller = new AbortController();
        const loaded = await loadArtifactPreview({
          client,
          documentId: targetDocId,
          signal: controller.signal,
          versionId: latestVersionId,
        });
        const resolvedVerNum =
          loaded.version.version_number ?? latestVersionNumber;
        if (
          !mountedRef.current ||
          probeGen !== probeGenRef.current ||
          currentDocIdRef.current !== targetDocId ||
          !hasUnsavedDraft() ||
          isStaleVersion(targetDocId, latestVersionId, resolvedVerNum)
        ) {
          disposeLoadedPreview(loaded);
          return;
        }
        recordKnownVersion(targetDocId, latestVersionId, resolvedVerNum);
        const resolvedFilename = resolveMarkdownSaveFilename(
          latestDoc,
          loaded.version.filename,
        );
        probedVersionFilenameRef.current = {
          documentId: targetDocId,
          versionId: latestVersionId,
          filename: resolvedFilename,
          observedPropTitle: observedPropTitleAtProbe,
        };
        replaceRemoteUpdate({
          documentId: targetDocId,
          latestFilename: resolvedFilename,
          observedPropTitle: observedPropTitleAtProbe,
          preview: loaded,
          versionId: latestVersionId,
          versionNumber: resolvedVerNum,
        });
      } catch {
        // Best-effort background refresh; editor keeps showing the 409 error and draft.
      }
    },
    [
      client,
      hasUnsavedDraft,
      isStaleVersion,
      recordKnownVersion,
      replaceRemoteUpdate,
    ],
  );

  async function download() {
    const downloadVersionId = preview?.version.id ?? versionId;
    if ((!downloadVersionId && !preview?.blob) || downloading) return;
    const controller = new AbortController();
    transferRef.current = controller;
    setDownloading(true);
    setDownloadError(null);
    try {
      const content = await client.downloadLatestDocument(document.id, {
        signal: controller.signal,
      });
      triggerArtifactDownload(content.blob, previewFilename);
    } catch (caughtError) {
      if (!controller.signal.aborted) {
        setDownloadError(
          formatSafePreviewLoadError(caughtError, translate(m.downloadFailed)),
        );
      }
    } finally {
      if (transferRef.current === controller) transferRef.current = null;
      setDownloading(false);
    }
  }

  const activeVersionId = preview?.version.id ?? versionId;
  const isInvalidUtf8 = preview?.utf8Valid === false;
  const canEditMarkdownPreview =
    preview?.decision.kind === "markdown" &&
    !isInvalidUtf8 &&
    !wikiPage &&
    document.status === "active" &&
    Boolean(document.capabilities?.write) &&
    document.format === "markdown" &&
    Boolean(activeVersionId);

  const handleRefreshPreviewSession = () => {
    if (preview?.decision.kind === "markdown" && activeVersionId) {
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
          setBackgroundLoadError((current) =>
            current?.source === "session-refresh" ? null : current,
          );
          setPreview((current) => {
            if (!current || current.version.id !== targetVerId) return current;
            return {
              ...current,
              expiresAt: session.expires_at,
              previewUrl: session.preview_url,
            };
          });
          setSessionRefreshCount((count) => count + 1);
        })
        .catch(() => {
          if (
            !mountedRef.current ||
            refreshGen !== sessionRefreshGenRef.current
          ) {
            return;
          }
          if (hasUnsavedDraft()) {
            setBackgroundLoadError((current) =>
              current?.source === "version-load"
                ? current
                : {
                    message: translate(
                      markdownPreviewGuardMessages.backgroundRefreshFailed,
                    ),
                    source: "session-refresh",
                  },
            );
          } else {
            lastSavedRef.current = null;
            setAttempt((value) => value + 1);
          }
        });
      return;
    }
    lastSavedRef.current = null;
    setAttempt((value) => value + 1);
  };

  const resolveEffectiveSaveFilename = (
    targetDocId: string,
    expectedVersionId: string,
    fallbackVersionFilename: string | undefined,
    conflictInfo?: {
      readonly latestFilename: string;
      readonly observedPropTitle: string;
    },
  ): string => {
    const currentDoc = currentDocumentRef.current;
    const propMatchesVersion =
      currentDoc.current_version?.id === expectedVersionId;
    const probed = probedVersionFilenameRef.current;
    if (
      probed &&
      probed.documentId === targetDocId &&
      probed.versionId === expectedVersionId
    ) {
      if (propMatchesVersion && currentDoc.title !== probed.observedPropTitle) {
        return resolveMarkdownSaveFilename(currentDoc, fallbackVersionFilename);
      }
      return probed.filename;
    }
    if (conflictInfo) {
      if (
        propMatchesVersion &&
        currentDoc.title !== conflictInfo.observedPropTitle
      ) {
        return resolveMarkdownSaveFilename(currentDoc, fallbackVersionFilename);
      }
      return conflictInfo.latestFilename;
    }
    return resolveMarkdownSaveFilename(currentDoc, fallbackVersionFilename);
  };

  const performSaveMarkdown = async (
    nextMarkdown: string,
    options?: {
      readonly expectedCurrentVersionId?: string;
      readonly conflictFilenameInfo?: {
        readonly latestFilename: string;
        readonly observedPropTitle: string;
      };
    },
  ) => {
    const targetDocId = document.id;
    const startScopeGen = scopeGenRef.current;
    const expectedCurrentVersionId =
      options?.expectedCurrentVersionId ??
      (loadedScopeRef.current?.documentId === targetDocId
        ? loadedScopeRef.current.versionId
        : undefined) ??
      activeVersionId;
    if (!expectedCurrentVersionId) {
      throw new Error(translate(m.noPublishedVersion));
    }
    const saveFilename = resolveEffectiveSaveFilename(
      targetDocId,
      expectedCurrentVersionId,
      preview?.version.filename,
      options?.conflictFilenameInfo,
    );
    let savedVersion: TeamHubDocumentVersion;
    try {
      savedVersion = await saveMarkdownDocumentVersion({
        client,
        documentId: targetDocId,
        expectedCurrentVersionId,
        filename: saveFilename,
        markdown: nextMarkdown,
        representationFormat: currentDocumentRef.current.format,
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

    if (!mountedRef.current || currentDocIdRef.current !== targetDocId) {
      return;
    }

    if (scopeGenRef.current !== startScopeGen) {
      throw new TeamHubError({
        code: "VERSION_CONFLICT",
        message: translate(m.previewLoadFailed),
        status: 409,
      });
    }

    const existingRemote = remoteUpdateRef.current;
    const highest = highestKnownVersionRef.current;
    const remoteIsUnrelatedNewer = Boolean(
      existingRemote &&
      existingRemote.documentId === targetDocId &&
      existingRemote.versionId !== savedVersion.id &&
      existingRemote.versionId !== expectedCurrentVersionId &&
      (existingRemote.versionNumber === undefined ||
        existingRemote.versionNumber >= savedVersion.version_number),
    );
    const highestIsNewer = Boolean(
      highest &&
      highest.documentId === targetDocId &&
      highest.versionId !== savedVersion.id &&
      highest.versionNumber > savedVersion.version_number,
    );

    if (remoteIsUnrelatedNewer || highestIsNewer) {
      throw new TeamHubError({
        code: "VERSION_CONFLICT",
        message: translate(m.previewLoadFailed),
        status: 409,
      });
    }

    probeGenRef.current += 1;
    recordKnownVersion(
      targetDocId,
      savedVersion.id,
      savedVersion.version_number,
    );
    probedVersionFilenameRef.current = null;
    loadedScopeRef.current = {
      documentId: targetDocId,
      versionId: savedVersion.id,
    };
    lastSavedRef.current = {
      documentId: targetDocId,
      markdown: nextMarkdown,
      version: savedVersion,
    };
    setBackgroundLoadError(null);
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
            setBackgroundLoadError(null);
            lastSavedRef.current = null;
            isDirtyRef.current = false;
            scopeGenRef.current += 1;
            probeGenRef.current += 1;
            recordKnownVersion(
              document.id,
              adopted.versionId,
              adopted.versionNumber,
            );
            loadedScopeRef.current = {
              documentId: document.id,
              versionId: adopted.versionId,
            };
            probedVersionFilenameRef.current = {
              documentId: document.id,
              versionId: adopted.versionId,
              filename: adopted.latestFilename,
              observedPropTitle: adopted.observedPropTitle,
            };
            replaceActivePreview(adopted.preview);
          },
          onOverwriteSave: (nextMarkdown: string) =>
            performSaveMarkdown(nextMarkdown, {
              expectedCurrentVersionId: remoteUpdate.versionId,
              conflictFilenameInfo: {
                latestFilename: remoteUpdate.latestFilename,
                observedPropTitle: remoteUpdate.observedPropTitle,
              },
            }),
        }
      : undefined;

  const usesNativeHtmlView =
    !error &&
    preview?.decision.kind === "html" &&
    htmlPreviewEngine === "native" &&
    Boolean(desktopArtifactPreview()) &&
    isHttpDocumentPreviewUrl(preview.previewUrl);
  const isDesktopDownloading =
    desktopActions?.downloadState.status === "preparing" ||
    desktopActions?.downloadState.status === "downloading";
  const desktopDownloadError =
    desktopActions?.downloadState.status === "error"
      ? (desktopActions.downloadState.errorMessage ??
        t(filePreviewMessages.downloadFailed))
      : null;
  const activeBannerError =
    desktopActions?.actionError?.message ??
    desktopDownloadError ??
    downloadError;
  const keepFloatingActionsVisible =
    Boolean(error) ||
    preview?.decision.kind === "download" ||
    isDesktopDownloading ||
    downloading ||
    desktopActions?.downloadState.status === "error" ||
    Boolean(desktopActions?.openingDefault) ||
    Boolean(desktopActions?.revealing);
  const showFloatingOpenDefault =
    Boolean(desktopActions) &&
    !desktopActions!.blockedExecutable &&
    Boolean(sidebarHtmlActions?.canExport);

  const overlaySpec: DesktopArtifactPreviewOverlaySpec | null =
    sidebarHtmlActions && usesNativeHtmlView
      ? buildDocumentHtmlOverlaySpec({
          dark: isDarkTheme,
          desktopActions,
          downloading,
          isDesktopDownloading,
          sidebarHtmlActions,
          t,
        })
      : null;

  function handleOverlayAction(actionId: string) {
    if (!sidebarHtmlActions) return;
    switch (actionId) {
      case "open-default":
        if (sidebarHtmlActions.canExport) {
          desktopActions?.openWithDefaultApp();
        }
        break;
      case "reveal":
        desktopActions?.revealInFolder();
        break;
      case "download":
        if (!sidebarHtmlActions.canExport) break;
        if (desktopActions) desktopActions.downloadFile();
        else sidebarHtmlActions.onExport();
        break;
      case "open-document":
        sidebarHtmlActions.onOpenDocument();
        break;
      case "copy-link":
        sidebarHtmlActions.onCopyLink();
        break;
      case "rename":
        sidebarHtmlActions.onRename();
        break;
      case "duplicate":
        sidebarHtmlActions.onDuplicate();
        break;
      case "history":
        sidebarHtmlActions.onShowHistory();
        break;
      case "delete":
        sidebarHtmlActions.onDelete();
        break;
    }
  }

  return (
    <div
      className="group/artifact relative flex h-full min-h-0 flex-col"
      data-document-version-preview
    >
      {desktopActions ? (
        <div className="shrink-0">
          <FileDownloadProgressBar
            filename={previewFilename}
            state={desktopActions.downloadState}
          />
        </div>
      ) : null}
      {activeBannerError ? (
        <div
          className="flex items-center justify-between gap-2 border-b border-[var(--app-danger-border)] bg-[var(--app-status-danger-surface)] px-3 py-1.5 text-xs text-destructive sm:px-4"
          role="alert"
        >
          <span className="truncate">{activeBannerError}</span>
          {desktopActions?.actionError?.canRevealFallback ? (
            <Button
              onClick={() => {
                desktopActions.dismissError();
                desktopActions.revealInFolder();
              }}
              size="compact"
              tone="ghost"
            >
              <Icon icon={Folder01Icon} size={14} />
              {desktopActions.revealLabel}
            </Button>
          ) : desktopDownloadError && desktopActions && canExportDocument ? (
            <Button
              onClick={desktopActions.downloadFile}
              size="compact"
              tone="ghost"
            >
              <Icon icon={RefreshIcon} size={14} />
              {t(filePreviewMessages.retryDownload)}
            </Button>
          ) : downloadError && canExportDocument ? (
            <Button onClick={() => void download()} size="compact" tone="ghost">
              <Icon icon={RefreshIcon} size={14} />
              {t(filePreviewMessages.retryDownload)}
            </Button>
          ) : null}
        </div>
      ) : null}
      {!error && preview ? (
        <PreviewSessionExpiryNotice
          expiresAt={preview.expiresAt}
          key={`${preview.previewUrl ?? ""}:${sessionRefreshCount}`}
          onRefresh={handleRefreshPreviewSession}
        />
      ) : null}
      {!error && backgroundLoadError ? (
        <div
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] px-4 py-2 text-xs text-app-warning"
          data-error-source={backgroundLoadError.source}
          data-testid="md-preview-refresh-error"
          role="alert"
        >
          <div className="flex min-w-0 items-center gap-2">
            <Icon className="shrink-0" icon={Alert02Icon} size={14} />
            <span>{backgroundLoadError.message}</span>
          </div>
          <Button
            onClick={() => {
              if (backgroundLoadError.source === "session-refresh") {
                handleRefreshPreviewSession();
                return;
              }
              setBackgroundLoadError(null);
              setAttempt((value) => value + 1);
            }}
            size="compact"
            tone="secondary"
          >
            <Icon icon={RefreshIcon} size={13} />
            <span>{t(markdownPreviewGuardMessages.retryRefresh)}</span>
          </Button>
        </div>
      ) : null}
      {!error && preview?.decision.kind === "markdown" && isInvalidUtf8 ? (
        <div
          className="flex shrink-0 items-center gap-2 border-b border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] px-4 py-2 text-xs text-app-warning"
          data-testid="md-invalid-utf8-notice"
          role="status"
        >
          <Icon className="shrink-0" icon={InformationCircleIcon} size={14} />
          <span>{t(markdownPreviewGuardMessages.invalidEncodingReadOnly)}</span>
        </div>
      ) : null}
      <div className="relative flex min-h-0 flex-1 flex-col">
        {sidebarHtmlActions && !usesNativeHtmlView ? (
          <div
            className={
              keepFloatingActionsVisible
                ? "absolute right-2.5 top-2.5 z-10 flex items-center gap-0.5 rounded-lg bg-popover/95 p-0.5 opacity-100 shadow-md transition-opacity"
                : "absolute right-2.5 top-2.5 z-10 flex items-center gap-0.5 rounded-lg bg-popover/95 p-0.5 opacity-0 shadow-md transition-opacity group-hover/artifact:opacity-100 focus-within:opacity-100"
            }
            data-preview-sidebar-actions="floating"
          >
            <a
              aria-label={t(filePreviewMessages.openDocument)}
              className="flex size-7 items-center justify-center rounded-md text-app-muted transition-colors hover:bg-accent hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              href={sidebarHtmlActions.openDocumentHref}
              title={t(filePreviewMessages.openDocument)}
            >
              <Icon icon={File01Icon} size={14} />
            </a>
            {showFloatingOpenDefault && desktopActions ? (
              <button
                aria-label={t(filePreviewMessages.openFileWithDefaultApp, {
                  name: previewFilename,
                })}
                className="flex size-7 items-center justify-center rounded-md text-app-muted transition-colors hover:bg-accent hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40"
                data-preview-open-default
                disabled={desktopActions.openingDefault}
                onClick={desktopActions.openWithDefaultApp}
                title={t(filePreviewMessages.openWithDefaultApp)}
                type="button"
              >
                {desktopActions.openingDefault ? (
                  <Spinner size={14} />
                ) : (
                  <Icon icon={LinkSquare02Icon} size={14} />
                )}
              </button>
            ) : null}
            <DocumentActionsMenu
              actions={{
                busy: sidebarHtmlActions.busy,
                canDelete: sidebarHtmlActions.canDelete,
                canDuplicate: sidebarHtmlActions.canDuplicate,
                canExport: sidebarHtmlActions.canExport,
                canRename: sidebarHtmlActions.canRename,
                canUseVersion: Boolean(versionId),
                onCopyLink: sidebarHtmlActions.onCopyLink,
                onDelete: sidebarHtmlActions.onDelete,
                onDuplicate: sidebarHtmlActions.onDuplicate,
                onExport: sidebarHtmlActions.onExport,
                onRename: sidebarHtmlActions.onRename,
                onShowHistory: sidebarHtmlActions.onShowHistory,
              }}
            />
          </div>
        ) : null}
        {error ? (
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
              <div className="mt-4 flex flex-wrap justify-center gap-2">
                {versionId ? (
                  <Button
                    onClick={() => setAttempt((value) => value + 1)}
                    tone="secondary"
                  >
                    <Icon icon={RefreshIcon} size={14} /> {t(m.retryPreview)}
                  </Button>
                ) : null}
                {versionId && canExportDocument ? (
                  <Button
                    disabled={downloading || isDesktopDownloading}
                    onClick={() => {
                      if (desktopActions) desktopActions.downloadFile();
                      else void download();
                    }}
                    tone="secondary"
                  >
                    {downloading || isDesktopDownloading ? (
                      <Spinner size={14} />
                    ) : (
                      <Icon icon={Download04Icon} size={14} />
                    )}
                    {t(libraryMessages.download)}
                  </Button>
                ) : null}
              </div>
            </div>
          </div>
        ) : !preview ? (
          wikiPage ? (
            <DocumentBodySkeleton />
          ) : (
            <div
              className="flex min-h-full items-center justify-center gap-2 text-sm text-app-muted"
              role="status"
            >
              <Spinner size={16} /> {t(m.loadingPreview)}
            </div>
          )
        ) : preview.decision.kind === "download" ? (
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
              {canExportDocument ? (
                <Button
                  className="mt-4"
                  disabled={downloading || isDesktopDownloading}
                  onClick={() => {
                    if (desktopActions) desktopActions.downloadFile();
                    else void download();
                  }}
                  tone="secondary"
                >
                  {downloading || isDesktopDownloading ? (
                    <Spinner size={14} />
                  ) : (
                    <Icon icon={Download04Icon} size={14} />
                  )}
                  {t(libraryMessages.download)}
                </Button>
              ) : null}
            </div>
          </div>
        ) : (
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
                documentId={document.id}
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
                documentId={document.id}
                documentTitle={documentTitle}
                documentVersionId={preview.version.id ?? versionId}
                filename={previewFilename}
                hidden={hidden}
                htmlPreviewEngine={htmlPreviewEngine}
                key={`${document.id}:${preview.version.id ?? versionId ?? ""}`}
                kind={preview.decision.kind}
                mediaType={resolveArtifactPreviewMediaType(
                  previewFilename,
                  preview.version.media_type,
                )}
                objectUrl={preview.objectUrl}
                onError={setError}
                onHtmlPreviewEngineChange={setHtmlPreviewEngine}
                onOverlayAction={overlaySpec ? handleOverlayAction : undefined}
                onRequestLintFix={onRequestLintFix}
                overlaySpec={overlaySpec}
                pageResource={
                  pageResource ??
                  (wikiPage ? (pageKey ?? document.title) : undefined)
                }
                previewRefreshKey={appliedRefreshAttempt}
                previewUrl={preview.previewUrl}
                presentation={wikiPage ? "knowledge" : "default"}
                resolveLink={wikiPage ? resolveLink : undefined}
                sourceSizeBytes={preview.sourceSizeBytes ?? preview.blob?.size}
                readingPosition={preview.readingPosition}
                textContent={preview.textContent}
                versionId={preview.version.id ?? versionId}
              />
            )}
          </ArtifactReadingViewport>
        )}
      </div>
      {desktopActions?.feedbackToast &&
      typeof globalThis.document !== "undefined"
        ? createPortal(
            <div aria-live="polite" className="folder-deck-toast" role="status">
              <Icon icon={CheckmarkCircle02Icon} size={14} />
              <span>{desktopActions.feedbackToast}</span>
            </div>,
            globalThis.document.body,
          )
        : null}
    </div>
  );
}

function buildDocumentHtmlOverlaySpec({
  dark,
  desktopActions,
  downloading,
  isDesktopDownloading,
  sidebarHtmlActions,
  t,
}: {
  dark: boolean;
  desktopActions: ReturnType<typeof useDesktopArtifactFileActions>;
  downloading: boolean;
  isDesktopDownloading: boolean;
  sidebarHtmlActions: DocumentSidebarHtmlActions;
  t: ReturnType<typeof useT>;
}): DesktopArtifactPreviewOverlaySpec {
  const showOpenDefault =
    Boolean(desktopActions) &&
    !desktopActions!.blockedExecutable &&
    sidebarHtmlActions.canExport;
  const showReveal =
    Boolean(desktopActions) &&
    desktopActions!.downloaded &&
    !isDesktopDownloading;

  const buttons: DesktopArtifactPreviewOverlayButton[] = [];
  if (showOpenDefault && desktopActions) {
    buttons.push({
      id: "open-default",
      icon: desktopActions.openingDefault ? "spinner" : "open-default",
      label: t(filePreviewMessages.openWithDefaultApp),
      disabled: desktopActions.openingDefault,
    });
  }
  if (showReveal && desktopActions) {
    buttons.push({
      id: "reveal",
      icon: desktopActions.revealing ? "spinner" : "reveal",
      label: desktopActions.revealLabel,
      disabled: desktopActions.revealing,
    });
  } else if (isDesktopDownloading || downloading) {
    buttons.push({
      id: "downloading",
      icon: "spinner",
      label: t(filePreviewMessages.downloading),
      disabled: true,
    });
  } else if (sidebarHtmlActions.canExport) {
    const failed = desktopActions?.downloadState.status === "error";
    buttons.push({
      id: "download",
      icon: failed ? "retry" : "download",
      label: failed
        ? t(filePreviewMessages.retryDownload)
        : t(libraryMessages.download),
      disabled: sidebarHtmlActions.busy,
    });
  }

  const menuItems: DesktopArtifactPreviewMenuItem[] = [
    {
      id: "open-document",
      icon: "open-document",
      label: t(filePreviewMessages.openDocument),
    },
    {
      id: "copy-link",
      icon: "copy-link",
      label: t(libraryMessages.copyLink),
      disabled: sidebarHtmlActions.busy,
    },
    {
      id: "rename",
      icon: "rename",
      label: t(libraryMessages.rename),
      disabled: sidebarHtmlActions.busy || !sidebarHtmlActions.canRename,
    },
    {
      id: "duplicate",
      icon: "duplicate",
      label: t(libraryMessages.duplicate),
      disabled: sidebarHtmlActions.busy || !sidebarHtmlActions.canDuplicate,
    },
    {
      id: "history",
      icon: "history",
      label: t(m.pageHistory),
      disabled: sidebarHtmlActions.busy,
    },
    {
      id: "delete",
      icon: "delete",
      label: t(commonMessages.delete),
      danger: true,
      separatorBefore: true,
      disabled: sidebarHtmlActions.busy || !sidebarHtmlActions.canDelete,
      voiceRisk: "never",
    },
  ];

  return {
    buttons,
    menuItems,
    moreLabel: t(m.moreActions),
    keepVisible:
      isDesktopDownloading ||
      downloading ||
      desktopActions?.downloadState.status === "error" ||
      Boolean(desktopActions?.openingDefault) ||
      Boolean(desktopActions?.revealing),
    dark,
  };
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
