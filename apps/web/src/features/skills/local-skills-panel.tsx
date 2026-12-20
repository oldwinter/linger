import {
  AlertCircleIcon,
  ArrowDown01Icon,
  ArrowRight01Icon,
  LaptopIcon,
  RefreshIcon,
  Search01Icon,
} from "@hugeicons/core-free-icons";
import { useQueries, useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Select, SelectItem } from "@/components/ui/select";
import { localComputersQueryOptions } from "@/features/local-computer/local-computer-queries";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubLocalRuntimeType,
  TeamHubLocalSkillCandidate,
} from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";

import {
  formatLocalSkillRuntimeLabel,
  formatSkillBytes,
  isLocalSkillRuntime,
  LOCAL_SKILL_RUNTIMES,
} from "./skill-frontmatter";
import { localSkillsScanQueryOptions } from "./skills-queries";
import { skillsMessages as m } from "./skills.messages";

interface ScannedLocalSkillEntry {
  readonly candidate: TeamHubLocalSkillCandidate;
  readonly runtimeType: TeamHubLocalRuntimeType;
}

export interface LocalInheritedSkillPlacement {
  readonly computerId: string;
  readonly runtimeType: TeamHubLocalRuntimeType;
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
  const scanQuery = useQuery({
    ...localSkillsScanQueryOptions(
      client,
      tenantId,
      placement?.computerId ?? "",
      placement?.runtimeType ?? "codex",
    ),
    enabled: Boolean(placement && isOnline),
  });
  const items = useMemo(
    () =>
      Array.isArray(scanQuery.data?.items)
        ? scanQuery.data.items.filter(
            (item): item is NonNullable<typeof item> =>
              Boolean(item && typeof item === "object"),
          )
        : [],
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
 * Codex, Claude Code, Pi, Antigravity, Gemini CLI, Cursor, OpenCode, and Hermes.
 * All local Skills are strictly read-only native inheritances in Phase 1.
 */
export function LocalSkillsPanel({
  compact = false,
  embedded = false,
  externalSearchQuery,
  fixedComputerId,
  fixedRuntimeType,
  tenantId,
}: {
  readonly compact?: boolean;
  /** When true, renders hairline-divided rows directly inside a parent SettingsGroup card. */
  readonly embedded?: boolean;
  /** Optional parent-controlled search query (e.g. Agent drawer toolbar filter). */
  readonly externalSearchQuery?: string;
  readonly fixedComputerId?: string;
  readonly fixedRuntimeType?: TeamHubLocalRuntimeType;
  readonly tenantId: string;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const computersQuery = useQuery(localComputersQueryOptions(client, tenantId));
  const computers = useMemo(
    () => computersQuery.data?.items ?? [],
    [computersQuery.data?.items],
  );

  const [selectedComputerId, setSelectedComputerId] = useState<string>(
    fixedComputerId ?? "",
  );
  const [selectedHarness, setSelectedHarness] = useState<
    "all" | TeamHubLocalRuntimeType
  >(fixedRuntimeType ?? "all");
  const [internalSearchQuery, setInternalSearchQuery] = useState("");
  const [expandedKey, setExpandedKey] = useState<string | null>(null);

  const hasExternalSearch = externalSearchQuery !== undefined;
  const effectiveSearchQuery = hasExternalSearch
    ? externalSearchQuery
    : internalSearchQuery;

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

  const availableRuntimes = useMemo<readonly TeamHubLocalRuntimeType[]>(() => {
    if (fixedRuntimeType) return [fixedRuntimeType];
    if (!activeComputer) return [];
    const advertised = new Set<TeamHubLocalRuntimeType>();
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
  }, [activeComputer, fixedRuntimeType]);

  const runtimesToScan = useMemo<readonly TeamHubLocalRuntimeType[]>(() => {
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
          message:
            query.error instanceof Error
              ? query.error.message
              : t(m.scanErrorBadge),
          runtimeType,
        });
        return;
      }
      for (const candidate of query.data?.items ?? []) {
        if (!candidate) continue;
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

  const normalizedFilter = effectiveSearchQuery.trim().toLocaleLowerCase();
  const isFiltered = normalizedFilter.length > 0;

  const filteredEntries = useMemo(() => {
    if (!normalizedFilter) return entries;
    return entries.filter(({ candidate, runtimeType }) => {
      const haystack = [
        candidate.name,
        candidate.description,
        candidate.native_source ?? "",
        runtimeType,
        formatLocalSkillRuntimeLabel(runtimeType),
      ]
        .join(" ")
        .toLocaleLowerCase();
      return haystack.includes(normalizedFilter);
    });
  }, [entries, normalizedFilter]);

  function rescanAll() {
    for (const query of scanQueries) {
      void query.refetch();
    }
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
              <button
                aria-pressed={selectedHarness === "all"}
                className={`rounded-full px-2.5 py-1 text-xs font-medium transition-colors ${
                  selectedHarness === "all"
                    ? "bg-accent text-foreground"
                    : "text-app-muted hover:bg-muted/60 hover:text-app-ink"
                }`}
                onClick={() => setSelectedHarness("all")}
                type="button"
              >
                {t(m.allHarnessesFilter)}
              </button>
              {availableRuntimes.map((runtimeType) => (
                <button
                  aria-pressed={selectedHarness === runtimeType}
                  className={`rounded-full px-2.5 py-1 text-xs font-medium transition-colors ${
                    selectedHarness === runtimeType
                      ? "bg-accent text-foreground"
                      : "text-app-muted hover:bg-muted/60 hover:text-app-ink"
                  }`}
                  key={runtimeType}
                  onClick={() => setSelectedHarness(runtimeType)}
                  type="button"
                >
                  {formatLocalSkillRuntimeLabel(runtimeType)}
                </button>
              ))}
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
                  const showSourceText =
                    Boolean(candidate.native_source) &&
                    candidate.native_source?.toLocaleLowerCase() !==
                      runtimeType.toLocaleLowerCase();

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
                          <div className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] tabular-nums text-app-subtle">
                            {showSourceText ? (
                              <>
                                <span>
                                  {t(m.localSourceLabel, {
                                    source: candidate.native_source!,
                                  })}
                                </span>
                                <span aria-hidden="true">·</span>
                              </>
                            ) : null}
                            <span>
                              {t(m.filesCount, { count: candidate.file_count })}
                            </span>
                            <span aria-hidden="true">·</span>
                            <span>
                              {formatSkillBytes(candidate.size_bytes)}
                            </span>
                            {!embedded ? (
                              <>
                                <span aria-hidden="true">·</span>
                                <span>{t(m.localNativeOnly)}</span>
                              </>
                            ) : null}
                          </div>
                        </div>
                        {candidate.manifest_excerpt ? (
                          <button
                            className="inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-1 text-[11px] font-medium text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                            data-voice-close={isExpanded ? "true" : undefined}
                            onClick={() =>
                              setExpandedKey(isExpanded ? null : rowKey)
                            }
                            type="button"
                          >
                            <Icon
                              icon={
                                isExpanded ? ArrowDown01Icon : ArrowRight01Icon
                              }
                              size={12}
                            />
                            {t(isExpanded ? m.hideExcerpt : m.showExcerpt)}
                          </button>
                        ) : null}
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
    </div>
  );
}
