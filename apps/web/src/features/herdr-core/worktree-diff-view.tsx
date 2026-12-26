import { useQuery } from "@tanstack/react-query";
import {
  Add01Icon,
  Alert01Icon,
  ArrowDown01Icon,
  ArrowUp01Icon,
  Cancel01Icon,
  CheckmarkCircle02Icon,
  ClipboardCopyIcon,
  Comment01Icon,
  ComputerTerminal01Icon,
  Delete02Icon,
  File01Icon,
  Folder01Icon,
  FolderOpenIcon,
  GitBranchIcon,
  GitPullRequestArrowIcon,
  LinkSquare01Icon,
  Message01Icon,
  RefreshIcon,
  Search01Icon,
  SentIcon,
  SourceCodeIcon,
  SquareLock02Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import {
  lazy,
  Suspense,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from "react";

import { desktopPlatform, type DesktopPlatform } from "@/app/desktop-shell";
import { ActionMenu, type ActionMenuItem } from "@/components/ui/action-menu";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Skeleton } from "@/components/ui/skeleton";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  formatQuoteLocation,
  type NewFileQuoteInput,
} from "./alma-ux-lingerx/file-quote-tray";
import { herdrCoreUxMessages as ux } from "./alma-ux-lingerx/herdr-core-ux.messages";
import { hasWave3BFeature } from "./alma-ux-lingerx/wave-3b-helpers";
import { HerdrCoreApiError, type HerdrCoreClient } from "./api";
import { useHerdrFullscreenPortal } from "./fullscreen-portal-context";
import { herdrCoreMessages as m } from "./herdr-core.messages";
import { terminalCurrentCwd, terminalDisplayName } from "./tree";
import type {
  DesktopHerdrCoreApi,
  DesktopWorktreeOpenApp,
  HerdrCoreStatusResponse,
  HerdrCoreTerminal,
  HerdrCoreWorktreeFileChange,
  HerdrCoreWorktreeStatusResponse,
} from "./types";
import {
  collectDiffSnippetRange,
  formatDiffLineAnnotation,
  parseUnifiedDiff,
  type UnifiedDiffFile,
  type UnifiedDiffLine,
} from "./unified-diff";
import { useHerdrClipboard } from "./use-herdr-clipboard";
import { useHerdrInterfaceMode } from "./use-herdr-interface-mode";
import { WorktreeDiffNotice } from "./worktree-diff-view-notice";

const LazyWorktreeLandedBadge = lazy(() =>
  import("./alma-ux-lingerx/worktree-landed-badge").then((mod) => ({
    default: mod.WorktreeLandedBadge,
  })),
);

export interface WorktreeDiffFocusTarget {
  readonly filePath: string;
  readonly lineNumber?: number | null;
  readonly nonce: number;
}

export interface WorktreeDiffStepInViewProps {
  readonly client: HerdrCoreClient;
  readonly terminal: HerdrCoreTerminal;
  readonly status?: HerdrCoreStatusResponse | null;
  readonly isDesktopLocalComputer: boolean;
  readonly desktopApi?: DesktopHerdrCoreApi;
  readonly platformOverride?: DesktopPlatform;
  readonly onTakeOver?: () => void;
  readonly onSendToRoomChat?: (text: string) => boolean;
  readonly onStageQuote?: (input: NewFileQuoteInput) => void;
  readonly focusTarget?: WorktreeDiffFocusTarget | null;
  readonly onFocusTargetConsumed?: () => void;
  readonly onRefreshWorkbench: () => void;
}

interface AnnotationAnchor {
  readonly lineId: string;
  readonly filePath: string;
  readonly lineNumber: number | null;
  readonly side: "old" | "new";
  readonly snippet: readonly string[];
  readonly snippetStartLine: number | null;
  readonly snippetEndLine: number | null;
}

interface SavedDraftEntry {
  readonly anchor: AnnotationAnchor;
  readonly text: string;
}

interface ActionNotice {
  readonly tone: "success" | "warning" | "danger";
  readonly text: string;
  readonly resumeDraft?: AnnotationAnchor;
}

/**
 * Resolves the active desktop operating system so file manager labels show
 * "Finder" on macOS, "Explorer" on Windows, and "Files" on Linux.
 */
function resolveFileManagerPlatform(
  explicitPlatform?: DesktopPlatform,
): DesktopPlatform {
  if (explicitPlatform) return explicitPlatform;
  const shellPlatform = desktopPlatform();
  if (shellPlatform) return shellPlatform;
  if (typeof navigator !== "undefined") {
    const ua =
      `${navigator.platform ?? ""} ${navigator.userAgent ?? ""}`.toLowerCase();
    if (ua.includes("mac") || ua.includes("darwin")) return "darwin";
    if (ua.includes("win")) return "win32";
  }
  return "linux";
}

function diffLineToneClass(kind: UnifiedDiffLine["kind"]): string {
  switch (kind) {
    case "hunk":
      return "bg-muted/70 text-muted-foreground";
    case "add":
      return "bg-[var(--app-status-success-surface)] text-[var(--app-status-success-text)]";
    case "remove":
      return "bg-[var(--app-status-danger-surface)] text-[var(--app-status-danger-text)]";
    case "meta":
      return "text-muted-foreground";
    default:
      return "text-foreground";
  }
}

function fileChangeBadge(
  change: HerdrCoreWorktreeFileChange,
  stagedOnly: boolean,
): string {
  if (stagedOnly) {
    return change.index_status && change.index_status !== "."
      ? change.index_status
      : "M";
  }
  if (change.untracked) return "?";
  if (change.staged && change.index_status !== ".") return change.index_status;
  if (change.worktree_status !== ".") return change.worktree_status;
  return change.index_status || "M";
}

function fileChangeBadgeTone(code: string): string {
  switch (code) {
    case "A":
    case "?":
      return "bg-[var(--app-status-success-surface)] text-[var(--app-status-success-text)]";
    case "D":
      return "bg-[var(--app-status-danger-surface)] text-[var(--app-status-danger-text)]";
    case "R":
      return "bg-[var(--app-card-info-surface)] text-[var(--app-card-info-text)]";
    default:
      return "bg-[var(--app-status-warning-surface)] text-[var(--app-status-warning-text)]";
  }
}

function isSafeHttpUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

function formatAnnotationLocation(anchor: AnnotationAnchor): string {
  return anchor.lineNumber !== null
    ? `${anchor.filePath}:${anchor.lineNumber}`
    : anchor.filePath;
}

/**
 * Lightweight Git worktree Changes / Diff Step-In workbench embedded inside
 * `HerdrCoreWorkbench`. Declares its own `@container` so the file list and
 * diff pane never squish at 720–920px outer workbench widths, keeps diff code
 * lines selectable and copyable with a dedicated gutter `+` annotation button,
 * preserves unsent review drafts across line switches, and keeps sub-tab state
 * consistent.
 */
