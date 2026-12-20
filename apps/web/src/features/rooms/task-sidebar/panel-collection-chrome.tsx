import type { ReactNode } from "react";

import { Icon, type IconSvgElement } from "@/components/ui/icon";

export function PanelCollectionChrome({
  action,
  icon,
  subtitle,
  title,
}: {
  action?: ReactNode;
  icon: IconSvgElement;
  subtitle?: string;
  title: string;
}) {
  return (
    <header className="shrink-0 bg-app-surface px-3.5 pt-3 pb-2">
      <div className="flex items-center justify-between gap-2">
        <p className="flex min-w-0 items-center gap-2 text-sm font-semibold text-app-ink">
          <Icon className="shrink-0 text-app-muted" icon={icon} size={14} />
          <span className="truncate">{title}</span>
        </p>
        {action ? <div className="shrink-0">{action}</div> : null}
      </div>
      {subtitle ? (
        <p className="mt-0.5 pl-[22px] text-xs leading-4 text-app-muted">
          {subtitle}
        </p>
      ) : null}
    </header>
  );
}
