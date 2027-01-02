import { InformationCircleIcon } from "@hugeicons/core-free-icons";
import {
  type ComponentProps,
  type HTMLAttributes,
  type ReactNode,
  useId,
} from "react";

import { Icon } from "@/components/ui/icon";
import { Hint } from "@/features/local-computer/computer-hint";
import { cn } from "@/lib/cn";

// Every Settings page is built from these pieces so the pages share one width,
// one heading, one section heading, one card and one status badge. A page that
// needs a variation changes it here for all of them rather than restyling its
// own copy.

export const SETTINGS_PAGE_WIDTHS = {
  reading: 680,
  wide: 832,
} as const;

export type SettingsPageWidth = keyof typeof SETTINGS_PAGE_WIDTHS;

/**
 * One Settings page: shared width (`832px` wide default for untouched pages and
 * hubs, or `680px` reading opt-in via `width="reading"`) and bottom spacing,
 * and, when `title` is given, the page heading, optional `tabs` and a body
 * whose sections sit `gap-8` apart; heading, tabs and body are `mt-6` apart.
 */
export function SettingsPage({
  actions,
  children,
  className,
  embedded = false,
  tabs,
  title,
  width = "wide",
  ...props
}: Omit<HTMLAttributes<HTMLElement>, "title"> & {
  actions?: ReactNode;
  embedded?: boolean;
  tabs?: ReactNode;
  title?: string;
  width?: SettingsPageWidth;
}) {
  const containerClassName = cn(
    "mx-auto flex w-full max-w-(--app-settings-width) flex-col pb-10",
    width === "reading" ? "settings-page-reading" : "settings-page-wide",
    className,
  );
  const content =
    title === undefined ? (
      children
    ) : embedded ? (
      <>
        {actions ? (
          <div className="flex flex-wrap items-center justify-end gap-2">
            {actions}
          </div>
        ) : null}
        <SettingsPageBody tabs={tabs}>{children}</SettingsPageBody>
      </>
    ) : (
      <>
        <SettingsPageHeader actions={actions} title={title} />
        <SettingsPageBody tabs={tabs}>{children}</SettingsPageBody>
      </>
    );

  // Settings owns the scrolling, so a page never nests a second bar.
  if (embedded) {
    return (
      <div
        {...props}
        className={containerClassName}
        data-settings-width={width}
      >
        {content}
      </div>
    );
  }

  return (
    <main {...props} className={containerClassName} data-settings-width={width}>
      {content}
    </main>
  );
}

/** What follows the page title: optional tabs, then the sections. */
export function SettingsPageBody({
  children,
  tabs,
}: {
  children: ReactNode;
  tabs?: ReactNode;
}) {
  return (
    <>
      {tabs ? <div className="mt-6">{tabs}</div> : null}
      <div className="mt-6 flex min-w-0 flex-col gap-8">{children}</div>
    </>
  );
}

/** The page title with optional actions on its right. */
export function SettingsPageHeader({
  actions,
  title,
}: {
  actions?: ReactNode;
  title: string;
}) {
  return (
    <header>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="min-w-0 text-2xl text-foreground">{title}</h1>
        {actions ? (
          <div className="flex flex-wrap items-center gap-2">{actions}</div>
        ) : null}
      </div>
    </header>
  );
}

/**
 * A titled group of cards. The title names the section for assistive tech
 * unless an `aria-label` gives it a fuller name.
 */
export function SettingsSection({
  actions,
  children,
  className,
  description,
  hint,
  meta,
  title,
  ...props
}: Omit<ComponentProps<"section">, "title"> & {
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
  description?: ReactNode;
  hint?: string;
  meta?: ReactNode;
  title: string;
}) {
  const headingId = useId();
  return (
    <section
      aria-labelledby={props["aria-label"] ? undefined : headingId}
      {...props}
      className={className}
    >
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2 px-1">
        <div className="flex min-w-0 items-center gap-1.5">
          <h2
            className="text-xs font-medium text-muted-foreground"
            id={headingId}
          >
            {title}
          </h2>
          {meta}
          {hint ? (
            <Hint
              align="start"
              className="rounded-full"
              focusable
              placement="top"
              text={hint}
            >
              <span className="inline-flex text-muted-foreground/55 transition-colors hover:text-muted-foreground">
                <Icon icon={InformationCircleIcon} size={13} />
              </span>
            </Hint>
          ) : null}
        </div>
        {actions ? (
          <div className="flex shrink-0 items-center gap-2">{actions}</div>
        ) : null}
        {description ? (
          <p className="w-full text-xs text-muted-foreground">{description}</p>
        ) : null}
      </div>
      <div className="flex flex-col gap-3">{children}</div>
    </section>
  );
}

