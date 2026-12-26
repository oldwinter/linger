import { TerminalWorkspace, type ListSelection } from "./terminal-workspace";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Add01Icon,
  ArrowLeft01Icon,
  BellIcon,
  BellOffIcon,
  Cancel01Icon,
  ClipboardCopyIcon,
  ComputerTerminal01Icon,
  FlashIcon,
  Folder01Icon,
  GitBranchIcon,
  Layers01Icon,
  MaximizeScreenIcon,
  MinimizeScreenIcon,
  Moon02Icon,
  PinIcon,
  PinOffIcon,
  RefreshIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Spinner } from "@/components/ui/spinner";
import {
  canResumeShell,
  terminalIdentity,
  isPlainLaunch,
  terminalMachine,
  isTerminalControl,
  readPreference,
  writePreference,
} from "./terminal-project";
import { Skeleton } from "@/components/ui/skeleton";
import type { TeamHubApi } from "@/features/teamhub/teamhub-api";
import { commonMessages } from "@/i18n/common.messages";
import { useInterfaceMode } from "../rooms/interface-mode/workspace-context";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import { isInsideXterm } from "@/lib/modal-presence";

import { useStableTerminal } from "./alma-ux-lingerx/conversation-stability";
import {
  isInsideProtectedTerminalSurface,
  wasXtermEscapeRecent,
} from "./alma-ux-lingerx/escape-guard";
import {
  addFileQuoteItem,
  removeFileQuoteItem,
  type FileQuoteItem,
  type NewFileQuoteInput,
} from "./alma-ux-lingerx/file-quote-tray";
import { herdrCoreUxMessages as ux } from "./alma-ux-lingerx/herdr-core-ux.messages";
import { isPtyExhaustedError } from "./alma-ux-lingerx/session-health-helpers";
import {
  PtyCapacityAlert,
  SessionRepairBar,
} from "./alma-ux-lingerx/session-repair-bar";
import { SleepingPaneBadge } from "./alma-ux-lingerx/sleep-settings-panel";
import {
  formatSafeUserError,
  hasArchiveFeature,
  hasSearchFeature,
  hasSleepFeature,
  isAbortError,
} from "./alma-ux-lingerx/wave-3a-capabilities";
import {
  createHerdrCoreClient,
  getDesktopHerdrCoreApi,
  HerdrCoreApiError,
  isHerdrCoreNotInstalledError,
  type HerdrCoreClient,
} from "./api";
import { HerdrFullscreenPortalContext } from "./fullscreen-portal-context";
import { herdrCoreMessages as m } from "./herdr-core.messages";
import {
  useHerdrCoreEvents,
  type TeamHubEventTransport,
} from "./herdr-core-events";
import { LaunchTerminalDialog } from "./launch-terminal-dialog";
import { HerdrCoreStatusPill } from "./status-pill";
import { TerminalLightView } from "./terminal-light-view";
import { coerceTerminalCwd, normalizeLaunchCwdInput } from "./terminal-paths";
import { TerminalSidebarList } from "./terminal-sidebar-list";
import {
  buildHerdrAppAdoption,
  buildTerminalTree,
  filterTerminals,
  flattenTerminalTree,
  formatSpaceDisplayLabel,
  parseHerdrAppDoc,
  supportsConversationView,
  terminalCurrentCwd,
  terminalDisplayName,
  terminalStatusWord,
  type TerminalFilterCriteria,
} from "./tree";
import type {
  DesktopHerdrCoreBridgeInfo,
  HerdrCoreLaunchRequest,
  HerdrCoreMachine,
  HerdrCoreTemplate,
  HerdrCoreTerminal,
  HerdrCoreTerminalsResponse,
} from "./types";
import { useHerdrClipboard } from "./use-herdr-clipboard";
import {
  WorktreeDiffStepInView,
  type WorktreeDiffFocusTarget,
} from "./worktree-diff-view";

// Strictly lazy-loaded so Light Mode and initial Room renders never download xterm.
const LazyXtermView = lazy(() =>
  import("./lazy-xterm-view").then((module) => ({
    default: module.LazyXtermView,
  })),
);
const LazyArchiveSessionsDrawer = lazy(() =>
  import("./alma-ux-lingerx/archive-sessions-drawer").then((module) => ({
    default: module.ArchiveSessionsDrawer,
  })),
);
const LazySleepSettingsPanel = lazy(() =>
  import("./alma-ux-lingerx/sleep-settings-panel").then((module) => ({
    default: module.SleepSettingsPanel,
  })),
);

const EMPTY_TERMINALS: readonly HerdrCoreTerminal[] = [];
const START_COMMAND = "hc server start";
const FULLSCREEN_FOCUSABLE_SELECTOR = [
  "button:not([disabled])",
  "[href]",
  'input:not([disabled]):not([type="hidden"])',
  "select:not([disabled])",
  "textarea:not([disabled])",
  '[tabindex]:not([tabindex="-1"])',
].join(", ");

