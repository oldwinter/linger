import "@/app/room-chat-surface.css";
import {
  ArrowRight01Icon,
  Doc02Icon,
  CheckmarkCircle02Icon,
  Download04Icon,
  Folder01Icon,
  LinkSquare02Icon,
  ViewIcon,
} from "@hugeicons/core-free-icons";
import { useMemo, useState, type MouseEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { ActionMenu, type ActionMenuItem } from "@/components/ui/action-menu";
import { Icon } from "@/components/ui/icon";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import { formatBytes } from "@/lib/format-bytes";

import "../chat/message-markdown.css";
import { CardIconButton } from "../cards/card-shell";
import type { ArtifactFileKind } from "./artifact-file-kind";
import { FileCoverArt } from "./file-cover-art";
import { chatMessages } from "../chat/chat.messages";
import type { DesktopArtifactFileActions } from "./desktop-artifact-files";
import {
  FileDownloadActionButton,
  FileDownloadProgressBar,
  formatFileDownloadProgressText,
} from "./file-download-control";
import { filePreviewMessages } from "./file-preview.messages";
import {
  IDLE_FILE_DOWNLOAD_STATE,
  type FileDownloadState,
} from "./use-file-download";

export {
  fileItemDetail,
  MessageFileItemSkeleton,
} from "./message-file-item-skeleton";

/**
 * One file in a chat Message:
 * - `"attachment"` (default): organic pastel watercolor card with tilted 2-page
 *   magazine cover illustration and top-right floating circular PC actions.
 * - `"online-document"`: pure-white full-width card with a soft-blue document
 *   tile and trailing chevron, visually distinct from file attachments.
 */
export function MessageFileItem({
  actionLabel = "Open",
  extraAction,
  desktopActions,
  detail,
  disabled = false,
  downloadState = IDLE_FILE_DOWNLOAD_STATE,
  iconKind,
  mediaType,
  name,
  onCancelDownload,
  onDownload,
  onOpen,
  sourceFilename,
  variant = "attachment",
  visual,
}: {
  actionLabel?: "Open" | "Preview";
  extraAction?: ReactNode;
  /** Desktop-only output file actions; strictly absent in web browsers. */
  desktopActions?: DesktopArtifactFileActions;
  detail: string;
  disabled?: boolean;
  downloadState?: FileDownloadState;
  iconKind?: ArtifactFileKind;
  mediaType?: string;
  name: string;
  onCancelDownload?: () => void;
  /** Absent when the file cannot be downloaded here. */
  onDownload?: () => void;
  /** Absent when the file has nothing to open here. */
  onOpen?: () => void;
  sourceFilename?: string;
  variant?: "attachment" | "online-document";
  /** Fallback icon when rendered in compact custom surfaces. */
  visual?: ReactNode;
}) {
  const t = useT();
  const [contextMenu, setContextMenu] = useState<{
    readonly x: number;
    readonly y: number;
  } | null>(null);

  const isOnlineDoc = variant === "online-document";
  const effectiveDesktop = !disabled ? desktopActions : undefined;
  const effectiveDownloadState = effectiveDesktop
    ? effectiveDesktop.downloadState
    : downloadState;
  const effectiveOnDownload = effectiveDesktop
    ? effectiveDesktop.downloadFile
    : onDownload;
  const effectiveOnCancel = effectiveDesktop ? undefined : onCancelDownload;
  const download = Boolean(effectiveOnDownload) && !disabled;
  const isDownloading =
    effectiveDownloadState.status === "preparing" ||
    effectiveDownloadState.status === "downloading";
  const showOpenDefault =
    Boolean(effectiveDesktop) &&
    !effectiveDesktop!.blockedExecutable &&
    !isOnlineDoc;
  const showRevealInPlace =
    Boolean(effectiveDesktop) && effectiveDesktop!.downloaded && !isDownloading;
  const isFailed =
    effectiveDownloadState.status === "error" ||
    Boolean(effectiveDesktop?.actionError);

  const revealFileAriaLabel = effectiveDesktop
    ? effectiveDesktop.revealKind === "finder"
      ? t(filePreviewMessages.showFileInFinder, { name })
      : effectiveDesktop.revealKind === "explorer"
        ? t(filePreviewMessages.showFileInExplorer, { name })
        : t(filePreviewMessages.showFileInFolder, { name })
    : "";

  const detailLine = renderDetailLine({
    desktopActions: effectiveDesktop,
    detail,
    downloadState: effectiveDownloadState,
    t,
  });

  const handleContextMenu = (event: MouseEvent<HTMLDivElement>) => {
    if (!effectiveDesktop) return;
    event.preventDefault();
    event.stopPropagation();
    setContextMenu({ x: event.clientX, y: event.clientY });
  };

  const desktopContextMenuItems = useMemo<ActionMenuItem[]>(() => {
    if (!effectiveDesktop) return [];
    const items: ActionMenuItem[] = [];
    if (onOpen) {
      items.push({
        icon: <Icon icon={ViewIcon} size={14} />,
        id: "artifact-preview",
        label: t(filePreviewMessages.previewInLinger),
        onSelect: onOpen,
      });
    }
    if (showOpenDefault) {
      items.push({
        disabled: effectiveDesktop.openingDefault,
        icon: <Icon icon={LinkSquare02Icon} size={14} />,
        id: "artifact-open-default",
        label: t(filePreviewMessages.openWithDefaultApp),
        onSelect: effectiveDesktop.openWithDefaultApp,
      });
    }
    items.push({
      disabled: effectiveDesktop.revealing,
      icon: <Icon icon={Folder01Icon} size={14} />,
      id: "artifact-reveal",
      label: effectiveDesktop.revealLabel,
      onSelect: effectiveDesktop.revealInFolder,
    });
    items.push({
      disabled: isDownloading,
      icon: <Icon icon={Download04Icon} size={14} />,
      id: "artifact-download",
      label: t(
        effectiveDesktop.downloaded
          ? filePreviewMessages.downloadCopy
          : filePreviewMessages.download,
      ),
      onSelect: () => {
        if (effectiveDesktop.downloaded) {
          effectiveDesktop.downloadCopy();
        } else {
          effectiveDesktop.downloadFile();
        }
      },
      separatorBefore: true,
    });
    return items;
  }, [effectiveDesktop, isDownloading, onOpen, showOpenDefault, t]);

  const hasPrimaryFloat = Boolean(
    (showRevealInPlace && effectiveDesktop) ||
    (download && effectiveOnDownload),
  );
  const hasFloatingActions = Boolean(
    extraAction || (showOpenDefault && effectiveDesktop) || hasPrimaryFloat,
  );
  const floatCount =
    Number(Boolean(extraAction)) +
    Number(Boolean(showOpenDefault && effectiveDesktop)) +
    Number(hasPrimaryFloat);

  const actionControls = (
    <>
      {extraAction}
      {showRevealInPlace && effectiveDesktop ? (
        <CardIconButton
          aria-label={revealFileAriaLabel}
          data-file-reveal-folder
          loading={effectiveDesktop.revealing}
          onClick={effectiveDesktop.revealInFolder}
          title={effectiveDesktop.revealLabel}
          type="button"
        >
          <Icon icon={Folder01Icon} size={isOnlineDoc ? 15 : 13} />
        </CardIconButton>
      ) : download && effectiveOnDownload ? (
        <FileDownloadActionButton
          className="card-icon-action"
          compact={!isOnlineDoc}
          filename={name}
          onCancel={effectiveOnCancel}
          onDownload={effectiveOnDownload}
          state={effectiveDownloadState}
        />
      ) : null}
      {showOpenDefault && effectiveDesktop ? (
        <CardIconButton
          aria-label={t(filePreviewMessages.openFileWithDefaultApp, {
            name,
          })}
          data-file-open-default
          loading={effectiveDesktop.openingDefault}
          onClick={effectiveDesktop.openWithDefaultApp}
          title={t(filePreviewMessages.openWithDefaultApp)}
          type="button"
        >
          <Icon icon={LinkSquare02Icon} size={isOnlineDoc ? 15 : 13} />
        </CardIconButton>
      ) : null}
    </>
  );

  const onlineDocContent = (
    <>
      <span
        aria-hidden="true"
        className="card-online-doc-tile"
        data-kind="document"
      >
        <Icon icon={Doc02Icon} size={20} />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[15px] font-semibold leading-[20px] tracking-[-0.015em] text-app-ink">
          {name}
        </span>
        <span className="mt-0.5 block truncate text-[12.5px] leading-[18px] text-app-muted">
          {detailLine}
        </span>
      </span>
    </>
  );

  const watercolorContent = (
    <>
      <span
        className={cn(
          "relative z-1 flex h-[102px] min-w-0 flex-1 flex-col justify-start py-3 pl-4",
          floatCount >= 2 ? "pr-[126px]" : "pr-[116px]",
        )}
      >
        <span className="card-file-watercolor-title block truncate text-[16px] font-semibold leading-[22px] tracking-[-0.015em]">
          {name}
        </span>
        <span className="card-file-watercolor-detail mt-0.5 block truncate text-[13px] leading-[18px]">
          {detailLine}
        </span>
        {effectiveDownloadState.status === "done" || showRevealInPlace ? (
          <span className="card-file-watercolor-done mt-2 inline-flex items-center gap-1.5 text-[12px] font-medium">
            <Icon icon={CheckmarkCircle02Icon} size={15} />
            <span>{t(filePreviewMessages.downloaded)}</span>
          </span>
        ) : null}
      </span>
      {sourceFilename || iconKind || mediaType || !visual ? (
        <FileCoverArt
          explicitKind={iconKind}
          mediaType={mediaType}
          name={name}
          sourceFilename={sourceFilename ?? name}
        />
      ) : (
        <span className="card-file-cover-stage flex items-center justify-center">
          {visual}
        </span>
      )}
    </>
  );

  const rowClass = isOnlineDoc
    ? "flex min-w-0 flex-1 items-center gap-3 rounded-[inherit] px-4 py-3 text-left focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-app-focus"
    : "relative z-1 flex min-w-0 flex-1 items-center rounded-[inherit] text-left focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-app-focus";

  const triggerBody = isOnlineDoc ? onlineDocContent : watercolorContent;

  return (
    <div
      className={cn(
        "card-surface card-file relative transition-shadow duration-150 motion-reduce:transition-none",
        isOnlineDoc ? "card-online-doc" : "card-file-watercolor",
        !isOnlineDoc && floatCount >= 2 && "has-dual-actions",
        isFailed && "card-file-error",
        disabled && "opacity-55",
      )}
      data-desktop-file-downloaded={showRevealInPlace ? "true" : undefined}
      data-download-status={effectiveDownloadState.status}
      data-file-variant={variant}
      data-message-file-item
      onContextMenu={effectiveDesktop ? handleContextMenu : undefined}
    >
      {!isOnlineDoc ? (
        <span aria-hidden="true" className="card-file-glow-layers">
          <img
            alt=""
            className="card-file-glow-lilac"
            src="/card-artwork/lilac.png"
          />
          <img
            alt=""
            className="card-file-glow-apricot"
            src="/card-artwork/apricot.png"
          />
          <img
            alt=""
            className="card-file-glow-orchid"
            src="/card-artwork/orchid.png"
          />
          <img
            alt=""
            className="card-file-glow-pearl"
            src="/card-artwork/pearl.png"
          />
        </span>
      ) : null}
      <div className="flex items-center rounded-[inherit]">
        {disabled ? (
          <button
            aria-label={t(chatMessages.fileUnavailable, { name })}
            className={cn(rowClass, "cursor-not-allowed")}
            disabled
            type="button"
          >
            {triggerBody}
          </button>
        ) : onOpen ? (
          <button
            aria-label={t(
              actionLabel === "Open"
                ? chatMessages.openFile
                : chatMessages.previewFile,
              { name },
            )}
            className={cn(
              rowClass,
              "group/item cursor-pointer transition-colors duration-150 motion-reduce:transition-none",
              isOnlineDoc && "hover:bg-muted/35",
            )}
            onClick={onOpen}
            type="button"
          >
            {triggerBody}
          </button>
        ) : (
          <div aria-label={name} className={rowClass} role="group">
            {triggerBody}
          </div>
        )}
        {isOnlineDoc ? (
          <span className="flex shrink-0 items-center gap-1.5 pr-3.5">
            {actionControls}
            <Icon
              aria-hidden="true"
              className="text-app-muted"
              icon={ArrowRight01Icon}
              size={16}
            />
          </span>
        ) : hasFloatingActions ? (
          <span className="card-file-float-actions">{actionControls}</span>
        ) : onOpen && !disabled ? (
          <span
            aria-hidden="true"
            className="card-file-float-actions pointer-events-none"
          >
            <span className="inline-flex size-7 items-center justify-center rounded-full border border-border bg-card/95 text-app-ink shadow-sm">
              <Icon icon={ArrowRight01Icon} size={14} />
            </span>
          </span>
        ) : null}
      </div>
      {effectiveDesktop?.actionError ? (
        <div
          className="relative z-1 flex items-center justify-between gap-2 border-t border-[var(--app-danger-border)] bg-[var(--app-status-danger-surface)] px-3.5 py-2 text-xs text-destructive"
          role="alert"
        >
          <span className="truncate">
            {effectiveDesktop.actionError.message}
          </span>
          {effectiveDesktop.actionError.canRevealFallback ? (
            <button
              className="shrink-0 font-medium underline underline-offset-2 hover:opacity-80"
              onClick={() => {
                effectiveDesktop.dismissError();
                effectiveDesktop.revealInFolder();
              }}
              type="button"
            >
              {effectiveDesktop.revealLabel}
            </button>
          ) : null}
        </div>
      ) : null}
      {download ? (
        <div className="pointer-events-none absolute inset-x-0 bottom-0 z-1 overflow-hidden">
          <FileDownloadProgressBar
            filename={name}
            state={effectiveDownloadState}
          />
        </div>
      ) : null}
      {download && effectiveDownloadState.status === "error" ? (
        <span
          aria-label={t(chatMessages.downloadFileFailed, { name })}
          className="sr-only"
          role="alert"
        >
          {t(filePreviewMessages.downloadFailedShort)}
        </span>
      ) : download &&
        (effectiveDownloadState.status === "preparing" ||
          effectiveDownloadState.status === "done") ? (
        <span className="sr-only" role="status">
          {t(
            effectiveDownloadState.status === "done"
              ? filePreviewMessages.downloaded
              : filePreviewMessages.preparingDownload,
          )}
        </span>
      ) : null}
      {contextMenu && effectiveDesktop && desktopContextMenuItems.length > 0 ? (
        <ActionMenu
          anchorPoint={contextMenu}
          hideTrigger
          items={desktopContextMenuItems}
          label={name}
          menuClassName="app-popover-card fixed z-[100] w-[224px] p-1"
          menuTestId="artifact-context-menu"
          onOpenChange={(nextOpen) => {
            if (!nextOpen) setContextMenu(null);
          }}
          open
          showScrim={false}
        />
      ) : null}
      {effectiveDesktop?.feedbackToast && typeof document !== "undefined"
        ? createPortal(
            <div aria-live="polite" className="folder-deck-toast" role="status">
              <Icon icon={CheckmarkCircle02Icon} size={14} />
              <span>{effectiveDesktop.feedbackToast}</span>
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}

function renderDetailLine({
  desktopActions,
  detail,
  downloadState,
  t,
}: {
  desktopActions?: DesktopArtifactFileActions;
  detail: string;
  downloadState: FileDownloadState;
  t: Translate;
}) {
  if (desktopActions?.openingDefault) {
    return (
      <span className="text-app-muted">
        {t(filePreviewMessages.openingWithDefaultApp)}
      </span>
    );
  }
  if (
    downloadState.status === "preparing" ||
    downloadState.status === "downloading"
  ) {
    return (
      <span className="tabular-nums">
        {formatFileDownloadProgressText(downloadState, t)}
      </span>
    );
  }
  if (downloadState.status === "done") {
    const size =
      downloadState.totalBytes !== undefined && downloadState.totalBytes > 0
        ? formatBytes(downloadState.totalBytes)
        : undefined;
    return (
      <>
        <span className="font-medium text-app-success">
          {t(filePreviewMessages.downloaded)}
        </span>
        {size ? ` · ${size}` : null}
      </>
    );
  }
  if (downloadState.status === "error") {
    return (
      <span
        className="font-medium text-destructive"
        title={downloadState.errorMessage}
      >
        {t(filePreviewMessages.downloadFailedShort)}
      </span>
    );
  }
  return detail;
}
