import { Orbit01Icon } from "@hugeicons/core-free-icons";
import { useInRouterContext, useNavigate, useParams } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { aboutSettingsMessages as m } from "@/features/settings/about-settings.messages";
import { useT } from "@/i18n/use-translation";

function AboutEvolutionAtlasButtonInner() {
  const t = useT();
  const navigate = useNavigate();
  const { tenantId } = useParams();
  if (!tenantId) return null;
  return (
    <Button
      data-testid="about-open-evolution-atlas"
      onClick={() => {
        void navigate(`/t/${encodeURIComponent(tenantId)}/evolution`);
      }}
      size="compact"
      tone="secondary"
    >
      <Icon icon={Orbit01Icon} size={14} />
      <span>{t(m.evolutionAtlas)}</span>
    </Button>
  );
}

/**
 * Restrained Hero CTA mounted inside Settings › About on both Web and Desktop.
 * Safely no-ops when rendered outside a Router (e.g. isolated unit tests).
 */
export function AboutEvolutionAtlasButton() {
  const inRouter = useInRouterContext();
  if (!inRouter) return null;
  return <AboutEvolutionAtlasButtonInner />;
}
