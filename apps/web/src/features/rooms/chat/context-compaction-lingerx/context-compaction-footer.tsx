import { useEffect, useRef, useState } from "react";
import {
  useIsMutating,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";

import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import type { TeamHubRoomAgentContextTelemetry } from "@/features/teamhub/teamhub-types";
import { useT, useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  roomContextTelemetryQueryKey,
  roomMessagesQueryKey,
} from "../../room-queries";
import { compactionKeys } from "./use-pi-threshold";
import { contextCompactionMessages as m } from "./context-compaction.messages";

import { cooldownCopy } from "./cooldown-copy";

const presets = [0, 60, 75, 85] as const;
type Preset = (typeof presets)[number];
const supported = new Set(["pi", "claude", "codex", "antigravity"]);

interface Props {
  client: TeamHubClient;
  tenantId: string;
  roomId: string;
  sideChatId?: string;
  entry: TeamHubRoomAgentContextTelemetry & { cooldownUntil?: number };
  working: boolean;
  inspectingThreshold: boolean;
}

export function ContextCompactionFooter(props: Props) {
  const t = useT();
  if (props.entry.can_manage_compaction !== true) {
    return props.entry.can_manage_compaction === false ? (
      <p className="mt-3 border-t border-border pt-3 text-[11px] leading-4 text-muted-foreground">
        {t(m.readOnly)}
      </p>
    ) : null;
  }
  return <CompactionControls {...props} />;
}

function CompactionControls({
  client,
  tenantId,
  roomId,
  sideChatId,
  entry,
  working,
  inspectingThreshold,
}: Props) {
  const t = useT();
  const cache = useQueryClient();
  const copy = cooldownCopy(useTranslation().language);
  const until = entry.cooldownUntil ?? 0;
  const [expired, setExpired] = useState(0);
  useEffect(() => {
    if (!until) return;
    const timeout = setTimeout(
      () => setExpired(until),
      Math.max(0, until - Date.now()),
    );
    return () => clearTimeout(timeout);
  }, [until]);
  const used = entry.last_usage?.context_used_tokens;
  const windowSize = entry.context_window;
  const remaining =
    entry.availability === "exact" &&
    windowSize &&
    windowSize > 0 &&
    used != null &&
    used >= 0 &&
    used <= windowSize &&
    used >= windowSize * 0.9
      ? windowSize - used
      : undefined;
  const room = sideChatId ?? roomId;
  const agent = entry.agent_actor_id;
  const scopeKey = `${tenantId}:${room}:${agent}`;
  const inFlightScopesRef = useRef<Set<string>>(new Set());
  const activeLockScopeRef = useRef<string | null>(null);
  const lockTokenRef = useRef(0);
  useEffect(() => {
    const inFlightScopes = inFlightScopesRef.current;
    return () => {
      lockTokenRef.current += 1;
      inFlightScopes.delete(scopeKey);
      if (activeLockScopeRef.current === scopeKey) {
        activeLockScopeRef.current = null;
      }
    };
  }, [scopeKey]);
  const runtime = entry.runtime_type;
  const pi = runtime === "pi";
  const available = supported.has(runtime ?? "");
  const hasWindow = Boolean(entry.context_window && entry.model);
  const { mutationKey, inspectKey } = compactionKeys(tenantId, room, entry);
  const pending = useIsMutating({ mutationKey }) > 0;
  const request = (action: "compact" | "configure", percent?: Preset) =>
    teamHubData(
      client.api.POST("/v0/rooms/{roomId}/context-compact", {
        params: { path: { roomId: room } },
        body: {
          action,
          agent_actor_id: agent,
          ...(action !== "compact" && entry.model
            ? { model: entry.model }
            : {}),
          ...(percent !== undefined ? { threshold_percent: percent } : {}),
        },
      }),
    );
  const selected = pi
    ? entry.threshold_percent
    : (entry.threshold_percent ?? 0);
  const update = useMutation({
    mutationKey,
    networkMode: "always",
    retry: false,
    mutationFn: (percent: Preset | "compact") =>
      percent === "compact"
        ? request("compact")
        : request("configure", percent),
    onSuccess: async (result) => {
      if (result.status === "configured" && pi) {
        cache.setQueryData(inspectKey, result);
        return;
      }
      if (result.status !== "compacted" && result.status !== "configured")
        return;
      if (pi && result.status === "compacted")
        cache.setQueryData<{ cooldownUntil?: number }>(inspectKey, (current) =>
          current?.cooldownUntil === until
            ? { ...current, cooldownUntil: 0 }
            : current,
        );
      await Promise.all([
        cache.invalidateQueries({
          queryKey: roomContextTelemetryQueryKey(tenantId, roomId, sideChatId),
        }),
        ...(result.status === "compacted"
          ? [
              cache.invalidateQueries({
                queryKey: roomMessagesQueryKey(tenantId, room),
              }),
            ]
          : []),
      ]);
    },
    onSettled: () => {
      if (activeLockScopeRef.current) {
        inFlightScopesRef.current.delete(activeLockScopeRef.current);
        activeLockScopeRef.current = null;
      }
    },
  });
  const status = update.data?.status;
  const paused = pi && until > expired && until > Date.now();
  const disabled = working || pending || !available;
  const canSet = hasWindow && (!pi || selected !== undefined);
  function triggerUpdate(target: Preset | "compact") {
    if (disabled || inFlightScopesRef.current.has(scopeKey)) return;
    if (
      target !== "compact" &&
      (!canSet || inspectingThreshold || selected === target)
    ) {
      return;
    }
    const lockedScope = scopeKey;
    const token = lockTokenRef.current + 1;
    lockTokenRef.current = token;
    inFlightScopesRef.current.add(lockedScope);
    activeLockScopeRef.current = lockedScope;
    const release = () => {
      if (lockTokenRef.current === token) {
        inFlightScopesRef.current.delete(lockedScope);
        if (activeLockScopeRef.current === lockedScope) {
          activeLockScopeRef.current = null;
        }
      }
    };
    try {
      update.mutate(target, { onSettled: release });
    } catch (error) {
      release();
      throw error;
    }
  }
  function feedback() {
    if (!available) return t(m.unsupported);
    if (status === "unsupported")
      return t(update.variables === "compact" ? m.unsupported : m.noThreshold);
    if (working || status === "busy") return t(m.busy);
    if (update.isError)
      return update.error instanceof TeamHubError
        ? update.error.message
        : t(m.failed);
    switch (status) {
      case "compacted":
        return t(paused ? m.model : m.compacted);
      case "input_arrived":
        return t(m.interrupted);
      case "nothing_to_compact":
        return t(m.nothing);
      case "suspended":
        return t(m.suspended);
      case "unavailable":
        return t(update.variables === "compact" ? m.unavailable : m.failed);
      case "configured":
        return t(m.configured);
      default:
        return t(
          !canSet && !inspectingThreshold
            ? m.noThreshold
            : pi
              ? m.model
              : m.session,
        );
    }
  }
  return (
    <div className="mt-3 space-y-2 border-t border-border pt-3">
      {available && (
        <div className="flex flex-wrap items-center justify-between gap-1.5">
          <span className="font-medium">{t(m.threshold)}</span>
          <div
            role="group"
            aria-label={t(m.threshold)}
            className="flex rounded-lg bg-muted p-0.5"
          >
            {presets.map((value) => (
              <button
                key={value}
                type="button"
                aria-pressed={selected === value}
                className={cn(
                  "h-7 min-w-9 rounded-md px-1.5 text-[11px] font-medium tabular-nums disabled:cursor-not-allowed disabled:opacity-60",
                  selected === value
                    ? "bg-popover text-foreground shadow-sm"
                    : "text-muted-foreground enabled:hover:text-foreground",
                )}
                disabled={disabled || !canSet || inspectingThreshold}
                onClick={() => triggerUpdate(value)}
              >
                {value ? t(m.percent, { value }) : t(m.automatic)}
              </button>
            ))}
          </div>
        </div>
      )}
      {available && (paused || remaining !== undefined) && (
        <div role="note" className="space-y-1 text-xs leading-4">
          {paused && <p>{copy.paused}</p>}
          {remaining !== undefined && (
            <p className="font-medium text-destructive">
              {copy.low(remaining)}
            </p>
          )}
        </div>
      )}
      <button
        type="button"
        disabled={disabled}
        className="h-8 w-full rounded-lg bg-foreground px-3 text-xs font-medium text-background enabled:hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-45"
        onClick={() => triggerUpdate("compact")}
      >
        {pending
          ? t(update.variables === "compact" ? m.compacting : m.saving)
          : paused
            ? copy.retry
            : t(m.compact)}
      </button>
      <p role="status" className="text-[11px] leading-4 text-muted-foreground">
        {feedback()}
      </p>
    </div>
  );
}
