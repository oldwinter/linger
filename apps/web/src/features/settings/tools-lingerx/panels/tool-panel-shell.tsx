import { createContext, useContext, type ReactNode } from "react";

import { cn } from "@/lib/cn";

const ToolPanelEmbeddedContext = createContext(false);

/**
 * Marks nested `ToolPanelShell` instances as embedded inside a parent
 * `SettingsPage` (such as `ComputersPage` tabs) so they render an `<h2>`
 * section header instead of duplicating the page's top-level `<h1>`.
 */
export function ToolPanelEmbeddedProvider({
  children,
}: {
  readonly children: ReactNode;
}) {
  return (
    <ToolPanelEmbeddedContext value={true}>{children}</ToolPanelEmbeddedContext>
  );
}

/**
 * Inner content container for a Tools sub-page inside `SettingsToolsLayout`
 * or an embedded Settings tab. Renders a `<div>` (never a second `<main>`)
 * because the host layout owns the single page `<main>` landmark.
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
  const embedded = useContext(ToolPanelEmbeddedContext);
  const HeadingTag = embedded ? "h2" : "h1";
  return (
    <div
      className={cn(
        "mx-auto flex w-full max-w-(--app-settings-width) flex-col pb-10",
        embedded && "pb-0",
        className,
      )}
      data-testid={testId}
    >
      <header className="space-y-1.5 border-b border-border/70 pb-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <HeadingTag
            className={cn(
              "min-w-0 font-medium tracking-tight text-foreground",
              embedded ? "text-lg" : "text-2xl",
            )}
          >
            {title}
          </HeadingTag>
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
