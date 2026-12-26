import { Button } from "@/components/ui/button";
import { useT } from "@/i18n/use-translation";
import { compactAriaTarget } from "@/lib/aria-target";

import { herdrCoreUxMessages as ux } from "./alma-ux-lingerx/herdr-core-ux.messages";
import { herdrCoreMessages as m } from "./herdr-core.messages";
import { HerdrCoreStatusPill } from "./status-pill";
import { terminalIdentity } from "./terminal-project";
import { terminalDisplayName } from "./tree";
import type { HerdrCoreTerminal } from "./types";

const PREVIEW_LIMIT = 5;

/** Shows the first few terminals alongside the empty project's launcher. */
export function RunningTerminalsPreview({
  coreId,
  terminals,
  attachLabel,
  onAttach,
  onViewAll,
}: {
  readonly coreId?: string | null;
  readonly terminals: readonly HerdrCoreTerminal[];
  readonly attachLabel: string;
  readonly onAttach: (term: HerdrCoreTerminal) => void;
  readonly onViewAll: () => void;
}) {
  const t = useT();
  if (!terminals.length) return null;
  return (
    <section className="w-full max-w-xl rounded-xl border border-border bg-card p-4 shadow-xs">
      <h3 className="text-xs font-semibold text-foreground tabular-nums">
        {t(m.launchRunningTerminalsHeading)} ({terminals.length})
      </h3>
      <ul className="mt-2.5 flex flex-col gap-1.5">
        {terminals.slice(0, PREVIEW_LIMIT).map((term) => {
          const displayName = terminalDisplayName(term);
          const safeDisplayName = compactAriaTarget(displayName);
          return (
            <li
              className="flex items-center justify-between gap-2 rounded-lg border border-border/80 bg-app-surface px-2.5 py-2"
              key={terminalIdentity(coreId, term)}
            >
              <div className="flex min-w-0 flex-1 items-center gap-2">
                <span className="truncate font-mono text-xs text-foreground">
                  {displayName}
                </span>
                <HerdrCoreStatusPill terminal={term} compact />
              </div>
              <Button
                aria-label={
                  safeDisplayName
                    ? t(ux.attachTerminalTarget, {
                        action: attachLabel,
                        target: safeDisplayName,
                      })
                    : undefined
                }
                onClick={() => onAttach(term)}
                size="compact"
                tone="secondary"
                type="button"
              >
                {attachLabel}
              </Button>
            </li>
          );
        })}
      </ul>
      {terminals.length > PREVIEW_LIMIT ? (
        <Button
          className="mt-2 w-full"
          onClick={onViewAll}
          size="compact"
          tone="ghost"
          type="button"
        >
          {t(m.launchViewAllTerminals, {
            count: terminals.length - PREVIEW_LIMIT,
          })}
        </Button>
      ) : null}
    </section>
  );
}
