import type { components } from "@linger/wire-contracts/teamhub-public/types";
import {
  ArrowDown01Icon,
  Cancel01Icon,
  CodeIcon,
  CommandLineIcon,
  ComputerTerminal01Icon,
  Folder01Icon,
  Home01Icon,
  SparklesIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from "react";

import { Button } from "@/components/ui/button";
import { Icon, type IconSvgElement } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Select, SelectItem } from "@/components/ui/select";
import { teamHubData, type TeamHubApi } from "@/features/teamhub/teamhub-api";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { useHerdrFullscreenPortal } from "./fullscreen-portal-context";
import { herdrCoreMessages as m } from "./herdr-core.messages";
import {
  formatCompactPathLabel,
  formatFriendlyFolderLabel,
  isUncOrDevicePath,
  isWindowsLikePlatform,
  normalizeLaunchCwdInput,
  normalizePathKey,
  pathsEqual,
  validateLaunchCwd,
} from "./terminal-paths";
import { isMachineConnected, isMachineNeedsLogin } from "./tree";
import { useHerdrInterfaceMode } from "./use-herdr-interface-mode";
import type {
  HerdrCoreLaunchRequest,
  HerdrCoreMachine,
  HerdrCoreTemplate,
} from "./types";

type TeamHubWorkItemSummary = components["schemas"]["WorkItem"];

const EMPTY_RECENT_CWDS: readonly string[] = [];

// Relayed cores may omit the socket path. Only infer a conventional profile
// directory when the folder history identifies a single account.
function suggestedHomeKey(keys: Iterable<string>): string | undefined {
  let home: string | undefined;
  for (const key of keys) {
    const root = key.match(
      /^(?:\/(?:Users|home)\/[^/]+|[a-z]:\\users\\[^\\]+)/u,
    )?.[0];
    if (!root || root === "/Users/Shared" || root.endsWith("\\public"))
      continue;
    if (home && home !== root) return undefined;
    home = root;
  }
  return home;
}

interface DesktopWorkspaceBridge {
  readonly list?: () => Promise<readonly { path: string }[]>;
  readonly pick?: () => Promise<{ path: string } | null>;
}

function getDesktopWorkspaceBridge(): DesktopWorkspaceBridge | undefined {
  if (typeof window === "undefined") return undefined;
  return (window as { lingerDesktop?: { workspace?: DesktopWorkspaceBridge } })
    .lingerDesktop?.workspace;
}

interface CodingAssistantPreset {
  readonly id: "claude" | "codex" | "pi";
  readonly name: string;
  readonly commandLine: string;
  readonly icon: IconSvgElement;
}

const CODING_ASSISTANT_PRESETS: readonly CodingAssistantPreset[] = [
  {
    id: "claude",
    name: "Claude Code",
    commandLine: "claude",
    icon: SparklesIcon,
  },
  {
    id: "codex",
    name: "Codex",
    // Keep Codex subprocesses inside the hc PTY for live observation and clean exit.
    commandLine: "codex --no-daemon",
    icon: CodeIcon,
  },
  {
    id: "pi",
    name: "Pi",
    commandLine: "pi",
    icon: CommandLineIcon,
  },
];

interface LaunchTerminalDialogProps {
  readonly templates: readonly HerdrCoreTemplate[];
  readonly machines: readonly HerdrCoreMachine[];
  readonly defaultRoomId?: string;
  readonly defaultRoomName?: string;
  readonly defaultWorkItemId?: string;
  readonly defaultMachine?: string;
  readonly defaultCwd?: string;
  readonly localHome?: string;
  readonly inline?: boolean;
  readonly projectLaunch?: boolean;
  /** Optional override for tests; defaults to `!useInterfaceMode().simple`. */
  readonly expertMode?: boolean;
  readonly recentCwds?: readonly string[];
  readonly machineFolders?: ReadonlyMap<string, readonly string[]>;
  readonly isDesktopLocalComputer?: boolean;
  readonly teamHubApi?: TeamHubApi;
  readonly tenantId?: string;
  readonly pending?: boolean;
  readonly error?: string | null;
  readonly errorAction?: {
    readonly label: string;
    readonly onClick: () => void;
  } | null;
  readonly onClose: () => void;
  readonly onLaunch: (
    request: HerdrCoreLaunchRequest,
    options?: { readonly interactive?: boolean },
  ) => Promise<void> | void;
}

function formatTemplateCommand(
  command: string | readonly string[] | null | undefined,
): string | null {
  if (!command) return null;
  if (typeof command === "string") return command.trim() || null;
  if (!Array.isArray(command)) return null;
  const joined = command
    .filter((part): part is string => typeof part === "string")
    .join(" ")
    .trim();
  return joined || null;
}

function workItemStateRank(state: TeamHubWorkItemSummary["state"]): number {
  switch (state) {
    case "in_progress":
      return 0;
    case "open":
      return 1;
    case "waiting":
      return 2;
    default:
      return 3;
  }
}