function escapeAttrValue(value: string): string {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
    return CSS.escape(value);
  }
  return value.replace(/["\\]/g, "\\$&");
}

function isVisibleNonInertElement(
  element: Element | null,
): element is HTMLElement {
  if (!(element instanceof HTMLElement) || !element.isConnected) return false;
  if (element.closest("[hidden], [inert], [aria-hidden='true']")) return false;
  if (element.inert) return false;
  if (typeof element.checkVisibility === "function") {
    return element.checkVisibility({ checkVisibilityCSS: true });
  }
  for (let cur: HTMLElement | null = element; cur; cur = cur.parentElement) {
    const style = window.getComputedStyle(cur);
    if (style.display === "none" || style.visibility === "hidden") {
      return false;
    }
  }
  return true;
}

function isVisibleFullscreenFocusable(element: HTMLElement): boolean {
  if (!isVisibleNonInertElement(element)) return false;
  if (
    element.hasAttribute("disabled") ||
    element.getAttribute("aria-disabled") === "true"
  ) {
    return false;
  }
  return true;
}

function getFullscreenFocusables(root: HTMLElement | null): HTMLElement[] {
  if (!root) return [];
  return Array.from(
    root.querySelectorAll<HTMLElement>(FULLSCREEN_FOCUSABLE_SELECTOR),
  ).filter(isVisibleFullscreenFocusable);
}

function getOwnedBodyModals(ownerId: string): HTMLElement[] {
  if (!ownerId || typeof document === "undefined") return [];
  const markerSelector = `[data-herdr-owned-portal="${escapeAttrValue(ownerId)}"]`;
  const owned: HTMLElement[] = [];
  for (const child of Array.from(document.body.children)) {
    if (!(child instanceof HTMLElement)) continue;
    if (
      child.matches(markerSelector) ||
      child.querySelector(markerSelector) !== null
    ) {
      owned.push(child);
    }
  }
  return owned;
}

function isOwnedDocumentBodyChild(
  element: HTMLElement,
  portalHost: HTMLElement,
  ownerId: string,
): boolean {
  if (element === portalHost) return true;
  const markerSelector = ownerId
    ? `[data-herdr-owned-portal="${escapeAttrValue(ownerId)}"]`
    : "";
  if (
    markerSelector &&
    (element.matches(markerSelector) ||
      element.querySelector(markerSelector) !== null)
  ) {
    return true;
  }
  if (!element.id) return false;
  const triggerSelector = `[aria-expanded="true"][aria-controls="${escapeAttrValue(element.id)}"]`;
  const ownedContainers = [portalHost, ...getOwnedBodyModals(ownerId)];
  return ownedContainers.some(
    (container) => container.querySelector(triggerSelector) !== null,
  );
}

function hasActiveOwnedFullscreenOverlay(
  portalHost: HTMLElement | null,
  ownerId: string,
  options?: { readonly includeLoadingTriggers?: boolean },
): boolean {
  if (!portalHost) return false;
  const fullscreenDialog = portalHost.querySelector<HTMLElement>(
    '[data-testid="herdr-fullscreen-dialog"]',
  );
  const ownedBodyModals = getOwnedBodyModals(ownerId);

  for (const modal of ownedBodyModals) {
    if (
      modal !== fullscreenDialog &&
      isVisibleNonInertElement(modal) &&
      (modal.tagName !== "DIALOG" || modal.hasAttribute("open"))
    ) {
      return true;
    }
  }
  for (const nestedModal of Array.from(
    portalHost.querySelectorAll(
      'dialog[open], [role="dialog"][aria-modal="true"], [role="alertdialog"]',
    ),
  )) {
    if (
      nestedModal !== fullscreenDialog &&
      isVisibleNonInertElement(nestedModal)
    ) {
      return true;
    }
  }

  const ownedContainers = [portalHost, ...ownedBodyModals];
  for (const container of ownedContainers) {
    for (const overlay of Array.from(
      container.querySelectorAll('[role="menu"], [role="listbox"]'),
    )) {
      if (isVisibleNonInertElement(overlay)) {
        return true;
      }
    }
    for (const trigger of Array.from(
      container.querySelectorAll<HTMLElement>(
        '[aria-expanded="true"][aria-controls]',
      ),
    )) {
      if (!isVisibleNonInertElement(trigger)) continue;
      const targetId = trigger.getAttribute("aria-controls");
      if (!targetId) continue;
      const target = document.getElementById(targetId);
      if (isVisibleNonInertElement(target)) {
        return true;
      }
      const popupKind = trigger.getAttribute("aria-haspopup");
      if (
        options?.includeLoadingTriggers &&
        target === null &&
        (popupKind === "listbox" || popupKind === "menu")
      ) {
        return true;
      }
    }
  }
  return false;
}

export interface HerdrCoreWorkbenchProps {
  readonly computerId: string;
  readonly isDesktopLocalComputer?: boolean;
  readonly embedded?: boolean;
  readonly fullscreen?: boolean;
  readonly onToggleFullscreen?: () => void;
  readonly roomId?: string;
  readonly tenantId?: string;
  readonly defaultWorkItemId?: string;
  readonly initialAddress?: string;
  readonly client?: HerdrCoreClient;
  readonly teamHubApi?: TeamHubApi;
  readonly teamHubEvents?: TeamHubEventTransport;
  readonly onSendToRoomChat?: (text: string) => boolean;
  readonly projectKey?: string;
  readonly dialogOpen?: boolean;
  readonly directOpen?: boolean;
  readonly onOpenWorkItem?: (id: string) => void;
  readonly onRegisterCancelHandler?: (handler: (() => boolean) | null) => void;
  readonly className?: string;
}

export function HerdrCoreWorkbench({
  computerId,
  isDesktopLocalComputer = false,
  embedded = false,
  fullscreen: controlledFullscreen,
  onToggleFullscreen,
  roomId,
  tenantId,
  defaultWorkItemId = "",
  initialAddress,
  client: providedClient,
  teamHubApi,
  teamHubEvents,
  onSendToRoomChat,
  className,
  projectKey,
  dialogOpen = true,
  directOpen = false,
  onOpenWorkItem,
  onRegisterCancelHandler,
}: HerdrCoreWorkbenchProps) {
  const t = useT();
  const queryClient = useQueryClient();
  const desktopApi = useMemo(() => getDesktopHerdrCoreApi(), []);
  const [bridgeChecked, setBridgeChecked] = useState(false);
  const [desktopBridge, setDesktopBridge] =
    useState<DesktopHerdrCoreBridgeInfo | null>(null);
  const [startingLocalCore, setStartingLocalCore] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);
  const mode = useInterfaceMode();
  const completed = mode?.completed;
  const simple = Boolean(mode?.simple);
  const startCmdCopy = useHerdrClipboard();
  const addressCopy = useHerdrClipboard();

  useEffect(() => {
    if (!isDesktopLocalComputer || !desktopApi || providedClient) {
      setDesktopBridge(null);
      return;
    }
    let active = true;
    void desktopApi
      .getBridge()
      .then((info) => {
        if (active) setDesktopBridge(info);
      })
      .catch(() => {
        if (active) setDesktopBridge(null);
      })
      .finally(() => {
        if (active) setBridgeChecked(true);
      });
    return () => {
      active = false;
    };
  }, [desktopApi, isDesktopLocalComputer, providedClient]);

  const client = useMemo(
    () =>
      providedClient ??
      createHerdrCoreClient({
        computerId,
        directBridge: isDesktopLocalComputer ? desktopBridge : null,
        teamHubApi,
      }),
    [
      computerId,
      desktopBridge,
      isDesktopLocalComputer,
      providedClient,
      teamHubApi,
    ],
  );

  const [owned, setOwned] = useState(() =>
    readPreference(projectKey && projectKey + ".owner"),
  );
  const [granted, setGranted] = useState<string | null>(null);
  const [projectCwd, setProjectCwd] = useState(
    () => readPreference(projectKey && projectKey + ".cwd") ?? "",
  );
  const [filters, setFilters] = useState<TerminalFilterCriteria>({
    machine: "all",
    roomId,
    roomOnly: Boolean(roomId) && !initialAddress && !defaultWorkItemId,
    workItemId: defaultWorkItemId,
    status: "all",
    search: "",
    showFinished: Boolean(initialAddress || defaultWorkItemId),
  });
  const [groupBySpace, setGroupBySpace] = useState(false);
  const [selectedAddress, setSelectedAddress] = useState<string | null>(
    initialAddress ?? null,
  );
  const [viewMode, setViewMode] = useState<"light" | "interactive" | "changes">(
    "light",
  );
  // Narrow container (<720px) switches cleanly between list and detail panes.
  const [narrowPane, setNarrowPane] = useState<"list" | "detail">(
    initialAddress || defaultWorkItemId ? "detail" : "list",
  );
  useEffect(() => {
    if (simple && viewMode === "changes") setViewMode("light");
  }, [simple, viewMode]);
  const [launchOpen, setLaunchOpen] = useState(false);
  const [internalFullscreen, setInternalFullscreen] = useState(false);
  const [launching, setLaunching] = useState(false);
  const effectiveInternalFullscreen =
    !onToggleFullscreen && internalFullscreen && dialogOpen;
  const isFullscreen = onToggleFullscreen
    ? Boolean(controlledFullscreen)
    : effectiveInternalFullscreen;
  const handleToggleFullscreen = () => {
    if (onToggleFullscreen) {
      onToggleFullscreen();
    } else {
      setInternalFullscreen((prev) => !prev);
    }
  };
  const contentRef = useRef<HTMLDivElement>(null);
  const sidebarListRef = useRef<HTMLElement>(null);
  const inlineSlotRef = useRef<HTMLDivElement>(null);
  const workspaceCancelRef = useRef<(() => boolean) | null>(null);
  const prevInternalFullscreenRef = useRef(false);
  const fullscreenOwnerId = useId();
  // Keep one stable portal host DOM node per workbench instance so toggling
  // fullscreen escapes ancestor clip-path/overflow/stacking contexts via
  // document.body without unmounting React subtrees or live PTY WebSockets.
  const [portalHost] = useState<HTMLDivElement | null>(() =>
    typeof document === "undefined" ? null : document.createElement("div"),
  );
  const fullscreenPortalContext = useMemo(
    () => ({
      active: dialogOpen,
      ownerId: fullscreenOwnerId,
      portalContainer: effectiveInternalFullscreen ? portalHost : null,
    }),
    [dialogOpen, effectiveInternalFullscreen, fullscreenOwnerId, portalHost],
  );
  const handleRegisterWorkspaceCancel = useCallback(
    (handler: (() => boolean) | null) => {
      workspaceCancelRef.current = handler;
    },
    [],
  );
  useEffect(() => {
    if (!dialogOpen) {
      setInternalFullscreen(false);
      setLaunchOpen(false);
    }
  }, [dialogOpen]);
  useLayoutEffect(
    () => () => {
      portalHost?.remove();
    },
    [portalHost],
  );
  useLayoutEffect(() => {
    if (!portalHost) return;
    if (onToggleFullscreen) {
      portalHost.remove();
      prevInternalFullscreenRef.current = false;
      return;
    }
    const wasFullscreen = prevInternalFullscreenRef.current;
    prevInternalFullscreenRef.current = effectiveInternalFullscreen;
    const prevActive =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    const focusWasInside = Boolean(
      prevActive && portalHost.contains(prevActive),
    );
    if (effectiveInternalFullscreen) {
      portalHost.className = "contents";
      portalHost.dataset.testid = "herdr-fullscreen-portal";
      if (portalHost.parentNode !== document.body) {
        document.body.appendChild(portalHost);
      }
      // Mark all unrelated document.body siblings (both pre-existing and
      // late-mounted) inert while fullscreen is open, recording each element's
      // pre-existing inert state for exact restoration on exit/unmount/StrictMode.
      const inerted = new Map<
        HTMLElement,
        { readonly hadAttr: boolean; readonly prop: boolean }
      >();
      const markSiblingInert = (node: Node) => {
        if (!(node instanceof HTMLElement)) return;
        if (
          inerted.has(node) ||
          node.tagName === "SCRIPT" ||
          node.tagName === "STYLE" ||
          isOwnedDocumentBodyChild(node, portalHost, fullscreenOwnerId)
        ) {
          return;
        }
        const hadAttr = node.hasAttribute("inert");
        const prop = Boolean(node.inert);
        if (hadAttr || prop) return;
        inerted.set(node, { hadAttr, prop });
        node.inert = true;
        node.setAttribute("inert", "");
      };
      for (const child of Array.from(document.body.children)) {
        markSiblingInert(child);
      }
      const observer =
        typeof MutationObserver === "function"
          ? new MutationObserver((records) => {
              for (const record of records) {
                for (const added of Array.from(record.addedNodes)) {
                  markSiblingInert(added);
                }
              }
            })
          : null;
      observer?.observe(document.body, { childList: true });
      if (!wasFullscreen) {
        const toggleBtn = portalHost.querySelector<HTMLButtonElement>(
          '[data-testid="herdr-toggle-fullscreen"]',
        );
        if (focusWasInside && prevActive && prevActive.isConnected) {
          prevActive.focus();
        } else if (toggleBtn) {
          toggleBtn.focus();
        } else {
          const dialogEl = portalHost.querySelector<HTMLElement>(
            '[data-testid="herdr-fullscreen-dialog"]',
          );
          (getFullscreenFocusables(dialogEl)[0] ?? dialogEl)?.focus();
        }
      }
      return () => {
        observer?.disconnect();
        for (const [el, prev] of inerted) {
          el.inert = prev.prop;
          if (prev.hadAttr) {
            el.setAttribute("inert", "");
          } else {
            el.removeAttribute("inert");
          }
        }
        inerted.clear();
      };
    }

    portalHost.className = "h-full min-h-0 w-full";
    delete portalHost.dataset.testid;
    const slot = inlineSlotRef.current;
    if (slot && portalHost.parentNode !== slot) {
      slot.appendChild(portalHost);
    }
    if (
      wasFullscreen &&
      dialogOpen &&
      (focusWasInside ||
        !prevActive ||
        prevActive === document.body ||
        prevActive === document.documentElement)
    ) {
      portalHost
        .querySelector<HTMLButtonElement>(
          '[data-testid="herdr-toggle-fullscreen"]',
        )
        ?.focus();
    }
  }, [
    dialogOpen,
    effectiveInternalFullscreen,
    fullscreenOwnerId,
    onToggleFullscreen,
    portalHost,
  ]);
  useEffect(() => {
    if (!effectiveInternalFullscreen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.isComposing ||
        event.keyCode === 229 ||
        event.defaultPrevented
      ) {
        return;
      }
      if (event.key === "Tab") {
        if (
          isInsideXterm(event.target) ||
          hasActiveOwnedFullscreenOverlay(portalHost, fullscreenOwnerId)
        ) {
          return;
        }
        const dialogEl = portalHost?.querySelector<HTMLElement>(
          '[data-testid="herdr-fullscreen-dialog"]',
        );
        if (!dialogEl) return;
        const focusables = getFullscreenFocusables(dialogEl);
        if (focusables.length === 0) {
          event.preventDefault();
          dialogEl.focus();
          return;
        }
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        const active =
          document.activeElement instanceof HTMLElement
            ? document.activeElement
            : null;
        if (!active || !dialogEl.contains(active)) {
          event.preventDefault();
          (event.shiftKey ? last : first).focus();
          return;
        }
        if (event.shiftKey) {
          if (active === first || active === dialogEl) {
            event.preventDefault();
            last.focus();
          }
        } else if (active === last) {
          event.preventDefault();
          first.focus();
        }
        return;
      }
      if (event.key !== "Escape") return;
      if (
        wasXtermEscapeRecent() ||
        isInsideXterm(event.target) ||
        isInsideProtectedTerminalSurface(event.target) ||
        isInsideProtectedTerminalSurface(document.activeElement) ||
        hasActiveOwnedFullscreenOverlay(portalHost, fullscreenOwnerId, {
          includeLoadingTriggers: true,
        })
      ) {
        return;
      }
      if (workspaceCancelRef.current?.()) {
        event.preventDefault();
        return;
      }
      event.preventDefault();
      setInternalFullscreen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [effectiveInternalFullscreen, fullscreenOwnerId, portalHost]);
  const [launchError, setLaunchError] = useState<string | null>(null);
  const [launchErrorPtyExhausted, setLaunchErrorPtyExhausted] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [archiveDrawerState, setArchiveDrawerState] = useState<{
    readonly open: boolean;
    readonly initialEntryId: string | null;
    readonly triggerEl: HTMLElement | null;
  }>({ open: false, initialEntryId: null, triggerEl: null });
  const [sleepSettingsState, setSleepSettingsState] = useState<{
    readonly open: boolean;
    readonly triggerEl: HTMLElement | null;
  }>({ open: false, triggerEl: null });
  const [pendingWorkspaceAttach, setPendingWorkspaceAttach] =
    useState<HerdrCoreTerminal | null>(null);
  const [mutatingMuteAddress, setMutatingMuteAddress] = useState<string | null>(
    null,
  );
  const [mutatingPinAddress, setMutatingPinAddress] = useState<string | null>(
    null,
  );
  const [archivingAddress, setArchivingAddress] = useState<string | null>(null);
  const [stagedQuotesByTerminal, setStagedQuotesByTerminal] = useState<
    Readonly<Record<string, readonly FileQuoteItem[]>>
  >({});
  const [draftByTerminal, setDraftByTerminal] = useState<
    Readonly<Record<string, string>>
  >({});
  const [diffFocusTarget, setDiffFocusTarget] = useState<
    (WorktreeDiffFocusTarget & { readonly terminalKey: string }) | null
  >(null);
  const [syncingAddress, setSyncingAddress] = useState<string | null>(null);
  const [quickKeyBusyAddress, setQuickKeyBusyAddress] = useState<string | null>(
    null,
  );
  const mountedRef = useRef(true);
  const targetEpochRef = useRef(0);
  const prevComputerIdRef = useRef(computerId);
  const prevSelectionKeyRef = useRef({ computerId, initialAddress });
  const launchingRef = useRef(false);
  const startingLocalCoreRef = useRef(false);
  const quickKeyLockRef = useRef(false);
  const syncingLockRef = useRef(false);
  const muteBusyRef = useRef(false);
  const muteAbortRef = useRef<AbortController | null>(null);
  const pinBusyRef = useRef(false);
  const pinAbortRef = useRef<AbortController | null>(null);
  const archiveBusyRef = useRef(false);
  const archiveAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const isEpochCurrent = useCallback(
    (epoch: number) => mountedRef.current && targetEpochRef.current === epoch,
    [],
  );

  // Invalidate in-flight actions and reset per-computer state whenever the
  // target computer changes without remounting this workbench.
  useEffect(() => {
    const switched = prevComputerIdRef.current !== computerId;
    prevComputerIdRef.current = computerId;
    targetEpochRef.current += 1;
    if (switched) {
      launchingRef.current = false;
      startingLocalCoreRef.current = false;
      quickKeyLockRef.current = false;
      syncingLockRef.current = false;
      muteAbortRef.current?.abort();
      muteAbortRef.current = null;
      muteBusyRef.current = false;
      pinAbortRef.current?.abort();
      pinAbortRef.current = null;
      pinBusyRef.current = false;
      archiveAbortRef.current?.abort();
      archiveAbortRef.current = null;
      archiveBusyRef.current = false;
      setStartingLocalCore(false);
      setLaunchOpen(false);
      setLaunching(false);
      setArchiveDrawerState({
        open: false,
        initialEntryId: null,
        triggerEl: null,
      });
      setSleepSettingsState({ open: false, triggerEl: null });
      setPendingWorkspaceAttach(null);
      setMutatingMuteAddress(null);
      setMutatingPinAddress(null);
      setArchivingAddress(null);
      setProjectCwd(readPreference(projectKey && projectKey + ".cwd") ?? "");
      setFilters((prev) => ({ ...prev, machine: "all" }));
      setLaunchError(null);
      setLaunchErrorPtyExhausted(false);
      setStartError(null);
      setActionError(null);
      setActionNotice(null);
      setStagedQuotesByTerminal({});
      setDraftByTerminal({});
      setDiffFocusTarget(null);
      setSyncingAddress(null);
      setQuickKeyBusyAddress(null);
    }
    return () => {
      targetEpochRef.current += 1;
      muteAbortRef.current?.abort();
      pinAbortRef.current?.abort();
      archiveAbortRef.current?.abort();
    };
  }, [computerId, projectKey]);

  // Keep selected terminal synced to computer switches or explicit deep links
  // without cancelling an open Launch dialog on the same computer.
  useEffect(() => {
    const prev = prevSelectionKeyRef.current;
    if (
      prev.computerId === computerId &&
      prev.initialAddress === initialAddress
    ) {
      return;
    }
    prevSelectionKeyRef.current = { computerId, initialAddress };
    setSelectedAddress(initialAddress ?? null);
    setNarrowPane(initialAddress ? "detail" : "list");
  }, [computerId, initialAddress]);

  useEffect(() => {
    if (initialAddress || defaultWorkItemId) {
      setFilters((prev) =>
        prev.roomOnly || !prev.showFinished
          ? { ...prev, roomOnly: false, showFinished: true }
          : prev,
      );
    }
  }, [defaultWorkItemId, initialAddress]);
  const desktopReportsNotInstalled =
    isDesktopLocalComputer && desktopBridge?.detection.installed === false;
  const eventsConnectedRef = useRef(false);

  const statusQuery = useQuery({
    queryKey: ["herdr-core", "status", computerId, client.transportMode],
    queryFn: ({ signal }) => client.getStatus(signal),
    refetchOnMount: "always",
    retry: false,
    refetchOnWindowFocus: (query) =>
      !eventsConnectedRef.current &&
      !desktopReportsNotInstalled &&
      !isHerdrCoreNotInstalledError(query.state.error),
    refetchInterval: (query) => {
      if (!dialogOpen || eventsConnectedRef.current) {
        return false;
      }
      if (
        desktopReportsNotInstalled ||
        isHerdrCoreNotInstalledError(query.state.error)
      ) {
        return false;
      }
      if (
        query.state.error instanceof HerdrCoreApiError &&
        query.state.error.kind === "not_implemented"
      ) {
        return false;
      }
      return 10_000;
    },
  });

  const isAvailable =
    !statusQuery.isError && Boolean(statusQuery.data?.available);

  const includeFinished = directOpen || filters.showFinished;
  const eventsState = useHerdrCoreEvents({
    client,
    computerId,
    enabled:
      isAvailable &&
      dialogOpen &&
      (!isDesktopLocalComputer ||
        !desktopApi ||
        bridgeChecked ||
        Boolean(providedClient)),
    includeFinished,
    queryClient,
    teamHubEvents,
  });
  const isEventsConnected = eventsState === "connected";
  useLayoutEffect(() => {
    eventsConnectedRef.current = isEventsConnected;
  }, [isEventsConnected]);

  const terminalsQuery = useQuery({
    queryKey: [
      "herdr-core",
      "terminals",
      computerId,
      client.transportMode,
      includeFinished,
    ],
    queryFn: ({ signal }) =>
      client.listTerminals({ all: includeFinished }, signal),
    enabled: isAvailable,
    refetchOnMount: "always",
    refetchOnWindowFocus: !isEventsConnected,
    retry: false,
    refetchInterval: dialogOpen && !isEventsConnected ? 5_000 : false,
  });

  const templatesQuery = useQuery({
    queryKey: ["herdr-core", "templates", computerId, client.transportMode],
    queryFn: ({ signal }) => client.listTemplates(signal),
    enabled: isAvailable && (directOpen || launchOpen),
    retry: false,
  });

  const herdrAppDocQuery = useQuery({
    queryKey: [
      "herdr-core",
      "doc",
      "herdr-app",
      computerId,
      client.transportMode,
    ],
    queryFn: ({ signal }) => client.getDoc("herdr-app", undefined, signal),
    enabled: isAvailable,
    retry: false,
    staleTime: 30_000,
  });

  const herdrAppDoc = useMemo(
    () => parseHerdrAppDoc(herdrAppDocQuery.data?.value),
    [herdrAppDocQuery.data?.value],
  );

  const allTerminals = useMemo(
    () =>
      Array.isArray(terminalsQuery.data?.terminals)
        ? terminalsQuery.data.terminals.filter(
            (term): term is HerdrCoreTerminal =>
              Boolean(term) &&
              typeof term === "object" &&
              typeof term.address === "string",
          )
        : EMPTY_TERMINALS,
    [terminalsQuery.data?.terminals],
  );
  const machines = useMemo(() => {
    const raw =
      terminalsQuery.data?.machines ?? statusQuery.data?.machines ?? [];
    return Array.isArray(raw)
      ? raw.filter(
          (machine): machine is HerdrCoreMachine =>
            Boolean(machine) &&
            typeof machine === "object" &&
            typeof machine.name === "string",
        )
      : [];
  }, [statusQuery.data?.machines, terminalsQuery.data?.machines]);
  const templates = useMemo(
    () =>
      Array.isArray(templatesQuery.data?.templates)
        ? templatesQuery.data.templates.filter(
            (tpl): tpl is HerdrCoreTemplate =>
              Boolean(tpl) &&
              typeof tpl === "object" &&
              typeof tpl.name === "string",
          )
        : [],
    [templatesQuery.data?.templates],
  );

  const filteredTerminals = useMemo(
    () => filterTerminals(allTerminals, { ...filters, roomId }),
    [allTerminals, filters, roomId],
  );

  const orderedFlat = useMemo(
    () => flattenTerminalTree(buildTerminalTree(filteredTerminals)),
    [filteredTerminals],
  );

  const blockedCount = useMemo(
    () =>
      allTerminals.filter(
        (term) =>
          term.state === "live" && terminalStatusWord(term) === "blocked",
      ).length,
    [allTerminals],
  );

  const activeAddress =
    selectedAddress &&
    filteredTerminals.some((term) => term.address === selectedAddress)
      ? selectedAddress
      : initialAddress &&
          selectedAddress === initialAddress &&
          !allTerminals.some((term) => term.address === initialAddress)
        ? null
        : (orderedFlat[0]?.terminal.address ?? null);

  const rawSelectedTerminal = activeAddress
    ? (filteredTerminals.find((term) => term.address === activeAddress) ?? null)
    : null;
  const selectedTerminal = useStableTerminal(rawSelectedTerminal);

  const coreId = statusQuery.data?.core_id;
  const selectedId = selectedTerminal
    ? terminalIdentity(coreId, selectedTerminal)
    : null;
  const canWrite = Boolean(
    selectedId &&
    (selectedId === granted ||
      (selectedId === owned &&
        selectedTerminal &&
        canResumeShell(selectedTerminal))),
  );
  const canWriteRef = useRef(canWrite);
  const selectedIdRef = useRef(selectedId);
  const ownedRef = useRef(owned);
  useEffect(() => {
    canWriteRef.current = canWrite;
    selectedIdRef.current = selectedId;
    ownedRef.current = owned;
  }, [canWrite, selectedId, owned]);
  const changeWrite = useCallback(
    (enabled: boolean) => {
      const currentSelectedId = selectedIdRef.current;
      setGranted(enabled ? currentSelectedId : null);
      if (!enabled && currentSelectedId === ownedRef.current) {
        setOwned(null);
        writePreference(projectKey && projectKey + ".owner", "");
      }
    },
    [projectKey],
  );
  const handleToggleLightWrite = useCallback(() => {
    changeWrite(!canWriteRef.current);
  }, [changeWrite]);
  const handleWorkbenchCancel = useCallback((): boolean => {
    if (archiveDrawerState.open) {
      setArchiveDrawerState({
        open: false,
        initialEntryId: null,
        triggerEl: null,
      });
      return true;
    }
    if (sleepSettingsState.open) {
      setSleepSettingsState({ open: false, triggerEl: null });
      return true;
    }
    if (launchOpen) {
      setLaunchOpen(false);
      return true;
    }
    if (workspaceCancelRef.current?.()) {
      return true;
    }
    if (wasXtermEscapeRecent()) {
      return true;
    }
    if (
      typeof document !== "undefined" &&
      (isInsideXterm(document.activeElement) ||
        isInsideProtectedTerminalSurface(document.activeElement))
    ) {
      return true;
    }
    // Keep outer terminal modals open on Escape whenever an active terminal
    // session is open; empty / unavailable states may still close cleanly.
    if (
      isAvailable &&
      (directOpen ? allTerminals.length > 0 : Boolean(selectedTerminal))
    ) {
      return true;
    }
    return false;
  }, [
    allTerminals.length,
    archiveDrawerState.open,
    directOpen,
    isAvailable,
    launchOpen,
    selectedTerminal,
    sleepSettingsState.open,
  ]);

  useEffect(() => {
    onRegisterCancelHandler?.(handleWorkbenchCancel);
    return () => onRegisterCancelHandler?.(null);
  }, [handleWorkbenchCancel, onRegisterCancelHandler]);
  const preserveInteractiveGrantRef = useRef(false);
  const prevViewModeRef = useRef(viewMode);
  useEffect(() => {
    const prevMode = prevViewModeRef.current;
    prevViewModeRef.current = viewMode;
    if (prevMode === "changes" && viewMode !== "changes") {
      setDiffFocusTarget(null);
    }
    // Preserve Conversation write access when switching between Conversation
    // and Changes to pick file quotes, or when explicitly handing off into
    // writable Live Terminal (slash bridge / reconnect); reset otherwise.
    if (viewMode === "interactive" && preserveInteractiveGrantRef.current) {
      preserveInteractiveGrantRef.current = false;
      return;
    }
    preserveInteractiveGrantRef.current = false;
    if (prevMode === "interactive" || viewMode === "interactive") {
      setGranted(null);
    }
  }, [viewMode]);
  useEffect(() => {
    preserveInteractiveGrantRef.current = false;
    setGranted(null);
    setDiffFocusTarget(null);
  }, [selectedId, computerId]);
  const switchToWritableLiveTerminal = useCallback(() => {
    const currentSelectedId = selectedIdRef.current;
    preserveInteractiveGrantRef.current = true;
    if (currentSelectedId) {
      setGranted(currentSelectedId);
    }
    setViewMode("interactive");
  }, []);
  const handleViewOpenTerminals = useCallback(() => {
    setNarrowPane("list");
    setFilters((prev) => ({
      ...prev,
      machine: "all",
      roomOnly: false,
      status: "all",
      search: "",
    }));
    const focusSidebar = () => {
      const el = sidebarListRef.current;
      if (!el) return;
      el.focus({ preventScroll: false });
      if (typeof el.scrollIntoView === "function") {
        el.scrollIntoView({ block: "nearest" });
      }
    };
    if (
      typeof window !== "undefined" &&
      typeof window.requestAnimationFrame === "function"
    ) {
      window.requestAnimationFrame(focusSidebar);
    } else {
      focusSidebar();
    }
  }, []);
  useLayoutEffect(() => {
    if (
      narrowPane === "detail" &&
      viewMode === "interactive" &&
      !isTerminalControl(document.activeElement)
    ) {
      contentRef.current
        ?.querySelector<HTMLTextAreaElement>(".xterm-helper-textarea")
        ?.focus();
    }
  }, [narrowPane, isFullscreen, viewMode]);
  const refreshAll = useCallback(() => {
    void queryClient.invalidateQueries({
      queryKey: ["herdr-core", "status", computerId],
    });
    void queryClient.invalidateQueries({
      queryKey: ["herdr-core", "terminals", computerId],
    });
  }, [computerId, queryClient]);

  const prevDialogOpenRef = useRef(dialogOpen);
  useEffect(() => {
    const wasOpen = prevDialogOpenRef.current;
    prevDialogOpenRef.current = dialogOpen;
    if (!wasOpen && dialogOpen) {
      refreshAll();
    }
  }, [dialogOpen, refreshAll]);

  async function recheck() {
    const epoch = targetEpochRef.current;
    if (isDesktopLocalComputer && desktopApi && !providedClient) {
      try {
        const next = await desktopApi.getBridge();
        if (!isEpochCurrent(epoch)) return;
        setDesktopBridge((prev) =>
          prev?.baseUrl === next.baseUrl &&
          prev?.token === next.token &&
          prev?.detection.installed === next.detection.installed &&
          prev?.detection.running === next.detection.running
            ? prev
            : next,
        );
      } catch {
        if (!isEpochCurrent(epoch)) return;
        setStartError(t(m.offlineBody));
      }
    }
    refreshAll();
  }

  async function handleStartLocalCore() {
    if (!desktopApi || startingLocalCoreRef.current) return;
    startingLocalCoreRef.current = true;
    const epoch = targetEpochRef.current;
    setStartingLocalCore(true);
    setStartError(null);
    try {
      const result = await desktopApi.startServer();
      if (!isEpochCurrent(epoch)) return;
      if (!result.ok && result.error) {
        setStartError(result.error);
      }
      const nextBridge = await desktopApi.getBridge();
      if (!isEpochCurrent(epoch)) return;
      setDesktopBridge(nextBridge);
      refreshAll();
    } catch (error) {
      if (isEpochCurrent(epoch)) {
        setStartError(error instanceof Error ? error.message : String(error));
      }
    } finally {
      if (isEpochCurrent(epoch)) {
        startingLocalCoreRef.current = false;
        setStartingLocalCore(false);
      }
    }
  }

  async function handleLaunch(
    request: HerdrCoreLaunchRequest,
    onCreated?: (term: HerdrCoreTerminal, owned: boolean) => void,
    launchOptions?: { readonly interactive?: boolean },
  ) {
    if (launchingRef.current) return;
    launchingRef.current = true;
    const epoch = targetEpochRef.current;
    setLaunching(true);
    setLaunchError(null);
    setLaunchErrorPtyExhausted(false);
    try {
      const created = await client.launchTerminal(request);
      if (!isEpochCurrent(epoch)) return;
      if (created.terminal?.address)
        completed?.(
          "terminals",
          "launch:" + computerId + ":" + created.terminal.address,
        );
      setLaunchOpen(false);
      // If user launched outside current Room filter, broaden filter so the new terminal is visible immediately.
      if (roomId && filters.roomOnly && !request.labels?.["linger.room"]) {
        setFilters((prev) => ({ ...prev, roomOnly: false }));
      }
      if (created.terminal?.address) {
        const term = created.terminal;
        const plain = isPlainLaunch(request) && canResumeShell(term);
        const cwd =
          coerceTerminalCwd(term.labels?.["linger.worktree"]) ||
          coerceTerminalCwd(term.cwd) ||
          (request.cwd ? normalizeLaunchCwdInput(request.cwd) : "");
        if (plain) {
          const id = terminalIdentity(coreId, term);
          setOwned(id);
          setProjectCwd(cwd);
          writePreference(projectKey && projectKey + ".cwd", cwd);
          if (coreId && term.created_ms && term.pid)
            writePreference(projectKey && projectKey + ".owner", id);
        }
        const grantInteractive = plain || Boolean(launchOptions?.interactive);
        onCreated?.(term, grantInteractive);
        setViewMode(grantInteractive ? "interactive" : "light");
        setFilters((prev) => ({
          ...prev,
          search: "",
          status: "all",
          machine: "all",
          workItemId: request.labels?.["linger.work_item"] ?? "",
        }));
        setSelectedAddress(created.terminal.address);
        setNarrowPane("detail");
      }
      refreshAll();
    } catch (error) {
      if (isEpochCurrent(epoch)) {
        if (isPtyExhaustedError(error)) {
          setLaunchErrorPtyExhausted(true);
          setLaunchError(
            t(simple ? ux.ptyExhaustedSimple : ux.ptyExhaustedExpert),
          );
        } else {
          setLaunchErrorPtyExhausted(false);
          setLaunchError(
            error instanceof Error ? error.message : String(error),
          );
        }
      }
    } finally {
      if (isEpochCurrent(epoch)) {
        launchingRef.current = false;
        setLaunching(false);
      }
    }
  }

  async function handleQuickKeys(
    terminal: HerdrCoreTerminal,
    keys: readonly string[],
  ) {
    if (
      !canWrite ||
      terminal !== selectedTerminal ||
      quickKeyLockRef.current ||
      quickKeyBusyAddress !== null
    )
      return;
    quickKeyLockRef.current = true;
    const epoch = targetEpochRef.current;
    setQuickKeyBusyAddress(terminal.address);
    setActionError(null);
    try {
      await client.sendKeys({ address: terminal.address, keys });
      if (!isEpochCurrent(epoch)) return;
      refreshAll();
    } catch (error) {
      if (isEpochCurrent(epoch)) {
        setActionError(error instanceof Error ? error.message : String(error));
      }
    } finally {
      if (isEpochCurrent(epoch)) {
        quickKeyLockRef.current = false;
        setQuickKeyBusyAddress(null);
      }
    }
  }

  async function handleSyncToSpace(
    terminal: HerdrCoreTerminal,
    spaceName: string,
  ) {
    if (syncingLockRef.current) return;
    syncingLockRef.current = true;
    const epoch = targetEpochRef.current;
    setSyncingAddress(terminal.address);
    setActionError(null);
    try {
      const adoption = buildHerdrAppAdoption({
        doc: herdrAppDoc,
        terminal,
        spaceName,
      });
      await client.putDoc("herdr-app", adoption.nextDocValue, {
        version: herdrAppDocQuery.data?.version ?? 0,
      });
      if (!isEpochCurrent(epoch)) return;
      await client
        .labelTerminal(terminal.address, adoption.labels)
        .catch(() => undefined);
      if (!isEpochCurrent(epoch)) return;
      await herdrAppDocQuery.refetch();
      if (!isEpochCurrent(epoch)) return;
      refreshAll();
    } catch (error) {
      if (isEpochCurrent(epoch)) {
        setActionError(error instanceof Error ? error.message : String(error));
      }
    } finally {
      if (isEpochCurrent(epoch)) {
        syncingLockRef.current = false;
        setSyncingAddress(null);
      }
    }
  }

  const terminalsQueryKey = useMemo(
    () =>
      [
        "herdr-core",
        "terminals",
        computerId,
        client.transportMode,
        includeFinished,
      ] as const,
    [client.transportMode, computerId, includeFinished],
  );

  const canArchiveFeature = hasArchiveFeature(statusQuery.data);
  const canSearchMutesPins = hasSearchFeature(statusQuery.data);
  const canSleepFeature = hasSleepFeature(statusQuery.data);

  const handleToggleMute = useCallback(
    async (terminal: HerdrCoreTerminal) => {
      if (
        !canSearchMutesPins ||
        muteBusyRef.current ||
        typeof client.updateMutes !== "function"
      ) {
        return;
      }
      const epoch = targetEpochRef.current;
      const prevMuted = Boolean(terminal.muted);
      const nextMuted = !prevMuted;

      muteBusyRef.current = true;
      muteAbortRef.current?.abort();
      const controller = new AbortController();
      muteAbortRef.current = controller;
      setMutatingMuteAddress(terminal.address);
      setActionError(null);

      // Surgical optimistic cache update (preserves concurrent SSE mutations)
      queryClient.setQueryData<HerdrCoreTerminalsResponse>(
        terminalsQueryKey,
        (curr) =>
          curr
            ? {
                ...curr,
                terminals: curr.terminals.map((item) =>
                  item.address === terminal.address
                    ? { ...item, muted: nextMuted }
                    : item,
                ),
              }
            : curr,
      );

      try {
        const snap = await client.updateMutes(
          { address: terminal.address, muted: nextMuted },
          controller.signal,
        );
        if (!isEpochCurrent(epoch) || controller.signal.aborted) return;
        const mutedSet = new Set(snap?.muted_panes ?? []);
        queryClient.setQueryData<HerdrCoreTerminalsResponse>(
          terminalsQueryKey,
          (curr) =>
            curr
              ? {
                  ...curr,
                  terminals: curr.terminals.map((item) =>
                    item.address === terminal.address
                      ? { ...item, muted: mutedSet.has(item.address) }
                      : item,
                  ),
                }
              : curr,
        );
      } catch (error: unknown) {
        if (isAbortError(error)) return;
        if (isEpochCurrent(epoch)) {
          queryClient.setQueryData<HerdrCoreTerminalsResponse>(
            terminalsQueryKey,
            (curr) =>
              curr
                ? {
                    ...curr,
                    terminals: curr.terminals.map((item) =>
                      item.address === terminal.address
                        ? { ...item, muted: prevMuted }
                        : item,
                    ),
                  }
                : curr,
          );
          setActionError(
            formatSafeUserError(error, simple, t(ux.paneMuteError)),
          );
        }
      } finally {
        if (muteAbortRef.current === controller) {
          muteAbortRef.current = null;
          muteBusyRef.current = false;
          setMutatingMuteAddress(null);
        }
      }
    },
    [
      canSearchMutesPins,
      client,
      isEpochCurrent,
      queryClient,
      simple,
      t,
      terminalsQueryKey,
    ],
  );

  const handleTogglePin = useCallback(
    async (terminal: HerdrCoreTerminal) => {
      if (
        !canSearchMutesPins ||
        pinBusyRef.current ||
        typeof client.updatePins !== "function"
      ) {
        return;
      }
      const epoch = targetEpochRef.current;
      const prevPinned = Boolean(terminal.pinned);
      const nextPinned = !prevPinned;

      pinBusyRef.current = true;
      pinAbortRef.current?.abort();
      const controller = new AbortController();
      pinAbortRef.current = controller;
      setMutatingPinAddress(terminal.address);
      setActionError(null);

      // Surgical optimistic cache update (preserves concurrent SSE mutations)
      queryClient.setQueryData<HerdrCoreTerminalsResponse>(
        terminalsQueryKey,
        (curr) =>
          curr
            ? {
                ...curr,
                terminals: curr.terminals.map((item) =>
                  item.address === terminal.address
                    ? { ...item, pinned: nextPinned }
                    : item,
                ),
              }
            : curr,
      );

      try {
        const snap = await client.updatePins(
          { address: terminal.address, pinned: nextPinned },
          controller.signal,
        );
        if (!isEpochCurrent(epoch) || controller.signal.aborted) return;
        const pinnedSet = new Set(snap?.pinned_panes ?? []);
        queryClient.setQueryData<HerdrCoreTerminalsResponse>(
          terminalsQueryKey,
          (curr) =>
            curr
              ? {
                  ...curr,
                  terminals: curr.terminals.map((item) =>
                    item.address === terminal.address
                      ? { ...item, pinned: pinnedSet.has(item.address) }
                      : item,
                  ),
                }
              : curr,
        );
      } catch (error: unknown) {
        if (isAbortError(error)) return;
        if (isEpochCurrent(epoch)) {
          queryClient.setQueryData<HerdrCoreTerminalsResponse>(
            terminalsQueryKey,
            (curr) =>
              curr
                ? {
                    ...curr,
                    terminals: curr.terminals.map((item) =>
                      item.address === terminal.address
                        ? { ...item, pinned: prevPinned }
                        : item,
                    ),
                  }
                : curr,
          );
          setActionError(
            formatSafeUserError(error, simple, t(ux.panePinError)),
          );
        }
      } finally {
        if (pinAbortRef.current === controller) {
          pinAbortRef.current = null;
          pinBusyRef.current = false;
          setMutatingPinAddress(null);
        }
      }
    },
    [
      canSearchMutesPins,
      client,
      isEpochCurrent,
      queryClient,
      simple,
      t,
      terminalsQueryKey,
    ],
  );

  const handleArchiveTerminal = useCallback(
    async (terminal: HerdrCoreTerminal) => {
      if (
        !canArchiveFeature ||
        archiveBusyRef.current ||
        typeof client.createArchive !== "function"
      ) {
        return;
      }
      const epoch = targetEpochRef.current;
      archiveBusyRef.current = true;
      archiveAbortRef.current?.abort();
      const controller = new AbortController();
      archiveAbortRef.current = controller;
      setArchivingAddress(terminal.address);
      setActionError(null);
      setActionNotice(null);

      try {
        const cwd = terminalCurrentCwd(terminal);
        await client.createArchive(
          {
            address: terminal.address,
            ...(terminal.name ? { name: terminal.name } : {}),
            ...(terminal.title ? { title: terminal.title } : {}),
            ...(cwd ? { cwd } : {}),
            ...(terminal.labels ? { labels: terminal.labels } : {}),
          },
          controller.signal,
        );
        if (!isEpochCurrent(epoch) || controller.signal.aborted) return;
        setActionNotice(t(ux.archiveActiveSuccess));
        refreshAll();
      } catch (error: unknown) {
        if (isAbortError(error)) return;
        if (isEpochCurrent(epoch)) {
          setActionError(
            formatSafeUserError(error, simple, t(ux.archiveActiveError)),
          );
        }
      } finally {
        if (archiveAbortRef.current === controller) {
          archiveAbortRef.current = null;
          archiveBusyRef.current = false;
          setArchivingAddress(null);
        }
      }
    },
    [canArchiveFeature, client, isEpochCurrent, refreshAll, simple, t],
  );

  const handleOpenArchiveDrawer = useCallback(
    (triggerEl?: HTMLElement | null, entryId?: string | null) => {
      setArchiveDrawerState({
        open: true,
        initialEntryId: entryId ?? null,
        triggerEl: triggerEl ?? null,
      });
    },
    [],
  );

  const handleOpenSleepSettings = useCallback(
    (triggerEl?: HTMLElement | null) => {
      setSleepSettingsState({ open: true, triggerEl: triggerEl ?? null });
    },
    [],
  );

  const handleJumpToTerminal = useCallback(
    (address: string) => {
      setFilters((prev) => ({
        ...prev,
        search: "",
        status: "all",
        machine: "all",
        roomOnly: false,
      }));
      setSelectedAddress(address);
      setNarrowPane("detail");
      refreshAll();
    },
    [refreshAll],
  );

  const handleReopenedFromArchive = useCallback(
    (terminal: HerdrCoreTerminal) => {
      if (directOpen) {
        setPendingWorkspaceAttach(terminal);
      }
      handleJumpToTerminal(terminal.address);
    },
    [directOpen, handleJumpToTerminal],
  );

  function copyStartCommand() {
    startCmdCopy.copy(START_COMMAND);
  }

  function copySelectedAddress() {
    if (!selectedTerminal) return;
    addressCopy.copy(selectedTerminal.address);
  }

  const copiedStartCmd = startCmdCopy.state.status === "copied";
  const startCmdCopyFailed = startCmdCopy.state.status === "failed";
  const copiedAddress = Boolean(
    selectedTerminal &&
    addressCopy.state.status === "copied" &&
    addressCopy.state.target === selectedTerminal.address,
  );
  const addressCopyFailed = Boolean(
    selectedTerminal &&
    addressCopy.state.status === "failed" &&
    addressCopy.state.target === selectedTerminal.address,
  );

  const statusError =
    statusQuery.error instanceof HerdrCoreApiError ? statusQuery.error : null;
  const isNotInstalled =
    desktopReportsNotInstalled || isHerdrCoreNotInstalledError(statusError);

  const selectedCwd = selectedTerminal
    ? terminalCurrentCwd(selectedTerminal)
    : "";
  const machineFolders = useMemo(() => {
    const folders = new Map<string, string[]>();
    for (const term of allTerminals) {
      const machine = terminalMachine(term);
      const dirs = folders.get(machine) ?? [];
      if (term.labels?.["linger.worktree"])
        dirs.push(term.labels["linger.worktree"]);
      dirs.push(terminalCurrentCwd(term));
      folders.set(machine, dirs);
    }
    return folders;
  }, [allTerminals]);
  const selectedSpaceDisplay = selectedTerminal
    ? (() => {
        const labelSpace = selectedTerminal.labels?.["herdr.space"]?.trim();
        const rawSpace = labelSpace
          ? (herdrAppDoc.spaces.find((s) => s.id === labelSpace)?.name ??
            labelSpace)
          : (herdrAppDoc.spaces.find((s) =>
              s.tabs.some((tab) => tab.terminal === selectedTerminal.address),
            )?.name ?? null);
        return rawSpace
          ? formatSpaceDisplayLabel(rawSpace, selectedTerminal)
          : null;
      })()
    : null;
  const selectedSpace = selectedSpaceDisplay?.label ?? null;
  const selectedWorkItem =
    selectedTerminal?.labels?.["linger.work_item"]?.trim();
  const selectedRoom = selectedTerminal?.labels?.["linger.room"]?.trim();
  const selectedWorktreeBranch =
    !simple && selectedTerminal?.labels?.["linger.worktree_branch"]?.trim();

  function inspectTerminal(address: string) {
    setSelectedAddress(address);
    setNarrowPane("detail");
  }
  const renderList = (selection: ListSelection) => (
    <TerminalSidebarList
      allTerminals={allTerminals}
      archivingAddress={archivingAddress}
      client={client}
      filters={filters}
      groupBySpace={groupBySpace}
      herdrAppDoc={herdrAppDoc}
      machines={machines}
      mutatingMuteAddress={mutatingMuteAddress}
      mutatingPinAddress={mutatingPinAddress}
      onArchiveTerminal={canArchiveFeature ? handleArchiveTerminal : undefined}
      onFiltersChange={(patch) => setFilters((prev) => ({ ...prev, ...patch }))}
      onGroupBySpaceChange={setGroupBySpace}
      onOpenArchiveDrawer={
        canArchiveFeature ? handleOpenArchiveDrawer : undefined
      }
      writableAddress={
        !directOpen && canWrite ? selectedTerminal?.address : undefined
      }
      onQuickKeys={handleQuickKeys}
      {...selection}
      onSyncToSpace={handleSyncToSpace}
      onToggleMute={canSearchMutesPins ? handleToggleMute : undefined}
      onTogglePin={canSearchMutesPins ? handleTogglePin : undefined}
      quickKeyBusyAddress={quickKeyBusyAddress}
      roomId={roomId}
      simple={simple}
      status={statusQuery.data}
      syncingAddress={syncingAddress}
      terminals={filteredTerminals}
    />
  );
  // The default core socket lives under the executing account's state directory.
  const localHome = coerceTerminalCwd(statusQuery.data?.socket_path).match(
    /^(.+)[\\/](?:\.local[\\/]state|AppData[\\/]Local)[\\/]herdr-core[\\/]/iu,
  )?.[1];
  const renderLaunch = (
    cwd: string,
    onCreated?: (term: HerdrCoreTerminal, owned: boolean) => void,
    close = () => setLaunchOpen(false),
    options?: {
      readonly inline?: boolean;
      readonly onViewTerminals?: () => void;
    },
  ) => (
    <LaunchTerminalDialog
      key={JSON.stringify([computerId, filters.machine, simple])}
      isDesktopLocalComputer={isDesktopLocalComputer}
      localHome={localHome}
      defaultCwd={
        filters.machine === "all" || filters.machine === "local" ? cwd : ""
      }
      inline={options?.inline}
      projectLaunch={directOpen}
      defaultMachine={filters.machine}
      defaultRoomId={roomId}
      defaultWorkItemId={filters.workItemId}
      error={launchError}
      errorAction={
        launchErrorPtyExhausted
          ? {
              label: t(ux.ptyJumpToTerminals),
              onClick: () => {
                setLaunchOpen(false);
                setLaunchError(null);
                setLaunchErrorPtyExhausted(false);
                if (options?.onViewTerminals) {
                  options.onViewTerminals();
                } else {
                  handleViewOpenTerminals();
                }
              },
            }
          : null
      }
      machines={machines}
      onClose={close}
      onLaunch={(request, launchOptions) =>
        handleLaunch(request, onCreated, launchOptions)
      }
      pending={launching}
      machineFolders={machineFolders}
      teamHubApi={teamHubApi}
      templates={templates}
      tenantId={tenantId}
    />
  );
  // Keep one stable portal host across fullscreen toggles so live PTY
  // WebSockets never unmount, while reparenting the host onto document.body in
  // fullscreen to escape ancestor clip-path/overflow/stacking contexts
  // (e.g. desktop .panel-content-surface) without placing a non-modal
  // `<dialog open>` in the DOM.
  const wrapFullscreen = (node: ReactNode) => {
    const providedNode = (
      <HerdrFullscreenPortalContext.Provider value={fullscreenPortalContext}>
        {node}
      </HerdrFullscreenPortalContext.Provider>
    );
    if (onToggleFullscreen) return providedNode;
    const fullscreenShell = (
      <>
        {effectiveInternalFullscreen ? (
          <div
            aria-hidden="true"
            className="fixed inset-0 z-[60] bg-[var(--app-overlay)] backdrop-blur-sm"
            data-testid="herdr-fullscreen-backdrop"
            onClick={() => setInternalFullscreen(false)}
          />
        ) : null}
        <div
          aria-label={simple ? t(ux.simpleWorkbenchTitle) : t(m.workbenchTitle)}
          aria-modal={effectiveInternalFullscreen ? "true" : undefined}
          className={cn(
            "text-foreground",
            effectiveInternalFullscreen
              ? "fixed inset-2 z-[61] flex flex-col overflow-hidden rounded-xl border border-border bg-card shadow-[var(--town-shadow-lg)] sm:inset-3 [[data-desktop-chrome='inset']_&]:top-[calc(var(--desktop-inset-top,38px)+6px)] [[data-desktop-chrome='overlay']_&]:top-[calc(max(env(titlebar-area-height,44px),44px)_+_6px)]"
              : "h-full min-h-0 w-full",
          )}
          data-fullscreen={effectiveInternalFullscreen ? "true" : undefined}
          data-testid={
            effectiveInternalFullscreen ? "herdr-fullscreen-dialog" : undefined
          }
          role={effectiveInternalFullscreen ? "dialog" : "region"}
          tabIndex={effectiveInternalFullscreen ? -1 : undefined}
        >
          {providedNode}
        </div>
      </>
    );
    return (
      <>
        <div className="h-full min-h-0 w-full" ref={inlineSlotRef} />
        {portalHost
          ? createPortal(fullscreenShell, portalHost)
          : fullscreenShell}
      </>
    );
  };
  const reconnectingBanner =
    eventsState === "reconnecting" ? (
      <div
        className="flex shrink-0 items-center justify-center gap-2 border-b border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] px-3 py-1 text-[11px] font-medium text-[var(--app-status-warning-text)]"
        data-testid="herdr-reconnecting-banner"
        role="status"
      >
        <Spinner size={11} />
        <span>{t(ux.reconnectingBanner)}</span>
      </div>
    ) : null;

  const wave3aOverlays = (
    <>
      {dialogOpen && archiveDrawerState.open && canArchiveFeature ? (
        <Suspense fallback={null}>
          <LazyArchiveSessionsDrawer
            client={client}
            initialEntryId={archiveDrawerState.initialEntryId}
            onClose={() =>
              setArchiveDrawerState({
                open: false,
                initialEntryId: null,
                triggerEl: null,
              })
            }
            onReopened={handleReopenedFromArchive}
            open
            simple={simple}
            triggerEl={archiveDrawerState.triggerEl}
          />
        </Suspense>
      ) : null}
      {dialogOpen && sleepSettingsState.open && canSleepFeature ? (
        <Suspense fallback={null}>
          <LazySleepSettingsPanel
            client={client}
            onClose={() =>
              setSleepSettingsState({ open: false, triggerEl: null })
            }
            open
            simple={simple}
            triggerEl={sleepSettingsState.triggerEl}
          />
        </Suspense>
      ) : null}
    </>
  );

  const actionFeedbackBanners = (
    <>
      {actionNotice ? (
        <div
          className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--app-status-success-border)] bg-[var(--app-status-success-surface)] px-3 py-1.5 text-xs text-[var(--app-status-success-text)]"
          data-testid="herdr-action-notice"
          role="status"
        >
          <span className="min-w-0 flex-1 break-words">{actionNotice}</span>
          <Button
            aria-label={t(m.dismissNotice)}
            data-voice-close=""
            onClick={() => setActionNotice(null)}
            size="compactIcon"
            tone="ghost"
          >
            <Icon icon={Cancel01Icon} size={12} />
          </Button>
        </div>
      ) : null}

      {actionError ? (
        <div
          className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)] px-3 py-1.5 text-xs text-[var(--app-status-danger-text)]"
          data-testid="herdr-action-error"
          role="alert"
        >
          <span className="min-w-0 flex-1 break-words">{actionError}</span>
          <Button
            aria-label={t(m.dismissNotice)}
            data-voice-close=""
            onClick={() => setActionError(null)}
            size="compactIcon"
            tone="ghost"
          >
            <Icon icon={Cancel01Icon} size={12} />
          </Button>
        </div>
      ) : null}
    </>
  );

  if (directOpen && isAvailable) {
    if (
      !terminalsQuery.isFetchedAfterMount ||
      !statusQuery.isFetchedAfterMount ||
      (isDesktopLocalComputer &&
        desktopApi &&
        !bridgeChecked &&
        !providedClient)
    )
      return wrapFullscreen(
        <div
          className="flex h-full min-h-40 flex-1 items-center justify-center gap-2 text-xs text-muted-foreground"
          role="status"
        >
          <Spinner size={14} />
          <span>{t(m.loadingWorkbench)}</span>
        </div>,
      );
    return wrapFullscreen(
      <div className="flex h-full min-h-0 flex-1 flex-col">
        {reconnectingBanner}
        {actionFeedbackBanners}
        <div className="min-h-0 flex-1">
          <TerminalWorkspace
            key={JSON.stringify([projectKey, coreId])}
            storageKey={projectKey}
            onOpenWorkItem={onOpenWorkItem}
            coreId={coreId}
            client={client}
            desktopApi={desktopApi}
            dialogOpen={dialogOpen}
            fullscreen={isFullscreen}
            onToggleFullscreen={handleToggleFullscreen}
            initialTarget={
              initialAddress || defaultWorkItemId
                ? {
                    address: initialAddress,
                    workItemId: defaultWorkItemId || undefined,
                  }
                : undefined
            }
            isDesktopLocalComputer={isDesktopLocalComputer}
            mutatingMuteAddress={mutatingMuteAddress}
            mutatingPinAddress={mutatingPinAddress}
            onConsumedPendingAttach={() => setPendingWorkspaceAttach(null)}
            onOpenSleepSettings={
              canSleepFeature ? handleOpenSleepSettings : undefined
            }
            onRegisterCancelHandler={handleRegisterWorkspaceCancel}
            onSendToRoomChat={onSendToRoomChat}
            onShowAllRooms={() =>
              setFilters((prev) => ({ ...prev, roomOnly: false }))
            }
            onToggleMute={canSearchMutesPins ? handleToggleMute : undefined}
            onTogglePin={canSearchMutesPins ? handleTogglePin : undefined}
            pendingAttachTerminal={pendingWorkspaceAttach}
            roomFiltered={filters.roomOnly}
            roomId={roomId}
            terminals={allTerminals}
            visible={filteredTerminals}
            error={terminalsQuery.isError}
            eventsConnected={isEventsConnected}
            refresh={refreshAll}
            status={statusQuery.data}
            renderList={renderList}
            renderLaunch={renderLaunch}
            launchOpen={launchOpen}
            onLaunchOpen={(value) => {
              setLaunchError(null);
              setLaunchErrorPtyExhausted(false);
              setLaunchOpen(value);
            }}
          />
        </div>
        {wave3aOverlays}
      </div>,
    );
  }
  const workbenchContent = (
    <div
      className={cn(
        "@container flex h-full min-h-0 w-full min-w-0 flex-col bg-card text-foreground",
        className,
      )}
      data-fullscreen={isFullscreen ? "true" : undefined}
      ref={contentRef}
      data-testid="herdr-core-workbench"
      data-transport={client.transportMode}
    >
      {/* Top workbench header */}
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          {!embedded ? (
            <span
              aria-hidden="true"
              className="grid size-7 shrink-0 place-items-center rounded-lg bg-muted text-foreground"
            >
              <Icon icon={ComputerTerminal01Icon} size={15} />
            </span>
          ) : null}
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5">
              {!embedded ? (
                <h2 className="truncate text-sm font-semibold text-foreground">
                  {t(simple ? ux.simpleWorkbenchTitle : m.workbenchTitle)}
                </h2>
              ) : null}
              {!simple && statusQuery.data?.version ? (
                <span className="truncate font-mono text-[11px] text-muted-foreground">
                  herdr-core {statusQuery.data.version}
                  {statusQuery.data.core_name
                    ? ` · ${statusQuery.data.core_name}`
                    : ""}
                </span>
              ) : null}
              <span className="rounded-full bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                {client.transportMode === "desktop_direct"
                  ? t(m.transportDirect)
                  : t(m.transportRelay)}
              </span>
              {isAvailable ? (
                <PtyCapacityAlert
                  ptyUsage={statusQuery.data?.pty_usage}
                  variant="pill"
                />
              ) : null}
            </div>
          </div>
        </div>

        <div className="ml-auto flex min-w-0 max-w-full flex-wrap items-center justify-end gap-1.5">
          {isAvailable && narrowPane === "detail" ? (
            <Button
              className="@[720px]:hidden"
              onClick={() => setNarrowPane("list")}
              size="compact"
              tone="secondary"
            >
              <Icon icon={ArrowLeft01Icon} size={13} />
              <span>{t(m.backToList)}</span>
              {blockedCount > 0 ? (
                <span className="inline-flex size-4 items-center justify-center rounded-full bg-[var(--app-status-warning-text)] text-[10px] font-semibold text-background tabular-nums">
                  {blockedCount}
                </span>
              ) : null}
            </Button>
          ) : null}
          {isAvailable && canSleepFeature ? (
            <Button
              aria-label={t(ux.sleepSettingsTrigger)}
              data-testid="herdr-sleep-settings-trigger"
              onClick={(event) => handleOpenSleepSettings(event.currentTarget)}
              size="compactIcon"
              title={t(ux.sleepSettingsTrigger)}
              tone="ghost"
              type="button"
            >
              <Icon icon={Moon02Icon} size={14} />
            </Button>
          ) : null}
          <Button
            aria-label={t(m.refresh)}
            loading={statusQuery.isFetching || terminalsQuery.isFetching}
            onClick={() => void recheck()}
            size="compactIcon"
            title={t(m.refresh)}
            tone="ghost"
          >
            <Icon icon={RefreshIcon} size={14} />
          </Button>
          <Button
            aria-label={
              isFullscreen ? t(m.collapseWorkbench) : t(m.expandWorkbench)
            }
            aria-pressed={isFullscreen}
            data-testid="herdr-toggle-fullscreen"
            data-voice-risk="confirm"
            onClick={handleToggleFullscreen}
            size="compactIcon"
            title={isFullscreen ? t(m.collapseWorkbench) : t(m.expandWorkbench)}
            tone="ghost"
          >
            <Icon
              icon={isFullscreen ? MinimizeScreenIcon : MaximizeScreenIcon}
              size={14}
            />
          </Button>
          {isAvailable ? (
            <Button
              onClick={() => {
                setLaunchError(null);
                setLaunchErrorPtyExhausted(false);
                setLaunchOpen(true);
              }}
              size="compact"
              tone="primary"
            >
              <Icon icon={Add01Icon} size={14} />
              <span>{t(m.launchTerminal)}</span>
            </Button>
          ) : null}
        </div>
      </header>

      {reconnectingBanner}

      {isAvailable ? (
        <>
          <SessionRepairBar
            client={client}
            key={`${client.transportMode}:${client.computerId}`}
            loginSession={statusQuery.data?.login_session}
            onRepaired={refreshAll}
          />
          <PtyCapacityAlert
            onViewTerminals={handleViewOpenTerminals}
            ptyUsage={statusQuery.data?.pty_usage}
            variant="banner"
          />
        </>
      ) : null}

      {actionFeedbackBanners}

      {/* Initial loading skeleton (zero layout jump) */}
      {statusQuery.isLoading ? (
        <div
          aria-busy="true"
          aria-label={t(m.loadingWorkbench)}
          className="flex min-h-0 flex-1 flex-col gap-3 p-3 @[720px]:flex-row"
          role="status"
        >
          <div className="flex flex-col gap-2 @[720px]:w-68 @[720px]:shrink-0">
            <Skeleton className="h-8 w-full rounded-lg" />
            <Skeleton className="h-16 w-full rounded-xl" />
            <Skeleton className="h-16 w-full rounded-xl" />
          </div>
          <div className="flex min-h-0 flex-1 flex-col gap-2">
            <Skeleton className="h-10 w-full rounded-lg" />
            <Skeleton className="h-48 flex-1 rounded-lg" />
          </div>
        </div>
      ) : !isAvailable ? (
        /* Unavailable / not-installed / offline / not-implemented degradation states */
        <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 py-10 text-center">
          <span
            aria-hidden="true"
            className="grid size-11 place-items-center rounded-xl bg-muted text-muted-foreground"
          >
            <Icon icon={ComputerTerminal01Icon} size={22} />
          </span>
          <div className="max-w-sm">
            <h3 className="text-sm font-semibold text-foreground">
              {statusError?.kind === "not_implemented"
                ? t(m.notImplementedTitle)
                : statusError?.kind === "offline"
                  ? t(m.offlineTitle)
                  : isNotInstalled
                    ? t(
                        simple
                          ? ux.simpleNotInstalledTitle
                          : m.notInstalledTitle,
                      )
                    : t(
                        simple ? ux.simpleUnavailableTitle : m.unavailableTitle,
                      )}
            </h3>
            <p className="mt-1 text-xs text-muted-foreground">
              {statusError?.kind === "not_implemented"
                ? t(m.notImplementedBody)
                : statusError?.kind === "offline"
                  ? t(m.offlineBody)
                  : isNotInstalled
                    ? t(simple ? ux.simpleNotInstalledBody : m.notInstalledBody)
                    : t(simple ? ux.simpleUnavailableBody : m.unavailableBody)}
            </p>
          </div>
          {isNotInstalled ? (
            <Button
              loading={statusQuery.isFetching}
              onClick={() => void recheck()}
              tone="secondary"
            >
              <Icon icon={RefreshIcon} size={14} />
              <span>{t(m.checkAgain)}</span>
            </Button>
          ) : statusError?.kind !== "not_implemented" &&
            statusError?.kind !== "offline" ? (
            <div className="flex flex-col items-center gap-2">
              {isDesktopLocalComputer && desktopApi ? (
                <Button
                  data-voice-risk="confirm"
                  loading={startingLocalCore}
                  onClick={() => void handleStartLocalCore()}
                  tone="primary"
                >
                  <Icon icon={FlashIcon} size={14} />
                  <span>
                    {startingLocalCore
                      ? t(m.startingLocalCore)
                      : t(
                          simple
                            ? ux.simpleStartLocalService
                            : m.startLocalCore,
                        )}
                  </span>
                </Button>
              ) : null}
              {!simple ? (
                <>
                  <p className="text-[11px] text-muted-foreground">
                    {t(m.startCommandHint)}
                  </p>
                  <div className="flex items-center gap-1.5 rounded-lg border border-border bg-muted/40 px-2.5 py-1.5">
                    <code className="font-mono text-xs text-foreground">
                      {START_COMMAND}
                    </code>
                    <Button
                      aria-label={t(m.copyCommand)}
                      onClick={copyStartCommand}
                      size="compact"
                      tone="secondary"
                    >
                      <Icon
                        icon={copiedStartCmd ? Tick02Icon : ClipboardCopyIcon}
                        size={12}
                      />
                      <span>
                        {copiedStartCmd ? t(m.copied) : t(m.copyCommand)}
                      </span>
                    </Button>
                  </div>
                  {startCmdCopyFailed ? (
                    <p className="text-xs text-app-danger" role="alert">
                      {t(commonMessages.copyFailed)}
                    </p>
                  ) : null}
                </>
              ) : null}
            </div>
          ) : null}
          {startError ? (
            <p
              className="max-w-sm text-xs text-[var(--app-status-danger-text)]"
              role="alert"
            >
              {startError}
            </p>
          ) : null}
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col @[720px]:flex-row">
          {/* Sidebar list: full-width pane on <720px containers, fixed 272px column on >=720px */}
          <aside
            aria-label={t(m.toggleSidebar)}
            className={cn(
              "min-h-0 min-w-0 flex-1 flex-col p-2.5 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring @[720px]:flex @[720px]:w-72 @[720px]:flex-none @[720px]:shrink-0 @[720px]:border-r @[720px]:border-border",
              narrowPane === "list" ? "flex" : "hidden",
            )}
            data-testid="herdr-sidebar-aside"
            ref={sidebarListRef}
            tabIndex={-1}
          >
            {renderList({
              onSelect: inspectTerminal,
              selectedAddress: activeAddress,
            })}
          </aside>

          {/* Main terminal inspection & interactive pane */}
          <section
            className={cn(
              "min-h-0 min-w-0 flex-1 flex-col gap-2 p-2.5 @[720px]:flex",
              narrowPane === "detail" ? "flex" : "hidden",
            )}
          >
            {selectedTerminal ? (
              <>
                <div className="flex flex-col gap-1.5 border-b border-border pb-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex min-w-[min(100%,280px)] flex-1 items-center gap-1.5 overflow-hidden">
                      <h3 className="min-w-0 truncate text-sm font-semibold text-foreground">
                        {terminalDisplayName(selectedTerminal)}
                      </h3>
                      <button
                        aria-label={
                          copiedAddress
                            ? t(m.addressCopied, {
                                address: selectedTerminal.address,
                              })
                            : t(m.copyAddress, {
                                address: selectedTerminal.address,
                              })
                        }
                        className="inline-flex min-w-0 max-w-[180px] shrink-0 items-center gap-1 rounded-md border border-border bg-muted/40 px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        data-testid="herdr-copy-address"
                        onClick={copySelectedAddress}
                        title={t(m.copyAddress, {
                          address: selectedTerminal.address,
                        })}
                        type="button"
                      >
                        <span className="truncate">
                          {selectedTerminal.address}
                        </span>
                        <Icon
                          className="shrink-0"
                          icon={copiedAddress ? Tick02Icon : ClipboardCopyIcon}
                          size={11}
                        />
                      </button>
                      {addressCopyFailed ? (
                        <span
                          className="shrink-0 text-[11px] font-medium text-app-danger"
                          role="alert"
                        >
                          {t(commonMessages.copyFailed)}
                        </span>
                      ) : null}
                    </div>

                    <div
                      aria-label={t(m.viewModeLabel)}
                      className="inline-flex max-w-full shrink-0 overflow-x-auto rounded-lg border border-border bg-muted/50 p-0.5"
                      role="group"
                    >
                      <button
                        aria-pressed={viewMode === "light"}
                        className={cn(
                          "rounded-md px-2.5 py-1 text-xs font-medium transition-colors",
                          viewMode === "light"
                            ? "bg-card text-foreground shadow-outline"
                            : "text-muted-foreground hover:text-foreground",
                        )}
                        onClick={() => setViewMode("light")}
                        type="button"
                      >
                        {t(
                          supportsConversationView(selectedTerminal)
                            ? m.conversationTitle
                            : m.lightMode,
                        )}
                      </button>
                      {selectedTerminal.state === "live" ? (
                        <button
                          aria-pressed={viewMode === "interactive"}
                          className={cn(
                            "rounded-md px-2.5 py-1 text-xs font-medium transition-colors",
                            viewMode === "interactive"
                              ? "bg-card text-foreground shadow-outline"
                              : "text-muted-foreground hover:text-foreground",
                          )}
                          onClick={() => setViewMode("interactive")}
                          type="button"
                        >
                          {t(
                            supportsConversationView(selectedTerminal)
                              ? m.paneViewTerminal
                              : simple
                                ? ux.simpleInteractiveMode
                                : m.interactiveMode,
                          )}
                        </button>
                      ) : null}
                      {!simple ? (
                        <button
                          aria-pressed={viewMode === "changes"}
                          className={cn(
                            "inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium transition-colors",
                            viewMode === "changes"
                              ? "bg-card text-foreground shadow-outline"
                              : "text-muted-foreground hover:text-foreground",
                          )}
                          data-testid="herdr-mode-changes"
                          onClick={() => setViewMode("changes")}
                          type="button"
                        >
                          <Icon icon={GitBranchIcon} size={12} />
                          <span>{t(m.changesMode)}</span>
                        </button>
                      ) : null}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    <HerdrCoreStatusPill terminal={selectedTerminal} />
                    {selectedTerminal.sleeping ? <SleepingPaneBadge /> : null}
                    {canSearchMutesPins ? (
                      <div className="ml-auto flex items-center gap-1">
                        <Button
                          aria-label={t(
                            selectedTerminal.pinned
                              ? ux.paneUnpinTarget
                              : ux.panePinTarget,
                            { target: terminalDisplayName(selectedTerminal) },
                          )}
                          aria-pressed={Boolean(selectedTerminal.pinned)}
                          data-testid="herdr-header-pin-btn"
                          data-voice-risk="never"
                          disabled={
                            mutatingPinAddress === selectedTerminal.address
                          }
                          onClick={() => void handleTogglePin(selectedTerminal)}
                          size="compact"
                          title={t(
                            selectedTerminal.pinned
                              ? ux.paneUnpinAction
                              : ux.panePinAction,
                          )}
                          tone={selectedTerminal.pinned ? "secondary" : "ghost"}
                          type="button"
                        >
                          <Icon
                            icon={
                              selectedTerminal.pinned ? PinOffIcon : PinIcon
                            }
                            size={12}
                          />
                          <span>
                            {t(
                              selectedTerminal.pinned
                                ? ux.paneUnpinAction
                                : ux.panePinAction,
                            )}
                          </span>
                        </Button>
                        <Button
                          aria-label={t(
                            selectedTerminal.muted
                              ? ux.paneUnmuteTarget
                              : ux.paneMuteTarget,
                            { target: terminalDisplayName(selectedTerminal) },
                          )}
                          aria-pressed={Boolean(selectedTerminal.muted)}
                          data-testid="herdr-header-mute-btn"
                          data-voice-risk="never"
                          disabled={
                            mutatingMuteAddress === selectedTerminal.address
                          }
                          onClick={() =>
                            void handleToggleMute(selectedTerminal)
                          }
                          size="compact"
                          title={t(
                            selectedTerminal.muted
                              ? ux.paneUnmuteAction
                              : ux.paneMuteAction,
                          )}
                          tone={selectedTerminal.muted ? "secondary" : "ghost"}
                          type="button"
                        >
                          <Icon
                            icon={
                              selectedTerminal.muted ? BellOffIcon : BellIcon
                            }
                            size={12}
                          />
                          <span>
                            {t(
                              selectedTerminal.muted
                                ? ux.paneUnmuteAction
                                : ux.paneMuteAction,
                            )}
                          </span>
                        </Button>
                      </div>
                    ) : null}
                  </div>

                  {/* Compact live metadata ribbon */}
                  {selectedCwd ||
                  selectedTerminal.template ||
                  selectedWorkItem ||
                  selectedRoom ||
                  selectedSpace ||
                  selectedWorktreeBranch ? (
                    <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                      {!simple && selectedTerminal.template ? (
                        <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-foreground">
                          {selectedTerminal.template}
                        </span>
                      ) : null}
                      {selectedWorktreeBranch ? (
                        <span className="inline-flex items-center gap-1 rounded bg-[var(--app-status-success-surface)] px-1.5 py-0.5 font-mono text-[10px] font-medium text-[var(--app-status-success-text)]">
                          <Icon icon={GitBranchIcon} size={10} />
                          <span>{selectedWorktreeBranch}</span>
                        </span>
                      ) : null}
                      {selectedWorkItem ? (
                        <button
                          type="button"
                          disabled={!onOpenWorkItem}
                          onClick={() => onOpenWorkItem?.(selectedWorkItem)}
                          className="rounded bg-[var(--app-card-info-surface)] px-1.5 py-0.5 font-mono text-[10px] font-medium text-[var(--app-card-info-text)] enabled:hover:underline"
                        >
                          {selectedWorkItem}
                        </button>
                      ) : null}
                      {selectedSpace ? (
                        <span className="inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-foreground">
                          <Icon icon={Layers01Icon} size={10} />
                          <span>{selectedSpace}</span>
                        </span>
                      ) : null}
                      {selectedCwd ? (
                        <span
                          className="inline-flex min-w-0 max-w-full items-center gap-1 truncate font-mono text-[10px]"
                          title={selectedCwd}
                        >
                          <Icon
                            className="shrink-0"
                            icon={Folder01Icon}
                            size={11}
                          />
                          <span className="truncate">{selectedCwd}</span>
                        </span>
                      ) : null}
                    </div>
                  ) : null}
                </div>

                {!simple && viewMode === "changes" ? (
                  <WorktreeDiffStepInView
                    client={client}
                    desktopApi={desktopApi}
                    status={statusQuery.data}
                    focusTarget={
                      diffFocusTarget &&
                      diffFocusTarget.terminalKey ===
                        (selectedId ?? selectedTerminal.address)
                        ? diffFocusTarget
                        : null
                    }
                    isDesktopLocalComputer={isDesktopLocalComputer}
                    key={`${selectedTerminal.address}:${selectedTerminal.created_ms ?? ""}`}
                    onFocusTargetConsumed={() => setDiffFocusTarget(null)}
                    onRefreshWorkbench={refreshAll}
                    onSendToRoomChat={onSendToRoomChat}
                    onStageQuote={(input: NewFileQuoteInput) => {
                      const quoteKey = selectedId ?? selectedTerminal.address;
                      setStagedQuotesByTerminal((prev) => ({
                        ...prev,
                        [quoteKey]: addFileQuoteItem(
                          prev[quoteKey] ?? [],
                          input,
                        ),
                      }));
                    }}
                    onTakeOver={
                      selectedTerminal.state === "live"
                        ? switchToWritableLiveTerminal
                        : undefined
                    }
                    terminal={selectedTerminal}
                  />
                ) : viewMode === "interactive" &&
                  selectedTerminal.state === "live" ? (
                  <Suspense
                    fallback={
                      <div className="grid flex-1 place-items-center text-xs text-muted-foreground">
                        {t(ux.simpleConnectingTerminal)}
                      </div>
                    }
                  >
                    <LazyXtermView
                      address={selectedTerminal.address}
                      client={client}
                      initialCols={selectedTerminal.cols || 100}
                      initialRows={selectedTerminal.rows || 30}
                      key={selectedId}
                      identity={selectedId ?? undefined}
                      interactive={canWrite}
                      onModeChange={changeWrite}
                      onRefreshList={refreshAll}
                      onStatusMessage={(msg) => {
                        if (
                          !isEventsConnected &&
                          (msg.type === "status" || msg.type === "closed")
                        ) {
                          refreshAll();
                        }
                      }}
                      terminal={selectedTerminal}
                    />
                  </Suspense>
                ) : (
                  <TerminalLightView
                    client={client}
                    key={selectedId}
                    canWrite={canWrite}
                    status={statusQuery.data}
                    draft={
                      draftByTerminal[selectedId ?? selectedTerminal.address] ??
                      ""
                    }
                    onClearQuotes={() => {
                      const quoteKey = selectedId ?? selectedTerminal.address;
                      setStagedQuotesByTerminal((prev) => {
                        if (!(quoteKey in prev)) return prev;
                        const next = { ...prev };
                        delete next[quoteKey];
                        return next;
                      });
                    }}
                    onDraftChange={(nextDraft) => {
                      const quoteKey = selectedId ?? selectedTerminal.address;
                      setDraftByTerminal((prev) =>
                        prev[quoteKey] === nextDraft
                          ? prev
                          : { ...prev, [quoteKey]: nextDraft },
                      );
                    }}
                    onJumpToQuoteSource={
                      !simple
                        ? (item) => {
                            const terminalKey =
                              selectedId ?? selectedTerminal.address;
                            setDiffFocusTarget({
                              terminalKey,
                              filePath: item.filePath,
                              lineNumber: item.startLine,
                              nonce: Date.now(),
                            });
                            setViewMode("changes");
                          }
                        : undefined
                    }
                    onReconnect={
                      selectedTerminal.state === "live"
                        ? () => {
                            refreshAll();
                            switchToWritableLiveTerminal();
                          }
                        : refreshAll
                    }
                    onRemoveQuote={(id) => {
                      const quoteKey = selectedId ?? selectedTerminal.address;
                      setStagedQuotesByTerminal((prev) => ({
                        ...prev,
                        [quoteKey]: removeFileQuoteItem(
                          prev[quoteKey] ?? [],
                          id,
                        ),
                      }));
                    }}
                    onSwitchToLiveTerminal={
                      selectedTerminal.state === "live"
                        ? switchToWritableLiveTerminal
                        : undefined
                    }
                    onToggleWrite={handleToggleLightWrite}
                    onJumpToTerminal={handleJumpToTerminal}
                    onRefreshList={refreshAll}
                    stagedQuotes={
                      stagedQuotesByTerminal[
                        selectedId ?? selectedTerminal.address
                      ]
                    }
                    terminal={selectedTerminal}
                  />
                )}
              </>
            ) : (
              <div className="grid flex-1 place-items-center px-4 text-center text-xs text-muted-foreground">
                {t(
                  initialAddress
                    ? m.unreachablePane
                    : defaultWorkItemId
                      ? m.emptyListTitle
                      : m.selectTerminalPrompt,
                )}
              </div>
            )}
          </section>
        </div>
      )}

      {dialogOpen && launchOpen
        ? renderLaunch(
            projectCwd ||
              (selectedTerminal && terminalMachine(selectedTerminal) !== "local"
                ? ""
                : selectedCwd),
          )
        : null}
      {wave3aOverlays}
    </div>
  );

  return wrapFullscreen(workbenchContent);
}
