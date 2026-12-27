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
  type DesktopOnboardingLxMilestoneId,
  type DesktopOnboardingLxState,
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
  const [desktopState, setDesktopState] =
    useState<DesktopOnboardingLxState | null>(null);
  const [desktopLoaded, setDesktopLoaded] = useState(!isDesktop);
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
      persistLocal((current) => {
        if (current.milestones[id]) return current;
        return {
          ...current,
          milestones: { ...current.milestones, [id]: nowIso },
        };
      });
      if (desktopApi) {
        void desktopApi
          .updateState({ milestones: { [id]: nowIso } })
          .then(setDesktopState)
          .catch(() => undefined);
      }
    },
    [desktopApi, persistLocal],
  );

  useEffect(() => {
    if (!desktopApi) return;
    let active = true;
    void desktopApi
      .getState()
      .then((next) => {
        if (!active) return;
        setDesktopState(next);
        setDesktopLoaded(true);
      })
      .catch(() => {
        if (active) setDesktopLoaded(true);
      });
    const offState = desktopApi.onState((next) => {
      if (active) setDesktopState(next);
    });
    const offOpen = desktopApi.onOpen((request) => {
      if (!active) return;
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
    return () => {
      active = false;
      offState();
      offOpen();
    };
  }, [desktopApi]);

  // Backfill durable Desktop completion state whenever an existing user is
  // detected (e.g. upgraded from pre-onboarding builds or after localhost port
  // drift), so subsequent origin shifts never re-trigger first-run onboarding.
  const hasDurableHistory = useMemo(
    () =>
      hasExistingOnboardingEvidence(localState, desktopState) ||
      (roomsLoaded && (roomCount > 1 || hasChatHistory)) ||
      !simple,
    [desktopState, hasChatHistory, localState, roomCount, roomsLoaded, simple],
  );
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
    if (!hasDurableHistory) return;
    existingCompletionSyncedRef.current = true;
    const nowIso = new Date().toISOString();
    void desktopApi
      .updateState({ completedAt: localState.completedAt ?? nowIso })
      .then(setDesktopState)
      .catch(() => undefined);
  }, [
    desktopApi,
    desktopLoaded,
    desktopState?.completedAt,
    desktopState?.skippedAt,
    hasDurableHistory,
    localState.completedAt,
    roomsLoaded,
  ]);

  // Auto-open ONCE only for brand-new users landing in their Another Me Simple
  // Mode chat (zero upgrade or port-drift interruption for existing users).
  useEffect(() => {
    if (autoOpenedRef.current) return;
    if (
      !eligibleAtMount ||
      !desktopLoaded ||
      !roomsLoaded ||
      !inChat ||
      inert ||
      !simple
    ) {
      return;
    }
    const onAnotherMeRoom =
      Boolean(anotherMeRoomId) && activeRoomId === anotherMeRoomId;
    const isFreshSpace = roomCount <= 1 && !hasChatHistory;
    if (!onAnotherMeRoom) return;
    if (
      !isFreshSpace ||
      hasExistingOnboardingEvidence(localState, desktopState)
    ) {
      autoOpenedRef.current = true;
      return;
    }
    autoOpenedRef.current = true;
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

  const closePhonePairing = useCallback(() => {
    setPhonePairingOpen(false);
  }, []);

  useEffect(() => {
    if (!phonePairingOpen) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      closePhonePairing();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [closePhonePairing, phonePairingOpen]);

  const closeGuide = useCallback(
    (options?: { readonly skipped?: boolean }) => {
      const nowIso = new Date().toISOString();
      setModalOpen(false);
      persistLocal((current) => ({
        ...current,
        completedAt: current.completedAt ?? nowIso,
        ...(options?.skipped ? { skippedAt: current.skippedAt ?? nowIso } : {}),
      }));
      if (desktopApi) {
        void desktopApi
          .updateState({
            completedAt: mergedState.completedAt ?? nowIso,
            ...(options?.skipped
              ? { skippedAt: mergedState.skippedAt ?? nowIso }
              : {}),
          })
          .then(setDesktopState)
          .catch(() => undefined);
      }
    },
    [desktopApi, mergedState.completedAt, mergedState.skippedAt, persistLocal],
  );

  const setChecklistDismissed = useCallback(
    (dismissed: boolean) => {
      if (dismissed) setChecklistOpen(false);
      persistLocal((current) => ({
        ...current,
        checklistDismissed: dismissed,
      }));
      if (desktopApi) {
        void desktopApi
          .updateState({ checklistDismissed: dismissed })
          .then(setDesktopState)
          .catch(() => undefined);
      }
    },
    [desktopApi, persistLocal],
  );

  const refreshRadar = useCallback(async () => {
    if (!desktopApi) return;
    const next = await desktopApi.refreshRadar();
    setDesktopState(next);
  }, [desktopApi]);

  const setQuickPanelShortcut = useCallback(
    async (accelerator: string | null) => {
      if (!desktopApi) return;
      const next = await desktopApi.setQuickPanelShortcut(accelerator);
      setDesktopState(next);
    },
    [desktopApi],
  );

  const tryQuickPanel = useCallback(async () => {
    recordMilestone("quick_panel");
    if (!desktopApi) return;
    const next = await desktopApi.tryQuickPanel();
    setDesktopState(next);
  }, [desktopApi, recordMilestone]);

  const setOpenAtLogin = useCallback(
    async (on: boolean) => {
      if (!desktopApi) return;
      const next = await desktopApi.setOpenAtLogin(on);
      setDesktopState(next);
    },
    [desktopApi],
  );

  const setHudIsland = useCallback(
    async (on: boolean) => {
      if (!desktopApi) return;
      const next = await desktopApi.setHudIsland(on);
      setDesktopState(next);
    },
    [desktopApi],
  );

  const pickReadOnlyFolder = useCallback(async () => {
    if (!desktopApi) return null;
    const result = await desktopApi.pickReadOnlyFolder();
    setDesktopState(result.state);
    if (result.granted) {
      recordMilestone("folder_grant");
    }
    return result.granted;
  }, [desktopApi, recordMilestone]);

  const cancelBackgroundDownload = useCallback(async () => {
    if (!desktopApi) return;
    const next = await desktopApi.cancelBackgroundDownload();
    setDesktopState(next);
  }, [desktopApi]);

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
      refreshRadar,
      setQuickPanelShortcut,
      tryQuickPanel,
      setOpenAtLogin,
      setHudIsland,
      pickReadOnlyFolder,
      cancelBackgroundDownload,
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
      refreshRadar,
      setQuickPanelShortcut,
      tryQuickPanel,
      setOpenAtLogin,
      setHudIsland,
      pickReadOnlyFolder,
      cancelBackgroundDownload,
      registerComposer,
      fillComposerAndClose,
      openSettingsSection,
    ],
  );

  return (
    <OnboardingLxContext value={value}>
      {children}
      {modalOpen ? (
        <Suspense fallback={null}>
          <LazyOnboardingModal initialStep={modalStep} mode={modalMode} />
        </Suspense>
      ) : null}
      {checklistOpen ? (
        <Suspense fallback={null}>
          <LazyChecklistDrawer />
        </Suspense>
      ) : null}
      {phonePairingOpen ? (
        <Suspense fallback={null}>
          <LazyQuickPhonePairingModal />
        </Suspense>
      ) : null}
    </OnboardingLxContext>
  );
}
