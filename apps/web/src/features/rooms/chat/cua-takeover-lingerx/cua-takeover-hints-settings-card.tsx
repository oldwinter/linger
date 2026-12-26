import { Delete02Icon, SparklesIcon } from "@hugeicons/core-free-icons";
import { useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import type { CuaTakeoverHintEntry } from "@/features/open-kitchen/open-kitchen-types";
import { useT } from "@/i18n/use-translation";

import { cuaHumanTakeoverMessages as m } from "./cua-human-takeover.messages";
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
      if (!res.ok) {
        setError(t(m.hintsLoadError));
        return;
      }
      setHints(Array.isArray(res.hints) ? res.hints : []);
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
      if (!res.ok) {
        setError(t(m.hintsDeleteError));
        return;
      }
      setHints(
        (prev) => res.hints ?? prev.filter((item) => item.id !== hintId),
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
      if (!res.ok) {
        setError(t(m.hintsDeleteError));
        return;
      }
      setHints(res.hints ?? []);
    } catch {
      setError(t(m.hintsDeleteError));
    } finally {
      busyRef.current = false;
      setBusyId(null);
    }
  }

  return (
    <div
      className="border-t border-border/60 px-4 py-3"
      data-testid="cua-takeover-hints-settings"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted/65 text-foreground/80">
            <Icon icon={SparklesIcon} size={15} />
          </span>
          <div className="min-w-0">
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
          className="mt-3 space-y-2 pl-10"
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
              <ul className="space-y-1.5">
                {hints.map((entry) => (
                  <li
                    className="flex items-start justify-between gap-2 rounded-lg border border-border/70 bg-muted/25 px-2.5 py-2 text-xs"
                    data-testid={`cua-takeover-hint-row-${entry.id}`}
                    key={entry.id}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                          {entry.appName || entry.appBundleId}
                        </span>
                        {entry.windowTitlePattern ? (
                          <span className="truncate text-[11px] text-muted-foreground">
                            {entry.windowTitlePattern}
                          </span>
                        ) : null}
                      </div>
                      <p className="mt-1 text-xs text-foreground">
                        {entry.conciseHint}
                      </p>
                      {entry.useCount > 0 ? (
                        <p className="mt-0.5 text-[10px] tabular-nums text-muted-foreground">
                          {t(m.hintsUsedCount, { count: entry.useCount })}
                        </p>
                      ) : null}
                    </div>
                    <button
                      aria-label={t(m.hintsDeleteAria, {
                        hint: entry.conciseHint,
                      })}
                      className="grid size-8 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-app-danger focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                      data-testid={`cua-takeover-hint-delete-${entry.id}`}
                      data-voice-risk="never"
                      disabled={busyId !== null}
                      onClick={() => void handleDelete(entry.id)}
                      type="button"
                    >
                      <Icon icon={Delete02Icon} size={14} />
                    </button>
                  </li>
                ))}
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
