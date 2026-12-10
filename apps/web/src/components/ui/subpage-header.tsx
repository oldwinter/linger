import { ArrowLeft01Icon } from "@hugeicons/core-free-icons";
import type { ReactNode } from "react";
import { Link } from "react-router";

import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/cn";

export interface SubpageHeaderProps {
  /** Destination route for the top-left Back link. */
  backTo: string;
  /** Visible label for the top-left Back link. */
  backLabel: string;
  /** Primary page heading rendered inside `<h1>`. */
  title: ReactNode;
  /** Optional muted subtitle rendered below the heading. */
  description?: ReactNode;
  /** Optional right-aligned actions rendered opposite the heading block. */
  actions?: ReactNode;
  /** Optional small eyebrow label rendered above the heading. */
  eyebrow?: ReactNode;
  /** Optional leading control rendered beside the Back link (e.g. mobile sidebar trigger). */
  leading?: ReactNode;
  /** Optional additional classes for the `<header>` container. */
  className?: string;
}

/**
 * Reusable Town subpage header: top-left ghost Back link with `ArrowLeft01Icon`,
 * consistent H1 typography, optional eyebrow and muted description, and a
 * right-aligned actions slot.
 */
export function SubpageHeader({
  backTo,
  backLabel,
  title,
  description,
  actions,
  eyebrow,
  leading,
  className,
}: SubpageHeaderProps) {
  return (
    <header className={cn("flex flex-col gap-3", className)}>
      <div className="flex items-center gap-2">
        {leading}
        <Link
          className={cn(
            "inline-flex min-h-8 items-center gap-1.5 rounded-md px-2 py-1 text-sm text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            leading ? "sm:-ml-2" : "-ml-2",
          )}
          to={backTo}
        >
          <Icon className="shrink-0" icon={ArrowLeft01Icon} size={15} />
          <span>{backLabel}</span>
        </Link>
      </div>
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
        <div className="min-w-0 flex-1 space-y-1.5">
          {eyebrow ? (
            <p className="text-xs font-medium tracking-wide text-app-muted">
              {eyebrow}
            </p>
          ) : null}
          <h1 className="text-2xl font-semibold tracking-tight text-app-ink">
            {title}
          </h1>
          {description ? (
            <p className="text-sm leading-6 text-app-muted">{description}</p>
          ) : null}
        </div>
        {actions ? (
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            {actions}
          </div>
        ) : null}
      </div>
    </header>
  );
}