export function LaunchTerminalDialog({
  templates,
  machines,
  defaultRoomId,
  defaultRoomName,
  defaultWorkItemId = "",
  defaultMachine = "local",
  defaultCwd = "",
  localHome,
  inline = false,
  expertMode,
  recentCwds = EMPTY_RECENT_CWDS,
  machineFolders,
  isDesktopLocalComputer = false,
  teamHubApi,
  tenantId: explicitTenantId,
  pending = false,
  error = null,
  errorAction = null,
  onClose,
  onLaunch,
}: LaunchTerminalDialogProps) {
  const t = useT();
  const { ownerId } = useHerdrFullscreenPortal();
  const interfaceMode = useHerdrInterfaceMode();
  // Novice-first: in Simple mode (and the inline empty state by default), hide
  // git/worktree/project jargon and present the 1-click launcher.
  const isExpert = expertMode ?? !interfaceMode?.simple;

  const formRef = useRef<HTMLFormElement>(null);
  const workItemPickerRef = useRef<HTMLDivElement>(null);
  const submittingRef = useRef(false);
  const pickingFolderRef = useRef(false);
  const formId = useId();
  const machineFieldId = useId();
  const nameFieldId = useId();
  const cwdFieldId = useId();
  const cwdErrorId = useId();
  const cwdHintId = useId();
  const commandFieldId = useId();
  const taskFieldId = useId();
  const workItemFieldId = useId();
  const workItemListboxId = useId();
  const spaceFieldId = useId();
  const bindRoomFieldId = useId();
  const worktreeToggleId = useId();
  const worktreeBaseRefId = useId();
  const worktreeSlugId = useId();

  const [selectedTemplate, setSelectedTemplate] = useState("");
  const [machine, setMachine] = useState(
    defaultMachine === "all" ? "local" : defaultMachine,
  );
  const [name, setName] = useState("");
  const [cwd, setCwd] = useState(defaultCwd);
  const [commandLine, setCommandLine] = useState("");
  const [task, setTask] = useState("");
  const [keep, setKeep] = useState(false);
  const [bindRoom, setBindRoom] = useState(Boolean(defaultRoomId));
  const [workItemId, setWorkItemId] = useState(defaultWorkItemId);
  const [workItemQuery, setWorkItemQuery] = useState(defaultWorkItemId);
  const [workItemDropdownOpen, setWorkItemDropdownOpen] = useState(false);
  const [activeWorkItemIndex, setActiveWorkItemIndex] = useState(-1);
  const [spaceName, setSpaceName] = useState("");
  const [createWorktree, setCreateWorktree] = useState(false);
  const [worktreeBaseRef, setWorktreeBaseRef] = useState("");
  const [worktreeSlug, setWorktreeSlug] = useState("");
  const [advancedOpen, setAdvancedOpen] = useState(!inline && isExpert);
  const [customFolderOpen, setCustomFolderOpen] = useState(false);
  const [pickingFolder, setPickingFolder] = useState(false);

  const prevRoomDefaultsRef = useRef({
    defaultRoomId,
    defaultWorkItemId,
    defaultCwd,
  });
  useEffect(() => {
    const prev = prevRoomDefaultsRef.current;
    if (prev.defaultRoomId === defaultRoomId) return;
    prevRoomDefaultsRef.current = {
      defaultRoomId,
      defaultWorkItemId,
      defaultCwd,
    };
    setBindRoom(Boolean(defaultRoomId));
    setWorkItemId(defaultWorkItemId);
    setWorkItemQuery(defaultWorkItemId);
    setWorkItemDropdownOpen(false);
    setActiveWorkItemIndex(-1);
    if (inline) {
      setCwd(defaultCwd);
    }
  }, [defaultCwd, defaultRoomId, defaultWorkItemId, inline]);

  const isLocalMachine = machine === "local";
  const desktopWorkspace =
    isDesktopLocalComputer && isLocalMachine
      ? getDesktopWorkspaceBridge()
      : undefined;
  const canPickFolder = typeof desktopWorkspace?.pick === "function";

  // Optional read-only list of granted Desktop workspaces to enrich folder chips.
  const desktopWorkspacesQuery = useQuery({
    enabled: typeof desktopWorkspace?.list === "function",
    queryFn: async () => {
      const list = getDesktopWorkspaceBridge()?.list;
      return list ? await list() : [];
    },
    queryKey: ["herdr-core", "desktop-workspace-grants"],
    retry: false,
    staleTime: 60_000,
  });

  const worktreeActive = isExpert && createWorktree && isLocalMachine;
  const windowsPlatform = isWindowsLikePlatform();
  const normalizedCwd = normalizeLaunchCwdInput(cwd);

  const { directorySuggestions, homeKey } = useMemo(() => {
    const folders = new Map<string, string>();
    const add = (candidate?: string | null) => {
      const cleaned = candidate ? normalizeLaunchCwdInput(candidate) : "";
      if (!cleaned) return;
      if (worktreeActive && isUncOrDevicePath(cleaned)) return;
      const key = normalizePathKey(cleaned);
      if (key && !folders.has(key)) folders.set(key, cleaned);
    };
    if (machine === (defaultMachine === "all" ? "local" : defaultMachine))
      add(defaultCwd);
    for (const dir of machineFolders?.get(machine) ??
      (isLocalMachine ? recentCwds : []))
      add(dir);
    if (desktopWorkspace) {
      for (const grant of Array.isArray(desktopWorkspacesQuery.data)
        ? desktopWorkspacesQuery.data
        : []) {
        if (grant && typeof grant === "object") add(grant.path);
      }
    }
    const homeKey = isLocalMachine
      ? normalizePathKey(localHome) || suggestedHomeKey(folders.keys())
      : undefined;
    if (inline || !isExpert) {
      folders.delete("~");
      if (homeKey) folders.delete(homeKey);
    }
    return {
      homeKey,
      directorySuggestions: [...folders.values()].slice(0, 6),
    };
  }, [
    defaultCwd,
    defaultMachine,
    desktopWorkspace,
    desktopWorkspacesQuery.data,
    inline,
    isExpert,
    isLocalMachine,
    localHome,
    machine,
    machineFolders,
    recentCwds,
    worktreeActive,
  ]);

  // Disambiguate colliding leaf folder names in novice chips (e.g. two "app" folders).
  const friendlyChipLabels = useMemo(() => {
    const leafCounts = new Map<string, number>();
    for (const dir of directorySuggestions) {
      const leaf = formatFriendlyFolderLabel(dir).toLowerCase();
      leafCounts.set(leaf, (leafCounts.get(leaf) ?? 0) + 1);
    }
    const labels = new Map<string, string>();
    for (const dir of directorySuggestions) {
      const leaf = formatFriendlyFolderLabel(dir);
      const duplicate = (leafCounts.get(leaf.toLowerCase()) ?? 0) > 1;
      labels.set(dir, duplicate ? formatCompactPathLabel(dir) : leaf);
    }
    return labels;
  }, [directorySuggestions]);

  const safeTemplates = useMemo(
    () =>
      Array.isArray(templates)
        ? templates.filter(
            (tpl): tpl is HerdrCoreTemplate =>
              Boolean(tpl) &&
              typeof tpl === "object" &&
              typeof tpl.name === "string" &&
              tpl.name.length > 0,
          )
        : [],
    [templates],
  );

  const safeMachines = useMemo(
    () =>
      Array.isArray(machines)
        ? machines.filter(
            (entry): entry is HerdrCoreMachine =>
              Boolean(entry) &&
              typeof entry === "object" &&
              typeof entry.name === "string" &&
              entry.name.length > 0,
          )
        : [],
    [machines],
  );

  const fallbackTenantsQuery = useQuery({
    enabled: isExpert && Boolean(teamHubApi) && !explicitTenantId,
    queryFn: () => teamHubData(teamHubApi!.GET("/v0/tenants")),
    queryKey: ["herdr-core", "launch", "tenants-fallback"],
    retry: false,
    staleTime: 60_000,
  });

  const fallbackTenantId = useMemo(() => {
    const items = fallbackTenantsQuery.data?.items;
    if (!Array.isArray(items)) return "";
    const first = items.find(
      (entry) =>
        Boolean(entry) &&
        typeof entry === "object" &&
        typeof entry.id === "string" &&
        entry.id.length > 0,
    );
    return first?.id ?? "";
  }, [fallbackTenantsQuery.data?.items]);

  const resolvedTenantId = explicitTenantId || fallbackTenantId;

  const workItemsQuery = useQuery({
    enabled: isExpert && Boolean(teamHubApi) && resolvedTenantId.length > 0,
    queryFn: () =>
      teamHubData(
        teamHubApi!.GET("/v0/tenants/{tenantId}/work-items", {
          params: {
            path: { tenantId: resolvedTenantId },
            query: { archived: false, limit: 50 },
          },
        }),
      ),
    queryKey: ["herdr-core", "launch", "work-items", resolvedTenantId],
    retry: false,
    staleTime: 30_000,
  });

  const allWorkItems = useMemo(
    () =>
      Array.isArray(workItemsQuery.data?.items)
        ? workItemsQuery.data.items.filter(
            (item): item is TeamHubWorkItemSummary =>
              Boolean(item) &&
              typeof item === "object" &&
              typeof item.id === "string",
          )
        : [],
    [workItemsQuery.data?.items],
  );

  const activeWorkItems = useMemo(() => {
    const openItems = allWorkItems.filter(
      (item) => item.state !== "resolved" || item.id === workItemId,
    );
    return [...openItems].sort(
      (a, b) => workItemStateRank(a.state) - workItemStateRank(b.state),
    );
  }, [allWorkItems, workItemId]);

  const selectedWorkItemRecord = useMemo(
    () => allWorkItems.find((item) => item.id === workItemId) ?? null,
    [allWorkItems, workItemId],
  );

  const filteredWorkItems = useMemo(() => {
    const normalized = workItemQuery.trim().toLowerCase().replace(/^#/u, "");
    if (!normalized) return activeWorkItems.slice(0, 8);
    return activeWorkItems
      .filter(
        (item) =>
          (typeof item.title === "string"
            ? item.title.toLowerCase().includes(normalized)
            : false) ||
          item.id.toLowerCase().includes(normalized) ||
          String(item.number).includes(normalized),
      )
      .slice(0, 8);
  }, [activeWorkItems, workItemQuery]);

  const cwdValidation = validateLaunchCwd(cwd, {
    worktree: worktreeActive,
    required: false,
  });
  const worktreeCwdMissing = cwdValidation === "worktree_missing";
  const worktreeUncBlocked = cwdValidation === "worktree_unc";
  const cwdFormatInvalid =
    cwdValidation === "drive_relative" || cwdValidation === "root_relative";
  const cwdHasBlockingError =
    worktreeCwdMissing || worktreeUncBlocked || cwdFormatInvalid;

  const launchDisabled = pending || pickingFolder || cwdValidation !== null;

  async function handleBrowseFolder() {
    const pick = desktopWorkspace?.pick;
    if (!pick || pickingFolderRef.current || pickingFolder || pending) return;
    pickingFolderRef.current = true;
    setPickingFolder(true);
    try {
      const granted = await pick();
      if (granted?.path) {
        setCwd(granted.path);
      }
    } finally {
      pickingFolderRef.current = false;
      setPickingFolder(false);
    }
  }

  function dispatchLaunch(
    request: HerdrCoreLaunchRequest,
    launchOptions?: { readonly interactive?: boolean },
  ) {
    if (pending || submittingRef.current) return;
    submittingRef.current = true;
    const pendingLaunch = launchOptions
      ? onLaunch(request, launchOptions)
      : onLaunch(request);
    void Promise.resolve(pendingLaunch).finally(() => {
      submittingRef.current = false;
    });
  }

  function buildBaseLabels(): Record<string, string> {
    const labels: Record<string, string> = {};
    if (bindRoom && defaultRoomId) {
      labels["linger.room"] = defaultRoomId;
    }
    if (isExpert) {
      const resolvedWorkItemId = workItemId.trim();
      if (resolvedWorkItemId) {
        labels["linger.work_item"] = resolvedWorkItemId;
      }
      if (spaceName.trim()) {
        labels["herdr.space"] = spaceName.trim();
      }
    }
    return labels;
  }

  function submitLaunch(quick?: "shell" | CodingAssistantPreset) {
    if (launchDisabled || submittingRef.current) return;

    const labels = buildBaseLabels();
    const resolvedWorkItemId = isExpert ? workItemId.trim() : "";

    const request: HerdrCoreLaunchRequest = {
      ...(quick
        ? quick === "shell"
          ? {}
          : {
              line:
                isLocalMachine &&
                quick.id !== "codex" &&
                globalThis.crypto?.randomUUID
                  ? `${quick.commandLine} --session-id ${globalThis.crypto.randomUUID()}`
                  : quick.commandLine,
            }
        : selectedTemplate
          ? {
              template: selectedTemplate,
              ...(task.trim() ? { task: task.trim() } : {}),
            }
          : commandLine.trim()
            ? { line: commandLine.trim() }
            : {}),
      ...(!quick && name.trim() ? { name: name.trim() } : {}),
      ...(normalizedCwd && !worktreeActive ? { cwd: normalizedCwd } : {}),
      // Explicit local Home lets the executing bridge resolve its own account.
      ...(!isLocalMachine || !normalizedCwd ? { on: machine } : {}),
      ...(isExpert && keep ? { keep: true } : {}),
      ...(Object.keys(labels).length > 0 ? { labels } : {}),
      ...(worktreeActive
        ? {
            worktree: {
              repo_path: normalizedCwd,
              ...(worktreeBaseRef.trim()
                ? { base_ref: worktreeBaseRef.trim() }
                : {}),
              ...(worktreeSlug.trim()
                ? { slug: worktreeSlug.trim() }
                : name.trim()
                  ? { slug: name.trim() }
                  : {}),
              ...(resolvedWorkItemId ? { task_id: resolvedWorkItemId } : {}),
            },
          }
        : {}),
    };

    dispatchLaunch(request, quick ? { interactive: true } : undefined);
  }

  useEffect(() => {
    const form = formRef.current;
    if (!form) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        form.requestSubmit();
      }
    };
    form.addEventListener("keydown", onKeyDown);
    return () => form.removeEventListener("keydown", onKeyDown);
  }, []);

  useEffect(() => {
    if (!workItemDropdownOpen) return;
    const handlePointerDown = (event: PointerEvent) => {
      if (
        workItemPickerRef.current &&
        !workItemPickerRef.current.contains(event.target as Node)
      ) {
        setWorkItemDropdownOpen(false);
      }
    };
    document.addEventListener("pointerdown", handlePointerDown);
    return () => document.removeEventListener("pointerdown", handlePointerDown);
  }, [workItemDropdownOpen]);

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    submitLaunch(isExpert ? undefined : "shell");
  }

  function requestClose() {
    if (!pending) onClose();
  }

  function handleCancel() {
    if (workItemDropdownOpen) {
      setWorkItemDropdownOpen(false);
      return;
    }
    requestClose();
  }

  function formatWorkItemState(state: string): string {
    switch (state) {
      case "open":
        return t(m.workItemStateOpen);
      case "in_progress":
        return t(m.workItemStateInProgress);
      case "waiting":
        return t(m.workItemStateWaiting);
      case "resolved":
        return t(m.workItemStateResolved);
      case "closed":
        return t(m.workItemStateClosed);
      default:
        return state;
    }
  }

  function getPresetSubtitle(id: CodingAssistantPreset["id"]): string {
    switch (id) {
      case "claude":
        return t(m.launcherClaudeSubtitle);
      case "codex":
        return t(m.launcherCodexSubtitle);
      case "pi":
        return t(m.launcherPiSubtitle);
    }
  }

  const resolvedFormId = inline ? formId : "herdr-launch-form";
  const cwdKey = normalizePathKey(cwd);
  const homeSelected = !cwdKey || cwdKey === "~" || cwdKey === homeKey;
  const activeFolderLabel = !homeSelected
    ? (friendlyChipLabels.get(normalizedCwd) ??
      formatFriendlyFolderLabel(normalizedCwd))
    : null;

  // Proposal B: Novice-first, zero-jargon Quick Launcher (1-click Open Terminal,
  // Claude Code / Codex / Pi cards, and friendly recent folder chips).
  const quickLauncherSection = (
    <div className="flex flex-col gap-4">
      {/* Primary 1-click Open Terminal bar */}
      <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span
              aria-hidden="true"
              className="grid size-7 shrink-0 place-items-center rounded-lg border border-border bg-muted/60 text-foreground"
            >
              <Icon icon={ComputerTerminal01Icon} size={15} />
            </span>
            <div className="min-w-0">
              <h3 className="truncate text-sm font-semibold text-foreground">
                {t(m.launcherTitle)}
              </h3>
              <p className="truncate text-[11px] text-muted-foreground">
                {activeFolderLabel
                  ? t(m.launcherOpenInFolder, { folder: activeFolderLabel })
                  : t(m.launcherOpenInHome)}
              </p>
            </div>
          </div>
        </div>
        <Button
          className="shrink-0"
          data-testid="launcher-open-terminal"
          disabled={launchDisabled}
          loading={pending}
          onClick={() => submitLaunch("shell")}
          tone="primary"
          type="button"
        >
          <Icon icon={ComputerTerminal01Icon} size={14} />
          <span>{t(m.launcherOpenTerminal)}</span>
        </Button>
      </div>

      {/* Folder chips: Home + recent folders + Choose folder */}
      <div
        className="flex flex-col gap-1.5"
        data-testid="launcher-folder-strip"
      >
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-[11px] font-medium text-muted-foreground">
            {t(m.launcherFolderLabel)}
          </span>
          <button
            aria-pressed={homeSelected}
            className={cn(
              "inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              homeSelected
                ? "border-foreground/50 bg-muted text-foreground"
                : "border-border bg-muted/25 text-muted-foreground hover:bg-muted/70 hover:text-foreground",
            )}
            data-testid="launcher-folder-home"
            onClick={() => setCwd("")}
            type="button"
          >
            <Icon className="shrink-0" icon={Home01Icon} size={11} />
            <span>{t(m.launcherHomeChip)}</span>
          </button>

          {directorySuggestions.map((dir) => {
            const selected = pathsEqual(cwd, dir);
            const chipLabel = friendlyChipLabels.get(dir) ?? dir;
            return (
              <button
                aria-pressed={selected}
                className={cn(
                  "inline-flex max-w-[180px] items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  selected
                    ? "border-foreground/50 bg-muted text-foreground"
                    : "border-border bg-muted/25 text-muted-foreground hover:bg-muted/70 hover:text-foreground",
                )}
                key={dir}
                onClick={() => setCwd(dir)}
                title={dir}
                type="button"
              >
                <Icon className="shrink-0" icon={Folder01Icon} size={11} />
                <span className="truncate">{chipLabel}</span>
              </button>
            );
          })}

          {canPickFolder ? (
            <Button
              className="shrink-0"
              data-testid="launch-browse-folder"
              disabled={pending || pickingFolder}
              onClick={() => void handleBrowseFolder()}
              size="compact"
              tone="ghost"
              type="button"
            >
              <Icon icon={Folder01Icon} size={12} />
              <span>{t(m.launchBrowseFolder)}</span>
            </Button>
          ) : !isExpert ? (
            <button
              aria-expanded={customFolderOpen}
              className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
              data-testid="launcher-custom-folder-toggle"
              onClick={() => setCustomFolderOpen((open) => !open)}
              type="button"
            >
              <span>{t(m.launcherCustomFolderToggle)}</span>
            </button>
          ) : null}
        </div>

        {!isExpert && (customFolderOpen || cwdFormatInvalid) ? (
          <div className="flex flex-col gap-1 pt-0.5">
            <input
              aria-invalid={cwdFormatInvalid || undefined}
              aria-label={t(m.launcherFolderLabel)}
              className={cn(
                "h-8 w-full rounded-lg border bg-card px-2.5 font-mono text-xs text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                cwdFormatInvalid
                  ? "border-[var(--app-status-danger-border)]"
                  : "border-border",
              )}
              data-testid="launcher-custom-folder-input"
              onChange={(event) => {
                const raw = event.target.value;
                const stripped =
                  raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')
                    ? normalizeLaunchCwdInput(raw)
                    : raw;
                setCwd(stripped);
              }}
              placeholder={t(
                windowsPlatform
                  ? m.launcherCustomFolderPlaceholderWindows
                  : m.launcherCustomFolderPlaceholder,
              )}
              type="text"
              value={cwd}
            />
            {cwdFormatInvalid ? (
              <p
                className="text-[11px] text-[var(--app-status-danger-text)]"
                data-testid="launch-cwd-format-error"
                role="alert"
              >
                {t(
                  cwdValidation === "drive_relative"
                    ? m.launchCwdDriveRelativeError
                    : m.launchCwdRootRelativeError,
                )}
              </p>
            ) : null}
          </div>
        ) : null}
      </div>

      {/* Start a coding assistant cards (Claude Code / Codex / Pi) */}
      <div
        className="flex flex-col gap-2 border-t border-border/70 pt-3.5"
        data-testid="launcher-coding-assistants"
      >
        <span className="text-xs font-medium text-muted-foreground">
          {t(m.launcherCodingAssistantsHeading)}
        </span>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
          {CODING_ASSISTANT_PRESETS.map((preset) => (
            <button
              className="group flex flex-col gap-1.5 rounded-xl border border-border bg-app-surface p-3 text-left transition-colors hover:border-foreground/35 hover:bg-muted/45 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 motion-reduce:transition-none"
              data-testid={`launcher-agent-${preset.id}`}
              disabled={launchDisabled}
              key={preset.id}
              onClick={() => submitLaunch(preset)}
              type="button"
            >
              <div className="flex items-center gap-2">
                <span
                  aria-hidden="true"
                  className="grid size-6 shrink-0 place-items-center rounded-md border border-border/80 bg-muted/60 text-foreground transition-colors group-hover:bg-muted"
                >
                  <Icon icon={preset.icon} size={13} />
                </span>
                <span className="truncate text-xs font-semibold text-foreground">
                  {preset.name}
                </span>
              </div>
              <span className="line-clamp-2 text-[11px] leading-snug text-muted-foreground">
                {getPresetSubtitle(preset.id)}
              </span>
            </button>
          ))}
        </div>
      </div>
    </div>
  );

  const cwdSection = (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
        <label htmlFor={cwdFieldId}>{t(m.launchCwdLabel)}</label>
        {worktreeActive ? (
          <span className="text-[11px] font-normal text-[var(--app-status-warning-text)]">
            · {t(m.launchCwdRequiredTag)}
          </span>
        ) : null}
      </div>
      <div className="flex items-center gap-2">
        <input
          aria-describedby={cwdHasBlockingError ? cwdErrorId : cwdHintId}
          aria-invalid={cwdHasBlockingError || undefined}
          className={cn(
            "h-9 min-w-0 flex-1 rounded-lg border bg-card px-2.5 font-mono text-xs text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            cwdHasBlockingError
              ? "border-[var(--app-status-danger-border)]"
              : "border-border",
          )}
          id={cwdFieldId}
          onChange={(event) => {
            const raw = event.target.value;
            // Auto-strip matching outer quotes pasted from Windows Explorer ("C:\...").
            const stripped =
              raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')
                ? normalizeLaunchCwdInput(raw)
                : raw;
            setCwd(stripped);
          }}
          placeholder={
            defaultCwd ||
            t(
              windowsPlatform
                ? m.launcherCustomFolderPlaceholderWindows
                : m.launcherCustomFolderPlaceholder,
            )
          }
          required={worktreeActive}
          type="text"
          value={cwd}
        />
        {canPickFolder && isLocalMachine ? (
          <Button
            className="shrink-0"
            data-testid="launch-browse-folder"
            disabled={pending || pickingFolder}
            onClick={() => void handleBrowseFolder()}
            size="compact"
            tone="secondary"
            type="button"
          >
            <Icon icon={Folder01Icon} size={13} />
            <span>{t(m.launchBrowseFolder)}</span>
          </Button>
        ) : null}
      </div>

      {worktreeCwdMissing ? (
        <p
          className="text-[11px] text-[var(--app-status-danger-text)]"
          data-testid="launch-worktree-cwd-error"
          id={cwdErrorId}
          role="alert"
        >
          {t(m.launchWorktreeCwdRequired)}
        </p>
      ) : worktreeUncBlocked ? (
        <p
          className="text-[11px] text-[var(--app-status-danger-text)]"
          data-testid="launch-worktree-unc-error"
          id={cwdErrorId}
          role="alert"
        >
          {t(m.launchWorktreeUncUnsupported)}
        </p>
      ) : cwdFormatInvalid ? (
        <p
          className="text-[11px] text-[var(--app-status-danger-text)]"
          data-testid="launch-cwd-format-error"
          id={cwdErrorId}
          role="alert"
        >
          {t(
            cwdValidation === "drive_relative"
              ? m.launchCwdDriveRelativeError
              : m.launchCwdRootRelativeError,
          )}
        </p>
      ) : (
        <p className="text-[11px] text-muted-foreground" id={cwdHintId}>
          {t(windowsPlatform ? m.launchCwdHintWindows : m.launchCwdHint)}
        </p>
      )}

      {directorySuggestions.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1">
          <span className="text-[10px] font-medium text-muted-foreground">
            {t(m.launchRecentDirectories)}
          </span>
          {directorySuggestions.map((dir) => (
            <button
              className={cn(
                "inline-flex max-w-full items-center gap-1 rounded-md border px-1.5 py-0.5 font-mono text-[10px] transition-colors",
                pathsEqual(cwd, dir)
                  ? "border-foreground/50 bg-muted text-foreground"
                  : "border-border bg-muted/30 text-muted-foreground hover:bg-muted hover:text-foreground",
              )}
              key={dir}
              onClick={() => setCwd(dir)}
              title={dir}
              type="button"
            >
              <Icon className="shrink-0" icon={Folder01Icon} size={10} />
              <span className="max-w-[200px] truncate">{dir}</span>
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );

  const templatePickerSection = (
    <div className="flex flex-col gap-1.5">
      <span className="text-xs font-medium text-foreground">
        {t(m.launchTemplateLabel)}
      </span>
      <div
        aria-label={t(m.launchTemplateLabel)}
        className="grid grid-cols-1 gap-1.5 sm:grid-cols-2"
        role="radiogroup"
      >
        <TemplateCard
          command={null}
          description={t(m.launchCustomDescription)}
          name={t(m.launchTemplateCustom)}
          onSelect={() => setSelectedTemplate("")}
          selected={selectedTemplate === ""}
        />
        {safeTemplates.map((tpl) => (
          <TemplateCard
            command={formatTemplateCommand(tpl.command)}
            description={tpl.description ?? null}
            key={tpl.name}
            name={tpl.name}
            onSelect={() => setSelectedTemplate(tpl.name)}
            selected={selectedTemplate === tpl.name}
          />
        ))}
      </div>
    </div>
  );

  const expertSections = (
    <>
      {templatePickerSection}

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="flex flex-col gap-1 text-xs font-medium text-foreground">
          <label htmlFor={machineFieldId}>{t(m.launchMachineLabel)}</label>
          <Select
            aria-label={t(m.launchMachineLabel)}
            className="h-9 w-full rounded-lg border border-input px-2.5 text-sm font-normal hover:border-border-hover focus-visible:border-foreground/70 aria-expanded:border-foreground/70"
            disabled={pending || pickingFolder}
            id={machineFieldId}
            onValueChange={(nextMachine) => {
              if (machine !== nextMachine) setCwd("");
              setMachine(nextMachine);
              if (nextMachine !== "local") {
                setCreateWorktree(false);
              }
            }}
            value={machine}
            variant="field"
          >
            <SelectItem value="local">{t(m.localMachine)}</SelectItem>
            {safeMachines.map((entry) => {
              const suffix = isMachineNeedsLogin(entry)
                ? ` (${t(m.machineNeedsLogin)})`
                : !isMachineConnected(entry)
                  ? ` (${t(m.machineOffline)})`
                  : "";
              return (
                <SelectItem key={entry.name} value={entry.name}>
                  {`${entry.name}${suffix}`}
                </SelectItem>
              );
            })}
          </Select>
        </div>

        <label className="flex flex-col gap-1 text-xs font-medium text-foreground">
          <span>{t(m.launchNameLabel)}</span>
          <input
            className="h-9 rounded-lg border border-border bg-card px-2.5 text-sm text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            id={nameFieldId}
            onChange={(event) => setName(event.target.value)}
            placeholder={t(m.launchNamePlaceholder)}
            type="text"
            value={name}
          />
        </label>
      </div>

      {cwdSection}

      {selectedTemplate ? (
        <label className="flex flex-col gap-1 text-xs font-medium text-foreground">
          <span>{t(m.launchTaskLabel)}</span>
          <textarea
            className="min-h-20 rounded-lg border border-border bg-card px-2.5 py-2 text-sm text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            id={taskFieldId}
            onChange={(event) => setTask(event.target.value)}
            placeholder={t(m.launchTaskPlaceholder)}
            rows={3}
            value={task}
          />
        </label>
      ) : (
        <label className="flex flex-col gap-1 text-xs font-medium text-foreground">
          <span>{t(m.launchCommandLabel)}</span>
          <input
            className="h-9 rounded-lg border border-border bg-card px-2.5 font-mono text-xs text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            id={commandFieldId}
            onChange={(event) => setCommandLine(event.target.value)}
            placeholder={t(m.launchCommandPlaceholder)}
            type="text"
            value={commandLine}
          />
        </label>
      )}

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="relative flex flex-col gap-1" ref={workItemPickerRef}>
          <label
            className="text-xs font-medium text-foreground"
            htmlFor={workItemFieldId}
          >
            {t(m.launchWorkItemLabel)}
          </label>
          <div className="relative flex items-center">
            <input
              aria-activedescendant={
                workItemDropdownOpen &&
                activeWorkItemIndex >= 0 &&
                filteredWorkItems[activeWorkItemIndex]
                  ? `${workItemListboxId}-opt-${filteredWorkItems[activeWorkItemIndex].id}`
                  : undefined
              }
              aria-autocomplete={allWorkItems.length > 0 ? "list" : "none"}
              aria-controls={
                workItemDropdownOpen && allWorkItems.length > 0
                  ? workItemListboxId
                  : undefined
              }
              aria-expanded={
                allWorkItems.length > 0 ? workItemDropdownOpen : undefined
              }
              className="h-9 w-full rounded-lg border border-border bg-card pr-7 pl-2.5 text-sm text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              data-testid="launch-work-item-input"
              id={workItemFieldId}
              onChange={(event) => {
                const nextVal = event.target.value;
                setWorkItemQuery(nextVal);
                setWorkItemId(nextVal);
                setActiveWorkItemIndex(-1);
                if (allWorkItems.length > 0) {
                  setWorkItemDropdownOpen(true);
                }
              }}
              onFocus={() => {
                if (allWorkItems.length > 0) {
                  setWorkItemDropdownOpen(true);
                }
              }}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || event.keyCode === 229) {
                  return;
                }
                if (event.key === "ArrowDown" && allWorkItems.length > 0) {
                  event.preventDefault();
                  event.stopPropagation();
                  if (!workItemDropdownOpen) {
                    setWorkItemDropdownOpen(true);
                    setActiveWorkItemIndex(
                      filteredWorkItems.length > 0 ? 0 : -1,
                    );
                  } else if (filteredWorkItems.length > 0) {
                    setActiveWorkItemIndex((prev) =>
                      prev < 0 ? 0 : (prev + 1) % filteredWorkItems.length,
                    );
                  }
                  return;
                }
                if (event.key === "ArrowUp" && allWorkItems.length > 0) {
                  event.preventDefault();
                  event.stopPropagation();
                  if (!workItemDropdownOpen) {
                    setWorkItemDropdownOpen(true);
                    setActiveWorkItemIndex(
                      filteredWorkItems.length > 0
                        ? filteredWorkItems.length - 1
                        : -1,
                    );
                  } else if (filteredWorkItems.length > 0) {
                    setActiveWorkItemIndex((prev) =>
                      prev <= 0 ? filteredWorkItems.length - 1 : prev - 1,
                    );
                  }
                  return;
                }
                if (
                  event.key === "Enter" &&
                  workItemDropdownOpen &&
                  activeWorkItemIndex >= 0 &&
                  filteredWorkItems[activeWorkItemIndex]
                ) {
                  event.preventDefault();
                  event.stopPropagation();
                  const chosen = filteredWorkItems[activeWorkItemIndex];
                  setWorkItemId(chosen.id);
                  setWorkItemQuery(`#${chosen.number} ${chosen.title}`);
                  setWorkItemDropdownOpen(false);
                  setActiveWorkItemIndex(-1);
                  return;
                }
                if (event.key === "Escape" && workItemDropdownOpen) {
                  event.preventDefault();
                  event.stopPropagation();
                  setWorkItemDropdownOpen(false);
                  setActiveWorkItemIndex(-1);
                }
              }}
              placeholder={t(m.launchWorkItemPlaceholder)}
              role={allWorkItems.length > 0 ? "combobox" : undefined}
              type="text"
              value={workItemQuery}
            />
            {workItemId || workItemQuery ? (
              <button
                aria-label={t(m.launchWorkItemClear)}
                className="absolute right-1.5 rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
                onClick={() => {
                  setWorkItemId("");
                  setWorkItemQuery("");
                  setWorkItemDropdownOpen(false);
                  setActiveWorkItemIndex(-1);
                }}
                type="button"
              >
                <Icon icon={Cancel01Icon} size={12} />
              </button>
            ) : null}
          </div>

          {selectedWorkItemRecord ? (
            <span
              className="truncate text-[11px] text-muted-foreground"
              data-testid="launch-work-item-selected"
            >
              {t(m.launchWorkItemSelected, {
                number: selectedWorkItemRecord.number,
                title: selectedWorkItemRecord.title,
              })}
            </span>
          ) : null}

          {workItemDropdownOpen && allWorkItems.length > 0 ? (
            <div
              className="workspace-scrollbar absolute top-full right-0 left-0 z-30 mt-1 max-h-48 overflow-auto rounded-lg border border-border bg-card p-1 shadow-lg"
              id={workItemListboxId}
              role="listbox"
            >
              {filteredWorkItems.length === 0 ? (
                <p className="px-2 py-2 text-[11px] text-muted-foreground">
                  {t(m.launchWorkItemEmpty)}
                </p>
              ) : (
                filteredWorkItems.map((item, idx) => {
                  const isSelected = workItemId === item.id;
                  const isHighlighted = activeWorkItemIndex === idx;
                  return (
                    <button
                      aria-selected={isSelected || isHighlighted}
                      className={cn(
                        "flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors",
                        isHighlighted
                          ? "bg-accent font-medium text-foreground ring-1 ring-ring"
                          : isSelected
                            ? "bg-muted font-medium text-foreground"
                            : "text-foreground hover:bg-muted/60",
                      )}
                      data-active-option={isHighlighted ? "true" : undefined}
                      data-testid={`launch-work-item-option-${item.id}`}
                      id={`${workItemListboxId}-opt-${item.id}`}
                      key={item.id}
                      onClick={() => {
                        setWorkItemId(item.id);
                        setWorkItemQuery(`#${item.number} ${item.title}`);
                        setWorkItemDropdownOpen(false);
                        setActiveWorkItemIndex(-1);
                      }}
                      onMouseEnter={() => setActiveWorkItemIndex(idx)}
                      role="option"
                      type="button"
                    >
                      <span className="min-w-0 flex-1 truncate">
                        <span className="mr-1 font-mono text-[11px] text-muted-foreground">
                          #{item.number}
                        </span>
                        <span>{item.title}</span>
                      </span>
                      <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                        {formatWorkItemState(item.state)}
                      </span>
                    </button>
                  );
                })
              )}
            </div>
          ) : null}
        </div>

        <label className="flex flex-col gap-1 text-xs font-medium text-foreground">
          <span>{t(m.launchSpaceLabel)}</span>
          <input
            className="h-9 rounded-lg border border-border bg-card px-2.5 text-sm text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            id={spaceFieldId}
            onChange={(event) => setSpaceName(event.target.value)}
            placeholder={t(m.syncSpacePlaceholder)}
            type="text"
            value={spaceName}
          />
        </label>
      </div>

      <div className="flex flex-col gap-2 pt-0.5">
        {defaultRoomId ? (
          <div className="flex items-center gap-2 text-xs text-foreground">
            <input
              checked={bindRoom}
              className="size-3.5 shrink-0 rounded border-border"
              id={bindRoomFieldId}
              onChange={(event) => setBindRoom(event.target.checked)}
              type="checkbox"
            />
            <label
              className="flex min-w-0 cursor-pointer items-center gap-1.5"
              htmlFor={bindRoomFieldId}
            >
              <span>{t(m.launchBindRoomLabel)}</span>
              <span className="max-w-[180px] truncate rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">
                {defaultRoomName || defaultRoomId}
              </span>
            </label>
          </div>
        ) : null}

        <label className="flex items-center gap-2 text-xs text-foreground">
          <input
            checked={keep}
            className="size-3.5 shrink-0 rounded border-border"
            onChange={(event) => setKeep(event.target.checked)}
            type="checkbox"
          />
          <span>{t(m.launchKeepLabel)}</span>
        </label>

        <div
          className={cn(
            "flex flex-col gap-2 rounded-lg border border-border bg-muted/25 p-2.5",
            !isLocalMachine && "opacity-75",
          )}
        >
          <div className="flex items-start gap-2 text-xs text-foreground">
            <input
              checked={worktreeActive}
              className="mt-0.5 size-3.5 shrink-0 rounded border-border"
              data-testid="launch-create-worktree-toggle"
              disabled={!isLocalMachine}
              id={worktreeToggleId}
              onChange={(event) => setCreateWorktree(event.target.checked)}
              type="checkbox"
            />
            <label
              className={cn(
                "flex flex-col gap-0.5",
                isLocalMachine ? "cursor-pointer" : "cursor-not-allowed",
              )}
              htmlFor={worktreeToggleId}
            >
              <span className="font-medium">
                {t(m.launchCreateWorktreeLabel)}
              </span>
              <span className="text-[11px] text-muted-foreground">
                {isLocalMachine
                  ? t(m.launchCreateWorktreeHint)
                  : t(m.launchWorktreeLocalOnlyHint)}
              </span>
            </label>
          </div>
          {worktreeActive ? (
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <label className="flex flex-col gap-1 text-[11px] font-medium text-foreground">
                <span>{t(m.launchWorktreeBaseRefLabel)}</span>
                <input
                  className="h-8 rounded-md border border-border bg-card px-2 font-mono text-xs text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  id={worktreeBaseRefId}
                  onChange={(event) => setWorktreeBaseRef(event.target.value)}
                  placeholder={t(m.launchWorktreeBaseRefPlaceholder)}
                  type="text"
                  value={worktreeBaseRef}
                />
              </label>
              <label className="flex flex-col gap-1 text-[11px] font-medium text-foreground">
                <span>{t(m.launchWorktreeSlugLabel)}</span>
                <input
                  className="h-8 rounded-md border border-border bg-card px-2 font-mono text-xs text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  id={worktreeSlugId}
                  onChange={(event) => setWorktreeSlug(event.target.value)}
                  placeholder={t(m.launchWorktreeSlugPlaceholder)}
                  type="text"
                  value={worktreeSlug}
                />
              </label>
            </div>
          ) : null}
        </div>
      </div>
    </>
  );

  const showInlineDisclosure = inline && isExpert;

  const formContent = (
    <form
      className={cn("flex flex-col gap-3.5", inline ? "p-5" : "px-5 py-4")}
      data-herdr-owned-portal={!inline && ownerId ? ownerId : undefined}
      id={resolvedFormId}
      onSubmit={handleSubmit}
      ref={formRef}
    >
      <fieldset className="flex flex-col gap-3.5" disabled={pending}>
        {inline ? (
          <>
            {quickLauncherSection}
            {showInlineDisclosure ? (
              <div className="border-t border-border/70 pt-3">
                <button
                  aria-expanded={advancedOpen}
                  className="inline-flex items-center gap-1 rounded-md px-1 py-0.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  data-testid="launch-advanced-toggle"
                  onClick={() => setAdvancedOpen((open) => !open)}
                  type="button"
                >
                  <Icon
                    className={cn(
                      "transition-transform",
                      !advancedOpen && "-rotate-90",
                    )}
                    icon={ArrowDown01Icon}
                    size={13}
                  />
                  <span>
                    {t(
                      isExpert
                        ? m.launcherExpertOptions
                        : m.launchAdvancedOptions,
                    )}
                  </span>
                </button>
              </div>
            ) : null}
            {advancedOpen && isExpert ? expertSections : null}
          </>
        ) : isExpert ? (
          expertSections
        ) : (
          quickLauncherSection
        )}

        {error ? (
          <div
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)] px-3 py-2 text-xs text-[var(--app-status-danger-text)]"
            data-testid="launch-terminal-error"
            role="alert"
          >
            <p className="m-0 min-w-0 flex-1 break-words">{error}</p>
            {errorAction ? (
              <Button
                className="shrink-0"
                data-testid="launch-terminal-error-action"
                onClick={errorAction.onClick}
                size="compact"
                tone="secondary"
                type="button"
              >
                {errorAction.label}
              </Button>
            ) : null}
          </div>
        ) : null}

        {inline && isExpert && advancedOpen ? (
          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <span className="hidden text-[11px] text-muted-foreground sm:inline">
              {t(m.launchShortcutHint)}
            </span>
            <Button
              className="ml-auto"
              disabled={launchDisabled}
              loading={pending}
              tone="primary"
              type="submit"
            >
              {t(m.launchSubmit)}
            </Button>
          </div>
        ) : null}
      </fieldset>
    </form>
  );

  if (inline) {
    return (
      <section
        aria-label={t(m.launcherTitle)}
        className="w-full max-w-xl rounded-xl border border-border bg-card shadow-xs"
        data-testid="project-terminal-onboarding"
      >
        {formContent}
      </section>
    );
  }

  return (
    <ModalDialog
      closeOnBackdrop={!pending}
      description={t(isExpert ? m.launchDialogDescription : m.launcherSubtitle)}
      footer={
        <div className="flex w-full flex-wrap items-center justify-between gap-2">
          <span className="hidden text-[11px] text-muted-foreground sm:inline">
            {t(m.launchShortcutHint)}
          </span>
          <div className="ml-auto flex items-center gap-2">
            <Button
              data-voice-close
              disabled={pending}
              onClick={requestClose}
              tone="secondary"
            >
              {t(m.launchCancel)}
            </Button>
            {isExpert ? (
              <Button
                disabled={launchDisabled}
                form={resolvedFormId}
                loading={pending}
                tone="primary"
                type="submit"
              >
                {t(m.launchSubmit)}
              </Button>
            ) : null}
          </div>
        </div>
      }
      onCancel={handleCancel}
      onClose={requestClose}
      size="md"
      title={t(m.launchDialogTitle)}
    >
      {formContent}
    </ModalDialog>
  );
}

