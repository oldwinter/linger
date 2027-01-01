import {
  AlertCircleIcon,
  ArrowDown01Icon,
  ArrowRight01Icon,
  CheckmarkCircle02Icon,
  Download01Icon,
  LaptopIcon,
  RefreshIcon,
  Search01Icon,
} from "@hugeicons/core-free-icons";
import {
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { Fragment, type KeyboardEvent, useMemo, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { canHandleRovingKey } from "@/lib/roving-key";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Icon } from "@/components/ui/icon";
import { Select, SelectItem } from "@/components/ui/select";
import { localComputersQueryOptions } from "@/features/local-computer/local-computer-queries";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubLocalRuntimeType,
  TeamHubLocalSkillCandidate,
  TeamHubSkillManifest,
} from "@/features/teamhub/teamhub-types";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { uxA11yW2Messages as uxa } from "@/i18n/ux-a11y-w2.messages";
import { compactAriaTarget } from "@/lib/aria-target";
import { formatSafeUiError } from "@/lib/safe-error-detail";

import {
  isSkillFilterActive,
  matchesSkillFilter,
  parseSkillFilterQuery,
} from "./skill-filter";
import {
  formatLocalSkillRuntimeLabel,
  formatSkillBytes,
  isLocalSkillRuntime,
  LOCAL_SKILL_RUNTIMES,
  type LocalSkillRuntimeType,
} from "./skill-frontmatter";
import {
  agentSkillBindingsQueryOptions,
  importLocalSkill,
  invalidateSkillQueries,
  localSkillsScanQueryOptions,
  putAgentSkillBinding,
  skillManifestsQueryOptions,
} from "./skills-queries";
import {
  isPlainObject,
  localizedLocalSkillImportError as localizedImportError,
  localizedUnsupportedLocalSkillReason as localizedUnsupportedReason,
  nonEmptyString,
  normalizeLocalSkillCandidates,
  parseAgentBindingsSnapshot,
  parseLocalSkillImportResult,
} from "./skills-settings-resilience";
import { localSkillsA11yMessages as lx } from "./local-skills-a11y.messages";
import { skillsMessages as m } from "./skills.messages";

interface ScannedLocalSkillEntry {
  readonly candidate: TeamHubLocalSkillCandidate;
  readonly runtimeType: LocalSkillRuntimeType;
}

interface PendingLocalImportConfirm {
  readonly candidate: TeamHubLocalSkillCandidate;
  readonly hasScripts: boolean;
  readonly isUpdate: boolean;
  readonly rowKey: string;
  readonly runtimeType: LocalSkillRuntimeType;
}

interface ImportedSkillBanner {
  readonly boundToAgent: boolean;
  readonly manifestVersion: string;
  readonly name: string;
  readonly skillId: string;
  readonly updatedExisting: boolean;
}

export interface LocalInheritedSkillPlacement {
  readonly computerId: string;
  readonly runtimeType: TeamHubLocalRuntimeType;
}

/** Localizes known local Skill source identifiers (user/repo/projected/runtime) while preserving unknown values. */
export function formatLocalSkillSourceLabel(
  rawSource: string | null | undefined,
  t: Translate,
): string {
  const trimmed = rawSource?.trim() ?? "";
  if (!trimmed) return "";
  const normalized = trimmed.toLocaleLowerCase();
  switch (normalized) {
    case "user":
      return t(lx.sourceUser);
    case "repo":
    case "repository":
      return t(lx.sourceRepository);
    case "projected":
      return t(lx.sourceProjected);
    default:
      if (isLocalSkillRuntime(normalized)) {
        return formatLocalSkillRuntimeLabel(normalized);
      }
      return trimmed;
  }
}

/**
 * Gently reads local computer online state and the 5-minute cached scan for one
 * local Agent placement so collapsed headers can show live counts without blocking.
 */
export function useLocalInheritedSkillsSummary(
  tenantId: string,
  placement: LocalInheritedSkillPlacement | null,
) {
  const { client } = useTeamHubRuntime();
  const computersQuery = useQuery({
    ...localComputersQueryOptions(client, tenantId),
    enabled: Boolean(placement),
  });
  const computer = useMemo(
    () =>
      placement
        ? (computersQuery.data?.items ?? []).find(
            (item) => item?.computer_id === placement.computerId,
          )
        : undefined,
    [computersQuery.data?.items, placement],
  );
  const isOnline = computer?.status === "online";
  const scannableRuntime =
    placement && isLocalSkillRuntime(placement.runtimeType)
      ? placement.runtimeType
      : undefined;
  const scanQuery = useQuery({
    ...localSkillsScanQueryOptions(
      client,
      tenantId,
      placement?.computerId ?? "",
      scannableRuntime ?? "codex",
    ),
    enabled: Boolean(placement && isOnline && scannableRuntime),
  });
  const items = useMemo(
    () => normalizeLocalSkillCandidates(scanQuery.data?.items),
    [scanQuery.data?.items],
  );
  return {
    computer,
    computersPending: computersQuery.isPending,
    isOnline,
    items,
    scanError: scanQuery.isError,
    scanPending: scanQuery.isPending,
    scanSuccess: scanQuery.isSuccess,
  };
}

