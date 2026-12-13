import { ModalDialog } from "@/components/ui/modal-dialog";
import { useT } from "@/i18n/use-translation";

import { AgentPackageExportView } from "./agent-package-export-view";
import { agentPackageMessages as m } from "./agent-package.messages";

/**
 * Compact contextual single-Agent export modal launched from an Agent's Details
 * panel or the Messages sidebar row menu. Keeps the primary flow focused on the
 * selected Agent while offering a direct link to Settings › Data & Migration
 * for multi-Agent and full-machine migration bundles.
 */
export function SingleAgentExportDialog({
  agentId,
  agentName,
  onClose,
  tenantId,
}: {
  agentId: string;
  agentName: string;
  onClose: () => void;
  tenantId: string;
}) {
  const t = useT();
  return (
    <ModalDialog
      description={t(m.singleExportSubtitle)}
      onClose={onClose}
      size="md"
      title={t(m.singleExportTitle, { name: agentName })}
    >
      <div className="px-5 py-3" data-testid="single-agent-export-dialog">
        <AgentPackageExportView
          lockedAgentId={agentId}
          onNavigateAway={onClose}
          tenantId={tenantId}
          variant="single-modal"
        />
      </div>
    </ModalDialog>
  );
}
