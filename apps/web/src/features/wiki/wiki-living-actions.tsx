import { BotIcon, Clock01Icon, SparklesIcon } from "@hugeicons/core-free-icons";
import { lazy, Suspense, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";

import { wikiLivingMessages as m } from "./wiki-living.messages";

const WikiAskDialog = lazy(() =>
  import("./wiki-living-actions-dialogs").then((module) => ({
    default: module.WikiAskDialog,
  })),
);
const WikiDispatchDialog = lazy(() =>
  import("./wiki-living-actions-dialogs").then((module) => ({
    default: module.WikiDispatchDialog,
  })),
);
const WikiEvolutionTimeline = lazy(() =>
  import("./wiki-evolution-timeline").then((module) => ({
    default: module.WikiEvolutionTimeline,
  })),
);

type ActiveLivingDialog = "ask" | "dispatch" | "timeline" | null;

/**
 * Compact header action bar turning a read-only Wiki page into an actionable
 * living page: Ask Another Me, Dispatch to a specialist Agent, and inspect
 * the page's retained version Evolution Timeline.
 */
export function WikiLivingActions({
  documentId,
  pageKey,
  tenantId,
  title,
  updatedAt,
  timelineOpenExternal,
  onTimelineOpenExternalChange,
}: {
  documentId: string;
  pageKey?: string;
  tenantId: string;
  title: string;
  updatedAt: string;
  /** Allows the overflow menu to open the same timeline drawer instance. */
  timelineOpenExternal?: boolean;
  onTimelineOpenExternalChange?: (open: boolean) => void;
}) {
  const t = useT();
  const [activeDialog, setActiveDialog] = useState<ActiveLivingDialog>(null);

  const isTimelineOpen =
    activeDialog === "timeline" || timelineOpenExternal === true;

  function closeDialog() {
    setActiveDialog(null);
    if (timelineOpenExternal) {
      onTimelineOpenExternalChange?.(false);
    }
  }

  return (
    <>
      <Button
        aria-label={t(m.askAboutPage)}
        data-voice-risk="never"
        onClick={() => setActiveDialog("ask")}
        size="compact"
        title={t(m.askAboutPage)}
        tone="ghost"
      >
        <Icon icon={SparklesIcon} size={15} />
        <span className="hidden lg:inline">{t(m.askAboutPageShort)}</span>
      </Button>
      <Button
        aria-label={t(m.dispatchToAgent)}
        data-voice-risk="never"
        onClick={() => setActiveDialog("dispatch")}
        size="compact"
        title={t(m.dispatchToAgent)}
        tone="ghost"
      >
        <Icon icon={BotIcon} size={15} />
        <span className="hidden lg:inline">{t(m.dispatchToAgentShort)}</span>
      </Button>
      <Button
        aria-label={t(m.evolutionTimeline)}
        data-voice-risk="never"
        onClick={() => setActiveDialog("timeline")}
        size="compactIcon"
        title={t(m.evolutionTimeline)}
        tone="ghost"
      >
        <Icon icon={Clock01Icon} size={16} />
      </Button>

      <Suspense fallback={null}>
        {activeDialog === "ask" ? (
          <WikiAskDialog
            documentId={documentId}
            onClose={closeDialog}
            pageKey={pageKey}
            tenantId={tenantId}
            title={title}
            updatedAt={updatedAt}
          />
        ) : null}
        {activeDialog === "dispatch" ? (
          <WikiDispatchDialog
            documentId={documentId}
            onClose={closeDialog}
            pageKey={pageKey}
            tenantId={tenantId}
            title={title}
            updatedAt={updatedAt}
          />
        ) : null}
        {isTimelineOpen ? (
          <WikiEvolutionTimeline
            documentId={documentId}
            onClose={closeDialog}
            tenantId={tenantId}
            title={title}
          />
        ) : null}
      </Suspense>
    </>
  );
}
