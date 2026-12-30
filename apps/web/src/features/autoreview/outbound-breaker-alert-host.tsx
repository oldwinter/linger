import type { AutoReviewClient } from "./api";
import { OutboundBreakerAlertBanner } from "./outbound-breaker-alert-banner";
import {
  useAutoreviewClient,
  useAutoreviewOverview,
  useResetOutboundBreaker,
} from "./queries";

export interface OutboundBreakerAlertHostProps {
  readonly tenantId: string;
  readonly computerId: string;
  /** Optional typed client override for embedded hosts or unit tests. */
  readonly client?: AutoReviewClient;
}

/**
 * Renders the hoisted outbound circuit-breaker alert banner directly from the
 * shared Auto-review query cache without reserving vertical space when no
 * alerts are active.
 */
export function OutboundBreakerAlertHost(props: OutboundBreakerAlertHostProps) {
  return (
    <OutboundBreakerAlertHostBody
      key={`${props.tenantId}:${props.computerId}`}
      {...props}
    />
  );
}

function OutboundBreakerAlertHostBody({
  client: clientOverride,
  computerId,
  tenantId,
}: OutboundBreakerAlertHostProps) {
  const client = useAutoreviewClient(tenantId, computerId, clientOverride);
  const { overview } = useAutoreviewOverview(client, tenantId, computerId);
  const breakerReset = useResetOutboundBreaker({
    client,
    computerId,
    tenantId,
  });

  const alerts = overview?.circuit_breaker_alerts ?? [];
  if (!client || alerts.length === 0) return null;

  return (
    <OutboundBreakerAlertBanner
      alerts={alerts}
      isResetting={breakerReset.isResetting}
      onResetAll={breakerReset.resetAll}
      onResetTarget={breakerReset.resetTarget}
      resetError={breakerReset.resetError}
    />
  );
}
