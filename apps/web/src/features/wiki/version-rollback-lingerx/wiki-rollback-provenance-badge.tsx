import { RotateLeft01Icon } from "@hugeicons/core-free-icons";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";

import { wikiRollbackMessages as m } from "./wiki-rollback.messages";
import { parseRollbackProvenance } from "./wiki-rollback-model";

export interface WikiRollbackProvenanceBadgeProps {
  sourceInvocationId?: string | null;
}

/**
 * Renders a provenance pill when a Wiki version was created by a lossless
 * rollback (`source_invocation_id` matching `/^wiki_rollback_v([1-9][0-9]*)$/`).
 */
export function WikiRollbackProvenanceBadge({
  sourceInvocationId,
}: WikiRollbackProvenanceBadgeProps) {
  const t = useT();
  const provenance = parseRollbackProvenance(sourceInvocationId);
  if (!provenance) return null;

  return (
    <span className="inline-flex items-center gap-1 rounded-full bg-secondary px-1.5 py-0.5 text-[10px] font-medium text-secondary-foreground">
      <Icon icon={RotateLeft01Icon} size={11} />
      {t(m.restoredFromBadge, {
        version: String(provenance.restoredFromVersionNumber),
      })}
    </span>
  );
}
