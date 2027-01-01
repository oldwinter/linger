import type { QueryClient } from "@tanstack/react-query";
import {
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import type { LiveStudioAgentEntry } from "@/features/live-studio/types";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type {
  TeamHubAnotherMe,
  TeamHubTenantAgent,
  TeamHubWorkItem,
} from "@/features/teamhub/teamhub-types";
import type { Translate } from "@/i18n/language";

import {
  refreshWorkItemsAfterTransition,
  transitionWorkItemRequest,
} from "../work-item-queries";
import {
  escapeSelectorValue,
  type FactoryChoreographyController,
  toViewportRect,
  type ViewportRect,
} from "./factory-choreography";
import {
  buildLiveFactorySnapshot,
  type FactoryCardView,
  type FactoryColumnId,
  type FactoryMascotPersona,
  isFactoryApprovableWorkItem,
} from "./factory-model";
import type { WorkItemsFactoryPrefs } from "./factory-prefs";
import type { FactorySoundController } from "./factory-sound";
import { workItemsFactoryMessages as fm } from "./work-items-factory.messages";

export interface UseFactoryLiveOptions {
  readonly anotherMe?: TeamHubAnotherMe;
  readonly choreographyRef: RefObject<FactoryChoreographyController | null>;
  readonly client: TeamHubClient;
  readonly colListRefs: RefObject<
    Record<FactoryColumnId, HTMLDivElement | null>
  >;
  readonly crewGridRef: RefObject<HTMLDivElement | null>;
  readonly documentVisible: boolean;
  readonly effectiveReducedMotion: boolean;
  readonly isDemoMode: boolean;
  readonly items: readonly TeamHubWorkItem[];
  readonly liveClockNow: Date;
  readonly onPopShippedKpi: () => void;
  readonly originRoomLabel: (item: TeamHubWorkItem) => string;
  readonly prefs: WorkItemsFactoryPrefs;
  readonly prefsRef: RefObject<WorkItemsFactoryPrefs>;
  readonly queryClient: QueryClient;
  readonly reducedMotionRef: RefObject<boolean>;
  readonly rootRef: RefObject<HTMLElement | null>;
  readonly soundRef: RefObject<FactorySoundController | null>;
  readonly studioAgents?: readonly LiveStudioAgentEntry[];
  readonly t: Translate;
  readonly tRef: RefObject<Translate>;
  readonly tenantAgents?: readonly TeamHubTenantAgent[];
  readonly tenantId: string;
  readonly unmountedRef: RefObject<boolean>;
}

export function useFactoryLiveChoreography({
  anotherMe,
  choreographyRef,
  client,
  colListRefs,
  crewGridRef,
  documentVisible,
  effectiveReducedMotion,
  isDemoMode,
  items,
  liveClockNow,
  onPopShippedKpi,
  originRoomLabel,
  prefs,
  prefsRef,
  queryClient,
  reducedMotionRef,
  rootRef,
  soundRef,
  studioAgents,
  t,
  tRef,
  tenantAgents,
  tenantId,
  unmountedRef,
}: UseFactoryLiveOptions) {
  const [approvingLiveBatch, setApprovingLiveBatch] = useState(false);
  const [approveError, setApproveError] = useState<string | null>(null);
  const [liveInFlightIds, setLiveInFlightIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [liveFreshShippedIds, setLiveFreshShippedIds] = useState<
    ReadonlySet<string>
  >(() => new Set());

  const liveSnapshot = useMemo(
    () =>
      buildLiveFactorySnapshot({
        anotherMe,
        freshShippedIds: liveFreshShippedIds,
        inFlightIds: liveInFlightIds,
        items,
        now: liveClockNow,
        originRoomLabel,
        studioAgents,
        t,
        tenantAgents,
      }),
    [
      anotherMe,
      items,
      liveClockNow,
      liveFreshShippedIds,
      liveInFlightIds,
      originRoomLabel,
      studioAgents,
      t,
      tenantAgents,
    ],
  );

  const livePersonaById = useMemo(() => {
    const map = new Map<string, FactoryMascotPersona>();
    map.set(liveSnapshot.lead.id, liveSnapshot.lead);
    for (const slot of liveSnapshot.crew) {
      map.set(slot.persona.id, slot.persona);
    }
    return map;
  }, [liveSnapshot.crew, liveSnapshot.lead]);

  const prevLiveColumnsRef = useRef<Map<string, FactoryColumnId> | null>(null);
  const prevLiveRectsRef = useRef<Map<string, ViewportRect>>(new Map());
  const skipLiveFlightIdsRef = useRef<Set<string>>(new Set());

  const captureLiveCardRects = useCallback(() => {
    const root = rootRef.current;
    if (!root) return;
    const nextRects = new Map<string, ViewportRect>();
    root
      .querySelectorAll<HTMLElement>("[data-factory-card-id]")
      .forEach((el) => {
        const id = el.dataset.factoryCardId;
        if (!id) return;
        const rect = el.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          nextRects.set(id, toViewportRect(rect));
        }
      });
    prevLiveRectsRef.current = nextRects;
  }, [rootRef]);

  useLayoutEffect(() => {
    if (isDemoMode) {
      prevLiveColumnsRef.current = null;
      return;
    }
    const nextCols = new Map<string, FactoryColumnId>();
    for (const [id, card] of liveSnapshot.cardsById) {
      nextCols.set(id, card.col);
    }
    const prevCols = prevLiveColumnsRef.current;
    prevLiveColumnsRef.current = nextCols;

    if (!prevCols || effectiveReducedMotion) {
      captureLiveCardRects();
      return;
    }

    const moved: Array<{
      card: FactoryCardView;
      fromCol: FactoryColumnId;
      fromRect: ViewportRect;
      toCol: FactoryColumnId;
      toRect: ViewportRect;
    }> = [];

    for (const [id, card] of liveSnapshot.cardsById) {
      const prevCol = prevCols.get(id);
      if (!prevCol || prevCol === card.col) continue;
      if (skipLiveFlightIdsRef.current.has(id)) {
        skipLiveFlightIdsRef.current.delete(id);
        continue;
      }
      const fromRect = prevLiveRectsRef.current.get(id);
      const destEl = rootRef.current?.querySelector<HTMLElement>(
        `[data-factory-card-id="${escapeSelectorValue(id)}"]`,
      );
      if (!fromRect || !destEl) continue;
      const toRect = toViewportRect(destEl.getBoundingClientRect());
      if (toRect.width === 0) continue;
      moved.push({ card, fromCol: prevCol, fromRect, toCol: card.col, toRect });
    }

    captureLiveCardRects();
    const ctrl = choreographyRef.current;
    if (!ctrl || moved.length === 0) return;

    moved.forEach(({ card, fromCol, fromRect, toCol, toRect }, idx) => {
      const isShipping = toCol === "shipped";
      const assignedPersona = card.agentId
        ? livePersonaById.get(card.agentId)
        : null;
      const crewSlotEl = assignedPersona
        ? crewGridRef.current?.querySelector<HTMLElement>(
            `[data-factory-agent-id="${escapeSelectorValue(assignedPersona.id)}"] .lx-crew-avatar-well`,
          )
        : null;

      setLiveInFlightIds((cur) => new Set(cur).add(card.id));

      const runFlight = async () => {
        try {
          const speed = prefsRef.current.speed;
          if (
            fromCol === "todo" &&
            toCol === "working" &&
            assignedPersona &&
            crewSlotEl
          ) {
            await ctrl.animateParabolicMascot(
              assignedPersona,
              toViewportRect(crewSlotEl.getBoundingClientRect()),
              { cx: fromRect.right - 22, cy: fromRect.bottom - 20 },
              Math.max(220, 400 / speed),
              64,
            );
            soundRef.current?.playPickup();
          } else if (isShipping) {
            soundRef.current?.playApprove(idx);
          }

          await ctrl.animateFlyingCard(card, fromRect, toRect, {
            accentTone: isShipping
              ? "success"
              : (assignedPersona?.tone ?? "grape"),
            arcHeight: isShipping ? 42 + (idx % 3) * 12 : 48,
            durationMs: Math.max(240, 490 / speed),
            mascotPersona: isShipping ? null : assignedPersona,
            statusOverride: isShipping
              ? tRef.current(fm.statusShipping)
              : undefined,
            tiltPeak: isShipping ? (idx % 2 === 0 ? 6 : -6) : 6,
          });
        } finally {
          setLiveInFlightIds((cur) => {
            const next = new Set(cur);
            next.delete(card.id);
            return next;
          });
        }

        if (unmountedRef.current) return;
        if (isShipping) {
          onPopShippedKpi();
          ctrl.spawnConfettiBurst(toRect.right - 28, toRect.top + 20);
          setLiveFreshShippedIds((cur) => new Set(cur).add(card.id));
          window.setTimeout(() => {
            if (unmountedRef.current) return;
            setLiveFreshShippedIds((cur) => {
              const next = new Set(cur);
              next.delete(card.id);
              return next;
            });
          }, 1600);
        } else {
          soundRef.current?.playDrop();
        }
      };

      void runFlight();
    });
  }, [
    captureLiveCardRects,
    choreographyRef,
    crewGridRef,
    effectiveReducedMotion,
    isDemoMode,
    livePersonaById,
    liveSnapshot,
    onPopShippedKpi,
    prefsRef,
    rootRef,
    soundRef,
    tRef,
    unmountedRef,
  ]);

  useEffect(() => {
    if (isDemoMode || effectiveReducedMotion) return undefined;
    if (prefs.pauseWhenHidden && !documentVisible) return undefined;
    const workingCards = liveSnapshot.columns.working.filter(
      (card) => !card.inFlight && Boolean(card.agentId),
    );
    if (workingCards.length === 0) return undefined;

    const intervalMs = Math.max(420, Math.round(920 / prefs.speed));
    const timer = window.setInterval(() => {
      if (prefsRef.current.pauseWhenHidden && document.hidden) return;
      const pick =
        workingCards[Math.floor(Math.random() * workingCards.length)];
      if (!pick?.agentId) return;
      const persona = livePersonaById.get(pick.agentId);
      if (!persona) return;
      const el = colListRefs.current.working?.querySelector<HTMLElement>(
        `[data-factory-card-id="${escapeSelectorValue(pick.id)}"]`,
      );
      choreographyRef.current?.spawnCodeGlyph(el ?? null, persona.tone);
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [
    choreographyRef,
    colListRefs,
    documentVisible,
    effectiveReducedMotion,
    isDemoMode,
    livePersonaById,
    liveSnapshot.columns.working,
    prefs.pauseWhenHidden,
    prefs.speed,
    prefsRef,
  ]);

  const handleLiveApproveAll = useCallback(async () => {
    if (approvingLiveBatch) return;
    const targets = items.filter(isFactoryApprovableWorkItem);
    if (targets.length === 0) return;

    setApprovingLiveBatch(true);
    setApproveError(null);

    const rectById = new Map<string, ViewportRect>();
    for (const item of targets) {
      const el = colListRefs.current.ready?.querySelector<HTMLElement>(
        `[data-factory-card-id="${escapeSelectorValue(item.id)}"]`,
      );
      if (el) rectById.set(item.id, toViewportRect(el.getBoundingClientRect()));
    }

    const readyCardsSnapshot = new Map(
      liveSnapshot.columns.ready.map((card) => [card.id, card] as const),
    );

    try {
      const results = await Promise.allSettled(
        targets.map((item) =>
          transitionWorkItemRequest(client, item.id, {
            expectedVersion: item.version,
            resolution: "completed",
            state: "resolved",
          }),
        ),
      );
      const resolved = results.flatMap((result) =>
        result.status === "fulfilled" ? [result.value] : [],
      );
      const failed = targets.filter(
        (_item, index) => results[index]?.status === "rejected",
      );

      if (resolved.length > 0) {
        for (const item of resolved) {
          skipLiveFlightIdsRef.current.add(item.id);
        }
        refreshWorkItemsAfterTransition(queryClient, tenantId, resolved);

        const ctrl = choreographyRef.current;
        const shippedEl = colListRefs.current.shipped;
        const shippedRect = shippedEl
          ? toViewportRect(shippedEl.getBoundingClientRect())
          : null;

        if (ctrl && shippedRect && !reducedMotionRef.current) {
          const stagger = Math.max(
            45,
            95 / Math.sqrt(Math.max(0.25, prefsRef.current.speed)),
          );
          await Promise.all(
            resolved.map(
              (item, idx) =>
                new Promise<void>((resolveJob) => {
                  window.setTimeout(() => {
                    const fromRect = rectById.get(item.id);
                    const cardView = readyCardsSnapshot.get(item.id);
                    if (!fromRect || !cardView) {
                      resolveJob();
                      return;
                    }
                    const targetRect: ViewportRect = {
                      ...shippedRect,
                      bottom: shippedRect.top + fromRect.height,
                      cy: shippedRect.top + fromRect.height / 2,
                      height: fromRect.height,
                      left: shippedRect.left,
                      right: shippedRect.left + shippedRect.width,
                      top: shippedRect.top + Math.min(idx * 10, 40),
                      width: shippedRect.width,
                    };
                    soundRef.current?.playApprove(idx);
                    const tilt =
                      (idx % 2 === 0 ? 1 : -1) * (5 + (idx % 3) * 2.2);
                    void ctrl
                      .animateFlyingCard(cardView, fromRect, targetRect, {
                        accentTone: "success",
                        arcHeight: 38 + (idx % 3) * 14,
                        durationMs: Math.max(240, 470 / prefsRef.current.speed),
                        statusOverride: tRef.current(fm.statusShipping),
                        tiltPeak: tilt,
                      })
                      .then(() => {
                        if (!unmountedRef.current) {
                          onPopShippedKpi();
                          ctrl.spawnConfettiBurst(
                            targetRect.right - 28,
                            targetRect.top + 20,
                          );
                        }
                        resolveJob();
                      });
                  }, idx * stagger);
                }),
            ),
          );
        } else {
          soundRef.current?.playApprove(0);
          onPopShippedKpi();
        }
      }

      if (failed.length > 0 && !unmountedRef.current) {
        setApproveError(
          resolved.length === 0
            ? t(fm.approveNoneSucceeded)
            : t(fm.approveFailedSummary, {
                done: resolved.length,
                failed: failed.map((item) => item.title).join(", "),
                total: targets.length,
              }),
        );
      }
    } finally {
      setApprovingLiveBatch(false);
    }
  }, [
    approvingLiveBatch,
    choreographyRef,
    client,
    colListRefs,
    items,
    liveSnapshot.columns.ready,
    onPopShippedKpi,
    prefsRef,
    queryClient,
    reducedMotionRef,
    soundRef,
    t,
    tRef,
    tenantId,
    unmountedRef,
  ]);

  return {
    approveError,
    approvingLiveBatch,
    clearApproveError: useCallback(() => setApproveError(null), []),
    handleLiveApproveAll,
    liveSnapshot,
  };
}
