import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { upstreamAttributionMessages as m } from "./attribution.messages";
import {
  UPSTREAM_LINGER_COPYRIGHT,
  UPSTREAM_LINGER_LICENSE_URL,
  UPSTREAM_LINGER_LOGO_SRC,
  UPSTREAM_LINGER_NAME,
} from "./constants";

/** Renders the unmodified original upstream Linger mark (dark tile + amber dot). */
export function UpstreamLingerMark({
  className,
  decorative = false,
}: {
  readonly className?: string;
  readonly decorative?: boolean;
}) {
  return (
    <img
      alt={decorative ? "" : UPSTREAM_LINGER_NAME}
      aria-hidden={decorative || undefined}
      className={cn("shrink-0 select-none", className)}
      data-upstream-linger-logo="true"
      draggable={false}
      src={UPSTREAM_LINGER_LOGO_SRC}
    />
  );
}

/** Compact upstream attribution for hero headers without dangling inline separators. */
export function UpstreamAttributionInline({
  className,
}: {
  readonly className?: string;
}) {
  const t = useT();
  return (
    <div
      className={cn(
        "flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-xs text-muted-foreground",
        className,
      )}
      data-upstream-attribution="inline"
    >
      <span className="inline-flex items-center gap-1.5 font-medium text-foreground/85">
        <UpstreamLingerMark className="size-4 rounded-sm" decorative />
        <span>{t(m.poweredByLinger)}</span>
      </span>
      <span>{UPSTREAM_LINGER_COPYRIGHT}</span>
    </div>
  );
}

/** Restrained footer attribution for login, local-launch, and error shells. */
export function UpstreamAttributionFooter({
  className,
}: {
  readonly className?: string;
}) {
  const t = useT();
  return (
    <div
      className={cn(
        "inline-flex flex-col items-center justify-center gap-1 text-xs text-muted-foreground sm:flex-row sm:flex-wrap sm:gap-x-2",
        className,
      )}
      data-upstream-attribution="footer"
    >
      <span className="inline-flex items-center gap-1.5">
        <UpstreamLingerMark className="size-4 rounded-sm" decorative />
        <span>{t(m.poweredByLinger)}</span>
      </span>
      <span aria-hidden="true" className="hidden sm:inline">
        &middot;
      </span>
      <span className="inline-flex flex-wrap items-center justify-center gap-x-2 gap-y-1">
        <span>{UPSTREAM_LINGER_COPYRIGHT}</span>
        <span aria-hidden="true">&middot;</span>
        <a
          className="underline-offset-2 transition-colors hover:text-foreground hover:underline focus-visible:rounded-sm focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          href={UPSTREAM_LINGER_LICENSE_URL}
          rel="noopener noreferrer"
          target="_blank"
        >
          {t(m.licenseLinkShort)}
        </a>
      </span>
    </div>
  );
}
