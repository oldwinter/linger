import {
  AlertCircleIcon,
  Cancel01Icon,
  Doc02Icon,
  File01Icon,
  FileAudioIcon,
  FileCodeIcon,
  FileSpreadsheetIcon,
  FileVideoIcon,
  FileZipIcon,
  Image01Icon,
  Loading03Icon,
  Pdf02Icon,
  PencilEdit02Icon,
  Ppt02Icon,
} from "@hugeicons/core-free-icons";
import { Suspense, useEffect, useId, useState } from "react";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";

import { useOptionalMediaAnnotationHost } from "../../media-annotation-lingerx/media-annotation-context";
import { mediaAnnotationEntryMessages } from "../../media-annotation-lingerx/media-annotation-entry.messages";
import type { ComposerAttachment } from "../composer-attachment-drafts";
import { composerMessages } from "../composer.messages";
import { LazyImageAttachmentDialog } from "../message-composer-lazy";

export function AttachmentPreviews({
  attachments,
  onRemove,
  onRetry,
}: {
  attachments: ComposerAttachment[];
  onRemove: (attachment: ComposerAttachment) => void;
  onRetry: (attachment: ComposerAttachment) => void;
}) {
  const t = useT();
  if (!attachments.length) {
    return null;
  }

  return (
    <div
      aria-label={t(composerMessages.pendingAttachments)}
      className="workspace-scrollbar mb-2 flex min-w-0 items-center gap-2 overflow-x-auto px-1"
      role="region"
    >
      {attachments.map((attachment) => (
        <AttachmentPreview
          attachment={attachment}
          key={attachment.clientId}
          onRemove={() => onRemove(attachment)}
          onRetry={() => onRetry(attachment)}
        />
      ))}
    </div>
  );
}

function AttachmentPreview({
  attachment,
  onRemove,
  onRetry,
}: {
  attachment: ComposerAttachment;
  onRemove: () => void;
  onRetry: () => void;
}) {
  const t = useT();
  const failedErrorId = useId();
  const mediaAnnotation = useOptionalMediaAnnotationHost();
  const { file } = attachment;
  const failedErrorText =
    attachment.status === "failed"
      ? t(composerMessages.fileError, {
          error: attachment.error ?? t(composerMessages.uploadFailed),
          name: file.name,
        })
      : undefined;
  const [previewOpen, setPreviewOpen] = useState(false);
  const [objectUrl, setObjectUrl] = useState<string>();
  const isImage = file.type.startsWith("image/");
  const isAudio = file.type.startsWith("audio/");
  const isVideo = file.type.startsWith("video/");
  const fileIcon = isAudio
    ? FileAudioIcon
    : isVideo
      ? FileVideoIcon
      : isImage
        ? Image01Icon
        : File01Icon;
  const token = attachmentTokenPresentation(file);

  useEffect(() => {
    const nextUrl = URL.createObjectURL(file);
    setObjectUrl(nextUrl);
    return () => URL.revokeObjectURL(nextUrl);
  }, [file]);

  function download() {
    if (!objectUrl) return;
    const link = document.createElement("a");
    link.download = file.name;
    link.href = objectUrl;
    link.click();
  }

  if (isImage && objectUrl && attachment.status === "ready") {
    const handleAnnotatePending = mediaAnnotation?.canAnnotate
      ? () => {
          mediaAnnotation.openImageAnnotation({
            filename: file.name,
            replaceAttachmentClientId: attachment.clientId,
            src: objectUrl,
          });
        }
      : undefined;
    return (
      <div className="group flex h-10 shrink-0 items-stretch [@media(pointer:coarse)]:h-11">
        <button
          aria-label={t(composerMessages.previewFile, { name: file.name })}
          className="block h-full overflow-hidden rounded-md border border-border focus-visible:outline-2 focus-visible:outline-app-focus"
          onClick={() => setPreviewOpen(true)}
          type="button"
        >
          {/* A portrait photo is far narrower than the remove control at this
              row height, so the control keeps a slot of its own and the
              thumbnail never grows narrower than one tappable square. */}
          <img
            alt=""
            className="h-full w-auto min-w-10 max-w-none object-cover [@media(pointer:coarse)]:min-w-11"
            src={objectUrl}
          />
        </button>
        {handleAnnotatePending ? (
          <button
            aria-label={t(mediaAnnotationEntryMessages.annotateFile, {
              name: file.name,
            })}
            className="ml-0.5 flex w-8 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-app-focus [@media(pointer:coarse)]:w-11"
            data-testid="composer-pending-image-annotate"
            data-voice-risk="never"
            onClick={handleAnnotatePending}
            title={t(mediaAnnotationEntryMessages.annotate)}
            type="button"
          >
            <Icon icon={PencilEdit02Icon} size={14} />
          </button>
        ) : null}
        <button
          data-voice-risk="never"
          aria-label={t(composerMessages.removeFile, { name: file.name })}
          className="pointer-events-none ml-0.5 flex w-8 shrink-0 items-center justify-center rounded-md text-muted-foreground opacity-0 transition-opacity hover:bg-muted hover:text-foreground group-hover:pointer-events-auto group-hover:bg-muted/60 group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:bg-muted/60 group-focus-within:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-app-focus [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:bg-muted/60 [@media(hover:none)]:opacity-100 [@media(pointer:coarse)]:w-11"
          onClick={onRemove}
          type="button"
        >
          <Icon icon={Cancel01Icon} size={14} />
        </button>
        {previewOpen ? (
          <Suspense fallback={null}>
            <LazyImageAttachmentDialog
              file={file}
              objectUrl={objectUrl}
              onAnnotate={handleAnnotatePending}
              onClose={() => setPreviewOpen(false)}
            />
          </Suspense>
        ) : null}
      </div>
    );
  }

  return (
    <div
      className={`flex min-h-7 max-w-44 shrink-0 items-center overflow-hidden rounded-md pl-1.5 pr-0.5 py-0.5 font-(family-name:--app-header-font) text-[11px] font-medium leading-4 [@media(pointer:coarse)]:min-h-8 ${token.surface}`}
      data-attachment-failed={
        attachment.status === "failed" ? "true" : undefined
      }
      style={{
        WebkitBackdropFilter: "blur(6px)",
        backdropFilter: "blur(6px)",
      }}
    >
      {attachment.status === "uploading" ? (
        <span
          aria-label={t(composerMessages.uploadingFile, { name: file.name })}
          className="inline-flex size-4 shrink-0 animate-spin motion-reduce:animate-none"
          role="status"
        >
          <Icon icon={Loading03Icon} size={16} />
        </span>
      ) : attachment.status === "failed" ? (
        <Icon
          icon={AlertCircleIcon}
          className="size-4 shrink-0 text-app-danger"
        />
      ) : (
        <Icon
          className={`size-4 shrink-0 ${token.text}`}
          icon={token.icon ?? fileIcon}
        />
      )}
      {attachment.status === "uploading" ? (
        <div className={`flex min-w-0 flex-1 items-center px-1 ${token.text}`}>
          <span className="sr-only">
            {t(composerMessages.uploadingPercent, {
              percent: Math.round(attachment.progress * 100),
            })}
          </span>
          <span className="min-w-0 flex-1 truncate">{file.name}</span>
          <span className="shrink-0 tabular-nums">
            {Math.round(attachment.progress * 100)}%
          </span>
        </div>
      ) : attachment.status === "failed" ? (
        <>
          <button
            aria-describedby={failedErrorId}
            aria-label={t(composerMessages.retryUpload, { name: file.name })}
            className="min-w-0 flex-1 truncate px-1 text-left text-app-danger focus-visible:outline-2 focus-visible:outline-app-focus"
            onClick={onRetry}
            title={failedErrorText}
            type="button"
          >
            <span>{file.name}</span>
            <span
              data-attachment-inline-error="true"
              style={{ display: "none" }}
            >
              {` · ${attachment.error ?? t(composerMessages.uploadFailed)}`}
            </span>
          </button>
          <span className="sr-only" id={failedErrorId}>
            {failedErrorText}
          </span>
        </>
      ) : (
        <button
          aria-label={t(composerMessages.downloadFile, { name: file.name })}
          className={`min-w-0 flex-1 truncate px-1 text-left focus-visible:outline-2 focus-visible:outline-app-focus ${token.text}`}
          onClick={download}
          type="button"
        >
          {file.name}
        </button>
      )}
      <button
        data-voice-risk="never"
        aria-label={t(composerMessages.removeFile, { name: file.name })}
        className="flex size-8 shrink-0 items-center justify-center rounded text-muted-foreground/70 hover:text-muted-foreground focus-visible:outline-2 focus-visible:outline-app-focus [@media(pointer:coarse)]:size-8"
        onClick={onRemove}
        type="button"
      >
        <Icon icon={Cancel01Icon} size={14} />
      </button>
    </div>
  );
}

