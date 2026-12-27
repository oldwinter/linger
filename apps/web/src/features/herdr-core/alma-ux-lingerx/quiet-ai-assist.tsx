import {
  Cancel01Icon,
  RefreshIcon,
  SparklesIcon,
} from "@hugeicons/core-free-icons";
import { memo, useCallback, useEffect, useRef, useState } from "react";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";

import type { HerdrCoreClient } from "../api";
import { herdrCoreUxMessages as ux } from "./herdr-core-ux.messages";
import { isAbortError } from "./wave-3a-capabilities";
import {
  isNonRetryableHttpError,
  isUnsupportedEndpointError,
} from "./wave-3b-helpers";

const lastViewedAtBySession = new Map<string, number>();

export function resetRecapAwayTrackerForTest(): void {
  lastViewedAtBySession.clear();
}

export interface RecapStripProps {
  readonly client: HerdrCoreClient;
  readonly address: string;
  readonly createdMs?: number;
  readonly enabled: boolean;
}

/**
 * Quiet, dismissible 1-2 sentence "Welcome back" recap strip (A3B.3).
 * Lazily reads `GET /recap` on terminal open/return, silently renders nothing
 * when ineligible or unsupported (404/501), and supports on-demand refresh
 * via `POST /recap`.
 */
export const RecapStrip = memo(function RecapStrip({
  client,
  address,
  createdMs,
  enabled,
}: RecapStripProps) {
  const t = useT();
  const [summary, setSummary] = useState<string>("");
  const [dismissed, setDismissed] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [unsupported, setUnsupported] = useState(false);

  const epochRef = useRef(0);
  const activeControllerRef = useRef<AbortController | null>(null);
  const refreshBusyRef = useRef(false);

  useEffect(() => {
    epochRef.current += 1;
    const epoch = epochRef.current;
    activeControllerRef.current?.abort();
    activeControllerRef.current = null;
    refreshBusyRef.current = false;
    setSummary("");
    setDismissed(false);
    setRefreshing(false);
    setUnsupported(false);

    if (!enabled || typeof client.getRecap !== "function") {
      return;
    }

    const sessionKey = `${client.computerId}:${client.transportMode}:${address}:${String(createdMs ?? "")}`;
    const prevSeenMs = lastViewedAtBySession.get(sessionKey);
    const awaySeconds =
      typeof prevSeenMs === "number"
        ? Math.max(0, Math.floor((Date.now() - prevSeenMs) / 1_000))
        : undefined;

    const controller = new AbortController();
    activeControllerRef.current = controller;

    void client
      .getRecap(
        {
          address,
          ...(awaySeconds !== undefined ? { away_seconds: awaySeconds } : {}),
        },
        controller.signal,
      )
      .then((res) => {
        if (epochRef.current !== epoch || controller.signal.aborted) return;
        const text =
          res?.eligible && typeof res.summary === "string"
            ? res.summary.trim()
            : "";
        setSummary(text);
      })
      .catch((error: unknown) => {
        if (
          epochRef.current !== epoch ||
          controller.signal.aborted ||
          isAbortError(error)
        ) {
          return;
        }
        if (
          isUnsupportedEndpointError(error) ||
          isNonRetryableHttpError(error)
        ) {
          setUnsupported(true);
        }
        setSummary("");
      })
      .finally(() => {
        if (activeControllerRef.current === controller) {
          activeControllerRef.current = null;
        }
      });

    return () => {
      lastViewedAtBySession.set(sessionKey, Date.now());
      epochRef.current += 1;
      activeControllerRef.current?.abort();
      controller.abort();
      activeControllerRef.current = null;
      refreshBusyRef.current = false;
    };
  }, [
    address,
    client,
    client.computerId,
    client.transportMode,
    createdMs,
    enabled,
  ]);

  const handleRefresh = useCallback(async () => {
    if (
      refreshBusyRef.current ||
      unsupported ||
      typeof client.generateRecap !== "function"
    ) {
      return;
    }
    const epoch = epochRef.current;
    refreshBusyRef.current = true;
    activeControllerRef.current?.abort();
    const controller = new AbortController();
    activeControllerRef.current = controller;
    setRefreshing(true);

    try {
      const res = await client.generateRecap(
        { address, force: true },
        controller.signal,
      );
      if (epochRef.current !== epoch || controller.signal.aborted) return;
      const text =
        res?.eligible && typeof res.summary === "string"
          ? res.summary.trim()
          : "";
      if (text) {
        setSummary(text);
        setDismissed(false);
      }
    } catch (error: unknown) {
      if (isAbortError(error)) return;
      if (epochRef.current === epoch && isUnsupportedEndpointError(error)) {
        setUnsupported(true);
        setSummary("");
      }
    } finally {
      if (activeControllerRef.current === controller) {
        activeControllerRef.current = null;
        refreshBusyRef.current = false;
        setRefreshing(false);
      }
    }
  }, [address, client, unsupported]);

  if (!enabled || unsupported || dismissed || !summary) {
    return null;
  }

  return (
    <div
      className="flex shrink-0 items-start justify-between gap-2 rounded-xl border border-border bg-muted/40 px-3 py-2 text-xs"
      data-testid="herdr-recap-strip"
      role="status"
    >
      <div className="flex min-w-0 flex-1 items-start gap-2">
        <Icon
          className="mt-0.5 shrink-0 text-muted-foreground"
          icon={SparklesIcon}
          size={13}
        />
        <div className="min-w-0 flex-1">
          <span className="font-medium text-foreground">
            {t(ux.recapStripTitle)}
          </span>
          <p className="mt-0.5 leading-snug text-foreground/90 [overflow-wrap:anywhere]">
            {summary}
          </p>
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-1">
        {typeof client.generateRecap === "function" ? (
          <button
            aria-label={t(ux.recapRefreshAction)}
            className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
            data-testid="herdr-recap-refresh"
            disabled={refreshing}
            onClick={() => void handleRefresh()}
            title={t(ux.recapRefreshAction)}
            type="button"
          >
            <Icon icon={RefreshIcon} size={12} />
          </button>
        ) : null}
        <button
          aria-label={t(ux.recapDismissAction)}
          className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          data-testid="herdr-recap-dismiss"
          data-voice-close=""
          onClick={() => setDismissed(true)}
          title={t(ux.recapDismissAction)}
          type="button"
        >
          <Icon icon={Cancel01Icon} size={12} />
        </button>
      </div>
    </div>
  );
});

