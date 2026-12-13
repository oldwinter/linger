import {
  ArrowDown01Icon,
  ArrowUp01Icon,
  SquareLock02Icon,
} from "@hugeicons/core-free-icons";
import { useState } from "react";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";

import { crewProactiveMessages as em } from "./crew-proactive.messages";
import { CREW_JADE_TEXT_STYLE } from "./crew-styles";

/**
 * Concise, accurate, layered data-scope disclosure shown BEFORE manual
 * diagnosis starts and inside Settings › My Rules proactive check controls.
 *
 * Strictly reflects real server & runtime behavior:
 * - Selected Life Wheel areas narrow recommendations; diagnosis still sees
 *   helpers, groups, scenarios, and structured usage records across areas
 *   (including task titles, goals, feedback notes, and pause reasons).
 * - Chat message text, attachments, Wiki text, and private memory text are not
 *   scanned.
 * - Configured model may be processed by an external provider, diagnosis
 *   records are kept by the system, and proactive checks can be turned off.
 * - Never promises 100% offline execution, selected-area-only transmission, or
 *   fixed deletion deadlines.
 */
export function CrewDataScopeNotice({
  variant,
}: {
  readonly variant: "diagnose" | "proactive";
}) {
  const t = useT();
  const [expanded, setExpanded] = useState(false);

  return (
    <div
      className="space-y-2 rounded-xl border border-border/70 bg-muted/30 px-3.5 py-2.5 text-xs leading-relaxed text-muted-foreground"
      data-crew-data-scope={variant}
      data-testid={`crew-data-scope-notice-${variant}`}
    >
      <div className="flex items-start gap-2">
        <span className="mt-0.5 shrink-0" style={CREW_JADE_TEXT_STYLE}>
          <Icon icon={SquareLock02Icon} size={13} />
        </span>
        <div className="min-w-0 flex-1 space-y-1.5 [overflow-wrap:anywhere]">
          <p>
            {variant === "proactive"
              ? t(em.dataScopeSummaryProactive)
              : t(em.dataScopeSummaryDiagnose)}
          </p>
          <button
            aria-expanded={expanded}
            className="inline-flex items-center gap-1 rounded-md text-xs font-medium transition-colors hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
            data-testid={`crew-data-scope-toggle-${variant}`}
            data-voice-close={expanded ? "" : undefined}
            onClick={() => setExpanded((current) => !current)}
            style={CREW_JADE_TEXT_STYLE}
            type="button"
          >
            <span>
              {expanded
                ? t(em.dataScopeHideDetails)
                : t(em.dataScopeShowDetails)}
            </span>
            <Icon icon={expanded ? ArrowUp01Icon : ArrowDown01Icon} size={13} />
          </button>
        </div>
      </div>

      {expanded ? (
        <ul
          className="list-disc space-y-1 border-t border-border/70 pt-2 pl-6 text-xs text-muted-foreground"
          data-testid={`crew-data-scope-details-${variant}`}
        >
          <li className="[overflow-wrap:anywhere]">
            {t(em.dataScopeDetailSent)}
          </li>
          <li className="[overflow-wrap:anywhere]">
            {t(em.dataScopeDetailNotScanned)}
          </li>
          <li className="[overflow-wrap:anywhere]">
            {t(em.dataScopeDetailModelRetention)}
          </li>
        </ul>
      ) : null}
    </div>
  );
}
