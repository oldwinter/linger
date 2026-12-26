import {
  Alert01Icon,
  CheckmarkCircle02Icon,
  RefreshIcon,
} from "@hugeicons/core-free-icons";
import { memo, useCallback, useEffect, useRef, useState } from "react";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import type { HerdrCoreClient } from "../api";
import type { HerdrCoreLandedResponse } from "../types";
import { herdrCoreUxMessages as ux } from "./herdr-core-ux.messages";
import { isAbortError } from "./wave-3a-capabilities";
import {
  isNonRetryableHttpError,
  isUnsupportedEndpointError,
} from "./wave-3b-helpers";

export interface WorktreeLandedBadgeProps {
  readonly client: HerdrCoreClient;
  readonly cwd: string;
  readonly branch?: string;
  readonly base?: string;
  readonly address: string;
  readonly simple: boolean;
  readonly enabled: boolean;
}

/**
 * Zero-Object-Write "Landed" status badge mounted in `WorktreeDiffStepInView`
 * header bar (A3B.4). Strictly static (zero pulsing/breathing dots), resets
 * cleanly on terminal/machine switch, silently skips on 404/501, and offers a
 * read-only manual refresh check omitting `data-voice-risk`.
 */
export const WorktreeLandedBadge = memo(function WorktreeLandedBadge({
  client,
  cwd,
  branch,
  base,
  address,
  simple,
  enabled,
}: WorktreeLandedBadgeProps) {
  const t = useT();
  const [result, setResult] = useState<HerdrCoreLandedResponse | null>(null);
  const [checking, setChecking] = useState(false);
  const [unsupported, setUnsupported] = useState(false);

  const epochRef = useRef(0);
  const activeControllerRef = useRef<AbortController | null>(null);
  const busyRef = useRef(false);
  const unsupportedRef = useRef(false);

  const runCheck = useCallback(
    async (isManual: boolean) => {
      if (
        !enabled ||
        !cwd.trim() ||
        unsupportedRef.current ||
        typeof client.checkLanded !== "function"
      ) {
        return;
      }
      if (isManual && busyRef.current) return;

      const epoch = epochRef.current;
      busyRef.current = true;
      activeControllerRef.current?.abort();
      const controller = new AbortController();
      activeControllerRef.current = controller;
      setChecking(true);

      try {
        const res = await client.checkLanded(
          {
            cwd: cwd.trim(),
            ...(branch?.trim() ? { branch: branch.trim() } : {}),
            ...(base?.trim() ? { base: base.trim() } : {}),
          },
          controller.signal,
        );
        if (epochRef.current !== epoch || controller.signal.aborted) return;
        setResult(res);
      } catch (error: unknown) {
        if (isAbortError(error)) return;
        if (epochRef.current === epoch) {
          if (
            isUnsupportedEndpointError(error) ||
            isNonRetryableHttpError(error)
          ) {
            unsupportedRef.current = true;
            setUnsupported(true);
          }
          setResult(null);
        }
      } finally {
        if (activeControllerRef.current === controller) {
          activeControllerRef.current = null;
          busyRef.current = false;
          setChecking(false);
        }
      }
    },
    [base, branch, client, cwd, enabled],
  );

  useEffect(() => {
    epochRef.current += 1;
    activeControllerRef.current?.abort();
    activeControllerRef.current = null;
    busyRef.current = false;
    unsupportedRef.current = false;
    setResult(null);
    setChecking(false);
    setUnsupported(false);

    if (!enabled || !cwd.trim() || typeof client.checkLanded !== "function") {
      return;
    }

    void runCheck(false);

    return () => {
      epochRef.current += 1;
      activeControllerRef.current?.abort();
      activeControllerRef.current = null;
      busyRef.current = false;
    };
  }, [
    address,
    base,
    branch,
    client,
    client.computerId,
    client.transportMode,
    cwd,
    enabled,
    runCheck,
  ]);

  if (!enabled || unsupported || !result) {
    return null;
  }

  const isLanded =
    Boolean(result.landed) ||
    result.status === "merged" ||
    result.status === "squashed";
  const conflictCount = Array.isArray(result.conflict_files)
    ? result.conflict_files.length
    : 0;
  const showDivergedExpert =
    !simple && result.status === "diverged" && conflictCount > 0;

  if (!isLanded && !showDivergedExpert) {
    return null;
  }

  const targetBase = result.base?.trim() || "main";
  const badgeText = isLanded
    ? simple
      ? t(ux.landedBadgeSimple)
      : result.status === "squashed"
        ? t(ux.landedBadgeSquashedExpert, { base: targetBase })
        : t(ux.landedBadgeMergedExpert, { base: targetBase })
    : t(ux.landedBadgeDivergedExpert, { count: conflictCount });

  const tooltip = simple
    ? badgeText
    : conflictCount > 0 && Array.isArray(result.conflict_files)
      ? `${badgeText}: ${result.conflict_files.slice(0, 4).join(", ")}`
      : badgeText;

  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[11px] font-medium",
        isLanded
          ? "border-[var(--app-status-success-border)] bg-[var(--app-status-success-surface)] text-[var(--app-status-success-text)]"
          : "border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] text-[var(--app-status-warning-text)]",
      )}
      data-landed-status={result.status}
      data-testid="worktree-landed-badge"
      title={tooltip}
    >
      <Icon
        className="shrink-0"
        icon={isLanded ? CheckmarkCircle02Icon : Alert01Icon}
        size={11}
      />
      <span className="truncate">{badgeText}</span>
      <button
        aria-label={t(ux.landedRefreshAction)}
        className="inline-flex shrink-0 items-center justify-center rounded p-0.5 opacity-75 transition-colors hover:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
        data-testid="worktree-landed-refresh"
        disabled={checking}
        onClick={() => void runCheck(true)}
        title={t(ux.landedRefreshAction)}
        type="button"
      >
        <Icon icon={RefreshIcon} size={10} />
      </button>
    </span>
  );
});