export interface QuickReplyChipsProps {
  readonly client: HerdrCoreClient;
  readonly address: string;
  readonly createdMs?: number;
  readonly turnKey: string;
  readonly enabled: boolean;
  readonly onFillDraft: (text: string) => void;
}

/**
 * 0-3 concise user-voiced quick reply chips rendered above the composer ONLY
 * on completed/idle turns (never when blocked / awaiting approval). Clicking
 * a chip ONLY fills the draft without auto-sending (omits `data-voice-risk`)
 * and preserves staged quote cards intact.
 */
export const QuickReplyChips = memo(function QuickReplyChips({
  client,
  address,
  createdMs,
  turnKey,
  enabled,
  onFillDraft,
}: QuickReplyChipsProps) {
  const t = useT();
  const [replies, setReplies] = useState<readonly string[]>([]);
  const [dismissed, setDismissed] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [unsupported, setUnsupported] = useState(false);

  const epochRef = useRef(0);
  const activeControllerRef = useRef<AbortController | null>(null);
  const busyRef = useRef(false);
  const unsupportedRef = useRef(false);

  const fetchReplies = useCallback(
    async (isManual: boolean) => {
      if (
        !enabled ||
        unsupportedRef.current ||
        typeof client.suggestReplies !== "function"
      ) {
        return;
      }
      if (isManual && busyRef.current) return;
      const epoch = epochRef.current;
      busyRef.current = true;
      activeControllerRef.current?.abort();
      const controller = new AbortController();
      activeControllerRef.current = controller;
      if (isManual) setRefreshing(true);

      try {
        const res = await client.suggestReplies({ address }, controller.signal);
        if (epochRef.current !== epoch || controller.signal.aborted) return;
        const items = Array.isArray(res?.replies)
          ? res.replies
              .map((entry) => entry.trim())
              .filter((entry) => entry.length > 0)
              .slice(0, 3)
          : [];
        setReplies(items);
        if (isManual && items.length > 0) {
          setDismissed(false);
        }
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
          setReplies([]);
        }
      } finally {
        if (activeControllerRef.current === controller) {
          activeControllerRef.current = null;
          busyRef.current = false;
          setRefreshing(false);
        }
      }
    },
    [address, client, enabled],
  );

  // Reset unsupported/non-retryable flag ONLY when target session identity changes,
  // never on turnKey / v2.items.length changes.
  useEffect(() => {
    unsupportedRef.current = false;
    setUnsupported(false);
  }, [address, client.computerId, client.transportMode, createdMs]);

  useEffect(() => {
    epochRef.current += 1;
    activeControllerRef.current?.abort();
    activeControllerRef.current = null;
    busyRef.current = false;
    setDismissed(false);
    setRefreshing(false);

    if (
      !enabled ||
      unsupportedRef.current ||
      typeof client.suggestReplies !== "function"
    ) {
      setReplies([]);
      return;
    }

    void fetchReplies(false);

    return () => {
      epochRef.current += 1;
      activeControllerRef.current?.abort();
      activeControllerRef.current = null;
      busyRef.current = false;
    };
  }, [
    address,
    client,
    client.computerId,
    client.transportMode,
    createdMs,
    enabled,
    fetchReplies,
    turnKey,
  ]);

  if (!enabled || unsupported || dismissed || replies.length === 0) {
    return null;
  }

  return (
    <div
      aria-label={t(ux.quickRepliesLabel)}
      className="flex min-w-0 flex-wrap items-center gap-1.5"
      data-testid="herdr-quick-replies-bar"
      role="group"
    >
      {replies.map((replyText, idx) => (
        <button
          className="inline-flex max-w-full items-center rounded-full border border-border bg-card px-2.5 py-1 text-left text-[11px] font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          data-testid={`herdr-quick-reply-chip-${idx}`}
          key={`${idx}-${replyText}`}
          onClick={() => onFillDraft(replyText)}
          type="button"
        >
          <span className="truncate">{replyText}</span>
        </button>
      ))}
      <div className="flex shrink-0 items-center gap-0.5">
        <button
          aria-label={t(ux.quickRepliesRefreshAction)}
          className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
          data-testid="herdr-quick-replies-refresh"
          disabled={refreshing}
          onClick={() => void fetchReplies(true)}
          title={t(ux.quickRepliesRefreshAction)}
          type="button"
        >
          <Icon icon={RefreshIcon} size={11} />
        </button>
        <button
          aria-label={t(ux.quickRepliesDismissAction)}
          className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          data-testid="herdr-quick-replies-dismiss"
          data-voice-close=""
          onClick={() => setDismissed(true)}
          title={t(ux.quickRepliesDismissAction)}
          type="button"
        >
          <Icon icon={Cancel01Icon} size={11} />
        </button>
      </div>
    </div>
  );
});
