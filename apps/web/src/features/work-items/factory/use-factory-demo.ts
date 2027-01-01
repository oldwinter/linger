import {
  useCallback,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";

import type { ResolvedTheme } from "@/app/theme";
import type { Translate } from "@/i18n/language";

import {
  playColumnFLIP,
  snapshotColumnTops,
  toViewportRect,
  type FactoryChoreographyController,
} from "./factory-choreography";
import {
  bumpDemoHourlyChart,
  createDemoCardRecord,
  createInitialDemoState,
  findFreeDemoAgent,
  formatSimClock,
  snapshotDemoFactoryState,
  type DemoFactoryState,
} from "./factory-demo-engine";
import { DEMO_CREW_PERSONAS, type FactoryColumnId } from "./factory-model";
import type { WorkItemsFactoryPrefs } from "./factory-prefs";
import type { FactorySoundController } from "./factory-sound";
import { workItemsFactoryMessages as fm } from "./work-items-factory.messages";

export interface UseFactoryDemoOptions {
  readonly choreographyRef: RefObject<FactoryChoreographyController | null>;
  readonly colListRefs: RefObject<
    Record<FactoryColumnId, HTMLDivElement | null>
  >;
  readonly crewGridRef: RefObject<HTMLDivElement | null>;
  readonly isDemoMode: boolean;
  readonly leadBusyRef: RefObject<boolean>;
  readonly onAutoThemeSwitch: () => void;
  readonly onPopShippedKpi: () => void;
  readonly prefsRef: RefObject<WorkItemsFactoryPrefs>;
  readonly reducedMotionRef: RefObject<boolean>;
  readonly resolvedTheme: ResolvedTheme;
  readonly soundRef: RefObject<FactorySoundController | null>;
  readonly t: Translate;
  readonly unmountedRef: RefObject<boolean>;
}

/**
 * Isolated Sandbox Demo / Timelapse simulation controller. Drives the 12-agent
 * Software Factory choreography completely in memory without ever touching
 * TeamHub APIs, pausing automatically when hidden if configured.
 */
export function useFactoryDemoController({
  choreographyRef,
  colListRefs,
  crewGridRef,
  isDemoMode,
  leadBusyRef,
  onAutoThemeSwitch,
  onPopShippedKpi,
  prefsRef,
  reducedMotionRef,
  resolvedTheme,
  soundRef,
  t,
  unmountedRef,
}: UseFactoryDemoOptions) {
  const [demoState, setDemoState] = useState<DemoFactoryState>(() =>
    createInitialDemoState(),
  );
  const demoStateRef = useRef<DemoFactoryState>(demoState);
  const [demoPaused, setDemoPaused] = useState(false);
  const [demoTick, setDemoTick] = useState(0);
  const demoPausedRef = useRef(demoPaused);
  const themeRef = useRef(resolvedTheme);
  const tRef = useRef(t);

  useEffect(() => {
    demoStateRef.current = demoState;
  }, [demoState]);

  useEffect(() => {
    demoPausedRef.current = demoPaused;
    themeRef.current = resolvedTheme;
    tRef.current = t;
  }, [demoPaused, resolvedTheme, t]);

  const bumpDemoRender = useCallback(() => {
    setDemoTick((n) => n + 1);
  }, []);

  const spawnDemoTodo = useCallback(
    (highlight = true) => {
      const state = demoStateRef.current;
      const prevTops = snapshotColumnTops(colListRefs.current.todo);
      const card = createDemoCardRecord(state, "todo");
      card.justSpawned = highlight;
      state.columns.todo.unshift(card.id);
      bumpDemoRender();
      requestAnimationFrame(() => {
        playColumnFLIP(
          colListRefs.current.todo,
          prevTops,
          prefsRef.current.speed,
          reducedMotionRef.current,
        );
        card.justSpawned = false;
      });
      return card;
    },
    [bumpDemoRender, colListRefs, prefsRef, reducedMotionRef],
  );

  const runDemoReviewerPass = useCallback(
    async (cardId: string) => {
      const state = demoStateRef.current;
      const ctrl = choreographyRef.current;
      if (!ctrl) return;
      const card = state.cards.get(cardId);
      if (
        !card ||
        card.col !== "ready" ||
        card.inFlight ||
        card.reviewing ||
        card.approvedBy
      ) {
        return;
      }
      const reviewer = findFreeDemoAgent(state, "reviewer");
      if (!reviewer) {
        card.approvedBy = "Auto";
        bumpDemoRender();
        return;
      }

      const rSt = state.agentState.get(reviewer.id);
      if (!rSt) return;
      rSt.status = "reviewing";
      rSt.cardId = card.id;
      rSt.progress = 0.25;
      card.reviewerId = reviewer.id;
      card.reviewing = true;
      bumpDemoRender();

      const crewWell = crewGridRef.current?.querySelector<HTMLElement>(
        `[data-factory-agent-id="${reviewer.id}"] .lx-crew-avatar-well`,
      );
      const readyEl = colListRefs.current.ready?.querySelector<HTMLElement>(
        `[data-factory-card-id="${card.id}"]`,
      );
      if (crewWell && readyEl) {
        const from = toViewportRect(crewWell.getBoundingClientRect());
        const rRect = toViewportRect(readyEl.getBoundingClientRect());
        await ctrl.animateParabolicMascot(
          reviewer,
          from,
          { cx: rRect.right - 22, cy: rRect.bottom - 18 },
          Math.max(220, 390 / prefsRef.current.speed),
          74,
        );
      }

      if (unmountedRef.current || card.col !== "ready") {
        rSt.status = "idle";
        rSt.cardId = null;
        rSt.progress = 0;
        bumpDemoRender();
        return;
      }

      const reviewDur = Math.max(650, 1650 / prefsRef.current.speed);
      const start = performance.now();
      await new Promise<void>((resolveReview) => {
        const tick = (now: number) => {
          if (unmountedRef.current || card.col !== "ready") {
            resolveReview();
            return;
          }
          const p = Math.min(1, (now - start) / reviewDur);
          rSt.progress = 0.25 + p * 0.75;
          bumpDemoRender();
          if (p < 1) {
            requestAnimationFrame(tick);
          } else {
            resolveReview();
          }
        };
        requestAnimationFrame(tick);
      });

      card.reviewing = false;
      card.approvedBy = reviewer.name;
      card.reviewerId = null;
      bumpDemoRender();

      const latestReadyEl =
        colListRefs.current.ready?.querySelector<HTMLElement>(
          `[data-factory-card-id="${card.id}"]`,
        );
      if (crewWell && latestReadyEl && !unmountedRef.current) {
        const rRect = toViewportRect(latestReadyEl.getBoundingClientRect());
        const wellRect = toViewportRect(crewWell.getBoundingClientRect());
        await ctrl.animateParabolicMascot(
          reviewer,
          { cx: rRect.right - 22, cy: rRect.bottom - 18 },
          wellRect,
          Math.max(210, 380 / prefsRef.current.speed),
          70,
        );
      }
      rSt.status = "idle";
      rSt.cardId = null;
      rSt.progress = 0;
      if (!unmountedRef.current) bumpDemoRender();
    },
    [
      bumpDemoRender,
      choreographyRef,
      colListRefs,
      crewGridRef,
      prefsRef,
      unmountedRef,
    ],
  );

  const dispatchDemoTodo = useCallback(
    async (cardId: string) => {
      const state = demoStateRef.current;
      const ctrl = choreographyRef.current;
      if (!ctrl) return;
      const card = state.cards.get(cardId);
      if (!card || card.col !== "todo" || card.inFlight) return;
      if (state.columns.working.length >= 4) return;
      const agent = findFreeDemoAgent(state, "builder");
      if (!agent) return;

      const agSt = state.agentState.get(agent.id);
      if (!agSt) return;
      card.inFlight = true;
      card.agentId = agent.id;
      agSt.status = "flying";
      agSt.cardId = card.id;
      agSt.progress = 0.08;
      bumpDemoRender();

      const crewWell = crewGridRef.current?.querySelector<HTMLElement>(
        `[data-factory-agent-id="${agent.id}"] .lx-crew-avatar-well`,
      );
      const todoCardEl = colListRefs.current.todo?.querySelector<HTMLElement>(
        `[data-factory-card-id="${card.id}"]`,
      );
      if (!crewWell || !todoCardEl) {
        agSt.status = "idle";
        agSt.cardId = null;
        card.inFlight = false;
        bumpDemoRender();
        return;
      }

      const fromMascot = toViewportRect(crewWell.getBoundingClientRect());
      const cardRectBefore = toViewportRect(todoCardEl.getBoundingClientRect());
      await ctrl.animateParabolicMascot(
        agent,
        fromMascot,
        { cx: cardRectBefore.right - 22, cy: cardRectBefore.bottom - 20 },
        Math.max(220, 420 / prefsRef.current.speed),
        64,
      );
      if (unmountedRef.current) return;
      soundRef.current?.playPickup();

      const latestTodoEl = colListRefs.current.todo?.querySelector<HTMLElement>(
        `[data-factory-card-id="${card.id}"]`,
      );
      const flightFrom = latestTodoEl
        ? toViewportRect(latestTodoEl.getBoundingClientRect())
        : cardRectBefore;

      const prevTodoTops = snapshotColumnTops(colListRefs.current.todo);
      const prevWorkingTops = snapshotColumnTops(colListRefs.current.working);

      state.columns.todo = state.columns.todo.filter((id) => id !== card.id);
      card.col = "working";
      card.progress = 0.08;
      card.addLines = 0;
      card.delLines = 0;
      card.stepIndex = 0;
      card.placeholder = true;
      state.columns.working.unshift(card.id);
      bumpDemoRender();

      await new Promise<void>((resolveFrame) =>
        requestAnimationFrame(() => resolveFrame()),
      );
      if (unmountedRef.current) return;

      playColumnFLIP(
        colListRefs.current.todo,
        prevTodoTops,
        prefsRef.current.speed,
        reducedMotionRef.current,
      );
      playColumnFLIP(
        colListRefs.current.working,
        prevWorkingTops,
        prefsRef.current.speed,
        reducedMotionRef.current,
      );

      const targetEl = colListRefs.current.working?.querySelector<HTMLElement>(
        `[data-factory-card-id="${card.id}"]`,
      );
      const flightTo = targetEl
        ? toViewportRect(targetEl.getBoundingClientRect())
        : flightFrom;

      const cardView = snapshotDemoFactoryState(
        state,
        tRef.current,
      ).cardsById.get(card.id);
      if (cardView) {
        await ctrl.animateFlyingCard(cardView, flightFrom, flightTo, {
          accentTone: agent.tone,
          arcHeight: 48,
          durationMs: Math.max(240, 500 / prefsRef.current.speed),
          mascotPersona: agent,
          statusOverride: tRef.current(fm.statusPickingUp, {
            name: agent.name,
          }),
          tiltPeak: 6.5,
        });
      }
      if (unmountedRef.current) return;

      card.placeholder = false;
      card.inFlight = false;
      agSt.status = "working";
      soundRef.current?.playDrop();
      bumpDemoHourlyChart(state, "agent");
      bumpDemoRender();

      if (state.columns.todo.length < 5) {
        spawnDemoTodo(true);
      }
    },
    [
      bumpDemoRender,
      choreographyRef,
      colListRefs,
      crewGridRef,
      prefsRef,
      reducedMotionRef,
      soundRef,
      spawnDemoTodo,
      unmountedRef,
    ],
  );

  const completeDemoWorkingCard = useCallback(
    async (cardId: string) => {
      const state = demoStateRef.current;
      const ctrl = choreographyRef.current;
      if (!ctrl) return;
      const card = state.cards.get(cardId);
      if (!card || card.col !== "working" || card.inFlight) return;
      const agent = DEMO_CREW_PERSONAS.find((a) => a.id === card.agentId);
      if (!agent) return;
      const agSt = state.agentState.get(agent.id);
      if (!agSt) return;

      card.inFlight = true;
      agSt.status = "returning";

      const workingEl = colListRefs.current.working?.querySelector<HTMLElement>(
        `[data-factory-card-id="${card.id}"]`,
      );
      const flightFrom = workingEl
        ? toViewportRect(workingEl.getBoundingClientRect())
        : null;

      const prevWorkingTops = snapshotColumnTops(colListRefs.current.working);
      const prevReadyTops = snapshotColumnTops(colListRefs.current.ready);

      state.columns.working = state.columns.working.filter(
        (id) => id !== card.id,
      );
      card.col = "ready";
      card.placeholder = true;
      card.approvedBy = null;
      card.reviewing = false;
      state.columns.ready.unshift(card.id);
      bumpDemoRender();

      await new Promise<void>((resolveFrame) =>
        requestAnimationFrame(() => resolveFrame()),
      );
      if (unmountedRef.current) return;

      playColumnFLIP(
        colListRefs.current.working,
        prevWorkingTops,
        prefsRef.current.speed,
        reducedMotionRef.current,
      );
      playColumnFLIP(
        colListRefs.current.ready,
        prevReadyTops,
        prefsRef.current.speed,
        reducedMotionRef.current,
      );

      const readyEl = colListRefs.current.ready?.querySelector<HTMLElement>(
        `[data-factory-card-id="${card.id}"]`,
      );
      const flightTo = readyEl
        ? toViewportRect(readyEl.getBoundingClientRect())
        : flightFrom;

      const cardView = snapshotDemoFactoryState(
        state,
        tRef.current,
      ).cardsById.get(card.id);
      if (cardView && flightFrom && flightTo) {
        await ctrl.animateFlyingCard(cardView, flightFrom, flightTo, {
          accentTone: agent.tone,
          arcHeight: 46,
          durationMs: Math.max(240, 490 / prefsRef.current.speed),
          mascotPersona: agent,
          statusOverride: tRef.current(fm.statusTestsPass),
          tiltPeak: -6,
        });
      }
      if (unmountedRef.current) return;

      card.placeholder = false;
      card.inFlight = false;
      card.agentId = null;
      soundRef.current?.playDrop();
      bumpDemoHourlyChart(state, "agent");
      bumpDemoRender();

      const crewWell = crewGridRef.current?.querySelector<HTMLElement>(
        `[data-factory-agent-id="${agent.id}"] .lx-crew-avatar-well`,
      );
      if (flightTo && crewWell) {
        await ctrl.animateParabolicMascot(
          agent,
          { cx: flightTo.right - 20, cy: flightTo.bottom - 18 },
          toViewportRect(crewWell.getBoundingClientRect()),
          Math.max(210, 400 / prefsRef.current.speed),
          72,
        );
      }
      agSt.status = "idle";
      agSt.cardId = null;
      agSt.progress = 0;
      if (!unmountedRef.current) {
        bumpDemoRender();
        void runDemoReviewerPass(card.id);
      }
    },
    [
      bumpDemoRender,
      choreographyRef,
      colListRefs,
      crewGridRef,
      prefsRef,
      reducedMotionRef,
      runDemoReviewerPass,
      soundRef,
      unmountedRef,
    ],
  );

  const approveDemoCard = useCallback(
    async (cardId: string, cascadeIdx = 0, isHuman = true) => {
      const state = demoStateRef.current;
      const ctrl = choreographyRef.current;
      if (!ctrl) return;
      const card = state.cards.get(cardId);
      if (!card || card.col !== "ready" || card.inFlight || card.reviewing) {
        return;
      }
      card.inFlight = true;

      const readyEl = colListRefs.current.ready?.querySelector<HTMLElement>(
        `[data-factory-card-id="${card.id}"]`,
      );
      const flightFrom = readyEl
        ? toViewportRect(readyEl.getBoundingClientRect())
        : null;

      const prevReadyTops = snapshotColumnTops(colListRefs.current.ready);
      const prevShippedTops = snapshotColumnTops(colListRefs.current.shipped);

      state.columns.ready = state.columns.ready.filter((id) => id !== card.id);
      card.col = "shipped";
      card.shippedAt = formatSimClock(state.simMinutes);
      card.placeholder = true;
      card.freshShipped = true;
      state.columns.shipped.unshift(card.id);
      if (state.columns.shipped.length > 9) {
        const oldId = state.columns.shipped.pop();
        if (oldId) state.cards.delete(oldId);
      }
      bumpDemoRender();

      await new Promise<void>((resolveFrame) =>
        requestAnimationFrame(() => resolveFrame()),
      );
      if (unmountedRef.current) return;

      playColumnFLIP(
        colListRefs.current.ready,
        prevReadyTops,
        prefsRef.current.speed,
        reducedMotionRef.current,
      );
      playColumnFLIP(
        colListRefs.current.shipped,
        prevShippedTops,
        prefsRef.current.speed,
        reducedMotionRef.current,
      );

      const shipEl = colListRefs.current.shipped?.querySelector<HTMLElement>(
        `[data-factory-card-id="${card.id}"]`,
      );
      const flightTo = shipEl
        ? toViewportRect(shipEl.getBoundingClientRect())
        : flightFrom;

      soundRef.current?.playApprove(cascadeIdx);

      const cardView = snapshotDemoFactoryState(
        state,
        tRef.current,
      ).cardsById.get(card.id);
      if (cardView && flightFrom && flightTo) {
        const tilt =
          (cascadeIdx % 2 === 0 ? 1 : -1) * (5 + (cascadeIdx % 3) * 2.2);
        await ctrl.animateFlyingCard(cardView, flightFrom, flightTo, {
          accentTone: "success",
          arcHeight: 38 + (cascadeIdx % 3) * 14,
          durationMs: Math.max(240, 470 / prefsRef.current.speed),
          statusOverride: tRef.current(fm.statusShipping),
          tiltPeak: tilt,
        });
      }
      if (unmountedRef.current) return;

      card.placeholder = false;
      card.inFlight = false;
      state.shippedTotal += 1;
      bumpDemoHourlyChart(state, isHuman ? "you" : "agent");
      bumpDemoRender();
      onPopShippedKpi();

      const landedEl = colListRefs.current.shipped?.querySelector<HTMLElement>(
        `[data-factory-card-id="${card.id}"]`,
      );
      if (landedEl) {
        const lr = toViewportRect(landedEl.getBoundingClientRect());
        ctrl.spawnConfettiBurst(lr.right - 28, lr.top + 20);
      }

      window.setTimeout(() => {
        card.freshShipped = false;
        if (!unmountedRef.current) bumpDemoRender();
      }, 1600);
    },
    [
      bumpDemoRender,
      choreographyRef,
      colListRefs,
      onPopShippedKpi,
      prefsRef,
      reducedMotionRef,
      soundRef,
      unmountedRef,
    ],
  );

  const approveAllDemoReady = useCallback(
    async (isHuman = true) => {
      const state = demoStateRef.current;
      if (state.approvingBatch) return;
      const batch = state.columns.ready.filter((id) => {
        const c = state.cards.get(id);
        return Boolean(c && !c.inFlight && !c.reviewing);
      });
      if (batch.length === 0) return;

      state.approvingBatch = true;
      bumpDemoRender();
      try {
        const stagger = Math.max(
          45,
          95 / Math.sqrt(Math.max(0.25, prefsRef.current.speed)),
        );
        await Promise.all(
          batch.map(
            (id, idx) =>
              new Promise<void>((resolveJob) => {
                window.setTimeout(() => {
                  void approveDemoCard(id, idx, isHuman).then(resolveJob);
                }, idx * stagger);
              }),
          ),
        );
      } finally {
        state.approvingBatch = false;
        if (!unmountedRef.current) bumpDemoRender();
      }
    },
    [approveDemoCard, bumpDemoRender, prefsRef, unmountedRef],
  );

  const restartDemo = useCallback(() => {
    const fresh = createInitialDemoState();
    demoStateRef.current = fresh;
    setDemoState(fresh);
    setDemoPaused(false);
    bumpDemoRender();
  }, [bumpDemoRender]);

  const spawnAndDispatchDemoTask = useCallback(() => {
    const created = spawnDemoTodo(true);
    soundRef.current?.playPickup();
    if (demoStateRef.current.columns.working.length < 4) {
      window.setTimeout(() => {
        if (!unmountedRef.current && prefsRef.current.runMode === "demo") {
          void dispatchDemoTodo(created.id);
        }
      }, 260);
    }
  }, [dispatchDemoTodo, prefsRef, soundRef, spawnDemoTodo, unmountedRef]);

  const onSimCompleteCard = useEffectEvent((cardId: string) => {
    void completeDemoWorkingCard(cardId);
  });
  const onSimDispatchTodo = useEffectEvent((cardId: string) => {
    void dispatchDemoTodo(cardId);
  });
  const onSimApproveAll = useEffectEvent(() => {
    void approveAllDemoReady(false);
  });
  const onSimThemeSwitch = useEffectEvent(() => {
    onAutoThemeSwitch();
  });

  useEffect(() => {
    if (!isDemoMode) return undefined;
    let rafId = 0;
    let lastTick = performance.now();
    let renderAccum = 0;
    let dispatchCooldown = 900;
    let glyphCooldown = 550;
    let autoApproveCooldown = 7800;

    const loop = (now: number) => {
      const dt = Math.min(120, now - lastTick);
      lastTick = now;

      const hiddenPaused = prefsRef.current.pauseWhenHidden && document.hidden;
      const state = demoStateRef.current;

      if (!demoPausedRef.current && !hiddenPaused) {
        const sDt = dt * prefsRef.current.speed;
        const prevHour = Math.floor(state.simMinutes / 60) % 24;
        state.simMinutes = (state.simMinutes + (sDt / 1000) * 4.2) % (24 * 60);
        const curHour = Math.floor(state.simMinutes / 60) % 24;

        if (prevHour !== curHour) {
          if (
            curHour === 19 &&
            themeRef.current === "light" &&
            !leadBusyRef.current &&
            prefsRef.current.leadThemeSwitch
          ) {
            onSimThemeSwitch();
          } else if (
            curHour === 6 &&
            themeRef.current === "dark" &&
            !leadBusyRef.current &&
            prefsRef.current.leadThemeSwitch
          ) {
            onSimThemeSwitch();
          }
        }

        for (const id of state.columns.working) {
          const card = state.cards.get(id);
          if (!card || card.inFlight || card.placeholder) continue;
          const prevPct = card.progress;
          card.progress = Math.min(1, card.progress + sDt / 5800);
          if (card.agentId) {
            const agSt = state.agentState.get(card.agentId);
            if (agSt) agSt.progress = card.progress;
          }
          card.stepIndex = Math.min(5, Math.floor(card.progress * 6));
          if (Math.floor(card.progress * 10) > Math.floor(prevPct * 10)) {
            card.addLines += Math.floor(6 + Math.random() * 19);
            card.delLines += Math.floor(1 + Math.random() * 6);
          }
          if (card.progress >= 1) {
            onSimCompleteCard(card.id);
          }
        }

        glyphCooldown -= sDt;
        if (glyphCooldown <= 0 && state.columns.working.length > 0) {
          glyphCooldown = 460 + Math.random() * 480;
          const activeIds = state.columns.working.filter((id) => {
            const c = state.cards.get(id);
            return Boolean(c && !c.inFlight && !c.placeholder);
          });
          if (activeIds.length > 0) {
            const pickId =
              activeIds[Math.floor(Math.random() * activeIds.length)]!;
            const pick = state.cards.get(pickId);
            const ag = DEMO_CREW_PERSONAS.find((a) => a.id === pick?.agentId);
            if (pick && ag) {
              const cardEl =
                colListRefs.current.working?.querySelector<HTMLElement>(
                  `[data-factory-card-id="${pick.id}"]`,
                );
              choreographyRef.current?.spawnCodeGlyph(cardEl ?? null, ag.tone);
            }
          }
        }

        dispatchCooldown -= sDt;
        if (dispatchCooldown <= 0) {
          dispatchCooldown = 1450 + Math.random() * 900;
          if (
            state.columns.working.length < 4 &&
            state.columns.todo.length > 0
          ) {
            const nextTodo = state.columns.todo.find((id) => {
              const c = state.cards.get(id);
              return Boolean(c && !c.inFlight);
            });
            if (nextTodo) onSimDispatchTodo(nextTodo);
          }
        }

        autoApproveCooldown -= sDt;
        const approvableCount = state.columns.ready.filter((id) => {
          const c = state.cards.get(id);
          return Boolean(c && !c.inFlight && !c.reviewing);
        }).length;
        if (
          approvableCount >= 6 &&
          autoApproveCooldown <= 0 &&
          !state.approvingBatch
        ) {
          autoApproveCooldown = 8500;
          onSimApproveAll();
        }

        renderAccum += dt;
        if (renderAccum >= 110) {
          renderAccum = 0;
          bumpDemoRender();
        }
      }

      rafId = requestAnimationFrame(loop);
    };

    rafId = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(rafId);
  }, [
    bumpDemoRender,
    choreographyRef,
    colListRefs,
    isDemoMode,
    leadBusyRef,
    prefsRef,
  ]);

  const snapshot = useMemo(() => {
    void demoTick;
    return snapshotDemoFactoryState(demoState, t);
  }, [demoState, demoTick, t]);

  return {
    approveAllDemoReady,
    approveDemoCard,
    approvingBatch: demoState.approvingBatch,
    clockLabel: formatSimClock(demoState.simMinutes),
    demoPaused,
    dispatchDemoTodo,
    restartDemo,
    snapshot,
    spawnAndDispatchDemoTask,
    spawnDemoTodo,
    toggleDemoPaused: () => setDemoPaused((p) => !p),
  };
}
