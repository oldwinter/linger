import { lazy, Suspense, useState } from "react";
import { Button } from "@/components/ui/button";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import { desktopLocalVaults } from "../desktop-bridge";
import type { Target } from "./model";
import { impactMessages as m } from "./impact.messages";

const ImpactPanel = lazy(() => import("./panel"));

export function SourceImpact({
  tenantId,
  target,
  className,
}: {
  tenantId: string;
  target?: Target;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const t = useT();
  if (!desktopLocalVaults()?.readSource) return null;
  return (
    <div
      className={cn(
        "min-w-0 space-y-2 py-2 text-sm text-foreground",
        className,
      )}
    >
      <Button
        size="compact"
        tone="ghost"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        type="button"
      >
        {t(target ? m.entry : m.overview)}
      </Button>
      {open && (
        <Suspense fallback={<p role="status">{t(commonMessages.loading)}</p>}>
          <ImpactPanel
            tenantId={tenantId}
            target={target}
            onClose={() => setOpen(false)}
          />
        </Suspense>
      )}
    </div>
  );
}
