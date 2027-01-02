import type { components } from "@linger/wire-contracts/teamhub-public/types";
import { queryOptions, type QueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";

import {
  desktopPinnedCards,
  MAX_DESKTOP_PINNED_CARD_WINDOWS,
  type DesktopPinnedCardState,
  type DesktopPinnedCardWindowView,
} from "@/app/desktop-shell";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import {
  TeamHubError,
  type TeamHubClient,
} from "@/features/teamhub/teamhub-client";

import {
  isPlainRecord,
  normalizeWidget,
  normalizeWidgetList,
} from "./pinned-widget-normalize";

export type PinnedWidget = components["schemas"]["PinnedWidget"];
export type PinnedWidgetListResponse =
  components["schemas"]["PinnedWidgetListResponse"];
export type PinnedWidgetSizePreset =
  components["schemas"]["PinnedWidgetSizePreset"];
export type PinnedWidgetSummary = components["schemas"]["PinnedWidgetSummary"];
export type PinnedWidgetSummaryMetric =
  components["schemas"]["PinnedWidgetSummaryMetric"];
export type CreatePinnedWidgetRequest =
  components["schemas"]["CreatePinnedWidgetRequest"];
export type UpdatePinnedWidgetRequest =
  components["schemas"]["UpdatePinnedWidgetRequest"];

export const MAX_PINNED_WIDGETS = 20;
export const MAX_DESKTOP_PINNED_WIDGETS = MAX_DESKTOP_PINNED_CARD_WINDOWS;
export const MAX_PINNED_WIDGET_HTML_BYTES = 128 * 1024;
export const MAX_PINNED_WIDGET_TITLE_CHARS = 120;

export type PinnedWidgetErrorKey =
  | "widgetLimit"
  | "desktopLimit"
  | "payloadTooLarge"
  | "sensitiveSummary"
  | "sourceNotFound"
  | "notFound"
  | "unavailable"
  | "generic";

export function pinnedWidgetsPath(tenantId: string): string {
  return `/t/${encodeURIComponent(tenantId)}/library/pinned-cards`;
}

export function pinnedWidgetsQueryKey(tenantId: string) {
  return ["teamhub", "pinned-widgets", tenantId] as const;
}

function safePositiveInt(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 1
    ? Math.trunc(value)
    : fallback;
}

function safeNonNegativeInt(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.trunc(value)
    : fallback;
}

export async function listPinnedWidgets(
  client: Pick<TeamHubClient, "api">,
  tenantId: string,
  signal?: AbortSignal,
): Promise<PinnedWidgetListResponse> {
  const raw = await teamHubData(
    client.api.GET("/v0/tenants/{tenantId}/pinned-widgets", {
      params: { path: { tenantId } },
      signal,
    }),
  );
  const record = isPlainRecord(raw) ? raw : undefined;
  const items = normalizeWidgetList(record?.items);
  const desktopPinnedFallback = items.filter(
    (item) => item.desktop_pinned,
  ).length;
  return {
    desktop_pinned_count: safeNonNegativeInt(
      record?.desktop_pinned_count,
      desktopPinnedFallback,
    ),
    items,
    max_desktop_pinned: safePositiveInt(
      record?.max_desktop_pinned,
      MAX_DESKTOP_PINNED_WIDGETS,
    ),
    max_widgets: safePositiveInt(record?.max_widgets, MAX_PINNED_WIDGETS),
  };
}

export function pinnedWidgetsQueryOptions(
  client: Pick<TeamHubClient, "api">,
  tenantId: string,
) {
  return queryOptions({
    queryKey: pinnedWidgetsQueryKey(tenantId),
    queryFn: ({ signal }) => listPinnedWidgets(client, tenantId, signal),
    staleTime: 60_000,
    retry: false,
  });
}

export async function createPinnedWidget(
  client: Pick<TeamHubClient, "api">,
  tenantId: string,
  body: CreatePinnedWidgetRequest,
): Promise<PinnedWidget> {
  const created = normalizeWidget(
    await teamHubData(
      client.api.POST("/v0/tenants/{tenantId}/pinned-widgets", {
        params: { path: { tenantId } },
        body,
      }),
    ),
  );
  if (!created) {
    throw new Error("Pinned widget creation returned no payload.");
  }
  return created;
}

export async function updatePinnedWidget(
  client: Pick<TeamHubClient, "api">,
  tenantId: string,
  widgetId: string,
  body: UpdatePinnedWidgetRequest,
): Promise<PinnedWidget> {
  const updated = normalizeWidget(
    await teamHubData(
      client.api.PATCH("/v0/tenants/{tenantId}/pinned-widgets/{widgetId}", {
        params: { path: { tenantId, widgetId } },
        body,
      }),
    ),
  );
  if (!updated) {
    throw new Error("Pinned widget update returned no payload.");
  }
  return updated;
}

export async function deletePinnedWidget(
  client: Pick<TeamHubClient, "api">,
  tenantId: string,
  widgetId: string,
  expected?: string,
): Promise<void> {
  await client.api.DELETE("/v0/tenants/{tenantId}/pinned-widgets/{widgetId}", {
    params: {
      path: { tenantId, widgetId },
      query: expected ? { expected_updated_at: expected } : undefined,
    },
  });
}

const utf8Encoder = new TextEncoder();

export function utf8ByteLength(value: string): number {
  return utf8Encoder.encode(value).byteLength;
}

/** Strips ASCII control characters, collapses whitespace, and caps at 120 runes. */
export function normalizePinnedWidgetTitle(
  raw: string,
  fallback: string,
): string {
  const cleaned = raw
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001F\u007F]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  const base = cleaned || fallback;
  return Array.from(base).slice(0, MAX_PINNED_WIDGET_TITLE_CHARS).join("");
}

