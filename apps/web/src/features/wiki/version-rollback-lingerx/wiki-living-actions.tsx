import { Clock04Icon, Download04Icon } from "@hugeicons/core-free-icons";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";

import { wikiRollbackMessages as m } from "./wiki-rollback.messages";

export interface WikiLivingActionsProps {
  canRead: boolean;
  canExport: boolean;
  exportPending?: boolean;
  onExport?: () => void;
  onOpenTimeline: () => void;
}

/**
 * Header actions for a Personal Wiki page. Version history is gated on read
 * access alone so read-capable users always reach the Evolution Timeline even
 * when export is unavailable; Export stays independently gated on `canExport`.
 */
export function WikiLivingActions({
  canRead,
  canExport,
  exportPending = false,
  onExport,
  onOpenTimeline,
}: WikiLivingActionsProps) {
  const t = useT();
  if (!canRead && !canExport) return null;

  return (
    <div className="flex items-center gap-1">
      {canRead ? (
        <Button
          aria-label={t(m.evolutionTimeline)}
          onClick={onOpenTimeline}
          size="compact"
          title={t(m.evolutionTimeline)}
          tone="ghost"
        >
          <Icon icon={Clock04Icon} size={15} />
          <span className="hidden sm:inline">{t(m.evolutionTimeline)}</span>
        </Button>
      ) : null}
      {canExport && onExport ? (
        <Button
          aria-label={t(m.exportPage)}
          loading={exportPending}
          onClick={onExport}
          size="icon"
          title={t(m.exportPage)}
          tone="ghost"
        >
          <Icon icon={Download04Icon} size={15} />
        </Button>
      ) : null}
    </div>
  );
}
