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

/**
 * Scans and displays inherited local Skills on a connected Local Computer across
 * Codex, Claude Code, Pi, Antigravity, Gemini CLI, Cursor, OpenCode, and Hermes.
 */
export function LocalSkillsPanel({
  compact = false,
  fixedComputerId,
  fixedRuntimeType,
  tenantId,
}: {
  readonly compact?: boolean;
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
  const [searchQuery, setSearchQuery] = useState("");
  const [expandedKey, setExpandedKey] = useState<string | null>(null);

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

  const filteredEntries = useMemo(() => {
    const normalized = searchQuery.trim().toLocaleLowerCase();
    if (!normalized) return entries;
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
      return haystack.includes(normalized);
    });
  }, [entries, searchQuery]);

  function rescanAll() {
    for (const query of scanQueries) {
      void query.refetch();
    }
  }

  if (computersQuery.isPending) {
    return (
      <p className="text-xs text-muted-foreground" role="status">
        {t(m.loadingSkills)}
      </p>
    );
  }

  if (!activeComputer) {
    return (
      <p className="text-xs text-muted-foreground" role="status">
        {t(m.noComputersConnected)}
      </p>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      {!compact ? (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-foreground">
              {t(m.localSkillsHeading)}
            </h2>
            <p className="mt-0.5 text-xs text-muted-foreground">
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

      <div className="flex flex-wrap items-center gap-2">
        {!fixedComputerId && computers.length > 1 ? (
          <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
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
                  : "text-muted-foreground hover:bg-muted/60 hover:text-foreground"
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
                    : "text-muted-foreground hover:bg-muted/60 hover:text-foreground"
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

        {compact ? (
          <Button
            className="ml-auto"
            disabled={isScanning || activeComputer.status !== "online"}
            onClick={rescanAll}
            size="compact"
            tone="ghost"
            type="button"
          >
            <Icon icon={RefreshIcon} size={13} />
            {isScanning ? t(m.scanningLocalSkills) : t(m.scanAllRuntimesButton)}
          </Button>
        ) : null}
      </div>

      {activeComputer.status !== "online" ? (
        <div
          className="flex items-center gap-2 rounded-xl border border-border bg-muted/30 px-3.5 py-2.5 text-xs text-muted-foreground"
          role="status"
        >
          <Icon icon={AlertCircleIcon} size={15} />
          <span>{t(m.computerOfflineNotice)}</span>
        </div>
      ) : (
        <>
          {!compact || entries.length > 5 ? (
            <div className="relative">
              <Icon
                className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-muted-foreground"
                icon={Search01Icon}
                size={14}
              />
              <input
                aria-label={t(m.localSearchPlaceholder)}
                className="w-full rounded-lg border border-border bg-background py-1.5 pr-3 pl-8 text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
                onChange={(event) => setSearchQuery(event.target.value)}
                placeholder={t(m.localSearchPlaceholder)}
                type="search"
                value={searchQuery}
              />
            </div>
          ) : null}

          {runtimeErrors.length > 0 ? (
            <div className="flex flex-col gap-1.5">
              {runtimeErrors.map((item) => (
                <div
                  className="flex items-center justify-between gap-2 rounded-lg border border-border/80 bg-muted/30 px-3 py-1.5 text-xs text-muted-foreground"
                  key={item.runtimeType}
                >
                  <span>
                    <strong className="font-medium text-foreground">
                      {formatLocalSkillRuntimeLabel(item.runtimeType)}
                    </strong>
                    : {item.message}
                  </span>
                </div>
              ))}
            </div>
          ) : null}

          {isScanning && entries.length === 0 ? (
            <p className="text-xs text-muted-foreground" role="status">
              {t(m.scanningLocalSkills)}
            </p>
          ) : filteredEntries.length === 0 ? (
            <p className="text-xs text-muted-foreground" role="status">
              {t(m.noLocalSkillsFound)}
            </p>
          ) : (
            <div className="flex flex-col gap-2">
              <p className="text-[11px] font-medium text-muted-foreground">
                {t(m.localSkillsCount, { count: filteredEntries.length })}
              </p>
              <ul className="flex flex-col gap-2">
                {filteredEntries.map(({ candidate, runtimeType }) => {
                  const rowKey = `${runtimeType}:${candidate.candidate_ref}`;
                  const isExpanded = expandedKey === rowKey;
                  const disabledInHost = candidate.native_enabled === false;
                  return (
                    <li
                      className="rounded-xl border border-border/80 bg-card px-3.5 py-2.5"
                      key={rowKey}
                    >
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-mono text-xs font-semibold text-foreground">
                              /{candidate.name}
                            </span>
                            <span className="rounded-full border border-border bg-muted/40 px-2 py-0 text-[10px] font-medium text-muted-foreground">
                              {formatLocalSkillRuntimeLabel(runtimeType)}
                            </span>
                            {candidate.native_source ? (
                              <span className="rounded-full bg-muted/60 px-2 py-0 text-[10px] text-muted-foreground">
                                {t(m.localSourceLabel, {
                                  source: candidate.native_source,
                                })}
                              </span>
                            ) : null}
                            <span className="rounded-full bg-muted/40 px-2 py-0 text-[10px] text-muted-foreground">
                              {disabledInHost
                                ? t(m.localNativeDisabled)
                                : candidate.importability === "ready"
                                  ? t(m.localImportableReady)
                                  : t(m.localNativeOnly)}
                            </span>
                          </div>
                          <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                            {candidate.description}
                          </p>
                          <div className="mt-1.5 flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                            <span>
                              {t(m.filesCount, { count: candidate.file_count })}
                            </span>
                            <span>·</span>
                            <span>
                              {formatSkillBytes(candidate.size_bytes)}
                            </span>
                            {(Array.isArray(candidate.risk_flags)
                              ? candidate.risk_flags
                              : []
                            ).map((flag) => (
                              <span
                                className="rounded bg-muted px-1.5 py-0 text-[10px] text-foreground"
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
                        </div>
                        {candidate.manifest_excerpt ? (
                          <button
                            className="inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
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
                        <pre className="workspace-scrollbar mt-2.5 max-h-56 overflow-auto rounded-lg border border-border/70 bg-muted/30 p-2.5 font-mono text-[11px] leading-5 whitespace-pre-wrap text-foreground">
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
