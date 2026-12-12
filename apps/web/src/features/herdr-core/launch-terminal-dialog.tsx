import type { components } from "@linger/wire-contracts/teamhub-public/types";
import {
  Cancel01Icon,
  ComputerTerminal01Icon,
  Folder01Icon,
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
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Select, SelectItem } from "@/components/ui/select";
import { teamHubData, type TeamHubApi } from "@/features/teamhub/teamhub-api";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { herdrCoreMessages as m } from "./herdr-core.messages";
import { isMachineConnected, isMachineNeedsLogin } from "./tree";
import type {
  HerdrCoreLaunchRequest,
  HerdrCoreMachine,
  HerdrCoreTemplate,
} from "./types";

type TeamHubWorkItemSummary = components["schemas"]["WorkItem"];

const EMPTY_RECENT_CWDS: readonly string[] = [];

interface LaunchTerminalDialogProps {
  readonly templates: readonly HerdrCoreTemplate[];
  readonly machines: readonly HerdrCoreMachine[];
  readonly defaultRoomId?: string;
  readonly defaultWorkItemId?: string;
  readonly defaultMachine?: string;
  readonly defaultCwd?: string;
  readonly projectLaunch?: boolean;
  readonly recentCwds?: readonly string[];
  readonly teamHubApi?: TeamHubApi;
  readonly tenantId?: string;
  readonly pending?: boolean;
  readonly error?: string | null;
  readonly onClose: () => void;
  readonly onLaunch: (request: HerdrCoreLaunchRequest) => Promise<void> | void;
}

