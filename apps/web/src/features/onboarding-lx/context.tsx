import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useNavigate } from "react-router";

import {
  desktopOnboardingLx,
  invokeBridge,
  subscribeBridge,
  type DesktopOnboardingLxApi,
  type DesktopOnboardingLxMilestoneId,
  type DesktopOnboardingLxOpenRequest,
  type DesktopOnboardingLxState,
  type DesktopOnboardingLxStatePatch,
} from "@/app/desktop-shell";
import { useInterfaceMode as useWorkspaceMode } from "@/features/rooms/interface-mode/workspace-context";

import {
  OnboardingLxContext,
  type OnboardingLxComposerHook,
  type OnboardingLxContextValue,
} from "./bridge";
import {
  hasExistingOnboardingEvidence,
  mergeOnboardingLxStates,
  normalizeDesktopOnboardingLxOpenRequest,
  normalizeDesktopOnboardingLxState,
  ONBOARDING_LX_MILESTONE_IDS,
  readOnboardingLxState,
  shouldAutoOpenOnboardingLx,
  writeOnboardingLxState,
  type OnboardingLxLocalState,
} from "./store";

export { useWorkspaceMode };
export {
  useOnboardingLx,
  useOptionalOnboardingLx,
  type OnboardingLxComposerHook,
  type OnboardingLxContextValue,
} from "./bridge";

const LazyOnboardingModal = lazy(async () => ({
  default: (await import("./onboarding-modal")).OnboardingLxModal,
}));

const LazyChecklistDrawer = lazy(async () => ({
  default: (await import("./checklist-drawer")).OnboardingLxChecklistDrawer,
}));

type QuickPhonePairingModalModule =
  typeof import("./quick-phone-pairing-modal");
let quickPhonePairingModalLoaderForTest:
  | (() => Promise<QuickPhonePairingModalModule>)
  | null = null;

function createLazyQuickPhonePairingModal() {
  return lazy(async () => ({
    default: (
      await (import.meta.env.MODE === "test" &&
      quickPhonePairingModalLoaderForTest
        ? quickPhonePairingModalLoaderForTest()
        : import("./quick-phone-pairing-modal"))
    ).OnboardingLxQuickPhonePairingModal,
  }));
}

let LazyQuickPhonePairingModal = createLazyQuickPhonePairingModal();

export function setQuickPhonePairingModalLoaderForTest(
  loader: (() => Promise<QuickPhonePairingModalModule>) | null,
): void {
  quickPhonePairingModalLoaderForTest = loader;
  LazyQuickPhonePairingModal = createLazyQuickPhonePairingModal();
}

if (import.meta.env.MODE === "test") {
  const key = Symbol.for("linger.test.resetRegistry");
  const g = globalThis as Record<symbol, Set<() => void> | undefined>;
  (g[key] ??= new Set()).add(() => {
    if (quickPhonePairingModalLoaderForTest !== null) {
      quickPhonePairingModalLoaderForTest = null;
      LazyQuickPhonePairingModal = createLazyQuickPhonePairingModal();
    }
  });
}