/** The one Settings card surface, for an element that is not a `div`. */
export const settingsSurfaceClassName = "rounded-2xl bg-card shadow-outline";

/** The card surface whose direct children are split by hairlines. */
export const settingsCardClassName = `divide-inset ${settingsSurfaceClassName}`;

/** The one Settings card; its direct children are split by hairlines unless `divided` is false. */
export function SettingsCard({
  children,
  className,
  divided = true,
  ...props
}: ComponentProps<"div"> & { divided?: boolean }) {
  return (
    <div
      {...props}
      className={cn(
        divided ? settingsCardClassName : settingsSurfaceClassName,
        className,
      )}
    >
      {children}
    </div>
  );
}

/**
 * A card row with an optional selector, icon, label and description
 * left of its control, and an optional `footer` below for notes, meters and
 * errors. Compact controls (switches, short buttons, compact selects) stay
 * inline on the right on mobile (`390px` HIG) while wide controls wrap cleanly
 * onto a second line.
 */
export function SettingRow({
  children,
  className,
  controlLayout = "auto",
  description,
  footer,
  label,
  leading,
  selector,
  ...props
}: ComponentProps<"div"> & {
  controlLayout?: "auto" | "stacked";
  description?: ReactNode;
  footer?: ReactNode;
  label: ReactNode;
  leading?: ReactNode;
  selector?: ReactNode;
}) {
  return (
    <div {...props} className={cn("px-4 py-3", className)}>
      <div
        className={cn(
          "flex min-h-8 gap-x-3 gap-y-2.5",
          controlLayout === "stacked"
            ? "flex-col sm:flex-row sm:items-center sm:justify-between"
            : "flex-wrap items-center justify-between sm:flex-nowrap",
        )}
        data-setting-row-layout={controlLayout}
      >
        <div
          className={cn(
            "flex min-w-0 flex-1 items-center gap-3",
            controlLayout === "auto" ? "basis-44" : undefined,
          )}
        >
          {selector}
          {leading ? (
            <span className="flex size-8 shrink-0 items-center justify-center text-foreground/70">
              {leading}
            </span>
          ) : null}
          <div className="min-w-0 flex-1">
            <p className="min-w-0 text-sm font-medium text-foreground [overflow-wrap:anywhere]">
              {label}
            </p>
            {description ? (
              <p className="mt-0.5 min-w-0 text-xs text-muted-foreground [overflow-wrap:anywhere]">
                {description}
              </p>
            ) : null}
          </div>
        </div>
        {children ? (
          <div className="flex min-w-0 max-w-full shrink-0 flex-wrap items-center gap-2">
            {children}
          </div>
        ) : null}
      </div>
      {footer}
    </div>
  );
}

/**
 * A short state on a Settings surface. There is no success tone: a thing that
 * works says nothing, and only what needs the owner's attention is coloured.
 */
export function SettingsStatusBadge({
  children,
  className,
  tone = "neutral",
  ...props
}: ComponentProps<"span"> & { tone?: "danger" | "neutral" | "warning" }) {
  return (
    <span
      {...props}
      className={cn(
        "inline-flex h-6 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-xs font-medium",
        tone === "warning"
          ? "bg-[var(--app-status-warning-surface)] text-app-warning"
          : tone === "danger"
            ? "bg-[var(--app-status-danger-surface)] text-app-danger"
            : "bg-muted text-muted-foreground",
        className,
      )}
    >
      {children}
    </span>
  );
}