function formatTemplateCommand(
  command: string | readonly string[] | null | undefined,
): string | null {
  if (!command) return null;
  if (typeof command === "string") return command.trim() || null;
  const joined = command.join(" ").trim();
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
  defaultWorkItemId = "",
  defaultMachine = "local",
  defaultCwd = "",
  projectLaunch = false,
  recentCwds = EMPTY_RECENT_CWDS,
  teamHubApi,
  tenantId: explicitTenantId,
  pending = false,
  error = null,
  onClose,
  onLaunch,
}: LaunchTerminalDialogProps) {
  const t = useT();
  const formRef = useRef<HTMLFormElement>(null);
  const workItemPickerRef = useRef<HTMLDivElement>(null);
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
  const [spaceName, setSpaceName] = useState("");
  const [createWorktree, setCreateWorktree] = useState(false);
  const [worktreeBaseRef, setWorktreeBaseRef] = useState("");
  const [worktreeSlug, setWorktreeSlug] = useState("");

  // Optional read-only list of granted Desktop workspaces to enrich directory suggestions.
  const desktopWorkspacesQuery = useQuery({
    enabled:
      typeof window !== "undefined" &&
      typeof (
        window as {
          lingerDesktop?: {
            workspace?: { list?: () => Promise<readonly { path: string }[]> };
          };
        }
      ).lingerDesktop?.workspace?.list === "function",
    queryFn: async () => {
      const list = (
        window as {
          lingerDesktop?: {
            workspace?: { list?: () => Promise<readonly { path: string }[]> };
          };
        }
      ).lingerDesktop?.workspace?.list;
      return list ? await list() : [];
    },
    queryKey: ["herdr-core", "desktop-workspace-grants"],
    retry: false,
    staleTime: 60_000,
  });

  const directorySuggestions = useMemo(() => {
    const seen = new Set<string>();
    const out: string[] = [];
    const add = (candidate?: string | null) => {
      const trimmed = candidate?.trim();
      if (!trimmed || seen.has(trimmed)) return;
      seen.add(trimmed);
      out.push(trimmed);
    };
    add(defaultCwd);
    for (const dir of recentCwds) add(dir);
    for (const grant of desktopWorkspacesQuery.data ?? []) add(grant.path);
    return out.slice(0, 6);
  }, [defaultCwd, desktopWorkspacesQuery.data, recentCwds]);

  const fallbackTenantsQuery = useQuery({
    enabled: Boolean(teamHubApi) && !explicitTenantId,
    queryFn: () => teamHubData(teamHubApi!.GET("/v0/tenants")),
    queryKey: ["herdr-core", "launch", "tenants-fallback"],
    retry: false,
    staleTime: 60_000,
  });

  const resolvedTenantId =
    explicitTenantId || fallbackTenantsQuery.data?.items[0]?.id || "";

  const workItemsQuery = useQuery({
    enabled: Boolean(teamHubApi) && resolvedTenantId.length > 0,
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
    () => workItemsQuery.data?.items ?? [],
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
          item.title.toLowerCase().includes(normalized) ||
          item.id.toLowerCase().includes(normalized) ||
          String(item.number).includes(normalized),
      )
      .slice(0, 8);
  }, [activeWorkItems, workItemQuery]);

  const isLocalMachine = machine === "local";
  const worktreeActive = createWorktree && isLocalMachine;
  const projectDirectoryRequired = projectLaunch && isLocalMachine;
  const worktreeCwdMissing = worktreeActive && cwd.trim().length === 0;

  const launchDisabled =
    pending || worktreeCwdMissing || (projectDirectoryRequired && !cwd.trim());

  function submitLaunch() {
    if (launchDisabled) return;

    const labels: Record<string, string> = {};
    if (bindRoom && defaultRoomId) {
      labels["linger.room"] = defaultRoomId;
    }
    const resolvedWorkItemId = workItemId.trim();
    if (resolvedWorkItemId) {
      labels["linger.work_item"] = resolvedWorkItemId;
    }
    if (spaceName.trim()) {
      labels["herdr.space"] = spaceName.trim();
    }

    const request: HerdrCoreLaunchRequest = {
      ...(selectedTemplate
        ? {
            template: selectedTemplate,
            ...(task.trim() ? { task: task.trim() } : {}),
          }
        : commandLine.trim()
          ? { line: commandLine.trim() }
          : {}),
      ...(name.trim() ? { name: name.trim() } : {}),
      ...(cwd.trim() && !worktreeActive ? { cwd: cwd.trim() } : {}),
      ...(machine && machine !== "local" ? { on: machine } : {}),
      ...(keep ? { keep: true } : {}),
      ...(Object.keys(labels).length > 0 ? { labels } : {}),
      ...(worktreeActive
        ? {
            worktree: {
              repo_path: cwd.trim(),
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

    void onLaunch(request);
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
    submitLaunch();
  }

  function requestClose() {
    if (!pending) onClose();
  }

  return (
    <ModalDialog
      closeOnBackdrop={!pending}
      description={t(m.launchDialogDescription)}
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
            <Button
              disabled={launchDisabled}
              form="herdr-launch-form"
              loading={pending}
              tone="primary"
              type="submit"
            >
              {t(m.launchSubmit)}
            </Button>
          </div>
        </div>
      }
      onClose={requestClose}
      size="md"
      title={t(m.launchDialogTitle)}
    >
      <form
        className="flex flex-col gap-3.5 px-5 py-4"
        id="herdr-launch-form"
        onSubmit={handleSubmit}
        ref={formRef}
      >
        <fieldset className="flex flex-col gap-3.5" disabled={pending}>
          {/* Template picker cards */}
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
              {templates.map((tpl) => (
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

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="flex flex-col gap-1 text-xs font-medium text-foreground">
              <label htmlFor={machineFieldId}>{t(m.launchMachineLabel)}</label>
              <Select
                aria-label={t(m.launchMachineLabel)}
                className="h-9 w-full rounded-lg border border-input px-2.5 text-sm font-normal hover:border-border-hover focus-visible:border-foreground/70 aria-expanded:border-foreground/70"
                disabled={pending}
                id={machineFieldId}
                onValueChange={(nextMachine) => {
                  setMachine(nextMachine);
                  if (nextMachine !== "local") {
                    setCreateWorktree(false);
                  }
                }}
                value={machine}
                variant="field"
              >
                <SelectItem value="local">{t(m.localMachine)}</SelectItem>
                {machines.map((entry) => {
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

          <div className="flex flex-col gap-1.5">
            <label
              className="flex flex-col gap-1 text-xs font-medium text-foreground"
              htmlFor={cwdFieldId}
            >
              <span className="flex items-center gap-1.5">
                <span>{t(m.launchCwdLabel)}</span>
                {worktreeActive ? (
                  <span className="text-[11px] font-normal text-[var(--app-status-warning-text)]">
                    · {t(m.launchCwdRequiredTag)}
                  </span>
                ) : null}
              </span>
              <input
                aria-describedby={worktreeCwdMissing ? cwdErrorId : cwdHintId}
                aria-invalid={worktreeCwdMissing || undefined}
                className={cn(
                  "h-9 rounded-lg border bg-card px-2.5 font-mono text-xs text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  worktreeCwdMissing
                    ? "border-[var(--app-status-danger-border)]"
                    : "border-border",
                )}
                required={projectDirectoryRequired || worktreeActive}
                id={cwdFieldId}
                onChange={(event) => setCwd(event.target.value)}
                placeholder={defaultCwd || t(m.launchCwdPlaceholder)}
                type="text"
                value={cwd}
              />
            </label>

            {worktreeCwdMissing ? (
              <p
                className="text-[11px] text-[var(--app-status-danger-text)]"
                data-testid="launch-worktree-cwd-error"
                id={cwdErrorId}
                role="alert"
              >
                {t(m.launchWorktreeCwdRequired)}
              </p>
            ) : (
              <p className="text-[11px] text-muted-foreground" id={cwdHintId}>
                {t(
                  projectDirectoryRequired
                    ? m.bindProjectHint
                    : m.launchCwdHint,
                )}
              </p>
            )}

            {directorySuggestions.length > 0 ? (
              <div className="flex flex-wrap items-center gap-1">
                <span className="text-[10px] font-medium text-muted-foreground">
                  {t(m.launchRecentDirectories)}:
                </span>
                {directorySuggestions.map((dir) => (
                  <button
                    className={cn(
                      "inline-flex max-w-full items-center gap-1 rounded-md border px-1.5 py-0.5 font-mono text-[10px] transition-colors",
                      cwd.trim() === dir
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
            <div
              className="relative flex flex-col gap-1"
              ref={workItemPickerRef}
            >
              <label
                className="text-xs font-medium text-foreground"
                htmlFor={workItemFieldId}
              >
                {t(m.launchWorkItemLabel)}
              </label>
              <div className="relative flex items-center">
                <input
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
                    if (allWorkItems.length > 0) {
                      setWorkItemDropdownOpen(true);
                    }
                  }}
                  onFocus={() => {
                    if (allWorkItems.length > 0) {
                      setWorkItemDropdownOpen(true);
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
                    filteredWorkItems.map((item) => {
                      const isSelected = workItemId === item.id;
                      return (
                        <button
                          aria-selected={isSelected}
                          className={cn(
                            "flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors",
                            isSelected
                              ? "bg-muted font-medium text-foreground"
                              : "text-foreground hover:bg-muted/60",
                          )}
                          data-testid={`launch-work-item-option-${item.id}`}
                          key={item.id}
                          onClick={() => {
                            setWorkItemId(item.id);
                            setWorkItemQuery(`#${item.number} ${item.title}`);
                            setWorkItemDropdownOpen(false);
                          }}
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
                            {item.state}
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
                  <code className="max-w-[160px] truncate rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                    {defaultRoomId}
                  </code>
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
                      onChange={(event) =>
                        setWorktreeBaseRef(event.target.value)
                      }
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

          {error ? (
            <p
              className="rounded-lg border border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)] px-3 py-2 text-xs text-[var(--app-status-danger-text)]"
              role="alert"
            >
              {error}
            </p>
          ) : null}
        </fieldset>
      </form>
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
