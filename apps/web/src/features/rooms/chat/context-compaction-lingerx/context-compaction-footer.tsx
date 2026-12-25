import {
  useIsMutating,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useEffect } from "react";

import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import type {
  TeamHubRoomAgentContextTelemetry,
  TeamHubRoomContextTelemetryList,
} from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  roomContextTelemetryQueryKey,
  roomMessagesQueryKey,
} from "../../room-queries";
import { contextCompactionMessages as m } from "./context-compaction.messages";

const presets = [0, 60, 75, 85] as const;
type Preset = (typeof presets)[number];
const supported = new Set(["pi", "claude", "codex", "antigravity"]);

interface Props {
  client: TeamHubClient;
  tenantId: string;
  roomId: string;
  sideChatId?: string;
  entry: TeamHubRoomAgentContextTelemetry;
  working: boolean;
}

export function ContextCompactionFooter({
  client,
  tenantId,
  roomId,
  sideChatId,
  entry,
  working,
}: Props) {
  const t = useT();
  const cache = useQueryClient();
  const room = sideChatId ?? roomId;
  const agent = entry.agent_actor_id;
  const runtime = entry.runtime_type;
  const pi = runtime === "pi";
  const available = supported.has(runtime ?? "");
  const hasWindow = Boolean(entry.context_window && entry.model);
  const mutationKey = ["context-compaction", tenantId, room, agent];
  const pending = useIsMutating({ mutationKey }) > 0;
  const inspectKey = [...mutationKey, "pi", entry.model, entry.context_window];
  const request = (
    action: "compact" | "configure" | "inspect",
    percent?: Preset,
  ) =>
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
  const inspect = useQuery({
    queryKey: inspectKey,
    queryFn: () => request("inspect"),
    enabled:
      pi &&
      entry.pi_threshold_control === true &&
      hasWindow &&
      !working &&
      !pending,
    retry: false,
    networkMode: "always",
    staleTime: 15000,
  });
  const tokens = inspect.data?.compaction_threshold_tokens;
  const selected = pi
    ? inspect.data?.threshold_percent
    : (entry.threshold_percent ?? 0);
  useEffect(() => {
    if (
      !pi ||
      !tokens ||
      selected == null ||
      (tokens === entry.compaction_threshold_tokens &&
        selected === entry.threshold_percent)
    )
      return;
    cache.setQueryData<TeamHubRoomContextTelemetryList>(
      roomContextTelemetryQueryKey(tenantId, roomId, sideChatId),
      (old) =>
        old && {
          ...old,
          items: old.items.map((item) =>
            item.agent_actor_id === agent &&
            item.model === entry.model &&
            item.runtime_type === "pi"
              ? {
                  ...item,
                  threshold_percent: selected,
                  compaction_threshold_tokens: tokens,
                }
              : item,
          ),
        },
    );
  }, [
    agent,
    cache,
    entry.compaction_threshold_tokens,
    entry.model,
    entry.threshold_percent,
    pi,
    roomId,
    selected,
    sideChatId,
    tenantId,
    tokens,
  ]);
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
  });
  const status = update.data?.status;
  const disabled = working || pending || !available;
  const canSet = hasWindow && (!pi || selected !== undefined);
  function feedback() {
    if (!available || status === "unsupported") return t(m.unsupported);
    if (working || status === "busy") return t(m.busy);
    if (update.isError)
      return update.error instanceof TeamHubError
        ? update.error.message
        : t(m.failed);
    switch (status) {
      case "compacted":
        return t(m.compacted);
      case "input_arrived":
        return t(m.interrupted);
      case "nothing_to_compact":
        return t(m.nothing);
      case "unavailable":
        return t(
          update.variables === "compact" ? m.unavailable : m.noThreshold,
        );
      case "configured":
        return t(m.configured);
      default:
        return t(
          !canSet && !inspect.isFetching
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
                disabled={disabled || !canSet || inspect.isFetching}
                onClick={() => {
                  if (!disabled && selected !== value) update.mutate(value);
                }}
              >
                {value ? t(m.percent, { value }) : t(m.automatic)}
              </button>
            ))}
          </div>
        </div>
      )}
      <button
        type="button"
        disabled={disabled}
        className="h-8 w-full rounded-lg bg-foreground px-3 text-xs font-medium text-background enabled:hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-45"
        onClick={() => {
          if (!disabled) update.mutate("compact");
        }}
      >
        {pending
          ? t(update.variables === "compact" ? m.compacting : m.saving)
          : t(m.compact)}
      </button>
      <p role="status" className="text-[11px] leading-4 text-muted-foreground">
        {feedback()}
      </p>
    </div>
  );
}