function TemplateCard({
  name,
  description,
  command,
  selected,
  onSelect,
}: {
  readonly name: string;
  readonly description: string | null;
  readonly command: string | null;
  readonly selected: boolean;
  readonly onSelect: () => void;
}) {
  return (
    <button
      aria-checked={selected}
      className={cn(
        "flex flex-col gap-1 rounded-xl border p-2.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
        selected
          ? "border-foreground bg-muted/60 shadow-outline"
          : "border-border bg-card hover:bg-muted/35",
      )}
      onClick={onSelect}
      role="radio"
      type="button"
    >
      <div className="flex items-center justify-between gap-1.5">
        <span className="flex min-w-0 items-center gap-1.5 text-xs font-semibold text-foreground">
          <Icon
            className="shrink-0 text-muted-foreground"
            icon={ComputerTerminal01Icon}
            size={13}
          />
          <span className="truncate">{name}</span>
        </span>
        {selected ? (
          <span
            aria-hidden="true"
            className="grid size-4 shrink-0 place-items-center rounded-full bg-foreground text-background"
          >
            <Icon icon={Tick02Icon} size={10} />
          </span>
        ) : null}
      </div>
      {description ? (
        <span className="line-clamp-2 text-[11px] leading-snug text-muted-foreground">
          {description}
        </span>
      ) : null}
      {command ? (
        <code className="max-w-full truncate rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
          {command}
        </code>
      ) : null}
    </button>
  );
}