function useOnboardingLxDesktopBridge(
  desktopApi: DesktopOnboardingLxApi | undefined,
  onOpenRequest: (request: DesktopOnboardingLxOpenRequest) => void,
) {
  const [desktopState, setDesktopState] =
    useState<DesktopOnboardingLxState | null>(null);
  const [desktopLoaded, setDesktopLoaded] = useState(!desktopApi);
  const mountedRef = useRef(true);
  const stateSeqRef = useRef(0);
  const onOpenRef = useRef(onOpenRequest);
  useEffect(() => {
    onOpenRef.current = onOpenRequest;
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const applyDesktopState = useCallback((raw: unknown) => {
    const normalized = mountedRef.current
      ? normalizeDesktopOnboardingLxState(raw)
      : null;
    if (!normalized) return;
    stateSeqRef.current += 1;
    setDesktopState(normalized);
    setDesktopLoaded(true);
  }, []);

  const patchDesktopState = useCallback(
    (patch: DesktopOnboardingLxStatePatch) => {
      if (typeof desktopApi?.updateState !== "function") return;
      void invokeBridge(() => desktopApi.updateState(patch))
        .then(applyDesktopState)
        .catch(() => undefined);
    },
    [applyDesktopState, desktopApi],
  );

  useEffect(() => {
    if (!desktopApi) return;
    let active = true;
    const offState = subscribeBridge(() =>
      desktopApi.onState((next) => {
        if (active) applyDesktopState(next);
      }),
    );
    const offOpen = subscribeBridge(() =>
      desktopApi.onOpen((rawRequest) => {
        const request = active
          ? normalizeDesktopOnboardingLxOpenRequest(rawRequest)
          : null;
        if (request) onOpenRef.current(request);
      }),
    );
    const fetchSeq = stateSeqRef.current;
    void invokeBridge(() => desktopApi.getState())
      .then((next) => {
        if (!active) return;
        const normalized =
          stateSeqRef.current === fetchSeq
            ? normalizeDesktopOnboardingLxState(next)
            : null;
        if (normalized) setDesktopState(normalized);
        setDesktopLoaded(true);
      })
      .catch(() => {
        if (active) setDesktopLoaded(true);
      });
    return () => {
      active = false;
      offState();
      offOpen();
    };
  }, [applyDesktopState, desktopApi]);

  return { desktopState, desktopLoaded, applyDesktopState, patchDesktopState };
}

export function OnboardingLxProvider({
  accountId,
  tenantId,
  activeRoomId,
  anotherMeRoomId,
  roomCount,
  roomsLoaded = true,
  hasChatHistory = false,
  inChat,
  inert,
  children,
}: {
  readonly accountId: string;
  readonly tenantId: string;
  readonly activeRoomId?: string;
  readonly anotherMeRoomId?: string;
  readonly roomCount: number;
  readonly roomsLoaded?: boolean;
  readonly hasChatHistory?: boolean;
  readonly inChat: boolean;
  readonly inert: boolean;
  readonly children: ReactNode;
}) {
  const mode = useWorkspaceMode();
  const simple = Boolean(mode?.simple);
  const preview = Boolean(mode?.preview);
  const navigate = useNavigate();
  const desktopApi = desktopOnboardingLx();
  const isDesktop = Boolean(desktopApi);

  const [localState, setLocalState] = useState<OnboardingLxLocalState>(() =>
    readOnboardingLxState(accountId),
  );
  // Capture brand-new eligibility BEFORE child Room routes persist `lastRoom`.
  const [eligibleAtMount] = useState<boolean>(() =>
    shouldAutoOpenOnboardingLx({
      account: accountId,
      simple,
      localState: readOnboardingLxState(accountId),
    }),
  );

  const [modalOpen, setModalOpen] = useState(false);
  const [modalMode, setModalMode] = useState<"first_run" | "revisit">(
    "first_run",
  );
  const [modalStep, setModalStep] = useState<1 | 2>(isDesktop ? 1 : 2);
  const [checklistOpen, setChecklistOpen] = useState(false);
  const [phonePairingOpen, setPhonePairingOpen] = useState(false);
  const autoOpenedRef = useRef(false);
  const existingCompletionSyncedRef = useRef(false);
  const composerRef = useRef<OnboardingLxComposerHook | null>(null);

  const { desktopState, desktopLoaded, applyDesktopState, patchDesktopState } =
    useOnboardingLxDesktopBridge(desktopApi, (request) => {
      setChecklistOpen(false);
      if (request.surface === "pair_phone") {
        setModalOpen(false);
        setPhonePairingOpen(true);
        return;
      }
      setPhonePairingOpen(false);
      setModalMode(request.mode ?? "revisit");
      setModalStep(request.step ?? 1);
      setModalOpen(true);
    });

  const mergedState = useMemo(
    () => mergeOnboardingLxStates(localState, desktopState),
    [desktopState, localState],
  );

  const persistLocal = useCallback(
    (updater: (current: OnboardingLxLocalState) => OnboardingLxLocalState) => {
      setLocalState((current) => {
        const next = updater(current);
        writeOnboardingLxState(accountId, next);
        return next;
      });
    },
    [accountId],
  );

  const recordMilestone = useCallback(
    (id: DesktopOnboardingLxMilestoneId) => {
      const nowIso = new Date().toISOString();
      persistLocal((current) =>
        current.milestones[id]
          ? current
          : { ...current, milestones: { ...current.milestones, [id]: nowIso } },
      );
      patchDesktopState({ milestones: { [id]: nowIso } });
    },
    [patchDesktopState, persistLocal],
  );

  // Backfill durable Desktop completion state whenever an existing user is
  // detected (e.g. upgraded from pre-onboarding builds or after localhost port
  // drift), so subsequent origin shifts never re-trigger first-run onboarding.
  useEffect(() => {
    if (
      !desktopApi ||
      !desktopLoaded ||
      !roomsLoaded ||
      existingCompletionSyncedRef.current
    ) {
      return;
    }
    if (desktopState?.completedAt || desktopState?.skippedAt) {
      existingCompletionSyncedRef.current = true;
      return;
    }
    const hasDurableHistory =
      hasExistingOnboardingEvidence(localState, desktopState) ||
      roomCount > 1 ||
      hasChatHistory ||
      !simple;
    if (!hasDurableHistory) return;
    existingCompletionSyncedRef.current = true;
    patchDesktopState({
      completedAt: localState.completedAt ?? new Date().toISOString(),
    });
  }, [
    desktopApi,
    desktopLoaded,
    desktopState,
    hasChatHistory,
    localState,
    patchDesktopState,
    roomCount,
    roomsLoaded,
    simple,
  ]);

  // Auto-open ONCE only for brand-new users landing in their Another Me Simple
  // Mode chat (zero upgrade or port-drift interruption for existing users).
  useEffect(() => {
    if (
      autoOpenedRef.current ||
      !eligibleAtMount ||
      !desktopLoaded ||
      !roomsLoaded ||
      !inChat ||
      inert ||
      !simple ||
      !anotherMeRoomId ||
      activeRoomId !== anotherMeRoomId
    ) {
      return;
    }
    autoOpenedRef.current = true;
    if (
      roomCount > 1 ||
      hasChatHistory ||
      hasExistingOnboardingEvidence(localState, desktopState)
    ) {
      return;
    }
    setModalMode("first_run");
    setModalStep(isDesktop ? 1 : 2);
    setModalOpen(true);
  }, [
    activeRoomId,
    anotherMeRoomId,
    desktopLoaded,
    desktopState,
    eligibleAtMount,
    hasChatHistory,
    inChat,
    inert,
    isDesktop,
    localState,
    roomCount,
    roomsLoaded,
    simple,
  ]);

  useEffect(() => {
    if ((preview || !simple) && !mergedState.milestones.expert_preview) {
      recordMilestone("expert_preview");
    }
  }, [mergedState.milestones.expert_preview, preview, recordMilestone, simple]);

  const openGuide = useCallback(
    (options?: {
      readonly mode?: "first_run" | "revisit";
      readonly step?: 1 | 2;
    }) => {
      setChecklistOpen(false);
      setPhonePairingOpen(false);
      setModalMode(options?.mode ?? "revisit");
      setModalStep(options?.step ?? (isDesktop ? 1 : 2));
      setModalOpen(true);
    },
    [isDesktop],
  );

  const openPhonePairing = useCallback(() => {
    setChecklistOpen(false);
    setModalOpen(false);
    setPhonePairingOpen(true);
  }, []);
  const closePhonePairing = useCallback(() => setPhonePairingOpen(false), []);

  useEffect(() => {
    if (!phonePairingOpen) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      setPhonePairingOpen(false);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [phonePairingOpen]);

  const closeGuide = useCallback(
    (options?: { readonly skipped?: boolean }) => {
      const nowIso = new Date().toISOString();
      setModalOpen(false);
      persistLocal((current) => ({
        ...current,
        completedAt: current.completedAt ?? nowIso,
        ...(options?.skipped ? { skippedAt: current.skippedAt ?? nowIso } : {}),
      }));
      patchDesktopState({
        completedAt: mergedState.completedAt ?? nowIso,
        ...(options?.skipped
          ? { skippedAt: mergedState.skippedAt ?? nowIso }
          : {}),
      });
    },
    [
      mergedState.completedAt,
      mergedState.skippedAt,
      patchDesktopState,
      persistLocal,
    ],
  );

  const setChecklistDismissed = useCallback(
    (dismissed: boolean) => {
      if (dismissed) setChecklistOpen(false);
      persistLocal((cur) => ({ ...cur, checklistDismissed: dismissed }));
      patchDesktopState({ checklistDismissed: dismissed });
    },
    [patchDesktopState, persistLocal],
  );

  const desktopActions = useMemo(() => {
    const run = async (invoke: () => Promise<DesktopOnboardingLxState>) => {
      if (desktopApi) applyDesktopState(await invokeBridge(invoke));
    };
    return {
      refreshRadar: () => run(() => desktopApi!.refreshRadar()),
      setQuickPanelShortcut: (accel: string | null) =>
        run(() => desktopApi!.setQuickPanelShortcut(accel)),
      tryQuickPanel: async () => {
        recordMilestone("quick_panel");
        await run(() => desktopApi!.tryQuickPanel());
      },
      setOpenAtLogin: (on: boolean) =>
        run(() => desktopApi!.setOpenAtLogin(on)),
      setHudIsland: (on: boolean) => run(() => desktopApi!.setHudIsland(on)),
      pickReadOnlyFolder: async () => {
        if (!desktopApi) return null;
        const res = await invokeBridge(() => desktopApi.pickReadOnlyFolder());
        if (!res || typeof res !== "object") return null;
        applyDesktopState(res.state);
        if (res.granted) recordMilestone("folder_grant");
        return res.granted ?? null;
      },
      cancelBackgroundDownload: () =>
        run(() => desktopApi!.cancelBackgroundDownload()),
    };
  }, [applyDesktopState, desktopApi, recordMilestone]);

  const registerComposer = useCallback(
    (hook: OnboardingLxComposerHook | null) => {
      composerRef.current = hook;
    },
    [],
  );
  const fillComposerAndClose = useCallback(
    (prompt?: string) => {
      closeGuide();
      composerRef.current?.fillAndFocus(prompt);
    },
    [closeGuide],
  );
  const openSettingsSection = useCallback(
    (section: string) => {
      setChecklistOpen(false);
      setModalOpen(false);
      setPhonePairingOpen(false);
      void navigate(`/t/${encodeURIComponent(tenantId)}/settings/${section}`);
    },
    [navigate, tenantId],
  );
  const completedCount = useMemo(
    () =>
      ONBOARDING_LX_MILESTONE_IDS.filter((id) =>
        Boolean(mergedState.milestones[id]),
      ).length,
    [mergedState.milestones],
  );

  const value = useMemo<OnboardingLxContextValue>(
    () => ({
      accountId,
      tenantId,
      isDesktop,
      desktopState,
      state: mergedState,
      completedCount,
      totalCount: ONBOARDING_LX_MILESTONE_IDS.length,
      modalOpen,
      modalMode,
      modalStep,
      checklistOpen,
      phonePairingOpen,
      openGuide,
      closeGuide,
      openPhonePairing,
      closePhonePairing,
      setChecklistOpen,
      setChecklistDismissed,
      recordMilestone,
      ...desktopActions,
      registerComposer,
      fillComposerAndClose,
      openSettingsSection,
    }),
    [
      accountId,
      tenantId,
      isDesktop,
      desktopState,
      mergedState,
      completedCount,
      modalOpen,
      modalMode,
      modalStep,
      checklistOpen,
      phonePairingOpen,
      openGuide,
      closeGuide,
      openPhonePairing,
      closePhonePairing,
      setChecklistDismissed,
      recordMilestone,
      desktopActions,
      registerComposer,
      fillComposerAndClose,
      openSettingsSection,
    ],
  );

  return (
    <OnboardingLxContext value={value}>
      {children}
      {modalOpen && (
        <Suspense fallback={null}>
          <LazyOnboardingModal initialStep={modalStep} mode={modalMode} />
        </Suspense>
      )}
      {checklistOpen && (
        <Suspense fallback={null}>
          <LazyChecklistDrawer />
        </Suspense>
      )}
      {phonePairingOpen && (
        <Suspense fallback={null}>
          <LazyQuickPhonePairingModal />
        </Suspense>
      )}
    </OnboardingLxContext>
  );
}