/** Finds an existing pinned card corresponding to an inline chat HTML fragment. */
export function findMatchingPinnedWidget(
  items: readonly PinnedWidget[],
  sourceRoomId: string,
  sourceMessageId: string,
  title: string,
  html: string,
): PinnedWidget | undefined {
  const sameMessage = items.filter(
    (item) =>
      item.source_room_id === sourceRoomId &&
      item.source_message_id === sourceMessageId,
  );
  if (sameMessage.length === 0) return undefined;
  const exactHtml = sameMessage.find((item) => item.html_fragment === html);
  if (exactHtml) return exactHtml;
  const normalized = normalizePinnedWidgetTitle(title, "");
  if (normalized) {
    const byTitle = sameMessage.find(
      (item) => normalizePinnedWidgetTitle(item.title, "") === normalized,
    );
    if (byTitle) return byTitle;
  }
  return undefined;
}

export function upsertPinnedWidgetInCache(
  queryClient: QueryClient,
  tenantId: string,
  widget: PinnedWidget,
): void {
  const safeWidget = normalizeWidget(widget);
  if (!safeWidget) return;
  queryClient.setQueryData<PinnedWidgetListResponse>(
    pinnedWidgetsQueryKey(tenantId),
    (current) => {
      const prevItems = normalizeWidgetList(current?.items);
      const exists = prevItems.some((item) => item.id === safeWidget.id);
      const nextItems = exists
        ? prevItems.map((item) =>
            item.id === safeWidget.id ? safeWidget : item,
          )
        : [safeWidget, ...prevItems];
      const desktopPinnedCount = nextItems.filter(
        (item) => item.desktop_pinned,
      ).length;
      return {
        items: nextItems,
        max_widgets: safePositiveInt(current?.max_widgets, MAX_PINNED_WIDGETS),
        max_desktop_pinned: safePositiveInt(
          current?.max_desktop_pinned,
          MAX_DESKTOP_PINNED_WIDGETS,
        ),
        desktop_pinned_count: desktopPinnedCount,
      };
    },
  );
}

export function removePinnedWidgetFromCache(
  queryClient: QueryClient,
  tenantId: string,
  widgetId: string,
): void {
  queryClient.setQueryData<PinnedWidgetListResponse>(
    pinnedWidgetsQueryKey(tenantId),
    (current) => {
      if (!current) return current;
      const prevItems = normalizeWidgetList(current.items);
      const nextItems = prevItems.filter((item) => item.id !== widgetId);
      return {
        ...current,
        items: nextItems,
        desktop_pinned_count: nextItems.filter((item) => item.desktop_pinned)
          .length,
      };
    },
  );
}

export function describePinnedWidgetError(
  error: unknown,
): PinnedWidgetErrorKey {
  if (!(error instanceof TeamHubError)) {
    return "generic";
  }
  const code = error.code?.toUpperCase() ?? "";
  if (error.status === 413 || code === "PAYLOAD_TOO_LARGE") {
    return "payloadTooLarge";
  }
  if (error.status === 422 || code === "SENSITIVE_SUMMARY_BLOCKED") {
    return "sensitiveSummary";
  }
  if (error.status === 409) {
    if (code === "DESKTOP_PIN_LIMIT_REACHED") return "desktopLimit";
    if (code === "PINNED_WIDGET_LIMIT_REACHED") return "widgetLimit";
  }
  if (error.status === 404) {
    if (code === "SOURCE_MESSAGE_NOT_FOUND") return "sourceNotFound";
    if (code === "PINNED_WIDGET_NOT_FOUND") return "notFound";
  }
  if (error.status === 503 || code === "SERVICE_UNAVAILABLE") {
    return "unavailable";
  }
  return "generic";
}

export interface DesktopPinnedCardsSnapshot {
  readonly available: boolean;
  readonly maxWindows: number;
  readonly items: readonly DesktopPinnedCardWindowView[];
  readonly byWidgetId: ReadonlyMap<string, DesktopPinnedCardWindowView>;
}

const EMPTY_DESKTOP_MAP: ReadonlyMap<string, DesktopPinnedCardWindowView> =
  new Map();

/** Subscribes safely to LingerX Desktop's isolated floating-card window state. */
export function useDesktopPinnedCardsState(): DesktopPinnedCardsSnapshot {
  const api = desktopPinnedCards();
  const [state, setState] = useState<DesktopPinnedCardState>({
    maxWindows: MAX_DESKTOP_PINNED_CARD_WINDOWS,
    items: [],
  });

  useEffect(() => {
    if (!api) return;
    let active = true;
    const unsubscribe = api.onChange((next) => {
      if (active) setState(next);
    });
    void api
      .list()
      .then((initial) => {
        if (active && initial) setState(initial);
      })
      .catch(() => {
        // Ignore transient bridge errors; user-triggered actions report feedback inline.
      });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [api]);

  if (!api) {
    return {
      available: false,
      maxWindows: MAX_DESKTOP_PINNED_CARD_WINDOWS,
      items: [],
      byWidgetId: EMPTY_DESKTOP_MAP,
    };
  }

  const byWidgetId = new Map<string, DesktopPinnedCardWindowView>();
  for (const item of state.items) {
    byWidgetId.set(item.widgetId, item);
  }
  return {
    available: true,
    maxWindows: state.maxWindows || MAX_DESKTOP_PINNED_CARD_WINDOWS,
    items: state.items,
    byWidgetId,
  };
}
