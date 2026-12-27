import {
  Add01Icon,
  ArrowExpand01Icon,
  ArrowShrink01Icon,
  Attachment01Icon,
  BellIcon,
  BellOffIcon,
  Cancel01Icon,
  Delete02Icon,
  EraserIcon,
  EyeIcon,
  File01Icon,
  FlashIcon,
  Folder01Icon,
  GitBranchIcon,
  KeyboardIcon,
  Layout2ColumnIcon,
  Layout2RowIcon,
  MaximizeScreenIcon,
  MinimizeScreenIcon,
  MinusSignIcon,
  Moon02Icon,
  MoreHorizontalIcon,
  PanelLeftIcon,
  PinIcon,
  PinOffIcon,
  RefreshIcon,
  Search01Icon,
  TextFontIcon,
} from "@hugeicons/core-free-icons";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  ActionMenu,
  type ActionMenuItem,
  type MenuSection,
} from "@/components/ui/action-menu";
import { Button } from "@/components/ui/button";
import { Icon, type IconSvgElement } from "@/components/ui/icon";
import { Select, SelectItem } from "@/components/ui/select";
import { useT } from "@/i18n/use-translation";
import { uxCloseoutW9bMessages } from "@/i18n/ux-closeout-w9b.messages";
import { compactAriaTarget } from "@/lib/aria-target";
import { cn } from "@/lib/cn";
import { isInsideXterm } from "@/lib/modal-presence";
import { useStableTerminalLookup } from "./alma-ux-lingerx/conversation-stability";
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
import {
  PaneMutePinBadges,
  SleepingPaneBadge,
} from "./alma-ux-lingerx/sleep-settings-panel";
import {
  hasSearchFeature,
  hasSleepFeature,
} from "./alma-ux-lingerx/wave-3a-capabilities";
import type { HerdrCoreClient } from "./api";
import { useHerdrFullscreenPortal } from "./fullscreen-portal-context";
import { herdrCoreMessages as m } from "./herdr-core.messages";
import type { LazyXtermPaneControls } from "./lazy-xterm-view";
import { RunningTerminalsPreview } from "./running-terminals-preview";
import { HerdrCoreStatusPill, KeepBadge } from "./status-pill";
import {
  addPane,
  detachPane,
  editProject,
  editTab,
  fullBox,
  geometry,
  paneFor,
  panes,
  removeProject,
  restoreLayout,
  setPaneOwned,
  setRatio,
  type Axis,
  type Box,
  type Pane,
} from "./terminal-layout";
import { TerminalLightView } from "./terminal-light-view";
import {
  formatCompactPathLabel,
  formatFriendlyFolderLabel,
  normalizePathKey,
  pathsEqual,
} from "./terminal-paths";
import {
  canResumeShell,
  readPreference,
  removePreference,
  terminalIdentity,
  isTerminalControl,
  writePreference,
} from "./terminal-project";
import { supportsConversationView, terminalDisplayName } from "./tree";
import { useHerdrInterfaceMode } from "./use-herdr-interface-mode";
import type {
  DesktopHerdrCoreApi,
  HerdrCoreStatusResponse,
  HerdrCoreTerminal,
} from "./types";
import { recoverKept, useWorkbenchLayout } from "./workbench-layout";
import {
  WorktreeDiffStepInView,
  type WorktreeDiffFocusTarget,
} from "./worktree-diff-view";

const Xterm = lazy(() => import("./lazy-xterm-view"));

export interface ListSelection {
  onSelect: (address: string) => void;
  selectedAddress: string | null;
}

type PaneViewMode = "terminal" | "changes" | "transcript";

interface Props {
  client: HerdrCoreClient;
  storageKey?: string;
  onOpenWorkItem?: (id: string) => void;
  coreId?: string | null;
  terminals: readonly HerdrCoreTerminal[];
  visible: readonly HerdrCoreTerminal[];
  roomId?: string;
  initialTarget?: {
    readonly address?: string;
    readonly workItemId?: string;
  };
  desktopApi?: DesktopHerdrCoreApi | null;
  dialogOpen?: boolean;
  fullscreen?: boolean;
  onToggleFullscreen?: () => void;
  isDesktopLocalComputer?: boolean;
  onSendToRoomChat?: (text: string) => boolean;
  roomFiltered?: boolean;
  onShowAllRooms?: () => void;
  onRegisterCancelHandler?: (handler: (() => boolean) | null) => void;
  error: boolean;
  eventsConnected?: boolean;
  status?: HerdrCoreStatusResponse | null;
  refresh: () => void;
  renderList: (selection: ListSelection) => ReactNode;
  renderLaunch: (
    cwd: string,
    onCreated: (term: HerdrCoreTerminal, own: boolean) => void,
    onClose: () => void,
    options?: {
      readonly inline?: boolean;
      readonly onViewTerminals?: () => void;
    },
  ) => ReactNode;
  onLaunchOpen: (open: boolean) => void;
  launchOpen: boolean;
  mutatingMuteAddress?: string | null;
  mutatingPinAddress?: string | null;
  pendingAttachTerminal?: HerdrCoreTerminal | null;
  onConsumedPendingAttach?: () => void;
  onOpenSleepSettings?: (triggerEl?: HTMLElement | null) => void;
  onToggleMute?: (terminal: HerdrCoreTerminal) => Promise<void> | void;
  onTogglePin?: (terminal: HerdrCoreTerminal) => Promise<void> | void;
}

function position({ x, y, w, h }: Box) {
  return { left: x + "%", top: y + "%", width: w + "%", height: h + "%" };
}

const MAX_WARM_INACTIVE_PANES = 8;
const COMPACT_PANE_HEADER_WIDTH = 560;

