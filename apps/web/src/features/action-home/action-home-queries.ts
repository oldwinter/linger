import {
  queryOptions,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPath, useLocation, useNavigate } from "react-router";

import { openOAuthUrl } from "@/features/apps/oauth-popup";
import { needsYouInboxQueryKey as buildNeedsYouInboxQueryKey } from "@/features/rooms/action-center/needs-you-query-key";
import { computeSnoozeUntil } from "@/features/rooms/action-center/use-needs-you-inbox";
import { createRoomCardDecisionController as buildRoomCardDecisionController } from "@/features/rooms/cards/room-card-decision-controller";
import { createSourceJumpState } from "@/features/rooms/source-jump";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import {
  TeamHubError,
  type TeamHubClient,
} from "@/features/teamhub/teamhub-client";
import {
  tenantWorkItemsDashboardQueryPrefix,
  transitionWorkItemRequest,
} from "@/features/work-items/work-item-queries";
import { useT } from "@/i18n/use-translation";

import { actionHomeMessages as m } from "./action-home.messages";
import {
  computeTomorrowMorningIso,
  EMPTY_ACTION_HOME_FEED,
  filterVisibleActionHomeItems,
  localizeActionHomeMuteLabel,
  mergeActionHomeMuteRules,
  normalizeActionHomeFeed,
  normalizeActionHomeMuteRules,
  resolveActionHomeDetailPath,
  resolveActionHomeError,
  unwrapTeamHubError,
} from "./action-home-model";
import {
  actionHomeFeedQueryKey,
  actionHomeMutesQueryKey,
} from "./action-home-query-keys";
import {
  addSessionIgnoredActionId,
  readLocalActionHomeMutes,
  removeLocalActionHomeMute,
  removeSessionIgnoredActionId,
  upsertLocalActionHomeMute,
  useLocalActionHomeMutes,
  useSessionIgnoredActionIds,
  writeLocalActionHomeMutes,
} from "./action-home-mute-store";
import type {
  ActionHomeFeedResponse,
  ActionHomeItem,
  ActionHomeMuteCreateRequest,
  ActionHomeMuteRule,
  ActionHomeReceipt,
  ActionHomeVerbKind,
} from "./types";

const LOOK_AROUND_SUGGESTION_ENDPOINT =
  "/v0/tenants/{tenantId}/agents/{agentId}/look-around/suggestions/{suggestionId}" as const;

export { actionHomeFeedQueryKey, actionHomeMutesQueryKey };

function isUnsupportedStatus(error: unknown): boolean {
  return error instanceof TeamHubError && error.status === 501;
}

export function actionHomeFeedQueryOptions(
  client: TeamHubClient,
  tenantId: string,
  limit = 20,
) {
  return queryOptions<ActionHomeFeedResponse>({
    enabled: Boolean(tenantId),
    queryFn: async () => {
      try {
        const raw = await teamHubData(
          client.api.GET("/v0/tenants/{tenantId}/action-home", {
            params: {
              path: { tenantId },
              query: { limit },
            },
          }),
        );
        return normalizeActionHomeFeed(raw);
      } catch (error) {
        if (isUnsupportedStatus(error)) {
          return EMPTY_ACTION_HOME_FEED;
        }
        throw error;
      }
    },
    queryKey: actionHomeFeedQueryKey(tenantId),
    refetchInterval: 30_000,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: true,
    retry: false,
    staleTime: 10_000,
  });
}

export function actionHomeMutesQueryOptions(
  client: TeamHubClient,
  tenantId: string,
) {
  return queryOptions<readonly ActionHomeMuteRule[]>({
    enabled: Boolean(tenantId),
    queryFn: async () => {
      try {
        const raw = await teamHubData(
          client.api.GET("/v0/tenants/{tenantId}/action-home/mutes", {
            params: { path: { tenantId } },
          }),
        );
        return normalizeActionHomeMuteRules(raw?.items);
      } catch (error) {
        if (isUnsupportedStatus(error)) {
          return [];
        }
        throw error;
      }
    },
    queryKey: actionHomeMutesQueryKey(tenantId),
    retry: false,
    staleTime: 15_000,
  });
}

