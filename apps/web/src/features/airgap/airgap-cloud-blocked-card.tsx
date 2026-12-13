import { ArrowRight01Icon } from "@hugeicons/core-free-icons";
import AiChipIcon from "@hugeicons/core-free-icons/AiChipIcon";
import LockIcon from "@hugeicons/core-free-icons/LockIcon";
import { useNavigate, useParams } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { airgapMessages as m } from "./airgap.messages";
export {
  AIRGAP_CLOUD_MODEL_BLOCKED_CODE,
  isAirgapCloudModelBlockedFailure,
} from "./airgap-failure";

/**
 * Inline guidance card rendered when a run or model invocation is stopped
 * because Air-Gapped Mode blocks cloud LLM providers and cloud proxies.
 */
export function AirgapCloudBlockedCard({
  className,
  onSwitchLocalModel,
  tenantId: tenantIdProp,
}: {
  readonly className?: string;
  readonly onSwitchLocalModel?: () => void;
  readonly tenantId?: string;
}) {
  const t = useT();
  const navigate = useNavigate();
  const params = useParams();
  const tenantId = tenantIdProp ?? params.tenantId ?? "";
  if (!tenantId) return null;

  return (
    <div
      className={cn(
        "rounded-xl border border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] p-4 text-foreground",
        className,
      )}
      data-testid="airgap-cloud-blocked-card"
      role="alert"
    >
      <div className="flex items-start gap-3">
        <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg border border-[var(--app-status-warning-border)] bg-background/70 text-[var(--app-status-warning-text)]">
          <Icon icon={LockIcon} size={16} />
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-sm font-semibold text-foreground">
            {t(m.cloudBlockedTitle)}
          </p>
          <p className="mt-1 text-xs leading-5 text-muted-foreground">
            {t(m.cloudBlockedDescription)}
          </p>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            {onSwitchLocalModel ? (
              <Button
                data-testid="airgap-switch-local-model"
                onClick={onSwitchLocalModel}
                size="compact"
                tone="primary"
              >
                <Icon icon={AiChipIcon} size={14} />
                <span>{t(m.cloudBlockedSwitchLocal)}</span>
              </Button>
            ) : null}
            <Button
              data-testid="airgap-open-local-models"
              onClick={() =>
                void navigate(
                  `/t/${encodeURIComponent(tenantId)}/settings/models`,
                )
              }
              size="compact"
              tone={onSwitchLocalModel ? "secondary" : "primary"}
            >
              <span>{t(m.cloudBlockedOpenModels)}</span>
              <Icon icon={ArrowRight01Icon} size={13} />
            </Button>
            <Button
              onClick={() =>
                void navigate(
                  `/t/${encodeURIComponent(tenantId)}/settings/system?tab=network`,
                )
              }
              size="compact"
              tone="ghost"
            >
              <span>{t(m.cloudBlockedInspectNetwork)}</span>
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}

export default AirgapCloudBlockedCard;