/**
 * Scans and displays inherited local Skills on a connected Local Computer across
 * Codex, Claude Code, Pi, Antigravity, Gemini CLI, Cursor, OpenCode, and Hermes,
 * and allows importing validated ready Skills directly into the caller's TeamHub
 * Skill Library (with script risk confirmation and optional 1-click Agent binding).
 */
export function LocalSkillsPanel({
  boundSkillIds,
  compact = false,
  embedded = false,
  externalSearchQuery,
  fixedComputerId,
  fixedRuntimeType,
  targetAgentId,
  targetAgentName,
  tenantId,
}: {
  readonly boundSkillIds?: ReadonlySet<string>;
  readonly compact?: boolean;
  /** When true, renders hairline-divided rows directly inside a parent SettingsGroup card. */
  readonly embedded?: boolean;
  /** Optional parent-controlled search query (e.g. Agent drawer toolbar filter). */
  readonly externalSearchQuery?: string;
  readonly fixedComputerId?: string;
  readonly fixedRuntimeType?: TeamHubLocalRuntimeType;
  /** Optional Sponsor-owned Agent context for 1-click binding after import. */
  readonly targetAgentId?: string;
  readonly targetAgentName?: string;
  readonly tenantId: string;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const computersQuery = useQuery(localComputersQueryOptions(client, tenantId));
  const manifestsQuery = useQuery(skillManifestsQueryOptions(client, tenantId));
  const computers = useMemo(
    () =>
      Array.isArray(computersQuery.data?.items)
        ? computersQuery.data.items.filter(
            (item): item is NonNullable<typeof item> =>
              isPlainObject(item) && Boolean(nonEmptyString(item.computer_id)),
          )
        : [],
    [computersQuery.data?.items],
  );

  const [selectedComputerId, setSelectedComputerId] = useState<string>(
    fixedComputerId ?? "",
  );
  const scannableFixedRuntime =
    fixedRuntimeType && isLocalSkillRuntime(fixedRuntimeType)
      ? fixedRuntimeType
      : undefined;
  const [selectedHarness, setSelectedHarness] = useState<
    "all" | LocalSkillRuntimeType
  >(scannableFixedRuntime ?? "all");
  const harnessFilterRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const importInFlightRef = useRef(false);
  const bindInFlightRef = useRef(false);
  const [internalSearchQuery, setInternalSearchQuery] = useState("");
  const [expandedKey, setExpandedKey] = useState<string | null>(null);
  const [importingRowKey, setImportingRowKey] = useState<string | null>(null);
  const [pendingConfirm, setPendingConfirm] =
    useState<PendingLocalImportConfirm | null>(null);
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const [importError, setImportError] = useState<string | null>(null);
  const [importedBanner, setImportedBanner] =
    useState<ImportedSkillBanner | null>(null);

  const hasExternalSearch = externalSearchQuery !== undefined;
  const effectiveSearchQuery = hasExternalSearch
    ? externalSearchQuery
    : internalSearchQuery;

  const ownedManifestBySlug = useMemo(() => {
    const map = new Map<string, TeamHubSkillManifest>();
    for (const manifest of Array.isArray(manifestsQuery.data)
      ? manifestsQuery.data
      : []) {
      if (
        !isPlainObject(manifest) ||
        manifest.access_scope !== "owner" ||
        manifest.availability !== "active"
      ) {
        continue;
      }
      const slug = (
        nonEmptyString(manifest.package_name) ??
        nonEmptyString(manifest.name) ??
        ""
      )
        .trim()
        .toLocaleLowerCase();
      if (!slug) continue;
      const existing = map.get(slug);
      if (
        !existing ||
        (Date.parse(manifest.created_at) || 0) >=
          (Date.parse(existing.created_at) || 0)
      ) {
        map.set(slug, manifest);
      }
    }
    return map;
  }, [manifestsQuery.data]);

  const activeComputer = useMemo(() => {
    const id = fixedComputerId || selectedComputerId;
    if (id) {
      const matched = computers.find((computer) => computer.computer_id === id);
      if (matched) return matched;
    }
    return (
      computers.find((computer) => computer.status === "online") ?? computers[0]
    );
  }, [computers, fixedComputerId, selectedComputerId]);

  const availableRuntimes = useMemo<readonly LocalSkillRuntimeType[]>(() => {
    if (fixedRuntimeType) {
      return scannableFixedRuntime ? [scannableFixedRuntime] : [];
    }
    if (!activeComputer) return [];
    const advertised = new Set<LocalSkillRuntimeType>();
    for (const runtime of activeComputer.runtimes ?? []) {
      if (isLocalSkillRuntime(runtime.type)) {
        advertised.add(runtime.type);
      }
    }
    if (advertised.size === 0) {
      return ["codex", "claude", "pi", "antigravity"];
    }
    return LOCAL_SKILL_RUNTIMES.map((meta) => meta.id).filter((id) =>
      advertised.has(id),
    );
  }, [activeComputer, fixedRuntimeType, scannableFixedRuntime]);

  const runtimesToScan = useMemo<readonly LocalSkillRuntimeType[]>(() => {
    if (!activeComputer || activeComputer.status !== "online") return [];
    if (selectedHarness === "all") return availableRuntimes;
    if (availableRuntimes.includes(selectedHarness)) {
      return [selectedHarness];
    }
    const fallback = availableRuntimes[0];
    return fallback ? [fallback] : [selectedHarness];
  }, [activeComputer, availableRuntimes, selectedHarness]);

  const scanQueries = useQueries({
    queries: runtimesToScan.map((runtimeType) =>
      localSkillsScanQueryOptions(
        client,
        tenantId,
        activeComputer!.computer_id,
        runtimeType,
      ),
    ),
  });

  const isScanning = scanQueries.some((query) => query.isFetching);

  const importMutation = useMutation({
    mutationFn: async (input: {
      readonly candidate: TeamHubLocalSkillCandidate;
      readonly confirmScripts: boolean;
      readonly onConflict: "error" | "new_version";
      readonly rowKey: string;
      readonly runtimeType: LocalSkillRuntimeType;
    }) => {
      if (!activeComputer) throw new Error(t(m.noComputersConnected));
      const rawResult = await importLocalSkill(
        client,
        tenantId,
        activeComputer.computer_id,
        {
          confirm_scripts: input.confirmScripts,
          expected_package_sha256: input.candidate.package_sha256,
          on_conflict: input.onConflict,
          runtime_type: input.runtimeType,
          skill_name: input.candidate.name,
        },
      );
      const result = parseLocalSkillImportResult(rawResult);
      if (!result) throw new Error(t(m.localImportFailed));
      await invalidateSkillQueries(queryClient, tenantId, targetAgentId);
      return result;
    },
    onMutate: (variables) => {
      setImportingRowKey(variables.rowKey);
      setImportError(null);
      setConfirmError(null);
    },
    onSuccess: (result) => {
      setPendingConfirm(null);
      setConfirmError(null);
      const skillName = result.manifest.package_name || result.manifest.name;
      setImportedBanner({
        boundToAgent: Boolean(
          targetAgentId && boundSkillIds?.has(result.manifest.skill_id),
        ),
        manifestVersion: result.manifest.manifest_version,
        name: skillName,
        skillId: result.manifest.skill_id,
        updatedExisting: result.updated_existing,
      });
    },
    onError: (error, variables) => {
      const message = localizedImportError(error, variables.candidate.name, t);
      if (pendingConfirm) {
        setConfirmError(message);
      } else {
        setImportError(message);
      }
    },
    onSettled: () => {
      importInFlightRef.current = false;
      setImportingRowKey(null);
    },
  });

  const bindImportedMutation = useMutation({
    mutationFn: async (banner: ImportedSkillBanner) => {
      if (!targetAgentId) return banner;
      const current = await queryClient.fetchQuery(
        agentSkillBindingsQueryOptions(client, tenantId, targetAgentId),
      );
      const snapshot = parseAgentBindingsSnapshot(current);
      if (!snapshot) throw new Error(t(m.bindingActionFailed));
      const saved = await putAgentSkillBinding(
        client,
        tenantId,
        targetAgentId,
        banner.skillId,
        {
          config: {},
          enabled: true,
          expected_binding_version: snapshot.bindingVersion,
          manifest_version: banner.manifestVersion,
        },
      );
      if (!isPlainObject(saved)) throw new Error(t(m.bindingActionFailed));
      await invalidateSkillQueries(queryClient, tenantId, targetAgentId);
      return banner;
    },
    onSuccess: (banner) => {
      setImportError(null);
      setImportedBanner({ ...banner, boundToAgent: true });
    },
    onError: (error) => {
      setImportError(formatSafeUiError(error, t(m.bindingActionFailed)));
    },
    onSettled: () => {
      bindInFlightRef.current = false;
    },
  });

  const { entries, runtimeErrors } = useMemo(() => {
    const collected: ScannedLocalSkillEntry[] = [];
    const errors: Array<{
      readonly message: string;
      readonly runtimeType: TeamHubLocalRuntimeType;
    }> = [];
    runtimesToScan.forEach((runtimeType, index) => {
      const query = scanQueries[index];
      if (!query) return;
      if (query.isError) {
        errors.push({
          message: formatSafeUiError(query.error, t(m.scanErrorBadge)),
          runtimeType,
        });
        return;
      }
      for (const candidate of normalizeLocalSkillCandidates(
        query.data?.items,
      )) {
        collected.push({ candidate, runtimeType });
      }
    });
    collected.sort(
      (left, right) =>
        left.candidate.name.localeCompare(right.candidate.name) ||
        left.runtimeType.localeCompare(right.runtimeType),
    );
    return { entries: collected, runtimeErrors: errors };
  }, [runtimesToScan, scanQueries, t]);

  const parsedFilter = useMemo(
    () => parseSkillFilterQuery(effectiveSearchQuery),
    [effectiveSearchQuery],
  );
  const isFiltered = isSkillFilterActive(parsedFilter);

  const filteredEntries = useMemo(() => {
    if (!isFiltered) return entries;
    return entries.filter(({ candidate, runtimeType }) =>
      matchesSkillFilter(parsedFilter, {
        fields: [
          candidate.description,
          candidate.native_source,
          formatLocalSkillSourceLabel(candidate.native_source, t),
          runtimeType,
          formatLocalSkillRuntimeLabel(runtimeType),
        ],
        slashNames: [candidate.name],
      }),
    );
  }, [entries, isFiltered, parsedFilter, t]);

  function rescanAll() {
    for (const query of scanQueries) {
      void query.refetch();
    }
  }

  function startImportMutation(input: {
    readonly candidate: TeamHubLocalSkillCandidate;
    readonly confirmScripts: boolean;
    readonly onConflict: "error" | "new_version";
    readonly rowKey: string;
    readonly runtimeType: LocalSkillRuntimeType;
  }) {
    if (importInFlightRef.current || importMutation.isPending) return;
    importInFlightRef.current = true;
    try {
      importMutation.mutate(input);
    } catch (error) {
      importInFlightRef.current = false;
      const message = localizedImportError(error, input.candidate.name, t);
      if (pendingConfirm) setConfirmError(message);
      else setImportError(message);
    }
  }

  function handleImportClick({
    candidate,
    hasScripts,
    isUpdate,
    rowKey,
    runtimeType,
  }: PendingLocalImportConfirm) {
    if (importInFlightRef.current || importMutation.isPending) return;
    setImportError(null);
    if (hasScripts || isUpdate) {
      setConfirmError(null);
      setPendingConfirm({
        candidate,
        hasScripts,
        isUpdate,
        rowKey,
        runtimeType,
      });
      return;
    }
    startImportMutation({
      candidate,
      confirmScripts: false,
      onConflict: "error",
      rowKey,
      runtimeType,
    });
  }

  if (computersQuery.isPending) {
    return (
      <p
        className={`text-xs text-app-muted ${embedded ? "px-3.5 py-3" : ""}`}
        role="status"
      >
        {t(m.loadingSkills)}
      </p>
    );
  }

  if (!activeComputer) {
    return (
      <p
        className={`text-xs text-app-muted ${embedded ? "px-3.5 py-3" : ""}`}
        role="status"
      >
        {t(m.noComputersConnected)}
      </p>
    );
  }

  const showStandaloneControls =
    (!fixedComputerId && computers.length > 1) ||
    !fixedRuntimeType ||
    (compact && !embedded);

  return (
    <div className={embedded ? "flex flex-col" : "flex flex-col gap-4"}>
      {!compact ? (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-app-ink">
              {t(m.localSkillsHeading)}
            </h2>
            <p className="mt-0.5 text-xs text-app-muted">
              {t(m.localSkillsSubtitle)}
            </p>
          </div>
          <Button
            disabled={isScanning || activeComputer.status !== "online"}
            onClick={rescanAll}
            size="compact"
            tone="secondary"
            type="button"
          >
            <Icon icon={RefreshIcon} size={13} />
            {isScanning ? t(m.scanningLocalSkills) : t(m.scanAllRuntimesButton)}
          </Button>
        </div>
      ) : null}

      {showStandaloneControls ? (
        <div className="flex flex-wrap items-center gap-2">
          {!fixedComputerId && computers.length > 1 ? (
            <div className="flex items-center gap-1.5 text-xs text-app-muted">
              <Icon icon={LaptopIcon} size={14} />
              <Select
                aria-label={t(m.localComputerSelectLabel)}
                className="text-xs"
                onValueChange={setSelectedComputerId}
                value={activeComputer.computer_id}
                variant="pill"
              >
                {computers.map((computer) => (
                  <SelectItem
                    key={computer.computer_id}
                    value={computer.computer_id}
                  >
                    {computer.display_name} ({computer.status})
                  </SelectItem>
                ))}
              </Select>
            </div>
          ) : null}

          {!fixedRuntimeType ? (
            <div
              className="flex flex-wrap items-center gap-1"
              role="group"
              aria-label={t(m.allHarnessesFilter)}
            >
              {(["all", ...availableRuntimes] as const).map(
                (harnessOption, index, allOptions) => {
                  const selected = selectedHarness === harnessOption;
                  const activeTabStop = allOptions.includes(selectedHarness)
                    ? selectedHarness
                    : "all";
                  return (
                    <button
                      aria-pressed={selected}
                      className={`rounded-full px-2.5 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                        selected
                          ? "bg-accent text-foreground"
                          : "text-app-muted hover:bg-muted/60 hover:text-app-ink"
                      }`}
                      key={harnessOption}
                      onClick={() => setSelectedHarness(harnessOption)}
                      onKeyDown={(event: KeyboardEvent<HTMLButtonElement>) => {
                        if (!canHandleRovingKey(event.nativeEvent)) return;
                        let nextIndex: number | null = null;
                        if (event.key === "ArrowRight") {
                          nextIndex = (index + 1) % allOptions.length;
                        } else if (event.key === "ArrowLeft") {
                          nextIndex =
                            (index - 1 + allOptions.length) % allOptions.length;
                        } else if (event.key === "Home") {
                          nextIndex = 0;
                        } else if (event.key === "End") {
                          nextIndex = allOptions.length - 1;
                        }
                        if (nextIndex === null) return;
                        event.preventDefault();
                        const nextOpt = allOptions[nextIndex];
                        if (!nextOpt) return;
                        setSelectedHarness(nextOpt);
                        harnessFilterRefs.current[nextIndex]?.focus();
                      }}
                      ref={(node) => {
                        harnessFilterRefs.current[index] = node;
                      }}
                      tabIndex={harnessOption === activeTabStop ? 0 : -1}
                      type="button"
                    >
                      {harnessOption === "all"
                        ? t(m.allHarnessesFilter)
                        : formatLocalSkillRuntimeLabel(harnessOption)}
                    </button>
                  );
                },
              )}
            </div>
          ) : null}

          {compact && !embedded ? (
            <Button
              className="ml-auto"
              disabled={isScanning || activeComputer.status !== "online"}
              onClick={rescanAll}
              size="compact"
              tone="ghost"
              type="button"
            >
              <Icon icon={RefreshIcon} size={13} />
              {isScanning
                ? t(m.scanningLocalSkills)
                : t(m.scanAllRuntimesButton)}
            </Button>
          ) : null}
        </div>
      ) : null}

      {activeComputer.status !== "online" ? (
        <div
          className={
            embedded
              ? "flex items-center gap-2 border-t border-app-border/70 px-3.5 py-3 text-xs text-app-muted"
              : "flex items-center gap-2 rounded-xl border border-app-border bg-muted/30 px-3.5 py-2.5 text-xs text-app-muted"
          }
          role="status"
        >
          <Icon className="shrink-0" icon={AlertCircleIcon} size={15} />
          <span>{t(m.computerOfflineNotice)}</span>
        </div>
      ) : (
        <>
          {embedded ? (
            <div className="flex items-center justify-between gap-2 border-t border-app-border/70 bg-muted/25 px-3.5 py-1.5">
              <span className="text-[11px] tabular-nums text-app-muted">
                {isScanning && entries.length === 0
                  ? t(m.scanningLocalSkills)
                  : isFiltered
                    ? t(m.localSkillsFilteredCount, {
                        shown: filteredEntries.length,
                        total: entries.length,
                      })
                    : t(m.localNativeOnly)}
              </span>
              <button
                className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-[11px] font-medium text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-45"
                disabled={isScanning}
                onClick={rescanAll}
                type="button"
              >
                <Icon icon={RefreshIcon} size={12} />
                {isScanning
                  ? t(m.scanningLocalSkills)
                  : t(m.scanAllRuntimesButton)}
              </button>
            </div>
          ) : null}

          {importedBanner ? (
            <div
              className={
                embedded
                  ? "flex flex-wrap items-center justify-between gap-2 border-t border-app-border/70 bg-muted/30 px-3.5 py-2.5 text-xs text-app-ink"
                  : "flex flex-wrap items-center justify-between gap-2 rounded-xl border border-app-border bg-app-surface-soft px-3.5 py-2.5 text-xs text-app-ink"
              }
              role="status"
            >
              <div className="flex min-w-0 items-center gap-2">
                <Icon
                  className="shrink-0 text-app-success"
                  icon={CheckmarkCircle02Icon}
                  size={15}
                />
                <span className="min-w-0">
                  {importedBanner.boundToAgent && targetAgentName
                    ? t(m.localImportBoundToAgentSuccess, {
                        agent: targetAgentName,
                        name: importedBanner.name,
                      })
                    : importedBanner.updatedExisting
                      ? t(m.localImportUpdatedSucceeded, {
                          name: importedBanner.name,
                          version: importedBanner.manifestVersion,
                        })
                      : t(m.localImportSucceeded, {
                          name: importedBanner.name,
                          version: importedBanner.manifestVersion,
                        })}
                </span>
              </div>
              {targetAgentId &&
              targetAgentName &&
              !importedBanner.boundToAgent ? (
                <Button
                  data-voice-risk="never"
                  disabled={bindImportedMutation.isPending}
                  onClick={() => {
                    if (
                      bindInFlightRef.current ||
                      bindImportedMutation.isPending
                    ) {
                      return;
                    }
                    bindInFlightRef.current = true;
                    try {
                      bindImportedMutation.mutate(importedBanner);
                    } catch (error) {
                      bindInFlightRef.current = false;
                      setImportError(
                        formatSafeUiError(error, t(m.bindingActionFailed)),
                      );
                    }
                  }}
                  size="compact"
                  tone="primary"
                  type="button"
                >
                  {bindImportedMutation.isPending
                    ? t(m.localImportBindingToAgent)
                    : t(m.localImportBindToAgentButton, {
                        agent: targetAgentName,
                      })}
                </Button>
              ) : null}
            </div>
          ) : null}

          {importError ? (
            <div
              className={
                embedded
                  ? "flex items-start gap-2 border-t border-app-danger-border bg-app-status-danger-surface px-3.5 py-2 text-xs text-app-danger"
                  : "flex items-start gap-2 rounded-xl border border-app-danger-border bg-app-status-danger-surface px-3.5 py-2.5 text-xs text-app-danger"
              }
              role="alert"
            >
              <Icon
                className="mt-0.5 shrink-0"
                icon={AlertCircleIcon}
                size={14}
              />
              <span>{importError}</span>
            </div>
          ) : null}

          {!hasExternalSearch && (!compact || entries.length > 5) ? (
            <div
              className={
                embedded
                  ? "border-t border-app-border/70 px-3.5 py-2"
                  : "relative"
              }
            >
              <div className="relative">
                <Icon
                  className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-app-muted"
                  icon={Search01Icon}
                  size={14}
                />
                <input
                  aria-label={t(m.localSearchPlaceholder)}
                  className="w-full rounded-lg border border-app-border bg-background py-1.5 pr-3 pl-8 text-xs text-app-ink outline-none placeholder:text-app-placeholder focus-visible:ring-2 focus-visible:ring-ring"
                  onChange={(event) =>
                    setInternalSearchQuery(event.target.value)
                  }
                  placeholder={t(m.localSearchPlaceholder)}
                  type="search"
                  value={internalSearchQuery}
                />
              </div>
            </div>
          ) : null}

          {runtimeErrors.length > 0 ? (
            <div
              className={
                embedded
                  ? "flex flex-col gap-1 border-t border-app-border/70 px-3.5 py-2"
                  : "flex flex-col gap-1.5"
              }
            >
              {runtimeErrors.map((item) => (
                <div
                  className="flex items-center justify-between gap-2 rounded-lg border border-app-border/80 bg-muted/30 px-3 py-1.5 text-xs text-app-muted"
                  key={item.runtimeType}
                >
                  <span>
                    <strong className="font-medium text-app-ink">
                      {formatLocalSkillRuntimeLabel(item.runtimeType)}
                    </strong>
                    : {item.message}
                  </span>
                </div>
              ))}
            </div>
          ) : null}

          {isScanning && entries.length === 0 ? (
            embedded ? null : (
              <p className="text-xs text-app-muted" role="status">
                {t(m.scanningLocalSkills)}
              </p>
            )
          ) : filteredEntries.length === 0 ? (
            <p
              className={`text-xs text-app-muted ${embedded ? "border-t border-app-border/70 px-3.5 py-3" : ""}`}
              role="status"
            >
              {t(m.noLocalSkillsFound)}
            </p>
          ) : (
            <div className={embedded ? "flex flex-col" : "flex flex-col gap-2"}>
              {!embedded ? (
                <p className="text-xs font-medium tabular-nums text-app-muted">
                  {isFiltered
                    ? t(m.localSkillsFilteredCount, {
                        shown: filteredEntries.length,
                        total: entries.length,
                      })
                    : t(m.localSkillsCount, { count: filteredEntries.length })}
                </p>
              ) : null}
              <ul
                className={
                  embedded
                    ? "divide-y divide-app-border/70 border-t border-app-border/70"
                    : "divide-y divide-app-border/70 overflow-hidden rounded-xl border border-app-border bg-app-surface"
                }
              >
                {filteredEntries.map(({ candidate, runtimeType }) => {
                  const rowKey = `${runtimeType}:${candidate.candidate_ref}`;
                  const isExpanded = expandedKey === rowKey;
                  const disabledInHost = candidate.native_enabled === false;
                  const riskFlags = Array.isArray(candidate.risk_flags)
                    ? candidate.risk_flags
                    : [];
                  const hasScripts =
                    riskFlags.includes("contains_scripts") ||
                    riskFlags.includes("contains_executables");
                  const isReady = candidate.importability === "ready";
                  const existingOwned = ownedManifestBySlug.get(
                    candidate.name.trim().toLocaleLowerCase(),
                  );
                  const isImportingThisRow = importingRowKey === rowKey;
                  const trimmedSource = candidate.native_source?.trim() ?? "";
                  const localizedSource = formatLocalSkillSourceLabel(
                    trimmedSource,
                    t,
                  );
                  const showSourceText =
                    Boolean(localizedSource) &&
                    trimmedSource.toLocaleLowerCase() !==
                      runtimeType.toLocaleLowerCase();
                  const rawMetadataItems: Array<{
                    readonly key: string;
                    readonly label: string;
                  }> = [];
                  if (showSourceText) {
                    rawMetadataItems.push({
                      key: "source",
                      label: t(m.localSourceLabel, {
                        source: localizedSource,
                      }),
                    });
                  }
                  if (isReady) {
                    rawMetadataItems.push(
                      {
                        key: "files",
                        label: t(m.filesCount, {
                          count: candidate.file_count,
                        }),
                      },
                      {
                        key: "size",
                        label: formatSkillBytes(candidate.size_bytes),
                      },
                    );
                  }
                  if (!embedded && !isReady) {
                    rawMetadataItems.push({
                      key: "native-only",
                      label: t(m.localNativeOnly),
                    });
                  }
                  const metadataItems = rawMetadataItems.filter((item) =>
                    item.label.trim(),
                  );
                  const normalizedSkillName = compactAriaTarget(
                    candidate.name,
                  ).replace(/^\/+/, "");
                  const skillTarget = normalizedSkillName
                    ? `/${normalizedSkillName}`
                    : "";
                  const importActionLabel = isImportingThisRow
                    ? t(m.localImportingButton)
                    : existingOwned
                      ? t(m.localUpdateLibraryButton)
                      : t(m.localImportButton);
                  const excerptActionLabel = t(
                    isExpanded ? m.hideExcerpt : m.showExcerpt,
                  );

                  return (
                    <li
                      className="px-3.5 py-2.5 transition-colors hover:bg-app-hover/50"
                      key={rowKey}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span
                              className={`truncate font-mono text-xs font-medium ${
                                disabledInHost
                                  ? "text-app-muted"
                                  : "text-app-ink"
                              }`}
                            >
                              /{candidate.name}
                            </span>
                            {!fixedRuntimeType ? (
                              <span className="town-badge town-badge-neutral">
                                {formatLocalSkillRuntimeLabel(runtimeType)}
                              </span>
                            ) : null}
                            {existingOwned ? (
                              <span className="town-badge town-badge-success">
                                {t(m.localInLibraryBadge)}
                              </span>
                            ) : null}
                            {disabledInHost ? (
                              <span className="town-badge town-badge-neutral">
                                {t(m.localNativeDisabled)}
                              </span>
                            ) : null}
                            {riskFlags.map((flag) => (
                              <span
                                className="town-badge town-badge-warning"
                                key={flag}
                              >
                                {flag === "contains_scripts"
                                  ? t(m.riskScripts)
                                  : flag === "contains_executables"
                                    ? t(m.riskExecutables)
                                    : flag}
                              </span>
                            ))}
                          </div>
                          {candidate.description ? (
                            <p className="mt-0.5 line-clamp-2 text-xs leading-4 text-app-muted">
                              {candidate.description}
                            </p>
                          ) : null}
                          {!isReady ? (
                            <p className="mt-1 text-[11px] leading-4 text-app-muted">
                              {localizedUnsupportedReason(candidate, t)}
                            </p>
                          ) : null}
                          {metadataItems.length > 0 ? (
                            <div className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] tabular-nums text-app-subtle">
                              {metadataItems.map((item, index) => (
                                <Fragment key={item.key}>
                                  {index > 0 ? (
                                    <span aria-hidden="true">·</span>
                                  ) : null}
                                  <span>{item.label}</span>
                                </Fragment>
                              ))}
                            </div>
                          ) : null}
                        </div>

                        <div className="flex shrink-0 items-center gap-1.5">
                          {isReady ? (
                            <Button
                              aria-label={
                                skillTarget
                                  ? t(uxa.actionOnTarget, {
                                      action: importActionLabel,
                                      target: skillTarget,
                                    })
                                  : undefined
                              }
                              data-voice-risk="never"
                              disabled={importMutation.isPending}
                              onClick={() =>
                                handleImportClick({
                                  candidate,
                                  hasScripts,
                                  isUpdate: Boolean(existingOwned),
                                  rowKey,
                                  runtimeType,
                                })
                              }
                              size="compact"
                              tone={existingOwned ? "ghost" : "secondary"}
                              type="button"
                            >
                              <Icon icon={Download01Icon} size={12} />
                              <span>{importActionLabel}</span>
                            </Button>
                          ) : null}
                          {candidate.manifest_excerpt ? (
                            <button
                              aria-expanded={isExpanded}
                              aria-label={
                                skillTarget
                                  ? t(uxa.actionOnTarget, {
                                      action: excerptActionLabel,
                                      target: skillTarget,
                                    })
                                  : undefined
                              }
                              className="inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-1 text-[11px] font-medium text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                              onClick={() =>
                                setExpandedKey(isExpanded ? null : rowKey)
                              }
                              type="button"
                            >
                              <Icon
                                icon={
                                  isExpanded
                                    ? ArrowDown01Icon
                                    : ArrowRight01Icon
                                }
                                size={12}
                              />
                              {excerptActionLabel}
                            </button>
                          ) : null}
                        </div>
                      </div>
                      {isExpanded && candidate.manifest_excerpt ? (
                        <pre className="workspace-scrollbar mt-2 max-h-56 overflow-auto rounded-lg border border-app-border bg-muted/30 p-2.5 font-mono text-[11px] leading-5 whitespace-pre-wrap text-app-ink">
                          {candidate.manifest_excerpt}
                        </pre>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
        </>
      )}

      {pendingConfirm ? (
        <ConfirmDialog
          confirmLabel={
            pendingConfirm.hasScripts
              ? t(m.localImportScriptConfirmAction)
              : t(m.localImportUpdateConfirmAction)
          }
          description={
            pendingConfirm.hasScripts
              ? t(m.localImportScriptConfirmDescription)
              : t(m.localImportUpdateConfirmDescription, {
                  name: pendingConfirm.candidate.name,
                })
          }
          error={confirmError}
          onCancel={() => {
            if (!importInFlightRef.current && !importMutation.isPending) {
              setPendingConfirm(null);
              setConfirmError(null);
            }
          }}
          onConfirm={() => {
            startImportMutation({
              candidate: pendingConfirm.candidate,
              confirmScripts: pendingConfirm.hasScripts,
              onConflict: pendingConfirm.isUpdate ? "new_version" : "error",
              rowKey: pendingConfirm.rowKey,
              runtimeType: pendingConfirm.runtimeType,
            });
          }}
          pending={importMutation.isPending}
          title={
            pendingConfirm.hasScripts
              ? t(m.localImportScriptConfirmTitle, {
                  name: pendingConfirm.candidate.name,
                })
              : t(m.localImportUpdateConfirmTitle, {
                  name: pendingConfirm.candidate.name,
                })
          }
        />
      ) : null}
    </div>
  );
}
