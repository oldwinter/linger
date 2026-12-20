import { useT } from "@/i18n/use-translation";

import { resolveCalmStatusMessage } from "./calm-status-lingerx.messages";
import {
  resolveCalmStatusClassName,
  sanitizeCalmStatusLabel,
  type CalmStatusSize,
  type CalmStatusTone,
} from "./calm-status-model";

export interface CalmStatusDotProps {
  readonly tone: CalmStatusTone;
  readonly size?: CalmStatusSize;
  readonly halo?: boolean;
  readonly srLabel?: string | null;
  readonly announceDefaultLabel?: boolean;
  readonly className?: string;
  readonly "data-testid"?: string;
}

/**
 * Calm, zero-pulse semantic status indicator dot.
 * Renders a single empty `<span>` root with `aria-hidden="true"` by default so
 * parent buttons with full accessible labels never double-announce and layout
 * selectors (`firstElementChild`, `toHaveTextContent("")`) remain intact.
 * When `srLabel` or `announceDefaultLabel` is supplied, renders as
 * `role="img"` with a sanitized `aria-label`.
 */
export function CalmStatusDot({
  announceDefaultLabel = false,
  className,
  "data-testid": testId,
  halo,
  size = "xs",
  srLabel,
  tone,
}: CalmStatusDotProps) {
  const t = useT();
  const label =
    (srLabel ? sanitizeCalmStatusLabel(srLabel) : "") ||
    (announceDefaultLabel ? t(resolveCalmStatusMessage(tone)) : "");

  return (
    <span
      aria-hidden={label ? undefined : "true"}
      aria-label={label || undefined}
      className={resolveCalmStatusClassName(tone, size, halo, className)}
      data-calm-status={tone}
      data-testid={testId}
      role={label ? "img" : undefined}
    />
  );
}