export interface ActionHomeController {
  readonly busyItemIds: ReadonlySet<string>;
  readonly error: Error | null;
  readonly isLoading: boolean;
  readonly isRefreshing: boolean;
  readonly items: readonly ActionHomeItem[];
  readonly mutedRules: readonly ActionHomeMuteRule[];
  readonly receipt: ActionHomeReceipt | null;
  readonly dismissReceipt: () => void;
  readonly executeVerb: (
    item: ActionHomeItem,
    verbOverride?: ActionHomeVerbKind | "decline",
  ) => Promise<void>;
  readonly ignoreOnce: (item: ActionHomeItem) => Promise<void>;
  readonly muteSimilar: (item: ActionHomeItem) => Promise<void>;
  readonly refresh: () => Promise<void>;
  readonly runUndo: () => Promise<void>;
  readonly undoing: boolean;
}

export function useActionHomeController({
  client,
  limit = 20,
  onNavigate,
  onReviewItem,
  tenantId,
}: {
  readonly client: TeamHubClient;
  readonly limit?: number;
  readonly onNavigate?: () => void;
  readonly onReviewItem?: (item: ActionHomeItem) => boolean;
  readonly tenantId: string;
}): ActionHomeController {
  const t = useT();
  const location = useLocation();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const localMutes = useLocalActionHomeMutes(tenantId);
  const ignoredIds = useSessionIgnoredActionIds(tenantId);

  const [busyItemIds, setBusyItemIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const busyRef = useRef<Set<string>>(new Set());
  const undoPendingRef = useRef(false);
  const [receipt, setReceipt] = useState<ActionHomeReceipt | null>(null);
  const [undoing, setUndoing] = useState(false);

  const feedQuery = useQuery(
    actionHomeFeedQueryOptions(client, tenantId, limit),
  );

  // Sync authoritative server mute list down into local cache when fetched.
  const serverMutes = feedQuery.data?.muted_rules;
  useEffect(() => {
    if (!feedQuery.isSuccess || !Array.isArray(serverMutes)) return;
    writeLocalActionHomeMutes(tenantId, serverMutes);
  }, [feedQuery.isSuccess, serverMutes, tenantId]);

  const invalidateRelated = useCallback(
    async (
      scope:
        | "all"
        | "connector"
        | "decision"
        | "look_around"
        | "mutes"
        | "tracking"
        | "work_item" = "all",
    ) => {
      const invalidations: Promise<void>[] = [
        queryClient.invalidateQueries({
          queryKey: actionHomeFeedQueryKey(tenantId),
        }),
      ];
      if (scope === "all" || scope === "mutes") {
        invalidations.push(
          queryClient.invalidateQueries({
            queryKey: actionHomeMutesQueryKey(tenantId),
          }),
        );
      }
      if (
        scope === "all" ||
        scope === "decision" ||
        scope === "tracking" ||
        scope === "work_item" ||
        scope === "connector"
      ) {
        invalidations.push(
          queryClient.invalidateQueries({
            queryKey: buildNeedsYouInboxQueryKey(tenantId),
          }),
        );
      }
      if (scope === "all" || scope === "look_around" || scope === "work_item") {
        invalidations.push(
          queryClient.invalidateQueries({
            queryKey: tenantWorkItemsDashboardQueryPrefix(tenantId),
          }),
          queryClient.invalidateQueries({
            queryKey: ["teamhub", tenantId, "work-items"],
          }),
        );
      }
      if (scope === "all" || scope === "decision") {
        invalidations.push(
          queryClient.invalidateQueries({
            exact: true,
            queryKey: ["teamhub", tenantId, "rooms"],
          }),
        );
      }
      if (scope === "all" || scope === "look_around") {
        invalidations.push(
          queryClient.invalidateQueries({
            queryKey: ["agent-look-around-suggestions", tenantId],
          }),
        );
      }
      await Promise.all(invalidations);
    },
    [queryClient, tenantId],
  );

  const withBusy = useCallback(
    async (itemId: string, fn: () => Promise<void>) => {
      if (busyRef.current.has(itemId)) return;
      busyRef.current.add(itemId);
      setBusyItemIds(new Set(busyRef.current));
      try {
        await fn();
      } finally {
        busyRef.current.delete(itemId);
        setBusyItemIds(new Set(busyRef.current));
      }
    },
    [],
  );

  const pushReceipt = useCallback((next: Omit<ActionHomeReceipt, "id">) => {
    setReceipt({
      ...next,
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    });
  }, []);

  const dismissReceipt = useCallback(() => {
    setReceipt(null);
  }, []);

  const runUndo = useCallback(async () => {
    if (!receipt?.undo || undoPendingRef.current || undoing) return;
    undoPendingRef.current = true;
    setUndoing(true);
    try {
      await receipt.undo.run();
      await invalidateRelated();
      pushReceipt({
        message: t(m.receiptUndone),
        tone: "neutral",
      });
    } catch (error) {
      const apiError = unwrapTeamHubError(error);
      if (apiError && (apiError.status === 409 || apiError.status === 404)) {
        try {
          await invalidateRelated();
        } catch {
          // Best-effort refresh so stale cards sync even if refetch fails.
        }
        pushReceipt({
          message: t(m.receiptUndoStale),
          tone: "danger",
        });
      } else {
        pushReceipt({
          message: t(m.receiptUndoFailed),
          tone: "danger",
        });
      }
    } finally {
      undoPendingRef.current = false;
      setUndoing(false);
    }
  }, [invalidateRelated, pushReceipt, receipt, t, undoing]);

  const executeVerb = useCallback(
    async (
      item: ActionHomeItem,
      verbOverride?: ActionHomeVerbKind | "decline",
    ) => {
      const verb = verbOverride ?? item.verb_kind;

      // Navigation-only review verbs open in-place when hosted inside Live Center,
      // otherwise jump cleanly to the item's full surface.
      if (verb === "review") {
        if (onReviewItem?.(item)) {
          return;
        }
        const targetPath = resolveActionHomeDetailPath(tenantId, item);
        if (targetPath) {
          onNavigate?.();
          void navigate(targetPath, {
            replace: createPath(location) === targetPath,
            state: createSourceJumpState(),
          });
        }
        return;
      }

      await withBusy(item.id, async () => {
        try {
          // 1. Needs You decision cards (send_draft, approve, decline)
          if (item.decision) {
            const decision = item.decision;
            if (
              verb === "decline" ||
              verb === "approve" ||
              verb === "send_draft"
            ) {
              const controller = buildRoomCardDecisionController({
                client,
                onResolved: async () => {
                  await invalidateRelated("decision");
                },
                roomId: decision.room_id,
                tenantId,
              });
              await controller.decide({
                decision: verb === "decline" ? "deny" : "approve",
                expectedVersion: decision.expected_version,
                messageId: decision.message_id,
                requestId: decision.decision_id,
              });
              pushReceipt({
                detailLink: {
                  label: t(m.openResultLink),
                  to: `/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(decision.room_id)}/chat?message=${encodeURIComponent(decision.message_id)}`,
                },
                message:
                  verb === "decline"
                    ? t(m.receiptDeclined)
                    : verb === "send_draft"
                      ? t(m.receiptDraftSent)
                      : t(m.receiptApproved),
                tone: verb === "decline" ? "neutral" : "success",
              });
              return;
            }
          }

          // 2. Look Around proactive findings (organize, follow_up, new_automation)
          if (item.look_around) {
            const { agent_actor_id: agentId, suggestion_id: suggestionId } =
              item.look_around;
            const promoted = await teamHubData(
              client.api.POST(`${LOOK_AROUND_SUGGESTION_ENDPOINT}/promote`, {
                params: {
                  path: { agentId, suggestionId, tenantId },
                },
              }),
            );
            await invalidateRelated("look_around");
            const createdId = promoted?.work_item_id;
            const detailTo =
              verb === "new_automation"
                ? `/t/${encodeURIComponent(tenantId)}/automations`
                : createdId
                  ? `/t/${encodeURIComponent(tenantId)}/dashboard/${encodeURIComponent(createdId)}`
                  : `/t/${encodeURIComponent(tenantId)}/dashboard`;
            pushReceipt({
              detailLink: {
                label: t(m.openResultLink),
                to: detailTo,
              },
              message:
                verb === "new_automation"
                  ? t(m.receiptLookAroundAutomation)
                  : t(m.receiptLookAroundPromoted),
              tone: "success",
            });
            return;
          }

          // 3. External connector alerts (reconnect)
          if (item.connector && verb === "reconnect") {
            const conn = item.connector;
            if (conn.supports_reauthorization) {
              const reauth =
                await client.createExternalConnectionReauthorization(
                  conn.connection_id,
                  conn.revision,
                );
              const url = reauth.reauthorization_connect_url;
              if (url && openOAuthUrl(url)) {
                pushReceipt({
                  detailLink: {
                    label: t(m.openResultLink),
                    to: `/t/${encodeURIComponent(tenantId)}/apps`,
                  },
                  message: t(m.receiptReconnectStarted, {
                    app: conn.display_name,
                  }),
                  tone: "success",
                });
                await invalidateRelated("connector");
                return;
              }
            }
            onNavigate?.();
            void navigate(`/t/${encodeURIComponent(tenantId)}/apps`);
            pushReceipt({
              message: t(m.receiptReconnectFallback, {
                app: conn.display_name,
              }),
              tone: "neutral",
            });
            return;
          }

          // 4a. Due personal tracking items (archive_done, update_schedule)
          if (item.tracking_item) {
            const tracking = item.tracking_item;
            if (verb === "archive_done") {
              const updated = await teamHubData(
                client.api.POST(
                  "/v0/tenants/{tenantId}/action-home/tracking-items/{trackingItemId}/act",
                  {
                    body: {
                      action: "complete",
                      expected_revision: tracking.revision,
                    },
                    params: {
                      path: {
                        tenantId,
                        trackingItemId: tracking.tracking_item_id,
                      },
                    },
                  },
                ),
              );
              await invalidateRelated("tracking");
              pushReceipt({
                message: t(m.receiptTrackingDone),
                tone: "success",
                undo: {
                  label: t(m.undoAction),
                  run: async () => {
                    await teamHubData(
                      client.api.POST(
                        "/v0/tenants/{tenantId}/action-home/tracking-items/{trackingItemId}/act",
                        {
                          body: {
                            action: "reopen",
                            ...(tracking.due_at
                              ? { due_at: tracking.due_at }
                              : {}),
                            expected_revision: updated.revision,
                          },
                          params: {
                            path: {
                              tenantId,
                              trackingItemId: tracking.tracking_item_id,
                            },
                          },
                        },
                      ),
                    );
                  },
                },
              });
              return;
            }
            if (verb === "update_schedule") {
              const nextDueAt = computeTomorrowMorningIso();
              const updated = await teamHubData(
                client.api.POST(
                  "/v0/tenants/{tenantId}/action-home/tracking-items/{trackingItemId}/act",
                  {
                    body: {
                      action: "reschedule",
                      due_at: nextDueAt,
                      expected_revision: tracking.revision,
                    },
                    params: {
                      path: {
                        tenantId,
                        trackingItemId: tracking.tracking_item_id,
                      },
                    },
                  },
                ),
              );
              await invalidateRelated("tracking");
              pushReceipt({
                message: t(m.receiptTrackingRescheduled),
                tone: "success",
                ...(tracking.due_at
                  ? {
                      undo: {
                        label: t(m.undoAction),
                        run: async () => {
                          await teamHubData(
                            client.api.POST(
                              "/v0/tenants/{tenantId}/action-home/tracking-items/{trackingItemId}/act",
                              {
                                body: {
                                  action: "reschedule",
                                  due_at: tracking.due_at,
                                  expected_revision: updated.revision,
                                },
                                params: {
                                  path: {
                                    tenantId,
                                    trackingItemId: tracking.tracking_item_id,
                                  },
                                },
                              },
                            ),
                          );
                        },
                      },
                    }
                  : {}),
              });
              return;
            }
          }

          // 4b. Work items (resume or archive_done)
          if (item.work_item) {
            const wi = item.work_item;
            const prevState =
              wi.state === "open" ||
              wi.state === "in_progress" ||
              wi.state === "waiting" ||
              wi.state === "resolved"
                ? wi.state
                : "open";
            if (verb === "resume") {
              const updated = await transitionWorkItemRequest(
                client,
                wi.work_item_id,
                {
                  expectedVersion: wi.version,
                  state: "in_progress",
                },
              );
              await invalidateRelated("work_item");
              const canUndoResume =
                !updated.task_execution && prevState === "waiting";
              pushReceipt({
                detailLink: {
                  label: t(m.openResultLink),
                  to: `/t/${encodeURIComponent(tenantId)}/dashboard/${encodeURIComponent(wi.work_item_id)}`,
                },
                message: t(m.receiptResumed),
                tone: "success",
                ...(canUndoResume
                  ? {
                      undo: {
                        label: t(m.undoAction),
                        run: async () => {
                          await transitionWorkItemRequest(
                            client,
                            wi.work_item_id,
                            {
                              expectedVersion: updated.version,
                              state: "waiting",
                            },
                          );
                        },
                      },
                    }
                  : {}),
              });
              return;
            }
            if (verb === "archive_done") {
              const updated = await transitionWorkItemRequest(
                client,
                wi.work_item_id,
                {
                  expectedVersion: wi.version,
                  resolution: "completed",
                  state: "resolved",
                },
              );
              await invalidateRelated("work_item");
              const isManagedTask = Boolean(updated.task_execution);
              // Managed tasks only permit resolved -> in_progress (never resolved -> waiting);
              // ordinary Work Items only permit resolved -> open, then open -> prevState.
              const canUndoArchive = isManagedTask
                ? prevState === "in_progress"
                : prevState === "open" ||
                  prevState === "in_progress" ||
                  prevState === "waiting";
              pushReceipt({
                detailLink: {
                  label: t(m.openResultLink),
                  to: `/t/${encodeURIComponent(tenantId)}/dashboard/${encodeURIComponent(wi.work_item_id)}`,
                },
                message: t(m.receiptWorkItemArchived),
                tone: "success",
                ...(canUndoArchive
                  ? {
                      undo: {
                        label: t(m.undoAction),
                        run: async () => {
                          if (isManagedTask) {
                            await transitionWorkItemRequest(
                              client,
                              wi.work_item_id,
                              {
                                expectedVersion: updated.version,
                                state: "in_progress",
                              },
                            );
                            return;
                          }
                          const reopened = await transitionWorkItemRequest(
                            client,
                            wi.work_item_id,
                            {
                              expectedVersion: updated.version,
                              state: "open",
                            },
                          );
                          if (prevState !== "open") {
                            await transitionWorkItemRequest(
                              client,
                              wi.work_item_id,
                              {
                                expectedVersion: reopened.version,
                                state: prevState,
                              },
                            );
                          }
                        },
                      },
                    }
                  : {}),
              });
              return;
            }
          }
        } catch (error) {
          const feedback = resolveActionHomeError(error, {
            item,
            t,
            tenantId,
          });
          if (feedback.shouldRefresh) {
            try {
              await invalidateRelated();
            } catch {
              // Best-effort refresh so the error receipt is always shown.
            }
          }
          pushReceipt({
            ...(feedback.detailLink ? { detailLink: feedback.detailLink } : {}),
            message: feedback.message,
            tone: "danger",
          });
        }
      });
    },
    [
      client,
      invalidateRelated,
      location,
      navigate,
      onNavigate,
      onReviewItem,
      pushReceipt,
      t,
      tenantId,
      withBusy,
    ],
  );

  const ignoreOnce = useCallback(
    async (item: ActionHomeItem) => {
      await withBusy(item.id, async () => {
        // Immediately hide from local view so interaction feels instantaneous.
        addSessionIgnoredActionId(tenantId, item.id);
        let serverUndo: (() => Promise<void>) | undefined;
        try {
          if (item.look_around) {
            await teamHubData(
              client.api.POST(`${LOOK_AROUND_SUGGESTION_ENDPOINT}/snooze`, {
                body: { duration_hours: 24 },
                params: {
                  path: {
                    agentId: item.look_around.agent_actor_id,
                    suggestionId: item.look_around.suggestion_id,
                    tenantId,
                  },
                },
              }),
            );
          } else if (item.decision) {
            const decisionId = item.decision.decision_id;
            await teamHubData(
              client.api.POST("/v0/tenants/{tenantId}/inbox/needs-you/snooze", {
                body: {
                  item_id: decisionId,
                  item_kind: "decision",
                  snoozed_until: computeSnoozeUntil("later_today"),
                },
                params: { path: { tenantId } },
              }),
            );
            serverUndo = async () => {
              await teamHubData(
                client.api.POST(
                  "/v0/tenants/{tenantId}/inbox/needs-you/unsnooze",
                  {
                    body: { item_id: decisionId, item_kind: "decision" },
                    params: { path: { tenantId } },
                  },
                ),
              );
            };
          } else if (item.tracking_item) {
            const trackingId = item.tracking_item.tracking_item_id;
            await teamHubData(
              client.api.POST("/v0/tenants/{tenantId}/inbox/needs-you/snooze", {
                body: {
                  item_id: trackingId,
                  item_kind: "tracking_item",
                  snoozed_until: computeSnoozeUntil("later_today"),
                },
                params: { path: { tenantId } },
              }),
            );
            serverUndo = async () => {
              await teamHubData(
                client.api.POST(
                  "/v0/tenants/{tenantId}/inbox/needs-you/unsnooze",
                  {
                    body: { item_id: trackingId, item_kind: "tracking_item" },
                    params: { path: { tenantId } },
                  },
                ),
              );
            };
          }
          await invalidateRelated(
            item.look_around
              ? "look_around"
              : item.decision
                ? "decision"
                : item.tracking_item
                  ? "tracking"
                  : "all",
          );
        } catch {
          // Local session ignore still honors the user's intent even if snooze failed.
        }

        pushReceipt({
          message: t(m.receiptIgnoredOnce),
          tone: "neutral",
          undo: {
            label: t(m.undoAction),
            run: async () => {
              removeSessionIgnoredActionId(tenantId, item.id);
              if (serverUndo) {
                await serverUndo();
              }
            },
          },
        });
      });
    },
    [client, invalidateRelated, pushReceipt, t, tenantId, withBusy],
  );

  const muteSimilar = useCallback(
    async (item: ActionHomeItem) => {
      if (!item.can_mute || !item.mute_key) return;
      const ruleKey = item.mute_key;
      const ruleLabel = item.mute_label ?? item.context_label ?? item.category;
      const displayLabel = localizeActionHomeMuteLabel(
        {
          category: item.category,
          label: ruleLabel,
          rule_key: ruleKey,
          source: item.source,
        },
        t,
      );
      await withBusy(item.id, async () => {
        const optimisticRule: ActionHomeMuteRule = {
          category: item.category,
          label: ruleLabel,
          muted_at: new Date().toISOString(),
          rule_key: ruleKey,
          source: item.source,
        };
        upsertLocalActionHomeMute(tenantId, optimisticRule);

        const body: ActionHomeMuteCreateRequest = {
          category: item.category,
          label: ruleLabel,
          rule_key: ruleKey,
          source: item.source,
        };
        try {
          const response = await teamHubData(
            client.api.POST("/v0/tenants/{tenantId}/action-home/mutes", {
              body,
              params: { path: { tenantId } },
            }),
          );
          if (Array.isArray(response?.items)) {
            writeLocalActionHomeMutes(
              tenantId,
              normalizeActionHomeMuteRules(response.items),
            );
          }
          await invalidateRelated("mutes");
        } catch (error) {
          if (!isUnsupportedStatus(error)) {
            removeLocalActionHomeMute(tenantId, ruleKey);
            const feedback = resolveActionHomeError(error, {
              item,
              t,
              tenantId,
            });
            if (feedback.shouldRefresh) {
              try {
                await invalidateRelated();
              } catch {
                // Best-effort refresh on mute failure.
              }
            }
            pushReceipt({
              message: feedback.message,
              tone: "danger",
            });
            return;
          }
        }

        pushReceipt({
          detailLink: {
            label: t(m.manageMutesLink),
            to: `/t/${encodeURIComponent(tenantId)}/settings/general#action-home-mutes`,
          },
          message: t(m.receiptMutedSimilar, { label: displayLabel }),
          tone: "neutral",
          undo: {
            label: t(m.undoAction),
            run: async () => {
              const previousMutes = readLocalActionHomeMutes(tenantId);
              removeLocalActionHomeMute(tenantId, ruleKey);
              try {
                const updated = await teamHubData(
                  client.api.DELETE(
                    "/v0/tenants/{tenantId}/action-home/mutes/{ruleKey}",
                    {
                      params: { path: { ruleKey, tenantId } },
                    },
                  ),
                );
                if (Array.isArray(updated?.items)) {
                  writeLocalActionHomeMutes(
                    tenantId,
                    normalizeActionHomeMuteRules(updated.items),
                  );
                }
              } catch (error) {
                if (!isUnsupportedStatus(error)) {
                  writeLocalActionHomeMutes(tenantId, previousMutes);
                  throw error;
                }
              }
            },
          },
        });
      });
    },
    [client, invalidateRelated, pushReceipt, t, tenantId, withBusy],
  );

  const mergedMutes = useMemo(
    () =>
      mergeActionHomeMuteRules(feedQuery.data?.muted_rules ?? [], localMutes),
    [feedQuery.data?.muted_rules, localMutes],
  );

  const visibleItems = useMemo(
    () =>
      filterVisibleActionHomeItems({
        ignoredIds,
        items: feedQuery.data?.items ?? [],
        mutedRules: mergedMutes,
      }),
    [feedQuery.data?.items, ignoredIds, mergedMutes],
  );

  const { refetch } = feedQuery;
  const refresh = useCallback(async () => {
    const result = await refetch();
    if (!result.isError) {
      setReceipt((current) => (current?.tone === "danger" ? null : current));
    }
  }, [refetch]);

  return {
    busyItemIds,
    dismissReceipt,
    error: feedQuery.error instanceof Error ? feedQuery.error : null,
    executeVerb,
    ignoreOnce,
    isLoading: feedQuery.isPending,
    isRefreshing: feedQuery.isFetching,
    items: visibleItems,
    mutedRules: mergedMutes,
    muteSimilar,
    receipt,
    refresh,
    runUndo,
    undoing,
  };
}

export function useActionHomeMuteManager(
  client: TeamHubClient,
  tenantId: string,
) {
  const queryClient = useQueryClient();
  const localMutes = useLocalActionHomeMutes(tenantId);
  const query = useQuery(actionHomeMutesQueryOptions(client, tenantId));

  useEffect(() => {
    if (!query.isSuccess || !Array.isArray(query.data)) return;
    writeLocalActionHomeMutes(tenantId, query.data);
  }, [query.data, query.isSuccess, tenantId]);

  const unmuteMutation = useMutation({
    mutationFn: async (ruleKey: string) => {
      const previousMutes = readLocalActionHomeMutes(tenantId);
      removeLocalActionHomeMute(tenantId, ruleKey);
      try {
        const res = await teamHubData(
          client.api.DELETE(
            "/v0/tenants/{tenantId}/action-home/mutes/{ruleKey}",
            {
              params: { path: { ruleKey, tenantId } },
            },
          ),
        );
        if (Array.isArray(res?.items)) {
          writeLocalActionHomeMutes(
            tenantId,
            normalizeActionHomeMuteRules(res.items),
          );
        }
      } catch (error) {
        if (!isUnsupportedStatus(error)) {
          writeLocalActionHomeMutes(tenantId, previousMutes);
          throw error;
        }
      }
    },
    onSettled: async () => {
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: actionHomeMutesQueryKey(tenantId),
        }),
        queryClient.invalidateQueries({
          queryKey: actionHomeFeedQueryKey(tenantId),
        }),
      ]);
    },
  });

  const mergedRules = useMemo(
    () => mergeActionHomeMuteRules(query.data ?? [], localMutes),
    [localMutes, query.data],
  );

  return {
    isLoading: query.isPending,
    isPending: unmuteMutation.isPending,
    rules: mergedRules,
    unmute: (ruleKey: string) => unmuteMutation.mutateAsync(ruleKey),
  };
}
