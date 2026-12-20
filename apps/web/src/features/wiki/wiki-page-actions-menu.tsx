import {
  Brain02Icon,
  Clock01Icon,
  Copy01Icon,
  Download04Icon,
  Shield01Icon,
} from "@hugeicons/core-free-icons";
import { lazy, Suspense, useState } from "react";
import { useNavigate } from "react-router";

import { ActionMenu, type ActionMenuItem } from "@/components/ui/action-menu";
import { buttonClassName } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { libraryMessages } from "@/features/library/library.messages";
import { writeReviewSelection } from "@/features/review-cards/profile-review-cards";
import { profileReviewCardsMessages as reviewM } from "@/features/review-cards/profile-review-cards.messages";
import { workItemsMessages } from "@/features/work-items/work-items.messages";
import { useT } from "@/i18n/use-translation";

import { useWikiCopyMarkdown } from "./wiki-copy-markdown";
import { WikiCopyFeedback } from "./wiki-copy-feedback";
import { wikiLivingMessages as livingM } from "./wiki-living.messages";
import { wikiMessages as m } from "./wiki.messages";

const LazyWikiGardenExportDialog = lazy(() =>
  import("./wiki-garden-export-dialog").then((mod) => ({
    default: mod.WikiGardenExportDialog,
  })),
);

/**
 * The Wiki page's copy, download, Knowledge Garden sanitized export, and
 * version-history actions, gathered behind one header control so the action
 * row keeps its size beside Living Actions, Copy link, and Send to Room.
 */
export function WikiPageActionsMenu({
  documentId,
  exportPending,
  onExport,
  onOpenEvolutionTimeline,
  tenantId,
  title,
  sourceRevision,
}: {
  documentId: string;
  exportPending: boolean;
  onExport: () => void;
  onOpenEvolutionTimeline?: () => void;
  tenantId?: string;
  title?: string;
  sourceRevision?: string;
}) {
  const t = useT();
  const navigate = useNavigate();
  const copy = useWikiCopyMarkdown(documentId);
  const [gardenOpen, setGardenOpen] = useState(false);
  const items: ActionMenuItem[] = [
    ...(onOpenEvolutionTimeline
      ? [
          {
            icon: <Icon icon={Clock01Icon} size={14} />,
            label: t(livingM.evolutionTimeline),
            onSelect: onOpenEvolutionTimeline,
          },
        ]
      : []),
    ...(tenantId
      ? [
          {
            icon: <Icon icon={Brain02Icon} size={14} />,
            label: t(reviewM.createFromSelection),
            onSelect: () => {
              const excerpt = window.getSelection()?.toString().trim() ?? "";
              writeReviewSelection(tenantId, {
                documentId,
                excerpt,
                revision: sourceRevision ?? "unknown",
                title: title ?? documentId,
              });
              void navigate(
                `/t/${encodeURIComponent(tenantId)}/library/review-cards`,
              );
            },
          },
          {
            icon: <Icon icon={Shield01Icon} size={14} />,
            label: t(livingM.gardenExportAction),
            onSelect: () => setGardenOpen(true),
          },
        ]
      : []),
    {
      disabled: copy.pending,
      icon: <Icon icon={Copy01Icon} size={14} />,
      label: t(workItemsMessages.copyAsMarkdown),
      onSelect: () => void copy.copy(),
    },
    {
      disabled: exportPending,
      icon: <Icon icon={Download04Icon} size={14} />,
      label: t(libraryMessages.download),
      onSelect: onExport,
    },
  ];

  return (
    <>
      <WikiCopyFeedback state={copy.feedback.state} />
      <ActionMenu
        buttonClassName={buttonClassName({
          size: "compactIcon",
          tone: "ghost",
        })}
        items={items}
        label={t(m.moreWikiPageActions)}
        placement="bottom-end"
      />
      {gardenOpen && tenantId ? (
        <Suspense fallback={null}>
          <LazyWikiGardenExportDialog
            documentId={documentId}
            onClose={() => setGardenOpen(false)}
            tenantId={tenantId}
            title={title || documentId}
          />
        </Suspense>
      ) : null}
    </>
  );
}
