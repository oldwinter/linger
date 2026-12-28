import {
  ArrowDown01Icon,
  Doc01Icon,
  File01Icon,
  FileExportIcon,
  Image01Icon,
  Pdf01Icon,
  Presentation01Icon,
} from "@hugeicons/core-free-icons";
import { useEffect, useRef, useState } from "react";

import { ActionMenu, type ActionMenuItem } from "@/components/ui/action-menu";
import { Icon } from "@/components/ui/icon";
import { Spinner } from "@/components/ui/spinner";
import { showToast } from "@/components/ui/toast";
import type { LoadedArtifactPreview } from "@/features/rooms/files/artifact-preview-loader";
import type { ArtifactRendererKind } from "@/features/rooms/files/artifact-renderer-policy";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";

import { artifactDiffExportMessages as m } from "./artifact-diff-export.messages";
import type { ArtifactExportFormat } from "./artifact-export-offline";

// Keep format list lightweight so exporting engines (`jszip`, OOXML, PNG) stay
// strictly behind dynamic `import()` with 0 B initial JS bundle impact.
function formatsForArtifactKind(
  kind: ArtifactRendererKind,
): readonly ArtifactExportFormat[] {
  switch (kind) {
    case "markdown":
      return ["md", "docx", "pptx", "pdf", "png"];
    case "html":
      return ["pdf", "png", "docx", "pptx", "md"];
    case "text":
      return ["md", "docx", "pdf", "png"];
    case "csv":
      return ["md", "docx", "pdf"];
    case "svg":
    case "image":
    case "mermaid":
      return ["png", "pdf"];
    default:
      return [];
  }
}

export interface ArtifactExportMenuProps {
  readonly client: TeamHubClient;
  readonly displayName: string;
  readonly preview: LoadedArtifactPreview | null;
  readonly compact?: boolean;
}

/**
 * Top-bar offline multi-format Export dropdown menu for artifacts.
 * Contextually displays supported formats and dynamically imports the 100%
 * local offline exporter engine only on user click.
 */
export function ArtifactExportMenu({
  client,
  compact = false,
  displayName,
  preview,
}: ArtifactExportMenuProps) {
  const t = useT();
  const [exportingFormat, setExportingFormat] =
    useState<ArtifactExportFormat | null>(null);
  // Synchronous in-flight guard blocks same-tick double-clicks before React commits state.
  const exportInFlightRef = useRef(false);

  useEffect(() => {
    return () => {
      exportInFlightRef.current = false;
    };
  }, []);

  if (!preview) {
    return null;
  }

  const formats = formatsForArtifactKind(preview.decision.kind);
  if (formats.length === 0) {
    return null;
  }

  const runExport = async (format: ArtifactExportFormat) => {
    if (exportInFlightRef.current || exportingFormat) return;
    exportInFlightRef.current = true;
    setExportingFormat(format);
    try {
      let textContent = preview.textContent;
      let blob = preview.blob;

      // HTML previews load via previewUrl without downloading raw bytes upfront;
      // fetch the immutable version bytes on demand before offline sanitization.
      if (
        textContent === undefined &&
        !blob &&
        (preview.decision.kind === "html" ||
          preview.decision.kind === "markdown" ||
          preview.decision.kind === "text" ||
          preview.decision.kind === "csv" ||
          preview.decision.kind === "svg" ||
          preview.decision.kind === "image" ||
          preview.decision.kind === "mermaid")
      ) {
        const downloaded = await client.downloadDocumentVersion(
          preview.version.id,
        );
        blob = downloaded.blob;
        if (
          preview.decision.kind === "html" ||
          preview.decision.kind === "markdown" ||
          preview.decision.kind === "text" ||
          preview.decision.kind === "csv" ||
          preview.decision.kind === "mermaid"
        ) {
          textContent = await downloaded.blob.text();
        }
      }

      const {
        MAX_OFFLINE_EXPORT_SOURCE_BYTES,
        OfflineExportLimitError,
        exportArtifactOffline,
      } = await import("./artifact-export-offline");
      try {
        await exportArtifactOffline(
          {
            blob,
            filename: preview.version.filename,
            kind: preview.decision.kind,
            objectUrl: preview.objectUrl,
            textContent,
            title: displayName,
          },
          format,
        );
      } catch (exportError) {
        if (exportError instanceof OfflineExportLimitError) {
          const limitMessage =
            exportError.code === "TOO_MANY_BLOCKS"
              ? translate(m.exportTooManyBlocks)
              : translate(m.exportTooLarge, {
                  maxMiB: Math.round(
                    MAX_OFFLINE_EXPORT_SOURCE_BYTES / (1024 * 1024),
                  ),
                });
          showToast({
            message: limitMessage,
            tone: "danger",
          });
          return;
        }
        throw exportError;
      }
    } catch {
      showToast({
        message: translate(m.exportFailed),
        tone: "danger",
      });
    } finally {
      exportInFlightRef.current = false;
      setExportingFormat(null);
    }
  };

  const formatMeta: Record<
    ArtifactExportFormat,
    { readonly label: string; readonly icon: React.ReactNode }
  > = {
    docx: {
      icon: <Icon icon={Doc01Icon} size={14} />,
      label: t(m.exportFormatDocx),
    },
    md: {
      icon: <Icon icon={File01Icon} size={14} />,
      label: t(m.exportFormatMd),
    },
    pdf: {
      icon: <Icon icon={Pdf01Icon} size={14} />,
      label: t(m.exportFormatPdf),
    },
    png: {
      icon: <Icon icon={Image01Icon} size={14} />,
      label: t(m.exportFormatPng),
    },
    pptx: {
      icon: <Icon icon={Presentation01Icon} size={14} />,
      label: t(m.exportFormatPptx),
    },
  };

  const items: ActionMenuItem[] = formats.map((format) => ({
    disabled: Boolean(exportingFormat),
    icon: formatMeta[format].icon,
    id: `artifact-export-${format}`,
    label: formatMeta[format].label,
    onSelect: () => {
      void runExport(format);
    },
    testId: `artifact-export-option-${format}`,
  }));

  return (
    <ActionMenu
      buttonClassName={
        compact
          ? "flex size-8 items-center justify-center rounded-sm text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
          : "artifact-hdr-btn"
      }
      buttonTitle={t(m.exportMenuTitle)}
      label={t(m.exportMenuTitle)}
      menuTestId="artifact-export-menu"
      sections={[
        {
          items,
          label: t(m.exportOfflineCaption),
        },
      ]}
      trigger={
        compact ? (
          exportingFormat ? (
            <Spinner size={14} />
          ) : (
            <Icon icon={FileExportIcon} size={14} />
          )
        ) : (
          <span className="inline-flex items-center gap-1">
            {exportingFormat ? (
              <Spinner size={14} />
            ) : (
              <Icon icon={FileExportIcon} size={14} />
            )}
            <span>{t(m.exportMenuLabel)}</span>
            <Icon icon={ArrowDown01Icon} size={12} />
          </span>
        )
      }
      triggerTestId="artifact-export-trigger"
    />
  );
}
