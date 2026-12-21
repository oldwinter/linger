import type { ReactNode } from "react";

import { cn } from "@/lib/cn";

/**
 * Inner content container for a Tools sub-page inside `SettingsToolsLayout`.
 * Renders a `<div>` (never a second `<main>`) because `SettingsToolsLayout`
 * already owns the single page `<main>` landmark and scroll viewport.
 */
export function ToolPanelShell({
  actions,
  children,
  className,
  description,
  testId,
  title,
}: {
  readonly actions?: ReactNode;
  readonly children: ReactNode;
  readonly className?: string;
  readonly description?: string;
  readonly testId?: string;
  readonly title: string;
}) {
  return (
    <div
      className={cn(
        "mx-auto flex w-full max-w-(--app-settings-width) flex-col pb-10",
        className,
      )}
      data-testid={testId}
    >
      <header className="space-y-1.5 border-b border-border/70 pb-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h1 className="min-w-0 text-2xl font-medium tracking-tight text-foreground">
            {title}
          </h1>
          {actions ? (
            <div className="flex flex-wrap items-center gap-2">{actions}</div>
          ) : null}
        </div>
        {description ? (
          <p className="text-sm leading-relaxed text-muted-foreground">
            {description}
          </p>
        ) : null}
      </header>
      <div className="mt-6 flex min-w-0 flex-col gap-8">{children}</div>
    </div>
  );
}
