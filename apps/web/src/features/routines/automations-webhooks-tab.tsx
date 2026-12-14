import { ArrowUpRight01Icon } from "@hugeicons/core-free-icons";
import { Link } from "react-router";

import { Icon } from "@/components/ui/icon";
import { WebhooksManagementSection } from "@/features/webhooks/webhooks-management-section";
import { useT } from "@/i18n/use-translation";

import { routinesHubMessages as m } from "./routines-page.messages";

export default function AutomationsWebhooksTab({
  tenantId,
}: {
  readonly tenantId: string;
}) {
  const t = useT();
  const appsWebhooksHref = `/t/${encodeURIComponent(tenantId)}/apps?tab=webhooks`;

  return (
    <div className="flex flex-col gap-3" data-testid="automations-webhooks-tab">
      <div className="flex justify-end">
        <Link
          className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          to={appsWebhooksHref}
        >
          <span>{t(m.webhooksManageInApps)}</span>
          <Icon icon={ArrowUpRight01Icon} size={12} />
        </Link>
      </div>
      <WebhooksManagementSection tenantId={tenantId} />
    </div>
  );
}