export function TerminalWorkspace({
  client,
  storageKey,
  coreId,
  terminals,
  visible,
  roomId,
  initialTarget,
  desktopApi = null,
  dialogOpen = true,
  fullscreen = false,
  onToggleFullscreen,
  isDesktopLocalComputer = false,
  onSendToRoomChat,
  roomFiltered = false,
  onShowAllRooms,
  onRegisterCancelHandler,
  error,
  eventsConnected = false,
  status = null,
  refresh,
  renderList,
  onOpenWorkItem,
  renderLaunch,
  onLaunchOpen,
  launchOpen,
  mutatingMuteAddress,
  mutatingPinAddress,
  pendingAttachTerminal,
  onConsumedPendingAttach,
  onOpenSleepSettings,
  onToggleMute,
  onTogglePin,
}: Props) {
  const t = useT();
  const { portalContainer } = useHerdrFullscreenPortal();
  const interfaceMode = useHerdrInterfaceMode();
  const isSimpleMode = interfaceMode ? interfaceMode.simple : false;
  const key = storageKey && storageKey + ".layout";
  const [layout, setLayout] = useState(() => {
    const saved = restoreLayout(readPreference(key));
    if (saved.projects.length) return saved;
    const owner = readPreference(storageKey && storageKey + ".owner");
    const previous = visible.find(
      (term) => terminalIdentity(coreId, term) === owner,
    );
    return previous ? addPane(saved, paneFor(coreId, previous, true)) : saved;
  });
  const project = layout.projects[layout.index];
  const tab = project?.tabs[project.index];
  const [list, setList] = useState(false);
  const [help, setHelp] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [failureIsPtyExhausted, setFailureIsPtyExhausted] = useState(false);
  const [stagedQuotesByPane, setStagedQuotesByPane] = useState<
    Readonly<Record<string, readonly FileQuoteItem[]>>
  >({});
  const [draftByPane, setDraftByPane] = useState<
    Readonly<Record<string, string>>
  >({});
  const [diffFocusByPane, setDiffFocusByPane] = useState<
    Readonly<Record<string, WorktreeDiffFocusTarget>>
  >({});
  const [confirm, setConfirm] = useState<string | null>(null);
  const [prefix, setPrefix] = useState(false);
  const [openPaneMenuId, setOpenPaneMenuId] = useState<string | null>(null);
  useEffect(() => {
    if (!dialogOpen) {
      setOpenPaneMenuId(null);
      setConfirm(null);
      setPrefix(false);
      if (launchOpen) onLaunchOpen(false);
    }
  }, [dialogOpen, launchOpen, onLaunchOpen]);
  const [paneViews, setPaneViews] = useState<Record<string, PaneViewMode>>({});
  useEffect(() => {
    if (isSimpleMode)
      setPaneViews((prev) =>
        Object.fromEntries(
          Object.entries(prev).filter(([, mode]) => mode !== "changes"),
        ),
      );
  }, [isSimpleMode]);
  const [paneWriteGrants, setPaneWriteGrants] = useState<
    Record<string, boolean>
  >({});
  const [warmPaneIds, setWarmPaneIds] = useState<string[]>([]);
  const [draggingSplit, setDraggingSplit] = useState(false);
  const draggingSplitRef = useRef(false);
  const latestLayoutRef = useRef(layout);
  useWorkbenchLayout(
    client,
    key,
    coreId,
    layout,
    setLayout,
    dialogOpen,
    draggingSplit,
  );
  useEffect(() => {
    if (coreId && !draggingSplit) {
      const next = recoverKept(layout, coreId, terminals);
      if (next !== layout) setLayout(next);
    }
  }, [coreId, layout, terminals, draggingSplit]);
  const action = useRef(false);
  const root = useRef<HTMLDivElement>(null);
  const appliedTargetKeyRef = useRef<string | null>(null);
  const [narrow, setNarrow] = useState(
    () =>
      typeof window !== "undefined" &&
      window.innerWidth > 0 &&
      window.innerWidth < 660,
  );
  const [workspaceWidth, setWorkspaceWidth] = useState(() =>
    typeof window !== "undefined" && window.innerWidth > 0
      ? window.innerWidth
      : 1000,
  );
  const terminalsById = useStableTerminalLookup(terminals, (term) =>
    terminalIdentity(coreId, term),
  );
  const stableToggleWriteRef = useRef(
    new Map<string, (stayInConversation: boolean) => void>(),
  );
  const getPaneToggleWrite = useCallback(
    (paneId: string, isLive: boolean, paneCanWrite: boolean) => {
      const key = `${paneId}:${String(isLive)}:${String(paneCanWrite)}`;
      const cached = stableToggleWriteRef.current.get(key);
      if (cached) return cached;
      const fn = (stayInConversation: boolean) => {
        const nextWrite = !paneCanWrite;
        setPaneWriteGrants((prev) =>
          prev[paneId] === nextWrite ? prev : { ...prev, [paneId]: nextWrite },
        );
        setLayout((prev) => setPaneOwned(prev, paneId, nextWrite));
        if (nextWrite && isLive && !stayInConversation) {
          setPaneViews((prev) => ({ ...prev, [paneId]: "terminal" }));
        }
      };
      stableToggleWriteRef.current.set(key, fn);
      return fn;
    },
    [],
  );
  const visibleIds = new Set(
    visible.map((term) => terminalIdentity(coreId, term)),
  );
  const shape = tab ? geometry(tab.tree) : { leaves: [], handles: [] };
  const active = shape.leaves.find((l) => l.pane.id === tab?.active)?.pane;
  const current = active && terminalsById.get(active.id);
  const zoom = tab?.zoom || narrow;
  const activeTabPaneKey = shape.leaves.map((l) => l.pane.id).join("\0");
  const allLayoutPanes = new Map<string, Pane>();
  for (const proj of layout.projects) {
    for (const projTab of proj.tabs) {
      for (const pane of panes(projTab.tree)) {
        allLayoutPanes.set(pane.id, pane);
      }
    }
  }
  const activeTabPaneIds = new Set(shape.leaves.map((l) => l.pane.id));
  useEffect(() => {
    const currentIds = activeTabPaneKey ? activeTabPaneKey.split("\0") : [];
    setWarmPaneIds((prev) => {
      const next: string[] = [];
      const seen = new Set<string>();
      for (const id of currentIds) {
        if (!seen.has(id)) {
          seen.add(id);
          next.push(id);
        }
      }
      let inactiveKept = 0;
      for (const id of prev) {
        if (seen.has(id)) continue;
        if (!allLayoutPanes.has(id)) continue;
        if (inactiveKept >= MAX_WARM_INACTIVE_PANES) continue;
        seen.add(id);
        next.push(id);
        inactiveKept += 1;
      }
      if (
        next.length === prev.length &&
        next.every((id, index) => prev[index] === id)
      ) {
        return prev;
      }
      return next;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTabPaneKey, layout.projects]);
  const warmInactivePanes: Pane[] = [];
  for (const id of warmPaneIds) {
    if (activeTabPaneIds.has(id)) continue;
    const warmPane = allLayoutPanes.get(id);
    if (warmPane) warmInactivePanes.push(warmPane);
  }
  useLayoutEffect(() => {
    latestLayoutRef.current = layout;
    if (!draggingSplitRef.current) {
      writePreference(key, JSON.stringify(layout));
    }
  }, [key, layout]);
  const endSplitDrag = useCallback(() => {
    if (!draggingSplitRef.current) return;
    draggingSplitRef.current = false;
    setDraggingSplit(false);
    writePreference(key, JSON.stringify(latestLayoutRef.current));
  }, [key]);
  useEffect(
    () => () => {
      if (draggingSplitRef.current) {
        draggingSplitRef.current = false;
        writePreference(key, JSON.stringify(latestLayoutRef.current));
      }
    },
    [key],
  );
  useLayoutEffect(() => {
    const width = root.current?.clientWidth ?? 0;
    if (width > 0) {
      setNarrow(width < 660);
      setWorkspaceWidth(width);
    }
  }, []);
  useEffect(() => {
    const el = root.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => {
      if (!entry) return;
      const width = entry.contentRect.width;
      setNarrow(width < 660);
      if (width > 0) {
        setWorkspaceWidth(width);
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (!prefix) return;
    const id = window.setTimeout(() => setPrefix(false), 1600);
    return () => window.clearTimeout(id);
  }, [prefix]);

  // Auto-attach deep-linked targets (HUD, rail ! badge, TaskTerminalButton)
  // directly into the unified TerminalWorkspace.
  const targetKey = initialTarget
    ? JSON.stringify([
        initialTarget.address ?? "",
        initialTarget.workItemId ?? "",
      ])
    : null;
  useEffect(() => {
    if (!targetKey || (!initialTarget?.address && !initialTarget?.workItemId)) {
      appliedTargetKeyRef.current = null;
      return;
    }
    if (appliedTargetKeyRef.current === targetKey) return;
    const match = initialTarget.address
      ? terminals.find((term) => term.address === initialTarget.address)
      : terminals.find(
          (term) =>
            term.labels?.["linger.work_item"] === initialTarget.workItemId,
        );
    if (!match) return;
    appliedTargetKeyRef.current = targetKey;
    setList(false);
    setLayout((prev) => addPane(prev, paneFor(coreId, match, false)));
  }, [
    coreId,
    initialTarget?.address,
    initialTarget?.workItemId,
    targetKey,
    terminals,
  ]);

  const [pendingAttachAddress, setPendingAttachAddress] = useState<
    string | null
  >(null);

  useEffect(() => {
    setPendingAttachAddress(null);
  }, [client.computerId, client.transportMode]);

  // Attach newly reopened terminal from Archive drawer
  useEffect(() => {
    if (!pendingAttachTerminal) return;
    setList(false);
    onLaunchOpen(false);
    const pane = paneFor(coreId, pendingAttachTerminal, true);
    setPaneWriteGrants((prev) =>
      prev[pane.id] === true ? prev : { ...prev, [pane.id]: true },
    );
    setLayout((prev) => addPane(prev, pane));
    onConsumedPendingAttach?.();
  }, [coreId, onConsumedPendingAttach, onLaunchOpen, pendingAttachTerminal]);

  // Attach newly branched terminal once refreshed terminals include its address
  useEffect(() => {
    if (!pendingAttachAddress) return;
    const match = terminals.find(
      (item) => item.address === pendingAttachAddress,
    );
    if (!match) return;
    setPendingAttachAddress(null);
    setList(false);
    onLaunchOpen(false);
    const pane = paneFor(coreId, match, true);
    setPaneWriteGrants((prev) =>
      prev[pane.id] === true ? prev : { ...prev, [pane.id]: true },
    );
    setLayout((prev) => addPane(prev, pane));
  }, [coreId, onLaunchOpen, pendingAttachAddress, terminals]);

  // Layered Escape stack so pressing Esc inside Vim/Claude Code/Codex or while
  // dismissing inner controls never destroys running PTY sessions.
  const handleWorkspaceCancel = useCallback((): boolean => {
    if (launchOpen) {
      onLaunchOpen(false);
      return true;
    }
    if (confirm) {
      setConfirm(null);
      return true;
    }
    if (prefix) {
      setPrefix(false);
      return true;
    }
    if (list) {
      setList(false);
      return true;
    }
    if (help) {
      setHelp(false);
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
    return false;
  }, [confirm, help, launchOpen, list, onLaunchOpen, prefix]);

  useEffect(() => {
    onRegisterCancelHandler?.(handleWorkspaceCancel);
    return () => onRegisterCancelHandler?.(null);
  }, [handleWorkspaceCancel, onRegisterCancelHandler]);

  useLayoutEffect(() => {
    setConfirm(null);
    if (!dialogOpen || list || launchOpen) return;
    const activeEl =
      typeof document !== "undefined" ? document.activeElement : null;
    if (isTerminalControl(activeEl)) {
      return;
    }
    const focusActiveTerminal = () => {
      root.current
        ?.querySelector<HTMLTextAreaElement>(
          '[data-active="true"] .xterm-helper-textarea',
        )
        ?.focus();
    };
    focusActiveTerminal();
    // ModalDialog's showModal() focus settle may claim a toolbar button when
    // reopening a keep-alive dialog; re-focus the active terminal on the next frame.
    const rafId =
      typeof window !== "undefined" &&
      typeof window.requestAnimationFrame === "function"
        ? window.requestAnimationFrame(() => {
            const currentEl =
              typeof document !== "undefined" ? document.activeElement : null;
            if (isTerminalControl(currentEl)) {
              return;
            }
            focusActiveTerminal();
          })
        : null;
    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
    };
  }, [active?.id, dialogOpen, list, launchOpen]);

  function selectPane(id: string) {
    setLayout((prev) => editTab(prev, (item) => ({ ...item, active: id })));
  }
  function attach(term: HerdrCoreTerminal, own = false) {
    setList(false);
    onLaunchOpen(false);
    const pane = paneFor(coreId, term, own);
    if (own) {
      setPaneWriteGrants((prev) =>
        prev[pane.id] === true ? prev : { ...prev, [pane.id]: true },
      );
    }
    setLayout((prev) => addPane(prev, pane));
  }
  function setPaneWrite(id: string, writable: boolean) {
    setPaneWriteGrants((prev) =>
      prev[id] === writable ? prev : { ...prev, [id]: writable },
    );
    setLayout((prev) => setPaneOwned(prev, id, writable));
  }
  function cycle(direction: number, tabs = false) {
    if (!project || !tab) return;
    if (tabs) {
      setLayout((prev) =>
        editProject(prev, (p) => ({
          ...p,
          index: (p.index + direction + p.tabs.length) % p.tabs.length,
        })),
      );
      return;
    }
    const items = panes(tab.tree);
    const index = items.findIndex((p) => p.id === tab.active);
    selectPane(items[(index + direction + items.length) % items.length]!.id);
  }
  function toggleZoom() {
    if (!canToggleZoom) return;
    setLayout((prev) =>
      editTab(prev, (item) => ({ ...item, zoom: !item.zoom })),
    );
  }
  async function run<T>(operation: () => Promise<T>) {
    if (action.current) return;
    action.current = true;
    setBusy(true);
    setFailure(null);
    setFailureIsPtyExhausted(false);
    try {
      const result = await operation();
      refresh();
      return result;
    } catch (e) {
      if (isPtyExhaustedError(e)) {
        setFailureIsPtyExhausted(true);
        setFailure(
          t(isSimpleMode ? ux.ptyExhaustedSimple : ux.ptyExhaustedExpert),
        );
      } else {
        setFailureIsPtyExhausted(false);
        setFailure(e instanceof Error ? e.message : String(e));
      }
    } finally {
      action.current = false;
      setBusy(false);
    }
  }
  function detachPaneWithCleanup(id: string) {
    if (storageKey) {
      removePreference(storageKey + ".scroll." + id);
    }
    const togglePrefix = `${id}:`;
    for (const key of Array.from(stableToggleWriteRef.current.keys())) {
      if (key.startsWith(togglePrefix)) {
        stableToggleWriteRef.current.delete(key);
      }
    }
    setPaneViews((prev) => {
      if (!(id in prev)) return prev;
      const next = { ...prev };
      delete next[id];
      return next;
    });
    setPaneWriteGrants((prev) => {
      if (!(id in prev)) return prev;
      const next = { ...prev };
      delete next[id];
      return next;
    });
    setStagedQuotesByPane((prev) => {
      if (!(id in prev)) return prev;
      const next = { ...prev };
      delete next[id];
      return next;
    });
    setDraftByPane((prev) => {
      if (!(id in prev)) return prev;
      const next = { ...prev };
      delete next[id];
      return next;
    });
    setDiffFocusByPane((prev) => {
      if (!(id in prev)) return prev;
      const next = { ...prev };
      delete next[id];
      return next;
    });
    setLayout((prev) => detachPane(prev, id));
  }
  async function newShell(axis?: Axis) {
    if (!project?.cwd || error || list || busy || launchOpen) return;
    const originCwd = project.cwd;
    const originActiveId = tab?.active;
    const created = await run(() =>
      client.launchTerminal({
        cwd: originCwd,
        labels: roomId ? { "linger.room": roomId } : {},
      }),
    );
    if (!created) return;
    const pane = paneFor(coreId, created.terminal, true);
    if (pane.owned) {
      setPaneWriteGrants((prev) =>
        prev[pane.id] === true ? prev : { ...prev, [pane.id]: true },
      );
    }
    setLayout((prev) => {
      const target = prev.projects[prev.index];
      const stillInOriginProject = pathsEqual(target?.cwd, originCwd);
      const sameTarget =
        stillInOriginProject &&
        target?.tabs[target.index]?.active === originActiveId;
      return addPane(prev, pane, sameTarget ? axis : undefined, {
        focus: stillInOriginProject,
      });
    });
  }
  function terminate(pane: Pane) {
    if (confirm !== pane.id) {
      setConfirm(pane.id);
      return;
    }
    setConfirm(null);
    void run(async () => {
      const { terminal } = await client.getTerminal(pane.address);
      if (
        terminalIdentity(coreId, terminal) !== pane.id ||
        terminal.state !== "live"
      )
        throw Error(t(m.unreachablePane));
      await client.killTerminal(pane.address);
    });
  }
  function tool(
    icon: IconSvgElement,
    label: string,
    fn: () => void,
    disabled = false,
  ) {
    return (
      <Button
        size="compactIcon"
        title={label}
        aria-label={label}
        disabled={disabled}
        onClick={fn}
        tone="ghost"
      >
        <Icon icon={icon} size={15} />
      </Button>
    );
  }
  function ratio(path: string, value: number) {
    setLayout((prev) =>
      editTab(prev, (item) => ({
        ...item,
        tree: setRatio(item.tree, path, value),
      })),
    );
  }
  const wideListSplit = Boolean(tab) && workspaceWidth >= 1024;
  const canToggleZoom =
    (!list || wideListSplit) &&
    (tab?.zoom || (!narrow && shape.leaves.length > 1));
  const gridPixelWidth =
    list && wideListSplit
      ? Math.max(240, workspaceWidth - 384)
      : workspaceWidth;
  const disabled = !project?.cwd || busy || error || (list && !wideListSplit);
  return (
    <div
      ref={root}
      className={cn(
        "flex h-full min-h-0 min-w-0 flex-col bg-card",
        fullscreen && "px-2.5 pb-2",
      )}
      data-fullscreen={fullscreen ? "true" : undefined}
      data-testid="terminal-workspace"
      onKeyDownCapture={(event) => {
        if (
          isTerminalControl(event.target) &&
          !(
            event.target instanceof Element &&
            event.target.closest("[data-pane-toolbar]")
          )
        )
          return;
        if (
          event.nativeEvent.isComposing ||
          event.keyCode === 229 ||
          event.repeat ||
          list ||
          launchOpen
        )
          return;
        if (event.key === "Escape") {
          if (prefix) {
            event.preventDefault();
            event.stopPropagation();
            setPrefix(false);
            return;
          }
          if (confirm) {
            event.preventDefault();
            event.stopPropagation();
            setConfirm(null);
            return;
          }
        }
        if (!prefix) {
          // Do not hijack Ctrl+B inside a live terminal (readline backward-char,
          // Vim page-up, or nested tmux); honor prefix when focus is outside xterm.
          if (
            !isInsideXterm(event.target) &&
            event.ctrlKey &&
            !event.shiftKey &&
            !event.altKey &&
            !event.metaKey &&
            event.code === "KeyB"
          ) {
            event.preventDefault();
            event.stopPropagation();
            setPrefix(true);
          }
          return;
        }
        if (["Shift", "Control", "Alt", "Meta"].includes(event.key)) return;
        setPrefix(false);
        if (event.ctrlKey && event.code === "KeyB") return;
        event.preventDefault();
        event.stopPropagation();
        switch (event.key) {
          case "%":
            void newShell("horizontal");
            break;
          case '"':
            void newShell("vertical");
            break;
          case "c":
            void newShell();
            break;
          case "o":
          case "ArrowRight":
          case "ArrowDown":
            cycle(1);
            break;
          case "ArrowUp":
          case "ArrowLeft":
            cycle(-1);
            break;
          case "n":
            cycle(1, true);
            break;
          case "p":
            cycle(-1, true);
            break;
          case "z":
            toggleZoom();
            break;
          case "?":
            setHelp((v) => !v);
            break;
        }
      }}
    >
      <div
        className="flex min-w-0 shrink-0 flex-wrap items-center gap-1 border-b border-border py-1"
        data-testid="terminal-workspace-toolbar"
      >
        {tool(
          PanelLeftIcon,
          t(list ? m.collapseTerminalList : m.backToList),
          () => setList((v) => !v),
        )}
        {project ? (
          <Select
            aria-label={t(isSimpleMode ? m.folderSelectorLabel : m.project)}
            variant="field"
            className="h-7 min-h-0 min-w-20 max-w-44 truncate px-2 text-xs sm:max-w-64"
            disabled={!dialogOpen}
            value={String(layout.index)}
            onValueChange={(value) => {
              setList(false);
              setLayout((prev) => ({ ...prev, index: Number(value) }));
            }}
          >
            {layout.projects.map((p, i) => (
              <SelectItem
                key={normalizePathKey(p.cwd) || `project-${i}`}
                value={String(i)}
              >
                {isSimpleMode
                  ? formatFriendlyFolderLabel(p.cwd) || t(m.launcherHomeChip)
                  : p.cwd || formatCompactPathLabel(p.cwd)}
              </SelectItem>
            ))}
          </Select>
        ) : null}
        {project && project.tabs.length === 0 ? (
          <Button
            aria-label={t(
              isSimpleMode ? m.removeEmptyFolder : m.removeEmptyProject,
            )}
            data-voice-risk="never"
            onClick={() =>
              setLayout((prev) => removeProject(prev, layout.index))
            }
            size="compact"
            tone="ghost"
            type="button"
          >
            {t(isSimpleMode ? m.removeEmptyFolder : m.removeEmptyProject)}
          </Button>
        ) : null}
        {tool(
          Folder01Icon,
          t(m.launchTerminal),
          () => {
            setList(false);
            onLaunchOpen(true);
          },
          busy,
        )}
        <div
          className="order-last flex w-full basis-full min-w-0 items-center gap-1 overflow-x-auto sm:order-none sm:w-auto sm:basis-auto sm:flex-1"
          data-testid="terminal-workspace-tabs"
        >
          {project?.tabs.map((item, i) => {
            const name = panes(item.tree).find((p) => p.id === item.active)!;
            const term = terminalsById.get(name.id);
            return (
              <Button
                className="shrink-0"
                key={name.id}
                size="compact"
                tone={item === tab ? "secondary" : "ghost"}
                aria-pressed={item === tab}
                onClick={() => {
                  setList(false);
                  setLayout((prev) =>
                    editProject(prev, (p) => ({ ...p, index: i })),
                  );
                }}
              >
                {term ? terminalDisplayName(term) : name.address}
              </Button>
            );
          })}
        </div>
        <div
          className="ml-auto flex min-w-0 max-w-full flex-wrap items-center justify-end gap-0.5"
          data-testid="terminal-workspace-actions"
        >
          <PtyCapacityAlert ptyUsage={status?.pty_usage} variant="pill" />
          {tool(Add01Icon, t(m.newShell), () => void newShell(), disabled)}
          {tool(
            Layout2ColumnIcon,
            t(m.sideBySide),
            () => void newShell("horizontal"),
            disabled || !current,
          )}
          {tool(
            Layout2RowIcon,
            t(m.stacked),
            () => void newShell("vertical"),
            disabled || !current,
          )}
          {tool(
            tab?.zoom ? MinimizeScreenIcon : MaximizeScreenIcon,
            t(tab?.zoom ? m.restorePane : m.zoomPane),
            toggleZoom,
            !canToggleZoom,
          )}
          {tool(KeyboardIcon, t(m.workspaceShortcuts), () =>
            setHelp((v) => !v),
          )}
          {hasSleepFeature(status) && onOpenSleepSettings ? (
            <Button
              aria-label={t(ux.sleepSettingsTrigger)}
              data-testid="herdr-sleep-settings-trigger"
              onClick={(event) => onOpenSleepSettings(event.currentTarget)}
              size="compactIcon"
              title={t(ux.sleepSettingsTrigger)}
              tone="ghost"
              type="button"
            >
              <Icon icon={Moon02Icon} size={15} />
            </Button>
          ) : null}
          {tool(RefreshIcon, t(m.refresh), refresh)}
          {onToggleFullscreen ? (
            <Button
              aria-label={
                fullscreen ? t(m.collapseWorkbench) : t(m.expandWorkbench)
              }
              aria-pressed={fullscreen}
              data-testid="herdr-toggle-fullscreen"
              data-voice-risk="confirm"
              onClick={onToggleFullscreen}
              size="compactIcon"
              title={fullscreen ? t(m.collapseWorkbench) : t(m.expandWorkbench)}
              tone="ghost"
            >
              <Icon
                icon={fullscreen ? ArrowShrink01Icon : ArrowExpand01Icon}
                size={15}
              />
            </Button>
          ) : null}
        </div>
      </div>
      <SessionRepairBar
        client={client}
        key={`${client.transportMode}:${client.computerId}`}
        loginSession={status?.login_session}
        onRepaired={refresh}
      />
      <PtyCapacityAlert
        onViewTerminals={() => setList(true)}
        ptyUsage={status?.pty_usage}
        variant="banner"
      />
      {prefix ? (
        <p
          className="bg-[var(--app-status-warning-surface)] px-2 py-1.5 text-xs font-medium text-[var(--app-status-warning-text)]"
          data-testid="terminal-prefix-banner"
          role="status"
        >
          {t(m.prefixActiveHint)}
        </p>
      ) : help ? (
        <p className="bg-muted px-2 py-1.5 text-xs text-muted-foreground">
          {t(m.workspaceKeys)} · {t(m.escapeTerminalHint)}
        </p>
      ) : null}
      {failure || error ? (
        <div
          className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)] px-2.5 py-1.5 text-xs text-[var(--app-status-danger-text)]"
          data-testid="terminal-workspace-error"
          role="alert"
        >
          <span className="min-w-0 flex-1 break-words">
            {failure || t(m.unreachablePane)}
          </span>
          {failureIsPtyExhausted ? (
            <Button
              className="shrink-0"
              data-testid="terminal-workspace-pty-jump"
              onClick={() => setList(true)}
              size="compact"
              tone="secondary"
              type="button"
            >
              {t(ux.ptyJumpToTerminals)}
            </Button>
          ) : null}
        </div>
      ) : null}
      <div className="flex min-h-0 flex-1">
        {list ? (
          <aside
            className={cn(
              "flex min-h-0 w-full flex-col p-2",
              tab
                ? "lg:w-96 lg:shrink-0 lg:border-r lg:border-border"
                : "flex-1",
            )}
            data-testid="terminal-workspace-list-panel"
          >
            {renderList({
              onSelect: (address) => {
                const term =
                  visible.find((item) => item.address === address) ??
                  terminals.find((item) => item.address === address);
                if (term) attach(term);
              },
              selectedAddress: current?.address ?? null,
            })}
          </aside>
        ) : null}
        <div
          className={cn(
            "relative min-h-0 flex-1 overflow-hidden",
            list && (tab ? "hidden lg:block" : "hidden"),
            draggingSplit && "select-none",
          )}
          data-testid="terminal-grid"
        >
          {!tab ? (
            <div className="workspace-scrollbar flex h-full w-full flex-col items-center overflow-y-auto px-4 py-6">
              <div className="my-auto flex w-full shrink-0 flex-col items-center gap-4">
                <RunningTerminalsPreview
                  coreId={coreId}
                  terminals={visible}
                  attachLabel={t(
                    isSimpleMode
                      ? m.launcherResumeAction
                      : m.launchAttachAction,
                  )}
                  onAttach={attach}
                  onViewAll={() => setList(true)}
                />
                {!launchOpen
                  ? renderLaunch(
                      project?.cwd ?? "",
                      attach,
                      () => onLaunchOpen(false),
                      {
                        inline: true,
                        onViewTerminals: () => setList(true),
                      },
                    )
                  : null}
              </div>
            </div>
          ) : null}
          {[
            ...shape.leaves.map(({ pane, box }) => ({
              pane,
              box,
              isActiveTab: true,
            })),
            ...warmInactivePanes.map((pane) => ({
              pane,
              box: fullBox,
              isActiveTab: false,
            })),
          ]
            .sort((a, b) => a.pane.id.localeCompare(b.pane.id))
            .map(({ pane, box, isActiveTab }) => {
              const term = terminalsById.get(pane.id);
              const workItem = term?.labels?.["linger.work_item"];
              const focused = isActiveTab && active === pane;
              const hidden = !isActiveTab || (zoom && !focused);
              const isLive = term?.state === "live";
              const isFinished =
                term?.state === "finished" || term?.state === "exited";
              // A list filter can hide history without disconnecting an exited pane.
              const canInspectTerm =
                !error && (isFinished || (isLive && visibleIds.has(pane.id)));
              if (!isActiveTab && (!canInspectTerm || !isLive || !term)) {
                return null;
              }
              const requestedPaneMode =
                paneViews[pane.id] ?? (isFinished ? "transcript" : "terminal");
              const paneMode: PaneViewMode =
                isFinished && requestedPaneMode === "terminal"
                  ? "transcript"
                  : isSimpleMode && requestedPaneMode === "changes"
                    ? isLive
                      ? "terminal"
                      : "transcript"
                    : requestedPaneMode;
              const panePixelWidth =
                gridPixelWidth * ((zoom ? fullBox.w : box.w) / 100);
              const isCompactPaneHeader =
                panePixelWidth < COMPACT_PANE_HEADER_WIDTH;
              const paneCanWrite = Boolean(
                term &&
                (paneWriteGrants[pane.id] ??
                  (isLive ? pane.owned && canResumeShell(term) : pane.owned)),
              );
              const setPaneMode = (nextMode: PaneViewMode) => {
                if (nextMode !== "changes") {
                  setDiffFocusByPane((prev) => {
                    if (!(pane.id in prev)) return prev;
                    const next = { ...prev };
                    delete next[pane.id];
                    return next;
                  });
                }
                setPaneViews((prev) => ({ ...prev, [pane.id]: nextMode }));
              };
              const focusPaneToolbar = () => {
                const buttons =
                  root.current?.querySelectorAll<HTMLButtonElement>(
                    "[data-pane-toolbar-focus]",
                  );
                if (!buttons) return;
                for (const btn of buttons) {
                  if (btn.dataset.paneToolbarFocus === pane.id) {
                    btn.focus();
                    return;
                  }
                }
              };
              const buildCompactPaneMenuSections = (
                writable: boolean,
                controls?: LazyXtermPaneControls,
              ): MenuSection[] => {
                // Keep top-level compact pane items strictly <= 6 across all
                // states (live + linked work item + split + writable):
                // [Find, Terminal tools ▸] | [Split (& work item) ▸, Take Over / Release, Close pane] | [Terminate process].
                const terminalItems: ActionMenuItem[] = [];
                if (controls && paneMode === "terminal") {
                  terminalItems.push(
                    {
                      id: "find",
                      label: t(m.contextFind),
                      icon: <Icon icon={Search01Icon} size={14} />,
                      onSelect: () => controls.openSearch(),
                    },
                    {
                      id: "terminal-tools",
                      label: t(m.paneTerminalToolsMenu),
                      icon: <Icon icon={TextFontIcon} size={14} />,
                      children: [
                        {
                          id: "upload",
                          label: t(m.uploadFileAction),
                          icon: <Icon icon={Attachment01Icon} size={14} />,
                          onSelect: () => controls.triggerUpload(),
                        },
                        {
                          id: "clear",
                          label: t(m.contextClear),
                          icon: <Icon icon={EraserIcon} size={14} />,
                          onSelect: () => controls.clearScreen(),
                        },
                        {
                          id: "zoom-in",
                          label: t(m.fontZoomIncrease),
                          icon: <Icon icon={Add01Icon} size={14} />,
                          onSelect: () => controls.zoomIn(),
                          sectionLabelBefore: t(m.paneTextSizeSection, {
                            size: controls.fontSize,
                          }),
                          separatorBefore: true,
                        },
                        {
                          id: "zoom-out",
                          label: t(m.fontZoomDecrease),
                          icon: <Icon icon={MinusSignIcon} size={14} />,
                          onSelect: () => controls.zoomOut(),
                        },
                        {
                          id: "zoom-reset",
                          label: t(m.fontZoomReset),
                          voiceRisk: "confirm",
                          onSelect: () => controls.resetZoom(),
                        },
                      ],
                    },
                  );
                }

                const layoutItems: ActionMenuItem[] = [];
                const canSplitPane = !disabled && Boolean(current);
                const workItemAction: ActionMenuItem | undefined =
                  workItem && onOpenWorkItem
                    ? {
                        id: "work-item",
                        label: t(m.workItemBadge, { id: workItem }),
                        icon: <Icon icon={File01Icon} size={14} />,
                        onSelect: () => onOpenWorkItem(workItem),
                      }
                    : undefined;
                if (canSplitPane) {
                  const splitChildren: ActionMenuItem[] = [
                    {
                      id: "split-horizontal",
                      label: t(m.contextSplitRight),
                      icon: <Icon icon={Layout2ColumnIcon} size={14} />,
                      onSelect: () => void newShell("horizontal"),
                    },
                    {
                      id: "split-vertical",
                      label: t(m.contextSplitDown),
                      icon: <Icon icon={Layout2RowIcon} size={14} />,
                      onSelect: () => void newShell("vertical"),
                    },
                    ...(workItemAction
                      ? [
                          {
                            ...workItemAction,
                            separatorBefore: true,
                          },
                        ]
                      : []),
                  ];
                  layoutItems.push({
                    id: "split-pane",
                    label: t(
                      workItemAction
                        ? m.paneSplitAndWorkItemMenu
                        : m.paneSplitMenu,
                    ),
                    icon: <Icon icon={Layout2ColumnIcon} size={14} />,
                    children: splitChildren,
                  });
                } else if (workItemAction) {
                  layoutItems.push(workItemAction);
                }
                if (controls && paneMode === "terminal") {
                  layoutItems.push({
                    id: "toggle-mode",
                    label: controls.observe
                      ? t(m.takeOverAction)
                      : t(m.returnObserveAction),
                    icon: (
                      <Icon
                        icon={controls.observe ? FlashIcon : EyeIcon}
                        size={14}
                      />
                    ),
                    voiceRisk: "confirm",
                    onSelect: () => controls.toggleMode(),
                  });
                }

                layoutItems.push({
                  description: t(m.contextClosePaneDescription),
                  icon: <Icon icon={Cancel01Icon} size={14} />,
                  id: "close-pane",
                  label: t(
                    isFinished
                      ? m.closeExitedPane
                      : m.contextClosePaneKeepRunning,
                  ),
                  onSelect: () => detachPaneWithCleanup(pane.id),
                  voiceClose: true,
                });

                const lifecycleItems: ActionMenuItem[] = [];
                if (
                  (writable || paneCanWrite) &&
                  term?.state === "live" &&
                  !error
                ) {
                  lifecycleItems.push({
                    danger: true,
                    description: t(m.terminateProcessDescription),
                    icon: <Icon icon={Delete02Icon} size={14} />,
                    id: "kill",
                    keepOpen: confirm !== pane.id,
                    label: t(
                      confirm === pane.id
                        ? m.confirmTerminateProcessAction
                        : m.terminateProcessAction,
                    ),
                    onSelect: () => terminate(pane),
                    voiceRisk: "never",
                  });
                }

                const sections: MenuSection[] = [];
                if (terminalItems.length > 0) {
                  sections.push({
                    items: terminalItems,
                    label: t(m.paneActionsSection),
                  });
                }
                if (layoutItems.length > 0) {
                  sections.push({
                    items: layoutItems,
                    label: t(m.paneLayoutSection),
                  });
                }
                if (lifecycleItems.length > 0) {
                  sections.push({
                    danger: true,
                    items: lifecycleItems,
                    label: t(m.paneLifecycleSection),
                  });
                }
                return sections;
              };
              const paneTargetName = term
                ? terminalDisplayName(term)
                : pane.address;
              const paneAriaTarget =
                compactAriaTarget(paneTargetName, 60) || paneTargetName;
              const toolbarLeading = () => (
                <div className="flex min-h-7 min-w-0 flex-1 items-center gap-1.5 overflow-hidden text-xs">
                  <button
                    className="min-w-0 flex-1 truncate text-left font-mono text-foreground"
                    data-pane-toolbar-focus={pane.id}
                    type="button"
                    onClick={() => selectPane(pane.id)}
                    title={pane.cwd}
                  >
                    {paneTargetName}
                  </button>
                  {term ? (
                    <PaneMutePinBadges
                      muted={term.muted}
                      pinned={term.pinned}
                    />
                  ) : null}
                  {term?.keep ? <KeepBadge /> : null}
                  {term?.sleeping ? <SleepingPaneBadge /> : null}
                  {!isCompactPaneHeader && workItem && onOpenWorkItem ? (
                    <button
                      aria-label={t(
                        uxCloseoutW9bMessages.paneOpenWorkItemTarget,
                        { id: workItem, target: paneAriaTarget },
                      )}
                      className="max-w-24 truncate rounded text-xs hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      type="button"
                      title={t(m.workItemBadge, { id: workItem })}
                      onClick={() => onOpenWorkItem(workItem)}
                    >
                      {workItem}
                    </button>
                  ) : null}
                  {term && !isCompactPaneHeader ? (
                    <HerdrCoreStatusPill terminal={term} compact />
                  ) : null}
                  {canInspectTerm ? (
                    <div
                      aria-label={t(m.viewModeLabel)}
                      className="inline-flex shrink-0 items-center rounded-md border border-border bg-muted/50 p-0.5"
                      data-testid="herdr-pane-view-switcher"
                      role="group"
                    >
                      {isLive ? (
                        <button
                          aria-label={t(
                            uxCloseoutW9bMessages.paneViewTerminalTarget,
                            { target: paneAriaTarget },
                          )}
                          aria-pressed={paneMode === "terminal"}
                          className={cn(
                            "rounded text-[10px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                            isCompactPaneHeader
                              ? "px-1 py-0.5"
                              : "px-1.5 py-0.5",
                            paneMode === "terminal"
                              ? "bg-card text-foreground shadow-outline"
                              : "text-muted-foreground hover:text-foreground",
                          )}
                          onClick={() => setPaneMode("terminal")}
                          type="button"
                        >
                          {t(m.paneViewTerminal)}
                        </button>
                      ) : null}
                      {!isSimpleMode ? (
                        <button
                          aria-label={t(
                            uxCloseoutW9bMessages.paneViewChangesTarget,
                            { target: paneAriaTarget },
                          )}
                          aria-pressed={paneMode === "changes"}
                          className={cn(
                            "inline-flex items-center gap-0.5 rounded text-[10px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                            isCompactPaneHeader
                              ? "px-1 py-0.5"
                              : "px-1.5 py-0.5",
                            paneMode === "changes"
                              ? "bg-card text-foreground shadow-outline"
                              : "text-muted-foreground hover:text-foreground",
                          )}
                          data-testid="herdr-mode-changes"
                          onClick={() => setPaneMode("changes")}
                          type="button"
                        >
                          {!isCompactPaneHeader ? (
                            <Icon icon={GitBranchIcon} size={10} />
                          ) : null}
                          <span>{t(m.paneViewChanges)}</span>
                        </button>
                      ) : null}
                      <button
                        aria-label={t(
                          supportsConversationView(term)
                            ? uxCloseoutW9bMessages.paneViewConversationTarget
                            : uxCloseoutW9bMessages.paneViewTranscriptTarget,
                          { target: paneAriaTarget },
                        )}
                        aria-pressed={paneMode === "transcript"}
                        className={cn(
                          "rounded text-[10px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                          isCompactPaneHeader ? "px-1 py-0.5" : "px-1.5 py-0.5",
                          paneMode === "transcript"
                            ? "bg-card text-foreground shadow-outline"
                            : "text-muted-foreground hover:text-foreground",
                        )}
                        onClick={() => setPaneMode("transcript")}
                        type="button"
                      >
                        {t(
                          supportsConversationView(term)
                            ? m.conversationTitle
                            : m.paneViewTranscript,
                        )}
                      </button>
                    </div>
                  ) : null}
                </div>
              );
              const toolbarTrailing = (
                writable: boolean,
                controls?: LazyXtermPaneControls,
              ) => (
                <div
                  className="flex shrink-0 items-center gap-0.5"
                  data-testid="pane-trailing-actions"
                >
                  {!isCompactPaneHeader &&
                  term &&
                  hasSearchFeature(status) &&
                  (onTogglePin || onToggleMute) ? (
                    <>
                      {onTogglePin ? (
                        <Button
                          aria-label={t(
                            term.pinned ? ux.paneUnpinTarget : ux.panePinTarget,
                            { target: paneTargetName },
                          )}
                          aria-pressed={Boolean(term.pinned)}
                          data-voice-risk="never"
                          disabled={mutatingPinAddress === term.address}
                          onClick={() => void onTogglePin(term)}
                          size="compactIcon"
                          title={t(
                            term.pinned ? ux.paneUnpinAction : ux.panePinAction,
                          )}
                          tone="ghost"
                          type="button"
                        >
                          <Icon
                            icon={term.pinned ? PinOffIcon : PinIcon}
                            size={13}
                          />
                        </Button>
                      ) : null}
                      {onToggleMute ? (
                        <Button
                          aria-label={t(
                            term.muted
                              ? ux.paneUnmuteTarget
                              : ux.paneMuteTarget,
                            { target: paneTargetName },
                          )}
                          aria-pressed={Boolean(term.muted)}
                          data-voice-risk="never"
                          disabled={mutatingMuteAddress === term.address}
                          onClick={() => void onToggleMute(term)}
                          size="compactIcon"
                          title={t(
                            term.muted
                              ? ux.paneUnmuteAction
                              : ux.paneMuteAction,
                          )}
                          tone="ghost"
                          type="button"
                        >
                          <Icon
                            icon={term.muted ? BellOffIcon : BellIcon}
                            size={13}
                          />
                        </Button>
                      ) : null}
                    </>
                  ) : null}
                  {isCompactPaneHeader ? (
                    <ActionMenu
                      buttonClassName="inline-flex size-8 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      label={t(m.paneActionsMenu)}
                      menuClassName="app-popover-card fixed z-[100] w-60 p-1"
                      onOpenChange={(nextOpen) =>
                        setOpenPaneMenuId(nextOpen ? pane.id : null)
                      }
                      open={
                        dialogOpen && isActiveTab && openPaneMenuId === pane.id
                      }
                      portalContainer={portalContainer}
                      sections={buildCompactPaneMenuSections(
                        writable,
                        controls,
                      )}
                      trigger={<Icon icon={MoreHorizontalIcon} size={14} />}
                    />
                  ) : writable && term?.state === "live" && !error ? (
                    <Button
                      tone={confirm === pane.id ? "danger" : "ghost"}
                      size="compact"
                      data-voice-risk="never"
                      aria-label={t(ux.killTerminalTarget, {
                        action: t(
                          confirm === pane.id
                            ? m.confirmKillAction
                            : m.killAction,
                        ),
                        target: paneTargetName,
                      })}
                      title={t(m.killAction)}
                      onClick={() => terminate(pane)}
                    >
                      {confirm === pane.id ? (
                        t(m.confirmKillAction)
                      ) : (
                        <Icon icon={Delete02Icon} size={13} />
                      )}
                    </Button>
                  ) : null}
                  {tool(
                    Cancel01Icon,
                    t(ux.closePaneTarget, {
                      action: t(isFinished ? m.closeExitedPane : m.detach),
                      target: paneTargetName,
                    }),
                    () => detachPaneWithCleanup(pane.id),
                  )}
                </div>
              );
              return (
                <section
                  aria-hidden={!isActiveTab || undefined}
                  key={pane.id}
                  data-pane={pane.address}
                  data-active={focused}
                  data-tab-hidden={!isActiveTab || undefined}
                  onPointerDownCapture={() => {
                    if (isActiveTab && !focused) selectPane(pane.id);
                  }}
                  onFocusCapture={() => {
                    if (isActiveTab && !focused) selectPane(pane.id);
                  }}
                  style={position(zoom ? fullBox : box)}
                  className={cn(
                    "absolute min-h-0 min-w-0 flex-col overflow-hidden rounded-md border p-1",
                    focused ? "border-foreground/70" : "border-border",
                    hidden ? "hidden" : "flex",
                  )}
                >
                  {canInspectTerm && term ? (
                    <>
                      {isLive ? (
                        <div
                          className={cn(
                            "min-h-0 flex-1 flex-col",
                            paneMode === "terminal" ? "flex" : "hidden",
                          )}
                        >
                          <Suspense
                            fallback={
                              <span>{t(ux.simpleConnectingTerminal)}</span>
                            }
                          >
                            <Xterm
                              key={pane.id}
                              identity={pane.id}
                              address={term.address}
                              client={client}
                              initialCols={term.cols}
                              initialRows={term.rows}
                              history={5000}
                              compact
                              compactHeader={isCompactPaneHeader}
                              canSplit={!disabled && Boolean(current)}
                              onSplitHorizontal={() =>
                                void newShell("horizontal")
                              }
                              onSplitVertical={() => void newShell("vertical")}
                              onClosePane={() => detachPaneWithCleanup(pane.id)}
                              onTerminateProcess={
                                paneCanWrite && isLive && !error
                                  ? () => terminate(pane)
                                  : undefined
                              }
                              confirmingTerminate={confirm === pane.id}
                              onEscapeFocus={focusPaneToolbar}
                              onModeChange={(writable) =>
                                setPaneWrite(pane.id, writable)
                              }
                              onRefreshList={refresh}
                              terminal={term}
                              toolbar={toolbarLeading}
                              toolbarTrailing={
                                isActiveTab && paneMode === "terminal"
                                  ? toolbarTrailing
                                  : undefined
                              }
                              focused={
                                dialogOpen &&
                                isActiveTab &&
                                focused &&
                                !list &&
                                paneMode === "terminal"
                              }
                              visible={
                                dialogOpen &&
                                isActiveTab &&
                                !hidden &&
                                (!list || wideListSplit) &&
                                paneMode === "terminal"
                              }
                              interactive={paneCanWrite}
                              scrollKey={
                                storageKey && storageKey + ".scroll." + pane.id
                              }
                              onStatusMessage={(msg) => {
                                if (
                                  !eventsConnected &&
                                  (msg.type === "status" ||
                                    msg.type === "closed")
                                )
                                  refresh();
                              }}
                            />
                          </Suspense>
                        </div>
                      ) : null}
                      {isActiveTab && (!isLive || paneMode !== "terminal") ? (
                        <div className="flex min-h-0 flex-1 flex-col gap-1">
                          <div
                            className="flex min-w-0 flex-wrap items-center justify-between gap-1 overflow-hidden sm:flex-nowrap"
                            data-pane-toolbar
                          >
                            {toolbarLeading()}
                            {toolbarTrailing(false)}
                          </div>
                          {paneMode === "changes" ? (
                            <WorktreeDiffStepInView
                              client={client}
                              desktopApi={desktopApi ?? undefined}
                              status={status}
                              focusTarget={diffFocusByPane[pane.id] ?? null}
                              isDesktopLocalComputer={isDesktopLocalComputer}
                              key={`${term.address}:${term.created_ms ?? ""}`}
                              onFocusTargetConsumed={() => {
                                setDiffFocusByPane((prev) => {
                                  if (!(pane.id in prev)) return prev;
                                  const next = { ...prev };
                                  delete next[pane.id];
                                  return next;
                                });
                              }}
                              onRefreshWorkbench={refresh}
                              onSendToRoomChat={onSendToRoomChat}
                              onStageQuote={(input: NewFileQuoteInput) => {
                                setStagedQuotesByPane((prev) => ({
                                  ...prev,
                                  [pane.id]: addFileQuoteItem(
                                    prev[pane.id] ?? [],
                                    input,
                                  ),
                                }));
                              }}
                              onTakeOver={
                                isLive
                                  ? () => {
                                      setPaneWrite(pane.id, true);
                                      setPaneMode("terminal");
                                    }
                                  : undefined
                              }
                              terminal={term}
                            />
                          ) : (
                            <TerminalLightView
                              canWrite={paneCanWrite}
                              client={client}
                              draft={draftByPane[pane.id] ?? ""}
                              key={pane.id}
                              status={status}
                              onClearQuotes={() => {
                                setStagedQuotesByPane((prev) => {
                                  if (!(pane.id in prev)) return prev;
                                  const next = { ...prev };
                                  delete next[pane.id];
                                  return next;
                                });
                              }}
                              onDraftChange={(nextDraft) => {
                                setDraftByPane((prev) =>
                                  prev[pane.id] === nextDraft
                                    ? prev
                                    : { ...prev, [pane.id]: nextDraft },
                                );
                              }}
                              onJumpToQuoteSource={
                                !isSimpleMode
                                  ? (item) => {
                                      setDiffFocusByPane((prev) => ({
                                        ...prev,
                                        [pane.id]: {
                                          filePath: item.filePath,
                                          lineNumber: item.startLine,
                                          nonce: Date.now(),
                                        },
                                      }));
                                      setPaneMode("changes");
                                    }
                                  : undefined
                              }
                              onJumpToTerminal={(nextAddress) => {
                                const match = terminals.find(
                                  (item) => item.address === nextAddress,
                                );
                                if (match) {
                                  attach(match, true);
                                } else {
                                  setPendingAttachAddress(nextAddress);
                                  refresh();
                                }
                              }}
                              onReconnect={
                                isLive
                                  ? () => {
                                      refresh();
                                      setPaneWrite(pane.id, true);
                                      setPaneMode("terminal");
                                    }
                                  : refresh
                              }
                              onRefreshList={refresh}
                              onRemoveQuote={(id) => {
                                setStagedQuotesByPane((prev) => ({
                                  ...prev,
                                  [pane.id]: removeFileQuoteItem(
                                    prev[pane.id] ?? [],
                                    id,
                                  ),
                                }));
                              }}
                              onSwitchToLiveTerminal={
                                isLive
                                  ? () => {
                                      setPaneWrite(pane.id, true);
                                      setPaneMode("terminal");
                                    }
                                  : undefined
                              }
                              onToggleWrite={getPaneToggleWrite(
                                pane.id,
                                isLive,
                                paneCanWrite,
                              )}
                              stagedQuotes={stagedQuotesByPane[pane.id]}
                              terminal={term}
                            />
                          )}
                        </div>
                      ) : null}
                    </>
                  ) : (
                    <>
                      <div
                        className="flex min-w-0 flex-wrap items-center justify-between gap-1 overflow-hidden sm:flex-nowrap"
                        data-pane-toolbar
                      >
                        {toolbarLeading()}
                        {toolbarTrailing(false)}
                      </div>
                      <div
                        className="m-auto flex flex-col items-center gap-2 text-center text-xs text-muted-foreground"
                        role="status"
                      >
                        <span>
                          {t(
                            term && term.state !== "live"
                              ? m.statusFinished
                              : term
                                ? m.filteredPane
                                : m.unreachablePane,
                          )}
                        </span>
                        {isLive && roomFiltered && onShowAllRooms ? (
                          <Button
                            onClick={onShowAllRooms}
                            size="compact"
                            tone="secondary"
                            type="button"
                          >
                            {t(m.showAllRoomsAction)}
                          </Button>
                        ) : null}
                      </div>
                    </>
                  )}
                </section>
              );
            })}
          {!zoom &&
            shape.handles.map(({ node, box, path }) => {
              const vertical = node.axis === "horizontal";
              const pos = position(box);
              const label = t(
                vertical ? m.resizeHorizontalSplit : m.resizeVerticalSplit,
              );
              return (
                <div
                  key={path}
                  role="slider"
                  aria-valuemin={15}
                  aria-valuemax={85}
                  aria-label={label}
                  aria-orientation={vertical ? "horizontal" : "vertical"}
                  aria-valuenow={Math.round(node.ratio * 100)}
                  tabIndex={0}
                  className={cn(
                    "absolute z-10 touch-none rounded hover:bg-ring/60 focus-visible:bg-ring",
                    vertical
                      ? "w-1.5 -translate-x-1/2 cursor-col-resize"
                      : "h-1.5 -translate-y-1/2 cursor-row-resize",
                  )}
                  style={
                    vertical
                      ? {
                          left: box.x + box.w * node.ratio + "%",
                          top: pos.top,
                          height: pos.height,
                        }
                      : {
                          top: box.y + box.h * node.ratio + "%",
                          left: pos.left,
                          width: pos.width,
                        }
                  }
                  onPointerDown={(e) => {
                    e.preventDefault();
                    draggingSplitRef.current = true;
                    setDraggingSplit(true);
                    e.currentTarget.setPointerCapture(e.pointerId);
                  }}
                  onPointerMove={(e) => {
                    if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
                    const rect =
                      e.currentTarget.parentElement!.getBoundingClientRect();
                    ratio(
                      path,
                      vertical
                        ? (((e.clientX - rect.left) * 100) / rect.width -
                            box.x) /
                            box.w
                        : (((e.clientY - rect.top) * 100) / rect.height -
                            box.y) /
                            box.h,
                    );
                  }}
                  onPointerUp={(e) => {
                    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
                      e.currentTarget.releasePointerCapture(e.pointerId);
                    }
                    endSplitDrag();
                  }}
                  onPointerCancel={endSplitDrag}
                  onLostPointerCapture={endSplitDrag}
                  onKeyDown={(e) => {
                    if (
                      [
                        "ArrowLeft",
                        "ArrowRight",
                        "ArrowUp",
                        "ArrowDown",
                      ].includes(e.key)
                    ) {
                      e.preventDefault();
                      ratio(
                        path,
                        node.ratio +
                          (e.key === "ArrowLeft" || e.key === "ArrowUp"
                            ? -0.05
                            : 0.05),
                      );
                    }
                  }}
                />
              );
            })}
        </div>
      </div>
      {dialogOpen && launchOpen
        ? renderLaunch(project?.cwd ?? "", attach, () => onLaunchOpen(false), {
            onViewTerminals: () => setList(true),
          })
        : null}
    </div>
  );
}