function attachmentTokenPresentation(file: File) {
  const extension = file.name.split(".").pop()?.toLowerCase();
  if (file.type === "application/pdf" || extension === "pdf") {
    return {
      icon: Pdf02Icon,
      surface: "bg-[var(--composer-attachment-pdf-surface)]",
      text: "text-[var(--composer-attachment-pdf-text)]",
    };
  }
  if (
    file.type.includes("javascript") ||
    file.type.includes("json") ||
    ["css", "html", "js", "jsx", "json", "md", "ts", "tsx"].includes(
      extension ?? "",
    )
  ) {
    return {
      icon: FileCodeIcon,
      surface: "bg-[var(--composer-attachment-code-surface)]",
      text: "text-[var(--composer-attachment-code-text)]",
    };
  }
  if (["key", "ppt", "pptx"].includes(extension ?? "")) {
    return {
      icon: Ppt02Icon,
      surface: "bg-[var(--composer-attachment-presentation-surface)]",
      text: "text-[var(--composer-attachment-presentation-text)]",
    };
  }
  if (["doc", "docx", "rtf", "txt"].includes(extension ?? "")) {
    return {
      icon: Doc02Icon,
      surface: "bg-[var(--composer-attachment-document-surface)]",
      text: "text-[var(--composer-attachment-document-text)]",
    };
  }
  if (["csv", "xls", "xlsx"].includes(extension ?? "")) {
    return {
      icon: FileSpreadsheetIcon,
      surface: "bg-[var(--composer-attachment-sheet-surface)]",
      text: "text-[var(--composer-attachment-sheet-text)]",
    };
  }
  if (["7z", "gz", "rar", "tar", "zip"].includes(extension ?? "")) {
    return {
      icon: FileZipIcon,
      surface: "bg-[var(--composer-attachment-compressed-surface)]",
      text: "text-[var(--composer-attachment-compressed-text)]",
    };
  }
  return {
    icon: undefined,
    surface: "bg-[var(--composer-attachment-universal-surface)]",
    text: "text-[var(--composer-attachment-universal-text)]",
  };
}