export function WorktreeDiffStepInView({
  client,
  terminal,
  status = null,
  isDesktopLocalComputer,
  desktopApi,
  platformOverride,
  onTakeOver,
  onSendToRoomChat,
  onStageQuote,
  focusTarget = null,
  onFocusTargetConsumed,
  onRefreshWorkbench,
}: WorktreeDiffStepInViewProps) {
  const t = useT();
  const simple = Boolean(useHerdrInterfaceMode()?.simple);
  const { active: portalActive, portalContainer } = useHerdrFullscreenPortal();
  const [openInMenuOpen, setOpenInMenuOpen] = useState(false);
  useEffect(() => {
    if (!portalActive) setOpenInMenuOpen(false);
  }, [portalActive]);
  const clipboard = useHerdrClipboard();

  const isRemoteTerminal = terminal.address.includes("/");
  const isLive = terminal.state === "live";
  const displayName = terminalDisplayName(terminal);
  const worktreeLabelPath = terminal.labels?.["linger.worktree"]?.trim() || "";
  const resolvedFallbackCwd = worktreeLabelPath || terminalCurrentCwd(terminal);
  const supportsWorktreeApi = Boolean(client.getWorktreeStatus);

  const fileManagerPlatform = resolveFileManagerPlatform(platformOverride);
  const fileManagerLabel =
    fileManagerPlatform === "darwin"
      ? t(m.openInFinder)
      : fileManagerPlatform === "win32"
        ? t(m.openInExplorer)
        : t(m.openInFiles);

  const [paneTab, setPaneTab] = useState<"changes" | "files">("changes");
  const [selectedDiffPath, setSelectedDiffPath] = useState<string>("");
  const [stagedOnly, setStagedOnly] = useState(false);
  const [treeRelPath, setTreeRelPath] = useState("");
  const [treeSearch, setTreeSearch] = useState("");
  const [previewFilePath, setPreviewFilePath] = useState<string | null>(null);
  const [focusedLineAnchor, setFocusedLineAnchor] = useState<{
    readonly filePath: string;
    readonly lineNumber: number;
  } | null>(null);
  const [annotation, setAnnotation] = useState<AnnotationAnchor | null>(null);
  const [commentText, setCommentText] = useState("");
  const [draftsByLineId, setDraftsByLineId] = useState<
    Readonly<Record<string, SavedDraftEntry>>
  >({});
  const [sendingAnnotation, setSendingAnnotation] = useState(false);
  const [openingApp, setOpeningApp] = useState<DesktopWorktreeOpenApp | null>(
    null,
  );
  const [confirmingRemove, setConfirmingRemove] = useState(false);
  const [deleteBranchOnRemove, setDeleteBranchOnRemove] = useState(true);
  const [removingWorktree, setRemovingWorktree] = useState(false);
  const [removedWorktreePath, setRemovedWorktreePath] = useState<string | null>(
    null,
  );
  const [notice, setNotice] = useState<ActionNotice | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const sessionKeyRef = useRef(
    `${terminal.address}:${terminal.created_ms ?? ""}`,
  );

  useEffect(() => {
    const nextSessionKey = `${terminal.address}:${terminal.created_ms ?? ""}`;
    if (sessionKeyRef.current === nextSessionKey) return;
    sessionKeyRef.current = nextSessionKey;
    setRemovedWorktreePath(null);
    setAnnotation(null);
    setCommentText("");
    setDraftsByLineId({});
    setConfirmingRemove(false);
    setNotice(null);
    setSelectedDiffPath("");
    setPreviewFilePath(null);
    setFocusedLineAnchor(null);
  }, [terminal.address, terminal.created_ms]);

  const statusQuery = useQuery({
    queryKey: [
      "herdr-core",
      "worktree-status",
      client.computerId,
      client.transportMode,
      terminal.address,
      terminal.created_ms ?? null,
      worktreeLabelPath,
      selectedDiffPath,
      stagedOnly,
    ],
    queryFn: ({ signal }) =>
      client.getWorktreeStatus!(
        {
          ...(worktreeLabelPath
            ? { path: worktreeLabelPath }
            : { address: terminal.address }),
          ...(selectedDiffPath ? { diff_path: selectedDiffPath } : {}),
          staged: stagedOnly,
          include_pr: true,
        },
        signal,
      ),
    enabled:
      supportsWorktreeApi && !isRemoteTerminal && removedWorktreePath === null,
    retry: false,
  });

  const statusData: HerdrCoreWorktreeStatusResponse | undefined =
    statusQuery.data;
  const statusFiles = useMemo(
    () => (Array.isArray(statusData?.files) ? statusData.files : []),
    [statusData?.files],
  );
  const statusDiff =
    typeof statusData?.diff === "string" ? statusData.diff : "";
  const worktreePath = statusData?.worktree?.path || resolvedFallbackCwd;

  // Strictly filter the file list when the Staged sub-filter is active so the
  // left sidebar always matches the diff pane.
  const visibleChangedFiles = useMemo(() => {
    return stagedOnly
      ? statusFiles.filter((change) => change.staged)
      : statusFiles;
  }, [stagedOnly, statusFiles]);

  const effectiveSelectedDiffPath =
    selectedDiffPath &&
    visibleChangedFiles.some((change) => change.path === selectedDiffPath)
      ? selectedDiffPath
      : "";

  const treeQuery = useQuery({
    queryKey: [
      "herdr-core",
      "worktree-tree",
      client.computerId,
      client.transportMode,
      worktreePath,
      terminal.address,
      treeRelPath,
      treeSearch,
    ],
    queryFn: ({ signal }) =>
      client.getWorktreeTree!(
        {
          ...(worktreePath
            ? { path: worktreePath }
            : { address: terminal.address }),
          ...(treeRelPath ? { rel_path: treeRelPath } : {}),
          ...(treeSearch.trim() ? { q: treeSearch.trim() } : {}),
        },
        signal,
      ),
    enabled:
      paneTab === "files" &&
      Boolean(client.getWorktreeTree) &&
      !isRemoteTerminal &&
      removedWorktreePath === null,
    retry: false,
  });

  const fileQuery = useQuery({
    queryKey: [
      "herdr-core",
      "worktree-file",
      client.computerId,
      client.transportMode,
      worktreePath,
      terminal.address,
      previewFilePath,
    ],
    queryFn: ({ signal }) =>
      client.getWorktreeFile!(
        {
          ...(worktreePath
            ? { path: worktreePath }
            : { address: terminal.address }),
          rel_path: previewFilePath!,
        },
        signal,
      ),
    enabled:
      paneTab === "files" &&
      Boolean(previewFilePath) &&
      Boolean(client.getWorktreeFile) &&
      !isRemoteTerminal &&
      removedWorktreePath === null,
    retry: false,
  });

  const treeEntries = Array.isArray(treeQuery.data?.entries)
    ? treeQuery.data.entries
    : [];
  const parsedDiffFiles = useMemo(
    () =>
      parseUnifiedDiff(
        statusDiff,
        statusData?.diff_path || effectiveSelectedDiffPath,
      ),
    [effectiveSelectedDiffPath, statusData?.diff_path, statusDiff],
  );

  const lastFocusNonceRef = useRef<number | null>(null);
  useEffect(() => {
    if (
      !focusTarget ||
      statusQuery.isPending ||
      lastFocusNonceRef.current === focusTarget.nonce
    ) {
      return;
    }
    lastFocusNonceRef.current = focusTarget.nonce;
    const matchedChange = statusFiles.find(
      (change) => change.path === focusTarget.filePath,
    );
    if (matchedChange) {
      if (stagedOnly && !matchedChange.staged) {
        setStagedOnly(false);
      }
      setPaneTab("changes");
      setPreviewFilePath(null);
      setSelectedDiffPath(focusTarget.filePath);
    } else {
      setPaneTab("files");
      setPreviewFilePath(focusTarget.filePath);
    }
    if (
      typeof focusTarget.lineNumber === "number" &&
      focusTarget.lineNumber > 0
    ) {
      setFocusedLineAnchor({
        filePath: focusTarget.filePath,
        lineNumber: focusTarget.lineNumber,
      });
    } else {
      setFocusedLineAnchor(null);
    }
    onFocusTargetConsumed?.();
  }, [
    focusTarget,
    onFocusTargetConsumed,
    stagedOnly,
    statusFiles,
    statusQuery.isPending,
  ]);

  useEffect(() => {
    if (!focusedLineAnchor || paneTab !== "changes") return;
    const focusedRow = rootRef.current?.querySelector<HTMLElement>(
      '[data-diff-line-focused="true"]',
    );
    if (focusedRow && typeof focusedRow.scrollIntoView === "function") {
      focusedRow.scrollIntoView({ block: "center" });
    }
  }, [focusedLineAnchor, paneTab, parsedDiffFiles]);

  function stageQuoteItem(input: NewFileQuoteInput) {
    if (!onStageQuote) return;
    onStageQuote(input);
    setNotice({
      tone: "success",
      text: t(ux.diffQuoteStagedNotice, {
        label: formatQuoteLocation(input),
      }),
    });
  }

  function resolveFileLineRange(file: UnifiedDiffFile): {
    readonly startLine: number | null;
    readonly endLine: number | null;
    readonly snippet: string;
    readonly hasCodeLines: boolean;
  } {
    const codeLines = file.lines.filter(
      (line) => line.kind !== "meta" && line.kind !== "hunk",
    );
    const collectedLines = codeLines.slice(0, 20);
    const lineNumbers = collectedLines
      .map((line) => line.newLine ?? line.oldLine)
      .filter((num): num is number => typeof num === "number" && num > 0);
    const startLine = lineNumbers.length > 0 ? Math.min(...lineNumbers) : null;
    const endLine = lineNumbers.length > 0 ? Math.max(...lineNumbers) : null;
    const snippet = collectedLines.map((line) => line.raw).join("\n");
    return {
      startLine,
      endLine,
      snippet,
      hasCodeLines: collectedLines.length > 0 && snippet.trim().length > 0,
    };
  }

  const canOpenLocally = Boolean(
    isDesktopLocalComputer && desktopApi?.openWorktreeInApp && worktreePath,
  );
  const canRemoveWorktree = Boolean(
    client.removeWorktree &&
    statusData?.is_git &&
    statusData.worktree?.path &&
    !statusData.worktree.is_main &&
    (statusData.worktree.managed ||
      (statusData.worktree.repo_path &&
        statusData.worktree.repo_path !== statusData.worktree.path)),
  );
  const prInfo = statusData?.pr ?? statusData?.worktree?.pr ?? null;
  const prHref = prInfo && isSafeHttpUrl(prInfo.url) ? prInfo.url : null;

  function persistCurrentDraftIfNonEmpty(
    currentAnchor: AnnotationAnchor | null,
    currentText: string,
  ): boolean {
    if (!currentAnchor) return false;
    const hasDraft = currentText.trim().length > 0;
    setDraftsByLineId((prev) => {
      if (!hasDraft) {
        if (!(currentAnchor.lineId in prev)) return prev;
        const next = { ...prev };
        delete next[currentAnchor.lineId];
        return next;
      }
      return {
        ...prev,
        [currentAnchor.lineId]: { anchor: currentAnchor, text: currentText },
      };
    });
    return hasDraft;
  }

  function clearLineDraft(lineId: string) {
    setDraftsByLineId((prev) => {
      if (!(lineId in prev)) return prev;
      const next = { ...prev };
      delete next[lineId];
      return next;
    });
  }

  function updateCommentText(nextText: string) {
    setCommentText(nextText);
    if (!annotation) return;
    setDraftsByLineId((prev) => {
      if (nextText.trim().length === 0) {
        if (!(annotation.lineId in prev)) return prev;
        const next = { ...prev };
        delete next[annotation.lineId];
        return next;
      }
      return {
        ...prev,
        [annotation.lineId]: { anchor: annotation, text: nextText },
      };
    });
  }

  function openLineAnnotation(
    file: UnifiedDiffFile,
    line: UnifiedDiffLine,
    lineIdx: number,
  ) {
    if (line.kind === "meta" || line.kind === "hunk") return;
    if (annotation?.lineId === line.id) {
      const preserved = persistCurrentDraftIfNonEmpty(annotation, commentText);
      setAnnotation(null);
      setCommentText("");
      if (preserved) {
        setNotice({
          resumeDraft: annotation,
          text: t(m.annotateDraftSavedNotice, {
            location: formatAnnotationLocation(annotation),
          }),
          tone: "warning",
        });
      }
      return;
    }

    const previousAnchor = annotation;
    const preservedPrevious = persistCurrentDraftIfNonEmpty(
      previousAnchor,
      commentText,
    );
    const side: "old" | "new" = line.kind === "remove" ? "old" : "new";
    const lineNumber = side === "old" ? line.oldLine : line.newLine;
    const collectedSnippet = collectDiffSnippetRange(file.lines, lineIdx, 2);
    const nextAnchor: AnnotationAnchor = {
      lineId: line.id,
      filePath: file.filePath,
      lineNumber,
      side,
      snippet: collectedSnippet.lines,
      snippetStartLine: collectedSnippet.startLine,
      snippetEndLine: collectedSnippet.endLine,
    };
    const existingDraft = draftsByLineId[line.id]?.text ?? "";
    setAnnotation(nextAnchor);
    setCommentText(existingDraft);
    if (preservedPrevious && previousAnchor) {
      setNotice({
        resumeDraft: previousAnchor,
        text: t(m.annotateDraftSavedNotice, {
          location: formatAnnotationLocation(previousAnchor),
        }),
        tone: "warning",
      });
    } else {
      setNotice(null);
    }
  }

  function resumeSavedDraft(anchor: AnnotationAnchor) {
    const saved = draftsByLineId[anchor.lineId];
    if (!saved) {
      setNotice(null);
      return;
    }
    if (annotation && annotation.lineId !== anchor.lineId) {
      persistCurrentDraftIfNonEmpty(annotation, commentText);
    }
    setAnnotation(saved.anchor);
    setCommentText(saved.text);
    setNotice(null);
  }

  function discardCurrentDraft() {
    if (annotation) {
      clearLineDraft(annotation.lineId);
    }
    setAnnotation(null);
    setCommentText("");
    setNotice(null);
  }

  function buildFormattedAnnotation(): string | null {
    if (!annotation || !commentText.trim()) return null;
    return formatDiffLineAnnotation({
      filePath: annotation.filePath,
      lineNumber: annotation.lineNumber,
      side: annotation.side,
      branch: statusData?.branch || undefined,
      snippet: annotation.snippet,
      comment: commentText.trim(),
    });
  }

  async function handleSendAnnotationToTerminal(
    event?: FormEvent<HTMLFormElement>,
  ) {
    event?.preventDefault();
    const formatted = buildFormattedAnnotation();
    if (!formatted || !isLive || sendingAnnotation || !annotation) return;
    setSendingAnnotation(true);
    setNotice(null);
    try {
      await client.sendPrompt({
        address: terminal.address,
        text: formatted,
      });
      clearLineDraft(annotation.lineId);
      setAnnotation(null);
      setCommentText("");
      setNotice({
        tone: "success",
        text: t(m.annotateSentToTerminal, { target: displayName }),
      });
      onRefreshWorkbench();
    } catch (error) {
      setNotice({
        tone: "danger",
        text: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setSendingAnnotation(false);
    }
  }

  function handleSendAnnotationToRoomChat() {
    const formatted = buildFormattedAnnotation();
    if (!formatted || !onSendToRoomChat || !annotation) return;
    const inserted = onSendToRoomChat(formatted);
    if (inserted) {
      clearLineDraft(annotation.lineId);
      setAnnotation(null);
      setCommentText("");
      setNotice({
        tone: "success",
        text: t(m.annotateSentToRoomChat),
      });
    } else {
      clipboard.copy(formatted);
      setNotice({
        tone: "warning",
        text: t(m.annotateCopied),
      });
    }
  }

  function handleCopyAnnotation() {
    const formatted = buildFormattedAnnotation();
    if (!formatted) return;
    clipboard.copy(formatted);
    setNotice({ tone: "success", text: t(m.annotateCopied) });
  }

  async function handleOpenInApp(app: DesktopWorktreeOpenApp) {
    if (!desktopApi?.openWorktreeInApp || !worktreePath || openingApp) return;
    setOpeningApp(app);
    setNotice(null);
    const appLabel =
      app === "vscode"
        ? t(m.openInVsCode)
        : app === "cursor"
          ? t(m.openInCursor)
          : fileManagerLabel;
    try {
      const result = await desktopApi.openWorktreeInApp({
        path: worktreePath,
        app,
      });
      if (result.ok) {
        setNotice({
          tone: "success",
          text: t(m.openedInAppFeedback, { app: appLabel }),
        });
      } else {
        setNotice({
          tone: "danger",
          text: t(m.openInAppFailed, {
            app: appLabel,
            detail: result.message || result.code,
          }),
        });
      }
    } catch (error) {
      setNotice({
        tone: "danger",
        text: t(m.openInAppFailed, {
          app: appLabel,
          detail: error instanceof Error ? error.message : String(error),
        }),
      });
    } finally {
      setOpeningApp(null);
    }
  }

  function handleCopyWorktreePath() {
    if (!worktreePath) return;
    clipboard.copy(worktreePath);
    setNotice({ tone: "success", text: t(m.worktreePathCopied) });
  }

  async function handleRemoveWorktree(force: boolean) {
    if (!client.removeWorktree || !worktreePath || removingWorktree) return;
    setRemovingWorktree(true);
    setNotice(null);
    try {
      await client.removeWorktree({
        repo_path: statusData?.worktree.repo_path || undefined,
        path: worktreePath,
        force,
        delete_branch: deleteBranchOnRemove,
      });
      setConfirmingRemove(false);
      setRemovedWorktreePath(worktreePath);
      setNotice({ tone: "success", text: t(m.worktreeRemovedFeedback) });
      onRefreshWorkbench();
    } catch (error) {
      setNotice({
        tone: "danger",
        text: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setRemovingWorktree(false);
    }
  }

  const openInMenuItems: ActionMenuItem[] = [];
  if (canOpenLocally) {
    openInMenuItems.push(
      {
        disabled: openingApp !== null,
        icon: <Icon icon={SourceCodeIcon} size={13} />,
        label: t(m.openInVsCode),
        onSelect: () => void handleOpenInApp("vscode"),
      },
      {
        disabled: openingApp !== null,
        icon: <Icon icon={SourceCodeIcon} size={13} />,
        label: t(m.openInCursor),
        onSelect: () => void handleOpenInApp("cursor"),
      },
      {
        disabled: openingApp !== null,
        icon: <Icon icon={FolderOpenIcon} size={13} />,
        label: fileManagerLabel,
        onSelect: () => void handleOpenInApp("finder"),
      },
    );
  }
  if (worktreePath) {
    openInMenuItems.push({
      icon: <Icon icon={ClipboardCopyIcon} size={13} />,
      label: t(m.copyWorktreePath),
      onSelect: handleCopyWorktreePath,
      separatorBefore: canOpenLocally,
    });
  }

  const escapeStateRef = useRef({
    confirmingRemove,
    annotation,
    commentText,
    previewFilePath,
    persistCurrentDraftIfNonEmpty,
  });
  useEffect(() => {
    escapeStateRef.current = {
      confirmingRemove,
      annotation,
      commentText,
      previewFilePath,
      persistCurrentDraftIfNonEmpty,
    };
  });

  useEffect(() => {
    const rootEl = rootRef.current;
    if (!rootEl) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key !== "Escape") return;
      if (
        event.target instanceof HTMLTextAreaElement ||
        event.target instanceof HTMLInputElement
      ) {
        return;
      }
      const current = escapeStateRef.current;
      if (current.confirmingRemove) {
        event.preventDefault();
        event.stopPropagation();
        setConfirmingRemove(false);
        return;
      }
      if (current.annotation) {
        event.preventDefault();
        event.stopPropagation();
        const activeAnnotation = current.annotation;
        const lineId = activeAnnotation.lineId;
        const preserved = current.persistCurrentDraftIfNonEmpty(
          activeAnnotation,
          current.commentText,
        );
        setAnnotation(null);
        setCommentText("");
        if (preserved) {
          setNotice({
            resumeDraft: activeAnnotation,
            text: t(m.annotateDraftSavedNotice, {
              location: formatAnnotationLocation(activeAnnotation),
            }),
            tone: "warning",
          });
        }
        window.requestAnimationFrame(() => {
          const selector =
            typeof CSS !== "undefined" && typeof CSS.escape === "function"
              ? `[data-testid="diff-line-annotate-${CSS.escape(lineId)}"]`
              : `[data-testid="diff-line-annotate-${lineId.replace(/"/gu, '\\"')}"]`;
          rootRef.current?.querySelector<HTMLButtonElement>(selector)?.focus();
        });
        return;
      }
      if (current.previewFilePath) {
        event.preventDefault();
        event.stopPropagation();
        setPreviewFilePath(null);
        return;
      }
      // Leave unhandled Escape bubbling so inner React 18 controls (ActionMenu,
      // Select, etc.) can close cleanly; outer terminal modals stay protected
      // by `isInsideProtectedTerminalSurface` in the cancel handler.
    };
    rootEl.addEventListener("keydown", onKeyDown);
    return () => rootEl.removeEventListener("keydown", onKeyDown);
  }, [t]);

  if (isRemoteTerminal) return <WorktreeDiffNotice reason="remote" />;

  const error = statusQuery.error;
  if (
    error instanceof HerdrCoreApiError &&
    (error.code === "FORBIDDEN_PATH" || error.status === 403)
  ) {
    return <WorktreeDiffNotice reason="forbidden" />;
  }

  if (removedWorktreePath) {
    return (
      <div
        className="@container flex flex-1 flex-col items-center justify-center gap-2 rounded-lg border border-border bg-muted/25 px-4 py-8 text-center"
        data-testid="worktree-removed-state"
      >
        <Icon
          className="text-[var(--app-status-success-text)]"
          icon={CheckmarkCircle02Icon}
          size={20}
        />
        <p className="text-xs font-semibold text-foreground">
          {t(m.worktreeRemovedFeedback)}
        </p>
        <code className="max-w-full truncate rounded bg-muted px-2 py-0.5 font-mono text-[10px] text-muted-foreground">
          {removedWorktreePath}
        </code>
      </div>
    );
  }

  return (
    <div
      className="@container flex min-h-0 flex-1 flex-col gap-2"
      data-testid="worktree-diff-stepin"
      ref={rootRef}
    >
      {/* Top Step-In action & metadata toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-1.5 rounded-lg border border-border bg-muted/30 px-2.5 py-1.5">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          {statusData?.is_git && statusData.branch ? (
            <span
              className="inline-flex items-center gap-1 rounded-md border border-border bg-card px-1.5 py-0.5 font-mono text-[11px] font-medium text-foreground"
              data-testid="worktree-branch-badge"
            >
              <Icon
                className="shrink-0 text-muted-foreground"
                icon={GitBranchIcon}
                size={11}
              />
              <span className="max-w-[180px] truncate">
                {statusData.branch}
              </span>
            </span>
          ) : null}

          {statusData?.is_git &&
          statusData.branch &&
          worktreePath &&
          typeof client.checkLanded === "function" &&
          (status === null || hasWave3BFeature(status)) ? (
            <Suspense fallback={null}>
              <LazyWorktreeLandedBadge
                address={terminal.address}
                base={statusData.worktree?.base_ref}
                branch={statusData.branch}
                client={client}
                cwd={worktreePath}
                enabled
                simple={simple}
              />
            </Suspense>
          ) : null}

          {statusData?.worktree.managed ? (
            <span className="rounded bg-[var(--app-card-info-surface)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--app-card-info-text)]">
              {t(m.worktreeManagedBadge)}
            </span>
          ) : null}

          {statusData?.is_git &&
          (statusData.ahead > 0 || statusData.behind > 0) ? (
            <span className="font-mono text-[10px] text-muted-foreground tabular-nums">
              {t(m.worktreeAheadBehind, {
                ahead: statusData.ahead,
                behind: statusData.behind,
              })}
            </span>
          ) : null}

          {prInfo && prHref ? (
            <a
              className="inline-flex max-w-[220px] items-center gap-1 rounded-md border border-[var(--app-status-success-border)] bg-[var(--app-status-success-surface)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--app-status-success-text)] transition-opacity hover:opacity-90"
              data-testid="worktree-pr-link"
              href={prHref}
              rel="noopener noreferrer"
              target="_blank"
              title={prInfo.title}
            >
              <Icon
                className="shrink-0"
                icon={GitPullRequestArrowIcon}
                size={11}
              />
              <span className="truncate">
                {t(m.openPullRequest, { number: prInfo.number })}
                {prInfo.title ? ` · ${prInfo.title}` : ""}
              </span>
              <Icon className="shrink-0" icon={LinkSquare01Icon} size={10} />
            </a>
          ) : null}
        </div>

        {/* Consolidated Step-In toolbar */}
        <div className="flex flex-wrap items-center gap-1">
          {isLive && onTakeOver ? (
            <Button
              data-testid="stepin-take-over"
              onClick={onTakeOver}
              size="compact"
              tone="primary"
            >
              <Icon icon={ComputerTerminal01Icon} size={12} />
              <span>{t(m.diffTakeOverAction)}</span>
            </Button>
          ) : null}

          {openInMenuItems.length > 0 ? (
            <ActionMenu
              buttonClassName="inline-flex h-7 items-center gap-1 rounded-lg border border-border bg-card px-2 text-xs font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              items={openInMenuItems}
              label={t(m.openInMenuLabel)}
              menuClassName="app-popover-card fixed z-[100] w-[210px] p-1"
              onOpenChange={setOpenInMenuOpen}
              open={portalActive && openInMenuOpen}
              portalContainer={portalContainer}
              trigger={
                <span
                  className="inline-flex items-center gap-1"
                  data-testid="stepin-open-in-menu"
                >
                  <Icon icon={FolderOpenIcon} size={12} />
                  <span>{t(m.openInMenu)}</span>
                  <Icon icon={ArrowDown01Icon} size={11} />
                </span>
              }
            />
          ) : null}

          <Button
            aria-label={t(m.diffRefreshAction)}
            data-testid="stepin-refresh-diff"
            loading={statusQuery.isFetching || treeQuery.isFetching}
            onClick={() => {
              void statusQuery.refetch();
              if (paneTab === "files") {
                void treeQuery.refetch();
              }
            }}
            size="compactIcon"
            title={t(m.diffRefreshAction)}
            tone="secondary"
          >
            <Icon icon={RefreshIcon} size={13} />
          </Button>

          {canRemoveWorktree && !confirmingRemove ? (
            <Button
              data-testid="stepin-remove-worktree"
              data-voice-risk="never"
              disabled={removingWorktree}
              onClick={() => setConfirmingRemove(true)}
              size="compact"
              tone="danger"
            >
              <Icon icon={Delete02Icon} size={12} />
              <span>{t(m.worktreeRemoveAction)}</span>
            </Button>
          ) : null}
        </div>
      </div>

      {/* Inline two-step worktree removal confirmation */}
      {confirmingRemove && statusData ? (
        <div
          className="flex flex-col gap-2 rounded-lg border border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)] px-3 py-2 text-xs text-[var(--app-status-danger-text)]"
          data-testid="worktree-remove-confirm"
          role="alert"
        >
          <div className="flex items-start gap-1.5">
            <Icon className="mt-0.5 shrink-0" icon={Alert01Icon} size={13} />
            <div className="min-w-0 flex-1">
              <p className="font-medium">
                {statusData.dirty_count > 0
                  ? t(m.worktreeDirtyRemoveWarning, {
                      count: statusData.dirty_count,
                    })
                  : worktreePath}
              </p>
              {statusData.branch.startsWith("linger/") ? (
                <label className="mt-1 inline-flex cursor-pointer items-center gap-1.5 text-[11px]">
                  <input
                    checked={deleteBranchOnRemove}
                    className="size-3 rounded border-border"
                    onChange={(event) =>
                      setDeleteBranchOnRemove(event.target.checked)
                    }
                    type="checkbox"
                  />
                  <span>{t(m.worktreeDeleteBranchOption)}</span>
                </label>
              ) : null}
            </div>
          </div>
          <div className="flex flex-wrap items-center justify-end gap-1.5">
            <Button
              data-voice-close
              disabled={removingWorktree}
              onClick={() => setConfirmingRemove(false)}
              size="compact"
              tone="ghost"
            >
              {t(m.launchCancel)}
            </Button>
            <Button
              data-testid="stepin-confirm-remove-worktree"
              data-voice-risk="never"
              loading={removingWorktree}
              onClick={() =>
                void handleRemoveWorktree(statusData.dirty_count > 0)
              }
              size="compact"
              tone="danger"
            >
              <Icon icon={Delete02Icon} size={12} />
              <span>
                {statusData.dirty_count > 0
                  ? t(m.worktreeConfirmForceRemove, {
                      count: statusData.dirty_count,
                    })
                  : t(m.worktreeConfirmRemove)}
              </span>
            </Button>
          </div>
        </div>
      ) : null}

      {/* Transient action / saved-draft notice */}
      {notice ? (
        <div
          className={cn(
            "flex items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-xs",
            notice.tone === "success"
              ? "border-[var(--app-status-success-border)] bg-[var(--app-status-success-surface)] text-[var(--app-status-success-text)]"
              : notice.tone === "warning"
                ? "border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] text-[var(--app-status-warning-text)]"
                : "border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)] text-[var(--app-status-danger-text)]",
          )}
          data-testid="worktree-action-notice"
          role={notice.tone === "danger" ? "alert" : "status"}
        >
          <span className="min-w-0 flex-1 break-words">{notice.text}</span>
          <div className="flex shrink-0 items-center gap-1">
            {notice.resumeDraft ? (
              <Button
                data-testid="worktree-resume-draft-btn"
                onClick={() => resumeSavedDraft(notice.resumeDraft!)}
                size="compact"
                tone="secondary"
                type="button"
              >
                {t(m.annotateDraftResume)}
              </Button>
            ) : null}
            <button
              aria-label={t(m.dismissNotice)}
              className="shrink-0 rounded p-0.5 opacity-75 hover:opacity-100"
              data-voice-close
              onClick={() => setNotice(null)}
              type="button"
            >
              <Icon icon={Cancel01Icon} size={12} />
            </button>
          </div>
        </div>
      ) : null}

      {/* Loading / error / non-git states */}
      {statusQuery.isPending ? (
        <div
          aria-busy="true"
          aria-label={t(m.worktreeDiffLoading)}
          className="flex flex-1 flex-col gap-2 p-2"
          role="status"
        >
          <Skeleton className="h-8 w-full rounded-lg" />
          <Skeleton className="h-32 flex-1 rounded-lg" />
        </div>
      ) : error ? (
        <div
          className="flex flex-1 flex-col items-center justify-center gap-2 rounded-lg border border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)] p-4 text-center text-xs text-[var(--app-status-danger-text)]"
          role="alert"
        >
          <p className="max-w-sm break-words">
            {error instanceof Error ? error.message : String(error)}
          </p>
          <Button
            onClick={() => void statusQuery.refetch()}
            size="compact"
            tone="secondary"
          >
            <Icon icon={RefreshIcon} size={12} />
            <span>{t(m.diffRefreshAction)}</span>
          </Button>
        </div>
      ) : !statusData?.is_git ? (
        <WorktreeDiffNotice reason="notGit" />
      ) : (
        <div
          className="flex min-h-0 flex-1 flex-col gap-2 @[680px]:flex-row"
          data-testid="worktree-diff-split"
        >
          {/* Left pane: Changed files list OR Read-only Workspace Tree */}
          <div className="flex max-h-56 min-h-0 flex-col gap-1.5 overflow-hidden rounded-lg border border-border bg-muted/20 p-2 @[680px]:max-h-none @[680px]:w-56 @[680px]:shrink-0">
            <div className="flex items-center gap-1 rounded-md bg-muted/60 p-0.5">
              <button
                aria-pressed={paneTab === "changes"}
                className={cn(
                  "flex-1 rounded px-2 py-1 text-[11px] font-medium transition-colors",
                  paneTab === "changes"
                    ? "bg-card text-foreground shadow-outline"
                    : "text-muted-foreground hover:text-foreground",
                )}
                data-testid="worktree-subtab-changes"
                onClick={() => {
                  setPaneTab("changes");
                  setPreviewFilePath(null);
                }}
                type="button"
              >
                {t(m.worktreeChangesTab, { count: statusFiles.length })}
              </button>
              <button
                aria-pressed={paneTab === "files"}
                className={cn(
                  "flex-1 rounded px-2 py-1 text-[11px] font-medium transition-colors",
                  paneTab === "files"
                    ? "bg-card text-foreground shadow-outline"
                    : "text-muted-foreground hover:text-foreground",
                )}
                data-testid="worktree-subtab-files"
                onClick={() => setPaneTab("files")}
                type="button"
              >
                {t(m.worktreeFilesTab)}
              </button>
            </div>

            {paneTab === "changes" ? (
              <>
                <div className="flex items-center gap-1">
                  <button
                    aria-pressed={!stagedOnly}
                    className={cn(
                      "flex-1 rounded-md border px-1.5 py-0.5 text-[10px] font-medium transition-colors",
                      !stagedOnly
                        ? "border-foreground/40 bg-card text-foreground"
                        : "border-border text-muted-foreground hover:text-foreground",
                    )}
                    data-testid="worktree-filter-unstaged"
                    onClick={() => setStagedOnly(false)}
                    type="button"
                  >
                    {t(m.worktreeUnstaged)}
                  </button>
                  <button
                    aria-pressed={stagedOnly}
                    className={cn(
                      "flex-1 rounded-md border px-1.5 py-0.5 text-[10px] font-medium transition-colors",
                      stagedOnly
                        ? "border-foreground/40 bg-card text-foreground"
                        : "border-border text-muted-foreground hover:text-foreground",
                    )}
                    data-testid="worktree-filter-staged"
                    onClick={() => {
                      setStagedOnly(true);
                      if (
                        selectedDiffPath &&
                        !statusFiles.some(
                          (f) => f.path === selectedDiffPath && f.staged,
                        )
                      ) {
                        setSelectedDiffPath("");
                      }
                    }}
                    type="button"
                  >
                    {t(m.worktreeStaged)}
                  </button>
                </div>

                <div className="workspace-scrollbar flex min-h-0 flex-1 flex-col gap-0.5 overflow-auto">
                  <button
                    aria-pressed={effectiveSelectedDiffPath === ""}
                    className={cn(
                      "flex items-center justify-between gap-1.5 rounded-md px-2 py-1 text-left text-[11px] transition-colors",
                      effectiveSelectedDiffPath === ""
                        ? "bg-card font-medium text-foreground shadow-outline"
                        : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
                    )}
                    data-testid="worktree-all-changes-btn"
                    onClick={() => {
                      persistCurrentDraftIfNonEmpty(annotation, commentText);
                      setSelectedDiffPath("");
                      setAnnotation(null);
                      setCommentText("");
                    }}
                    type="button"
                  >
                    <span className="truncate">{t(m.worktreeAllChanges)}</span>
                    <span className="shrink-0 font-mono text-[10px] tabular-nums">
                      {visibleChangedFiles.length}
                    </span>
                  </button>

                  {visibleChangedFiles.map((change) => {
                    const code = fileChangeBadge(change, stagedOnly);
                    const active = effectiveSelectedDiffPath === change.path;
                    return (
                      <button
                        aria-pressed={active}
                        className={cn(
                          "flex items-center justify-between gap-1.5 rounded-md px-2 py-1 text-left text-[11px] transition-colors",
                          active
                            ? "bg-card font-medium text-foreground shadow-outline"
                            : "text-foreground/85 hover:bg-muted/60",
                        )}
                        data-testid={`worktree-changed-file-${change.path}`}
                        key={change.path}
                        onClick={() => {
                          persistCurrentDraftIfNonEmpty(
                            annotation,
                            commentText,
                          );
                          setSelectedDiffPath(change.path);
                          setAnnotation(null);
                          setCommentText("");
                        }}
                        title={change.path}
                        type="button"
                      >
                        <span className="flex min-w-0 items-center gap-1.5">
                          <span
                            className={cn(
                              "grid size-4 shrink-0 place-items-center rounded font-mono text-[10px] font-semibold",
                              fileChangeBadgeTone(code),
                            )}
                          >
                            {code}
                          </span>
                          <span className="truncate font-mono text-[11px]">
                            {change.path}
                          </span>
                        </span>
                        {typeof change.additions === "number" ||
                        typeof change.deletions === "number" ? (
                          <span className="flex shrink-0 items-center gap-1 font-mono text-[10px] tabular-nums">
                            {change.additions ? (
                              <span className="text-[var(--app-status-success-text)]">
                                +{change.additions}
                              </span>
                            ) : null}
                            {change.deletions ? (
                              <span className="text-[var(--app-status-danger-text)]">
                                -{change.deletions}
                              </span>
                            ) : null}
                          </span>
                        ) : null}
                      </button>
                    );
                  })}
                </div>
              </>
            ) : (
              <>
                <div className="relative flex items-center">
                  <Icon
                    className="pointer-events-none absolute left-2 text-muted-foreground"
                    icon={Search01Icon}
                    size={12}
                  />
                  <input
                    aria-label={t(m.worktreeTreeSearchPlaceholder)}
                    className="h-7 w-full rounded-md border border-border bg-card pr-2 pl-6 text-[11px] text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    onChange={(event) => setTreeSearch(event.target.value)}
                    placeholder={t(m.worktreeTreeSearchPlaceholder)}
                    type="search"
                    value={treeSearch}
                  />
                </div>

                {treeRelPath ? (
                  <button
                    className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-left text-[11px] font-medium text-muted-foreground hover:bg-muted/60 hover:text-foreground"
                    onClick={() =>
                      setTreeRelPath(treeQuery.data?.parent_path ?? "")
                    }
                    type="button"
                  >
                    <Icon icon={ArrowUp01Icon} size={11} />
                    <span className="truncate font-mono">
                      {t(m.worktreeTreeParent)} ({treeRelPath})
                    </span>
                  </button>
                ) : null}

                <div className="workspace-scrollbar flex min-h-0 flex-1 flex-col gap-0.5 overflow-auto">
                  {treeQuery.isPending ? (
                    <Skeleton className="h-16 w-full rounded-md" />
                  ) : treeEntries.length === 0 ? (
                    <p className="px-2 py-4 text-center text-[11px] text-muted-foreground">
                      {t(m.worktreeTreeEmpty)}
                    </p>
                  ) : (
                    treeEntries.map((entry) => (
                      <button
                        className={cn(
                          "flex items-center justify-between gap-1.5 rounded-md px-2 py-1 text-left text-[11px] transition-colors",
                          previewFilePath === entry.path
                            ? "bg-card font-medium text-foreground shadow-outline"
                            : "text-foreground/85 hover:bg-muted/60",
                          entry.restricted && "opacity-60",
                        )}
                        disabled={entry.restricted}
                        key={entry.path}
                        onClick={() => {
                          if (entry.kind === "dir") {
                            setTreeRelPath(entry.path);
                            setTreeSearch("");
                          } else if (!entry.restricted) {
                            setPreviewFilePath(entry.path);
                          }
                        }}
                        title={entry.path}
                        type="button"
                      >
                        <span className="flex min-w-0 items-center gap-1.5">
                          <Icon
                            className="shrink-0 text-muted-foreground"
                            icon={
                              entry.restricted
                                ? SquareLock02Icon
                                : entry.kind === "dir"
                                  ? Folder01Icon
                                  : File01Icon
                            }
                            size={12}
                          />
                          <span className="truncate font-mono">
                            {treeSearch.trim() ? entry.path : entry.name}
                          </span>
                        </span>
                        {entry.restricted ? (
                          <span className="shrink-0 text-[9px] text-muted-foreground">
                            {t(m.worktreeTreeRestricted)}
                          </span>
                        ) : null}
                      </button>
                    ))
                  )}
                </div>
              </>
            )}
          </div>

          {/* Right pane: Files preview/empty OR Unified Diff with selectable lines */}
          <div className="flex min-h-[220px] min-w-0 flex-1 flex-col overflow-hidden rounded-lg border border-border bg-card">
            {paneTab === "files" ? (
              previewFilePath ? (
                <div className="flex min-h-0 flex-1 flex-col">
                  <div className="flex items-center justify-between gap-2 border-b border-border bg-muted/30 px-3 py-1.5 text-xs">
                    <span className="truncate font-mono font-medium text-foreground">
                      {previewFilePath}
                    </span>
                    <div className="flex shrink-0 items-center gap-1">
                      {onStageQuote &&
                      fileQuery.data &&
                      !fileQuery.data.is_binary ? (
                        <>
                          <Button
                            data-testid="worktree-file-quote-btn"
                            onClick={() => {
                              const lines = (fileQuery.data?.content ?? "")
                                .split("\n")
                                .slice(0, 20);
                              stageQuoteItem({
                                kind: "quote",
                                filePath: previewFilePath,
                                startLine: 1,
                                endLine: Math.max(1, lines.length),
                                snippet: lines.join("\n"),
                              });
                            }}
                            size="compact"
                            tone="secondary"
                            type="button"
                          >
                            {t(ux.diffQuoteSnippetAction)}
                          </Button>
                          <Button
                            data-testid="worktree-file-ref-btn"
                            onClick={() =>
                              stageQuoteItem({
                                kind: "reference",
                                filePath: previewFilePath,
                                startLine: 1,
                                endLine: Math.max(
                                  1,
                                  fileQuery.data?.line_count ?? 1,
                                ),
                              })
                            }
                            size="compact"
                            tone="ghost"
                            type="button"
                          >
                            {t(ux.diffReferencePathAction)}
                          </Button>
                        </>
                      ) : null}
                      <Button
                        data-testid="worktree-close-file-preview"
                        data-voice-close
                        onClick={() => setPreviewFilePath(null)}
                        size="compact"
                        tone="ghost"
                      >
                        {t(m.worktreeFilesClosePreview)}
                      </Button>
                    </div>
                  </div>
                  {fileQuery.isPending ? (
                    <div className="flex flex-1 flex-col gap-2 p-3">
                      <Skeleton className="h-4 w-3/4 rounded" />
                      <Skeleton className="h-4 w-2/3 rounded" />
                    </div>
                  ) : fileQuery.error ? (
                    <p className="p-3 text-xs text-[var(--app-status-danger-text)]">
                      {fileQuery.error instanceof Error
                        ? fileQuery.error.message
                        : String(fileQuery.error)}
                    </p>
                  ) : fileQuery.data?.is_binary ? (
                    <p className="p-4 text-xs text-muted-foreground">
                      {t(m.worktreeFileBinary, {
                        bytes: fileQuery.data.size_bytes,
                      })}
                    </p>
                  ) : (
                    <div className="workspace-scrollbar flex-1 overflow-auto p-3 font-mono text-xs leading-5 text-foreground">
                      {fileQuery.data?.truncated ? (
                        <p className="mb-2 rounded bg-[var(--app-status-warning-surface)] px-2 py-1 text-[11px] text-[var(--app-status-warning-text)]">
                          {t(m.worktreeFileTruncated)}
                        </p>
                      ) : null}
                      <pre className="m-0 select-text whitespace-pre">
                        {fileQuery.data?.content ?? ""}
                      </pre>
                    </div>
                  )}
                </div>
              ) : (
                <div
                  className="flex flex-1 flex-col items-center justify-center gap-2 px-4 py-8 text-center"
                  data-testid="worktree-files-empty-preview"
                >
                  <Icon
                    className="text-muted-foreground"
                    icon={File01Icon}
                    size={20}
                  />
                  <p className="max-w-xs text-xs text-muted-foreground">
                    {t(m.worktreeFilesSelectPrompt)}
                  </p>
                  <Button
                    onClick={() => setPaneTab("changes")}
                    size="compact"
                    tone="secondary"
                    type="button"
                  >
                    {t(m.worktreeFilesViewChanges)}
                  </Button>
                </div>
              )
            ) : stagedOnly && visibleChangedFiles.length === 0 ? (
              <div
                className="flex flex-1 flex-col items-center justify-center gap-1.5 px-4 py-8 text-center"
                data-testid="worktree-staged-empty-state"
              >
                <Icon
                  className="text-muted-foreground"
                  icon={GitBranchIcon}
                  size={20}
                />
                <h4 className="text-xs font-semibold text-foreground">
                  {t(m.worktreeNoStagedChangesTitle)}
                </h4>
                <p className="max-w-xs text-[11px] text-muted-foreground">
                  {t(m.worktreeNoStagedChangesBody)}
                </p>
              </div>
            ) : statusFiles.length === 0 && !statusDiff.trim() ? (
              <div
                className="flex flex-1 flex-col items-center justify-center gap-1.5 px-4 py-8 text-center"
                data-testid="worktree-clean-state"
              >
                <Icon
                  className="text-[var(--app-status-success-text)]"
                  icon={CheckmarkCircle02Icon}
                  size={20}
                />
                <h4 className="text-xs font-semibold text-foreground">
                  {t(m.worktreeNoChangesTitle)}
                </h4>
                <p className="max-w-xs text-[11px] text-muted-foreground">
                  {t(m.worktreeNoChangesBody)}
                </p>
              </div>
            ) : parsedDiffFiles.length === 0 ? (
              <div className="flex flex-1 items-center justify-center px-4 py-8 text-center text-xs text-muted-foreground">
                {t(m.worktreeDiffEmpty)}
              </div>
            ) : (
              <div className="flex min-h-0 flex-1 flex-col">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/30 px-3 py-1.5 text-[11px] text-muted-foreground">
                  <span className="inline-flex items-center gap-1">
                    <Icon icon={Comment01Icon} size={12} />
                    <span>{t(m.worktreeClickLineHint)}</span>
                  </span>
                  {statusData.diff_truncated ? (
                    <span className="rounded bg-[var(--app-status-warning-surface)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--app-status-warning-text)]">
                      {t(m.worktreeDiffTruncated)}
                    </span>
                  ) : null}
                </div>

                <div
                  className="workspace-scrollbar flex-1 overflow-auto font-mono text-xs leading-5"
                  data-testid="worktree-unified-diff"
                >
                  {parsedDiffFiles.map((file) => {
                    const fileRange = resolveFileLineRange(file);
                    return (
                      <div
                        className="border-b border-border last:border-b-0"
                        key={file.filePath}
                      >
                        <div className="sticky top-0 z-10 flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/85 px-3 py-1 backdrop-blur-xs">
                          <span className="truncate text-[11px] font-semibold text-foreground">
                            {file.filePath}
                          </span>
                          <div className="flex shrink-0 items-center gap-1.5">
                            {onStageQuote ? (
                              <div className="flex items-center gap-1 font-sans">
                                {fileRange.hasCodeLines ? (
                                  <button
                                    className="rounded border border-border bg-card px-1.5 py-0.5 text-[10px] font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                                    data-testid={`diff-file-quote-${file.filePath}`}
                                    onClick={() =>
                                      stageQuoteItem({
                                        kind: "quote",
                                        filePath: file.filePath,
                                        startLine: fileRange.startLine,
                                        endLine: fileRange.endLine,
                                        snippet: fileRange.snippet,
                                      })
                                    }
                                    type="button"
                                  >
                                    {t(ux.diffQuoteSnippetAction)}
                                  </button>
                                ) : null}
                                <button
                                  className="rounded border border-border bg-card px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                                  data-testid={`diff-file-ref-${file.filePath}`}
                                  onClick={() =>
                                    stageQuoteItem({
                                      kind: "reference",
                                      filePath: file.filePath,
                                      startLine: fileRange.startLine,
                                      endLine: fileRange.endLine,
                                    })
                                  }
                                  type="button"
                                >
                                  {t(ux.diffReferencePathAction)}
                                </button>
                              </div>
                            ) : null}
                            <span className="flex shrink-0 items-center gap-1.5 text-[10px] tabular-nums">
                              <span className="text-[var(--app-status-success-text)]">
                                +{file.additions}
                              </span>
                              <span className="text-[var(--app-status-danger-text)]">
                                -{file.deletions}
                              </span>
                            </span>
                          </div>
                        </div>

                        <div>
                          {file.lines.map((line, lineIdx) => {
                            const isAnnotatable =
                              line.kind !== "meta" && line.kind !== "hunk";
                            const isSelectedLine =
                              annotation?.lineId === line.id;
                            const hasSavedDraft = Boolean(
                              draftsByLineId[line.id]?.text.trim(),
                            );
                            const displayLineNo =
                              line.newLine ?? line.oldLine ?? lineIdx + 1;
                            const isFocusedLine = Boolean(
                              focusedLineAnchor &&
                              focusedLineAnchor.filePath === file.filePath &&
                              (line.newLine === focusedLineAnchor.lineNumber ||
                                (line.newLine === null &&
                                  line.oldLine ===
                                    focusedLineAnchor.lineNumber)),
                            );
                            return (
                              <div key={line.id}>
                                {isAnnotatable ? (
                                  <div
                                    className={cn(
                                      "group grid w-full min-w-max grid-cols-[1.75rem_2.5rem_2.5rem_1fr] items-center transition-colors hover:bg-muted/60",
                                      diffLineToneClass(line.kind),
                                      (isSelectedLine || isFocusedLine) &&
                                        "ring-1 ring-inset ring-ring",
                                    )}
                                    data-diff-line={displayLineNo}
                                    data-diff-line-focused={
                                      isFocusedLine ? "true" : undefined
                                    }
                                    data-testid={`diff-line-${line.id}`}
                                  >
                                    <span className="flex select-none items-center justify-center">
                                      <button
                                        aria-expanded={isSelectedLine}
                                        aria-label={
                                          hasSavedDraft
                                            ? t(m.annotateLineHasDraft, {
                                                line: displayLineNo,
                                              })
                                            : t(m.annotateLineButton, {
                                                line: displayLineNo,
                                              })
                                        }
                                        className={cn(
                                          "flex size-6 items-center justify-center rounded transition-opacity focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:opacity-100",
                                          isSelectedLine || hasSavedDraft
                                            ? "opacity-100"
                                            : "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100",
                                          hasSavedDraft && !isSelectedLine
                                            ? "bg-[var(--app-status-warning-surface)] text-[var(--app-status-warning-text)]"
                                            : "text-muted-foreground hover:bg-muted hover:text-foreground",
                                        )}
                                        data-testid={`diff-line-annotate-${line.id}`}
                                        onClick={() =>
                                          openLineAnnotation(
                                            file,
                                            line,
                                            lineIdx,
                                          )
                                        }
                                        type="button"
                                      >
                                        <Icon
                                          icon={
                                            hasSavedDraft
                                              ? Comment01Icon
                                              : Add01Icon
                                          }
                                          size={12}
                                        />
                                      </button>
                                    </span>
                                    <span className="select-none px-1.5 text-right text-[10px] text-muted-foreground/80 tabular-nums">
                                      {line.oldLine ?? ""}
                                    </span>
                                    <span className="select-none border-r border-border/50 px-1.5 text-right text-[10px] text-muted-foreground/80 tabular-nums">
                                      {line.newLine ?? ""}
                                    </span>
                                    <code className="select-text whitespace-pre px-2.5 font-mono">
                                      {line.raw || " "}
                                    </code>
                                  </div>
                                ) : (
                                  <div
                                    className={cn(
                                      "grid min-w-max grid-cols-[1.75rem_2.5rem_2.5rem_1fr]",
                                      diffLineToneClass(line.kind),
                                    )}
                                  >
                                    <span className="select-none" />
                                    <span className="select-none px-1.5" />
                                    <span className="select-none border-r border-border/50 px-1.5" />
                                    <code className="select-text whitespace-pre px-2.5 font-mono">
                                      {line.raw || " "}
                                    </code>
                                  </div>
                                )}

                                {isSelectedLine && annotation ? (
                                  <form
                                    className="border-y border-border bg-muted/40 p-2.5 font-sans"
                                    data-testid="diff-line-annotation-form"
                                    onSubmit={(event) =>
                                      void handleSendAnnotationToTerminal(event)
                                    }
                                  >
                                    <div className="mb-1.5 flex items-center justify-between gap-2">
                                      <span className="font-mono text-[11px] font-medium text-foreground">
                                        {t(m.annotateLineTitle, {
                                          location:
                                            formatAnnotationLocation(
                                              annotation,
                                            ),
                                        })}
                                      </span>
                                      <button
                                        aria-label={t(m.dismissNotice)}
                                        className="rounded p-0.5 text-muted-foreground hover:text-foreground"
                                        data-voice-close
                                        onClick={() => {
                                          const preserved =
                                            persistCurrentDraftIfNonEmpty(
                                              annotation,
                                              commentText,
                                            );
                                          setAnnotation(null);
                                          setCommentText("");
                                          if (preserved) {
                                            setNotice({
                                              resumeDraft: annotation,
                                              text: t(
                                                m.annotateDraftSavedNotice,
                                                {
                                                  location:
                                                    formatAnnotationLocation(
                                                      annotation,
                                                    ),
                                                },
                                              ),
                                              tone: "warning",
                                            });
                                          }
                                        }}
                                        type="button"
                                      >
                                        <Icon icon={Cancel01Icon} size={12} />
                                      </button>
                                    </div>
                                    <textarea
                                      aria-label={t(m.annotateLinePlaceholder)}
                                      className="w-full rounded-md border border-border bg-card px-2.5 py-1.5 text-xs text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                                      data-testid="diff-annotation-input"
                                      disabled={sendingAnnotation}
                                      onChange={(event) =>
                                        updateCommentText(event.target.value)
                                      }
                                      onKeyDown={(event) => {
                                        if (
                                          event.nativeEvent.isComposing ||
                                          event.keyCode === 229
                                        ) {
                                          return;
                                        }
                                        if (event.key === "Escape") {
                                          event.preventDefault();
                                          event.stopPropagation();
                                          const lineId = annotation.lineId;
                                          const preserved =
                                            persistCurrentDraftIfNonEmpty(
                                              annotation,
                                              commentText,
                                            );
                                          setAnnotation(null);
                                          setCommentText("");
                                          if (preserved) {
                                            setNotice({
                                              resumeDraft: annotation,
                                              text: t(
                                                m.annotateDraftSavedNotice,
                                                {
                                                  location:
                                                    formatAnnotationLocation(
                                                      annotation,
                                                    ),
                                                },
                                              ),
                                              tone: "warning",
                                            });
                                          }
                                          const restoreTarget = () => {
                                            const selector =
                                              typeof CSS !== "undefined" &&
                                              typeof CSS.escape === "function"
                                                ? `[data-testid="diff-line-annotate-${CSS.escape(lineId)}"]`
                                                : `[data-testid="diff-line-annotate-${lineId.replace(/"/gu, '\\"')}"]`;
                                            rootRef.current
                                              ?.querySelector<HTMLButtonElement>(
                                                selector,
                                              )
                                              ?.focus();
                                          };
                                          if (
                                            typeof window !== "undefined" &&
                                            typeof window.requestAnimationFrame ===
                                              "function"
                                          ) {
                                            window.requestAnimationFrame(
                                              restoreTarget,
                                            );
                                          } else {
                                            restoreTarget();
                                          }
                                          return;
                                        }
                                        if (
                                          event.key === "Enter" &&
                                          (event.metaKey || event.ctrlKey)
                                        ) {
                                          event.preventDefault();
                                          if (isLive) {
                                            void handleSendAnnotationToTerminal();
                                          } else if (onSendToRoomChat) {
                                            handleSendAnnotationToRoomChat();
                                          }
                                        }
                                      }}
                                      placeholder={t(m.annotateLinePlaceholder)}
                                      rows={2}
                                      value={commentText}
                                    />
                                    <div className="mt-2 flex flex-wrap items-center justify-between gap-1.5">
                                      <div className="flex flex-wrap items-center gap-1.5">
                                        {onStageQuote ? (
                                          <>
                                            <Button
                                              data-testid="diff-line-quote-btn"
                                              onClick={() =>
                                                stageQuoteItem({
                                                  kind: "quote",
                                                  filePath: annotation.filePath,
                                                  startLine:
                                                    annotation.snippetStartLine ??
                                                    annotation.lineNumber,
                                                  endLine:
                                                    annotation.snippetEndLine ??
                                                    annotation.lineNumber,
                                                  snippet:
                                                    annotation.snippet.join(
                                                      "\n",
                                                    ),
                                                })
                                              }
                                              size="compact"
                                              tone="secondary"
                                              type="button"
                                            >
                                              {t(ux.diffQuoteSnippetAction)}
                                            </Button>
                                            <Button
                                              data-testid="diff-line-ref-btn"
                                              onClick={() =>
                                                stageQuoteItem({
                                                  kind: "reference",
                                                  filePath: annotation.filePath,
                                                  startLine:
                                                    annotation.lineNumber,
                                                  endLine:
                                                    annotation.lineNumber,
                                                })
                                              }
                                              size="compact"
                                              tone="ghost"
                                              type="button"
                                            >
                                              {t(ux.diffReferencePathAction)}
                                            </Button>
                                          </>
                                        ) : null}
                                        {commentText.trim() ? (
                                          <Button
                                            data-testid="diff-annotation-discard"
                                            data-voice-risk="never"
                                            onClick={discardCurrentDraft}
                                            size="compact"
                                            tone="ghost"
                                            type="button"
                                          >
                                            {t(m.annotateDraftDiscard)}
                                          </Button>
                                        ) : null}
                                      </div>
                                      <div className="flex flex-wrap items-center justify-end gap-1.5">
                                        <Button
                                          data-testid="diff-annotation-copy"
                                          disabled={!commentText.trim()}
                                          onClick={handleCopyAnnotation}
                                          size="compact"
                                          tone="ghost"
                                        >
                                          <Icon
                                            icon={
                                              clipboard.state.status ===
                                              "copied"
                                                ? Tick02Icon
                                                : ClipboardCopyIcon
                                            }
                                            size={12}
                                          />
                                          <span>{t(m.annotateCopy)}</span>
                                        </Button>
                                        {onSendToRoomChat ? (
                                          <Button
                                            data-testid="diff-annotation-send-room"
                                            data-voice-risk="never"
                                            disabled={!commentText.trim()}
                                            onClick={
                                              handleSendAnnotationToRoomChat
                                            }
                                            size="compact"
                                            tone="secondary"
                                          >
                                            <Icon
                                              icon={Message01Icon}
                                              size={12}
                                            />
                                            <span>
                                              {t(m.annotateSendToRoomChat)}
                                            </span>
                                          </Button>
                                        ) : null}
                                        {isLive ? (
                                          <Button
                                            data-testid="diff-annotation-send-terminal"
                                            data-voice-risk="never"
                                            disabled={!commentText.trim()}
                                            loading={sendingAnnotation}
                                            size="compact"
                                            tone="primary"
                                            type="submit"
                                          >
                                            <Icon icon={SentIcon} size={12} />
                                            <span>
                                              {t(m.annotateSendToTerminal)}
                                            </span>
                                          </Button>
                                        ) : null}
                                      </div>
                                    </div>
                                  </form>
                                ) : null}
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
