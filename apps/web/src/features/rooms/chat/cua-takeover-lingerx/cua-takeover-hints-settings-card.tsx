import { Delete02Icon, SparklesIcon } from "@hugeicons/core-free-icons";
import { useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import type { CuaTakeoverHintEntry } from "@/features/open-kitchen/open-kitchen-types";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { cuaHumanTakeoverMessages as m } from "./cua-human-takeover.messages";
import { normalizeCuaTakeoverHints } from "./cua-human-takeover-model";
import {
  clearAllCuaTakeoverHints,
  deleteCuaTakeoverHint,
  listCuaTakeoverHints,
} from "./cua-human-takeover-store";

export interface CuaTakeoverHintsSettingsCardProps {
  readonly interactive: boolean;
}

/**
 * On-demand viewer and 1-click removal list for local `.linger-cua-hints.json`
 * workaround memories inside Settings › Tools › Computer Use (#44).
 */
export function CuaTakeoverHintsSettingsCard({
  interactive,
}: CuaTakeoverHintsSettingsCardProps) {
  const t = useT();
  const [expanded, setExpanded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [hints, setHints] = useState<readonly CuaTakeoverHintEntry[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const busyRef = useRef(false);

  async function loadHints() {
    if (!interactive || busyRef.current) return;
    busyRef.current = true;
    setLoading(true);
    setHints([]);
    setError(null);
    try {
      const res = await listCuaTakeoverHints();
      if (!res?.ok) {
        setError(t(m.hintsLoadError));
        return;
      }
      setHints(normalizeCuaTakeoverHints(res.hints));
    } catch {
      setError(t(m.hintsLoadError));
    } finally {
      busyRef.current = false;
      setLoading(false);
    }
  }

  function handleToggle() {
    if (!expanded) {
      setExpanded(true);
      void loadHints();
    } else {
      setExpanded(false);
      setError(null);
    }
  }

  async function handleDelete(hintId: string) {
    if (!interactive || busyRef.current) return;
    busyRef.current = true;
    setBusyId(hintId);
    setError(null);
    try {
      const res = await deleteCuaTakeoverHint(hintId);
      if (!res?.ok) {
        setError(t(m.hintsDeleteError));
        return;
      }
      setHints((prev) =>
        Array.isArray(res.hints)
          ? normalizeCuaTakeoverHints(res.hints)
          : prev.filter((item) => item.id !== hintId),
      );
    } catch {
      setError(t(m.hintsDeleteError));
    } finally {
      busyRef.current = false;
      setBusyId(null);
    }
  }

  async function handleClearAll() {
    if (!interactive || busyRef.current) return;
    busyRef.current = true;
    setBusyId("__all__");
    setError(null);
    try {
      const res = await clearAllCuaTakeoverHints();
      if (!res?.ok) {
        setError(t(m.hintsDeleteError));
        return;
      }
      setHints(
        Array.isArray(res.hints) ? normalizeCuaTakeoverHints(res.hints) : [],
      );
    } catch {
      setError(t(m.hintsDeleteError));
    } finally {
      busyRef.current = false;
      setBusyId(null);
    }
  }

  return (
    <div
      className="min-w-0 max-w-full overflow-hidden border-t border-border/60 px-4 py-3"
      data-testid="cua-takeover-hints-settings"
    >
      <div className="flex min-w-0 max-w-full flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 basis-48 items-center gap-2.5">
          <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted/65 text-foreground/80">
            <Icon icon={SparklesIcon} size={15} />
          </span>
          <div className="min-w-0 flex-1">
            <p className="text-xs font-medium text-foreground">
              {expanded
                ? t(m.hintsManageToggleHide)
                : t(m.hintsManageToggleShow)}
            </p>
            <p className="mt-0.5 text-[11px] leading-4 text-muted-foreground">
              {t(m.hintsManageDescription)}
            </p>
          </div>
        </div>
        <Button
          aria-expanded={expanded}
          data-testid="cua-takeover-hints-toggle"
          data-voice-close={expanded ? "" : undefined}
          disabled={!interactive || loading || busyId !== null}
          onClick={handleToggle}
          size="compact"
          tone="secondary"
        >
          {expanded ? t(m.hintsManageToggleHide) : t(m.hintsManageToggleShow)}
        </Button>
      </div>

      {expanded ? (
        <div
          className="mt-3 min-w-0 max-w-full space-y-2 sm:pl-10"
          data-testid="cua-takeover-hints-panel"
        >
          {loading ? (
            <p className="text-xs text-muted-foreground" role="status">
              {t(m.hintsLoading)}
            </p>
          ) : null}

          {error ? (
            <p className="text-xs text-app-danger" role="alert">
              {error}
            </p>
          ) : null}

          {!loading && !error && hints.length === 0 ? (
            <p
              className="text-xs text-muted-foreground"
              data-testid="cua-takeover-hints-empty"
            >
              {t(m.hintsEmpty)}
            </p>
          ) : null}

          {!loading && hints.length > 0 ? (
            <>
              <ul className="min-w-0 max-w-full space-y-1.5">
                {hints.map((entry) => {
                  const appLabel = entry.appName || entry.appBundleId;
                  const showingBundleId =
                    !entry.appName && Boolean(entry.appBundleId);
                  return (
                    <li
                      className="flex min-w-0 max-w-full items-start justify-between gap-2.5 overflow-hidden rounded-lg border border-border/70 bg-muted/25 px-2.5 py-2 text-xs"
                      data-testid={`cua-takeover-hint-row-${entry.id}`}
                      key={entry.id}
                    >
                      <div className="min-w-0 max-w-full flex-1">
                        {appLabel || entry.windowTitlePattern ? (
                          <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5">
                            {appLabel ? (
                              <span
                                className={cn(
                                  "min-w-0 max-w-full rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground break-words [overflow-wrap:anywhere]",
                                  showingBundleId && "break-all",
                                )}
                              >
                                {appLabel}
                              </span>
                            ) : null}
                            {entry.windowTitlePattern ? (
                              <span className="min-w-0 max-w-full break-words [overflow-wrap:anywhere] text-[11px] text-muted-foreground">
                                {entry.windowTitlePattern}
                              </span>
                            ) : null}
                          </div>
                        ) : null}
                        {entry.conciseHint ? (
                          <p className="mt-1 min-w-0 max-w-full break-words [overflow-wrap:anywhere] text-xs text-foreground">
                            {entry.conciseHint}
                          </p>
                        ) : null}
                        {entry.useCount > 0 ? (
                          <p className="mt-0.5 text-[10px] tabular-nums text-muted-foreground">
                            {t(m.hintsUsedCount, { count: entry.useCount })}
                          </p>
                        ) : null}
                      </div>
                      <button
                        aria-label={t(m.hintsDeleteAria, {
                          hint: entry.conciseHint || appLabel || entry.id,
                        })}
                        className="grid size-8 shrink-0 self-start place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-app-danger focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                        data-testid={`cua-takeover-hint-delete-${entry.id}`}
                        data-voice-risk="never"
                        disabled={busyId !== null}
                        onClick={() => void handleDelete(entry.id)}
                        type="button"
                      >
                        <Icon icon={Delete02Icon} size={14} />
                      </button>
                    </li>
                  );
                })}
              </ul>

              {hints.length > 1 ? (
                <div className="flex justify-end">
                  <Button
                    data-testid="cua-takeover-hints-clear-all"
                    data-voice-risk="confirm"
                    disabled={busyId !== null}
                    loading={busyId === "__all__"}
                    onClick={() => void handleClearAll()}
                    size="compact"
                    tone="danger"
                  >
                    {t(m.hintsClearAllAction)}
                  </Button>
                </div>
              ) : null}
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
