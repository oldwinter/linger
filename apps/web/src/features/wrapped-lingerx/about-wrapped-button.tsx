import { SparklesIcon } from "@hugeicons/core-free-icons";
import { useInRouterContext, useNavigate, useParams } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { aboutSettingsMessages } from "@/features/settings/about-settings.messages";
import { useT } from "@/i18n/use-translation";

function AboutWrappedButtonInner() {
  const t = useT();
  const navigate = useNavigate();
  const { tenantId } = useParams();
  if (!tenantId) return null;
  return (
    <Button
      data-testid="about-open-wrapped"
      onClick={() => {
        void navigate(`/t/${encodeURIComponent(tenantId)}/wrapped`);
      }}
      size="compact"
      tone="secondary"
    >
      <Icon icon={SparklesIcon} size={14} />
      <span>{t(aboutSettingsMessages.wrapped)}</span>
    </Button>
  );
}

/**
 * Restrained Hero CTA mounted beside Evolution Atlas inside Settings › About on
 * both Web and Desktop. Safely no-ops outside a Router in isolated unit tests.
 */
export function AboutWrappedButton() {
  const inRouter = useInRouterContext();
  if (!inRouter) return null;
  return <AboutWrappedButtonInner />;
}
