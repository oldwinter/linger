import {
  ArrowLeft01Icon,
  CheckmarkCircle02Icon,
  Download01Icon,
  SparklesIcon,
  Upload01Icon,
} from "@hugeicons/core-free-icons";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Select, SelectItem } from "@/components/ui/select";
import { cn } from "@/lib/cn";
import {
  teamHubIdentityQueryOptions,
  tenantAgentsQueryKey,
  tenantAgentsQueryOptions,
} from "@/features/rooms/room-queries";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";

import {
  exportAgentPackage,
  importAgentPackage,
  MAX_AGENT_PACKAGE_DEMO_PROMPT_CHARS,
  MAX_AGENT_PACKAGE_DEMO_PROMPTS,
  MAX_AGENT_PACKAGE_TAGLINE_CHARS,
  triggerPackageDownload,
  type AgentPackageBlockedResponse,
  type AgentPackageExportOptions,
  type AgentPackageImportResponse,
} from "./agent-package-api";
import { AgentPackageBlockedAlert } from "./agent-package-blocked-alert";
import { AgentPackageTrialModal } from "./agent-package-trial-modal";
import { agentPackageMessages as m } from "./agent-package.messages";

export interface AgentPackageRuntimeOverride {
  computerId?: string;
  workspaceGrantId?: string;
  runtimeType?: string;
  model?: string;
  reasoningEffort?: string;
}

export function AgentPackagePanel({
  mode,
  onBack,
  onImported,
  runtimeOverride,
  tenantId,
}: {
  mode: "export" | "import";
  onBack: () => void;
  onImported?: () => void;
  runtimeOverride?: AgentPackageRuntimeOverride;
  tenantId: string;
}) {
  const t = useT();
  return (
    <div
      className="space-y-3 px-4 py-3"
      data-testid={`agent-package-${mode}-panel`}
    >
      <div className="flex flex-wrap items-start justify-between gap-2 sm:flex-nowrap">
        <div className="min-w-0 flex-1">
          <h3 className="text-sm font-semibold text-foreground [overflow-wrap:anywhere]">
            {t(mode === "export" ? m.exportHeading : m.importHeading)}
          </h3>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {t(mode === "export" ? m.exportSubtitle : m.importSubtitle)}
          </p>
        </div>
        <Button
          className="shrink-0"
          onClick={onBack}
          size="compact"
          tone="ghost"
          type="button"
        >
          <Icon icon={ArrowLeft01Icon} size={13} />
          {t(m.backToTemplates)}
        </Button>
      </div>

      {mode === "export" ? (
        <AgentPackageExportSection tenantId={tenantId} />
      ) : (
        <AgentPackageImportSection
          onImported={onImported}
          runtimeOverride={runtimeOverride}
          tenantId={tenantId}
        />
      )}
    </div>
  );
}

function AgentPackageExportSection({ tenantId }: { tenantId: string }) {
  const t = useT();
  const agentSelectId = useId();
  const { client } = useTeamHubRuntime();
  const identityQuery = useQuery(teamHubIdentityQueryOptions(client));
  const agentsQuery = useQuery(tenantAgentsQueryOptions(client, tenantId));
  const actors = Array.isArray(identityQuery.data?.actors)
    ? identityQuery.data.actors
    : [];
  const currentActorId = actors.find(
    (actor) => actor.tenant_id === tenantId,
  )?.id;
  const agentItems = Array.isArray(agentsQuery.data?.items)
    ? agentsQuery.data.items
    : [];
  const exportableAgents = agentItems.filter(
    (agent) => !currentActorId || agent.created_by?.id === currentActorId,
  );

  const [selectedAgentId, setSelectedAgentId] = useState("");
  const [includeMemory, setIncludeMemory] = useState(true);
  const [includeSkills, setIncludeSkills] = useState(true);
  const [includeSchedules, setIncludeSchedules] = useState(true);
  const [includeMcp, setIncludeMcp] = useState(true);
  const [tagline, setTagline] = useState("");
  const [demoPrompts, setDemoPrompts] = useState<string[]>(["", "", ""]);
  const [busy, setBusy] = useState(false);
  const [blocked, setBlocked] = useState<AgentPackageBlockedResponse | null>(
    null,
  );
  const [successFilename, setSuccessFilename] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const effectiveAgentId = exportableAgents.some(
    (agent) => agent.actor.id === selectedAgentId,
  )
    ? selectedAgentId
    : (exportableAgents[0]?.actor.id ?? "");

  async function handleExport() {
    if (!effectiveAgentId || busy) return;
    setBusy(true);
    setBlocked(null);
    setSuccessFilename(null);
    setErrorMessage(null);
    try {
      const cleanedTagline = tagline.trim();
      const cleanedPrompts = demoPrompts
        .map((item) => item.trim())
        .filter(Boolean)
        .slice(0, MAX_AGENT_PACKAGE_DEMO_PROMPTS);
      const exportOptions: AgentPackageExportOptions = {
        include_memory: includeMemory,
        include_skills: includeSkills,
        include_schedules: includeSchedules,
        include_mcp_servers: includeMcp,
        ...(cleanedTagline ? { tagline: cleanedTagline } : {}),
        ...(cleanedPrompts.length > 0 ? { demo_prompts: cleanedPrompts } : {}),
      };
      const outcome = await exportAgentPackage(
        client,
        tenantId,
        effectiveAgentId,
        exportOptions,
      );
      if (outcome.blocked) {
        setBlocked(outcome.response);
        return;
      }
      triggerPackageDownload(outcome.blob, outcome.filename);
      setSuccessFilename(outcome.filename);
    } catch (error) {
      setErrorMessage(
        error instanceof Error && error.message
          ? error.message
          : t(m.genericError),
      );
    } finally {
      setBusy(false);
    }
  }

  if (agentsQuery.isPending) {
    return (
      <p
        className="rounded-xl border border-border bg-muted/30 p-4 text-center text-xs text-muted-foreground"
        role="status"
      >
        {t(m.loadingAgents)}
      </p>
    );
  }

  if (agentsQuery.isError) {
    return (
      <div
        className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-(--app-status-danger-border) bg-(--app-status-danger-surface) p-3 text-xs text-(--app-status-danger-text) [overflow-wrap:anywhere]"
        role="alert"
      >
        <span>{t(m.loadAgentsError)}</span>
        <Button
          onClick={() => void agentsQuery.refetch()}
          size="compact"
          tone="secondary"
          type="button"
        >
          {t(commonMessages.retry)}
        </Button>
      </div>
    );
  }

  if (exportableAgents.length === 0) {
    return (
      <p className="rounded-xl border border-border bg-muted/40 p-4 text-center text-xs text-muted-foreground">
        {t(m.noExportableAgents)}
      </p>
    );
  }

  return (
    <div className="space-y-3">
      <div className="space-y-1 text-xs">
        <label
          className="block font-medium text-foreground"
          htmlFor={agentSelectId}
        >
          {t(m.selectAgentLabel)}
        </label>
        <Select
          aria-label={t(m.selectAgentLabel)}
          className="h-9 w-full rounded-lg border border-input bg-background px-2.5 text-xs hover:border-border-hover hover:bg-accent focus-visible:border-foreground/70 aria-expanded:border-foreground/70 aria-expanded:bg-accent"
          id={agentSelectId}
          onValueChange={(next) => {
            setSelectedAgentId(next);
            setBlocked(null);
            setSuccessFilename(null);
            setErrorMessage(null);
          }}
          value={effectiveAgentId}
          variant="field"
        >
          {exportableAgents.map((agent) => (
            <SelectItem key={agent.actor.id} value={agent.actor.id}>
              {agent.actor.display_name}
            </SelectItem>
          ))}
        </Select>
      </div>

      <div className="space-y-1.5 rounded-xl border border-border bg-muted/30 p-3 text-xs">
        {(
          [
            [includeMemory, setIncludeMemory, m.includeMemory],
            [includeSkills, setIncludeSkills, m.includeSkills],
            [includeSchedules, setIncludeSchedules, m.includeSchedules],
            [includeMcp, setIncludeMcp, m.includeMcp],
          ] as const
        ).map(([checked, setter, label]) => (
          <label
            className="flex cursor-pointer items-start gap-2 text-foreground"
            key={label.id}
          >
            <input
              checked={checked}
              className="mt-0.5 size-3.5 shrink-0 cursor-pointer rounded border-border accent-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onChange={(event) => setter(event.target.checked)}
              type="checkbox"
            />
            <span>{t(label)}</span>
          </label>
        ))}
      </div>

      <details className="rounded-xl border border-border bg-muted/20 p-3 text-xs">
        <summary className="cursor-pointer select-none font-medium text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
          {t(m.blindBoxExportToggle)}
        </summary>
        <div className="mt-2.5 space-y-2.5">
          <label className="block space-y-1">
            <span className="font-medium text-foreground">
              {t(m.taglineLabel)}
            </span>
            <input
              className="h-8 w-full rounded-lg border border-border bg-background px-2.5 text-xs text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              maxLength={MAX_AGENT_PACKAGE_TAGLINE_CHARS}
              onChange={(event) => setTagline(event.target.value)}
              placeholder={t(m.taglinePlaceholder)}
              type="text"
              value={tagline}
            />
          </label>
          <div className="space-y-1.5">
            <span className="block font-medium text-foreground">
              {t(m.demoPromptsLabel)}
            </span>
            {demoPrompts.map((value, idx) => (
              <input
                aria-label={t(m.demoPromptPlaceholder, { index: idx + 1 })}
                className="h-8 w-full rounded-lg border border-border bg-background px-2.5 text-xs text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                key={idx}
                maxLength={MAX_AGENT_PACKAGE_DEMO_PROMPT_CHARS}
                onChange={(event) => {
                  const next = [...demoPrompts];
                  next[idx] = event.target.value;
                  setDemoPrompts(next);
                }}
                placeholder={t(m.demoPromptPlaceholder, { index: idx + 1 })}
                type="text"
                value={value}
              />
            ))}
          </div>
        </div>
      </details>

      {blocked ? (
        <AgentPackageBlockedAlert mode="export" response={blocked} />
      ) : null}

      {successFilename ? (
        <p
          className="flex items-center gap-1.5 rounded-xl border border-[var(--app-status-success-border)] bg-[var(--app-status-success-surface)] px-3 py-2 text-xs text-[var(--app-status-success-text)] [overflow-wrap:anywhere]"
          role="status"
        >
          <Icon className="shrink-0" icon={CheckmarkCircle02Icon} size={14} />
          <span>{t(m.exportSuccess, { filename: successFilename })}</span>
        </p>
      ) : null}

      {errorMessage ? (
        <p
          className="text-xs text-(--app-status-danger-text) [overflow-wrap:anywhere]"
          role="alert"
        >
          {errorMessage}
        </p>
      ) : null}

      <div className="flex justify-end">
        <Button
          data-voice-risk="never"
          disabled={!effectiveAgentId || busy}
          onClick={() => void handleExport()}
          size="compact"
          tone="primary"
          type="button"
        >
          <Icon icon={Download01Icon} size={13} />
          {t(busy ? m.exportingAction : m.exportAction)}
        </Button>
      </div>
    </div>
  );
}

function AgentPackageImportSection({
  onImported,
  runtimeOverride,
  tenantId,
}: {
  onImported?: () => void;
  runtimeOverride?: AgentPackageRuntimeOverride;
  tenantId: string;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();

  const [file, setFile] = useState<File | null>(null);
  const [nameOverride, setNameOverride] = useState("");
  const [importMemory, setImportMemory] = useState(true);
  const [importMcp, setImportMcp] = useState(true);
  const [busyMode, setBusyMode] = useState<"preview" | "import" | null>(null);
  const [preview, setPreview] = useState<AgentPackageImportResponse | null>(
    null,
  );
  const [blocked, setBlocked] = useState<AgentPackageBlockedResponse | null>(
    null,
  );
  const [importedName, setImportedName] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const [trialOpen, setTrialOpen] = useState(false);
  const [trialInitialPrompt, setTrialInitialPrompt] = useState<string | null>(
    null,
  );

  function selectArchiveFile(picked: File | null) {
    setFile(picked);
    setPreview(null);
    setBlocked(null);
    setImportedName(null);
    setErrorMessage(null);
    setTrialOpen(false);
    setTrialInitialPrompt(null);
  }

  const hasRuntimeTarget = Boolean(
    runtimeOverride?.computerId &&
    runtimeOverride.workspaceGrantId &&
    runtimeOverride.runtimeType &&
    runtimeOverride.model,
  );

  async function runImport(dryRun: boolean) {
    if (!file || busyMode) return;
    setBusyMode(dryRun ? "preview" : "import");
    setBlocked(null);
    setErrorMessage(null);
    if (dryRun) {
      setPreview(null);
      setImportedName(null);
    }
    try {
      const outcome = await importAgentPackage(client, tenantId, {
        file,
        dryRun,
        name: nameOverride || undefined,
        computerId: runtimeOverride?.computerId,
        workspaceGrantId: runtimeOverride?.workspaceGrantId,
        runtimeType: runtimeOverride?.runtimeType,
        model: runtimeOverride?.model,
        reasoningEffort: runtimeOverride?.reasoningEffort,
        importMemory,
        importMcpServers: importMcp,
      });
      if (outcome.blocked) {
        setBlocked(outcome.response);
        return;
      }
      setPreview(outcome.response);
      if (!dryRun && outcome.response.imported_agent) {
        setImportedName(outcome.response.imported_agent.name);
        await queryClient.invalidateQueries({
          queryKey: tenantAgentsQueryKey(tenantId),
        });
        onImported?.();
      }
    } catch (error) {
      setErrorMessage(
        error instanceof Error && error.message
          ? error.message
          : t(m.genericError),
      );
    } finally {
      setBusyMode(null);
    }
  }

  return (
    <div className="space-y-3">
      <div
        className={cn(
          "space-y-2 rounded-xl border border-dashed p-3 text-xs transition-colors",
          dragActive
            ? "border-primary bg-primary/8"
            : "border-border bg-muted/20",
        )}
        onDragEnter={(event) => {
          event.preventDefault();
          setDragActive(true);
        }}
        onDragLeave={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node)) {
            setDragActive(false);
          }
        }}
        onDragOver={(event) => {
          event.preventDefault();
          setDragActive(true);
        }}
        onDrop={(event) => {
          event.preventDefault();
          setDragActive(false);
          const dropped = event.dataTransfer.files?.[0] ?? null;
          if (dropped) selectArchiveFile(dropped);
        }}
      >
        <label className="block space-y-1">
          <span className="font-medium text-foreground">
            {t(m.chooseFileLabel)}
          </span>
          <input
            accept=".zip,.linger-agent.zip,application/zip"
            aria-label={t(m.chooseFileLabel)}
            className="block w-full text-xs text-muted-foreground file:mr-2.5 file:rounded-lg file:border file:border-border file:bg-background file:px-2.5 file:py-1 file:text-xs file:font-medium file:text-foreground hover:file:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onClick={(event) => {
              event.currentTarget.value = "";
            }}
            onChange={(event) => {
              selectArchiveFile(event.target.files?.[0] ?? null);
            }}
            type="file"
          />
        </label>
        <p className="text-[11px] text-muted-foreground">
          {t(m.dropArchiveHint)}
        </p>
        {file ? (
          <p className="text-[11px] text-muted-foreground [overflow-wrap:anywhere]">
            {t(m.selectedFileLabel, { filename: file.name })}
          </p>
        ) : null}
      </div>

      <label className="block space-y-1 text-xs">
        <span className="font-medium text-foreground">
          {t(m.nameOverrideLabel)}
        </span>
        <input
          className="h-9 w-full rounded-lg border border-border bg-background px-2.5 text-xs text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          maxLength={120}
          onChange={(event) => setNameOverride(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (event.key === "Escape" && nameOverride) {
              event.preventDefault();
              event.stopPropagation();
              setNameOverride("");
            }
          }}
          placeholder={t(m.nameOverridePlaceholder)}
          type="text"
          value={nameOverride}
        />
      </label>

      <div className="space-y-1.5 text-xs">
        <label className="flex cursor-pointer items-start gap-2 text-foreground">
          <input
            checked={importMemory}
            className="mt-0.5 size-3.5 shrink-0 cursor-pointer rounded border-border accent-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onChange={(event) => setImportMemory(event.target.checked)}
            type="checkbox"
          />
          <span>{t(m.importMemoryOption)}</span>
        </label>
        <label className="flex cursor-pointer items-start gap-2 text-foreground">
          <input
            checked={importMcp}
            className="mt-0.5 size-3.5 shrink-0 cursor-pointer rounded border-border accent-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onChange={(event) => setImportMcp(event.target.checked)}
            type="checkbox"
          />
          <span>{t(m.importMcpOption)}</span>
        </label>
      </div>

      <p className="text-[11px] text-muted-foreground">
        {t(hasRuntimeTarget ? m.runtimeReadyHint : m.runtimeMissingHint)}
      </p>

      {blocked ? (
        <AgentPackageBlockedAlert mode="import" response={blocked} />
      ) : null}

      {preview ? (
        <div
          className="space-y-2.5 rounded-xl border border-border bg-muted/35 p-3 text-xs"
          data-testid="agent-package-import-plan"
        >
          <div>
            <p className="font-semibold text-foreground [overflow-wrap:anywhere]">
              {preview.manifest.name}
            </p>
            {preview.manifest.tagline ? (
              <p className="mt-0.5 text-xs text-foreground/90 [overflow-wrap:anywhere]">
                {preview.manifest.tagline}
              </p>
            ) : null}
            <p className="text-[11px] tabular-nums text-muted-foreground">
              {t(m.planMetaSummary, {
                version: preview.manifest.schema_version,
                skills: preview.manifest.skills.length,
                schedules: preview.manifest.schedules_count,
                mcps: preview.manifest.mcp_servers_count,
              })}
            </p>
          </div>

          <div
            className="space-y-2 rounded-lg border border-primary/25 bg-app-surface p-2.5"
            data-testid="agent-package-blind-box-card"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <p className="text-[11px] font-medium text-primary">
                  {t(m.blindBoxCardEyebrow)}
                </p>
                <p className="text-[11px] text-muted-foreground">
                  {t(m.trySandboxHint)}
                </p>
              </div>
              <Button
                data-testid="agent-package-open-trial-button"
                disabled={!file || busyMode !== null}
                onClick={() => {
                  setTrialInitialPrompt(null);
                  setTrialOpen(true);
                }}
                size="compact"
                tone="secondary"
                type="button"
              >
                <Icon icon={SparklesIcon} size={13} />
                {t(m.trySandboxAction)}
              </Button>
            </div>
            <div className="space-y-1">
              <p className="text-[10px] font-medium text-muted-foreground">
                {t(m.blindBoxStarterHeading)}
              </p>
              <div className="flex flex-wrap gap-1">
                {(preview.manifest.demo_prompts &&
                preview.manifest.demo_prompts.length > 0
                  ? preview.manifest.demo_prompts.slice(
                      0,
                      MAX_AGENT_PACKAGE_DEMO_PROMPTS,
                    )
                  : [t(m.trialDefaultPrompt1), t(m.trialDefaultPrompt2)]
                ).map((prompt, idx) => (
                  <button
                    className="max-w-full rounded-full border border-border bg-muted/35 px-2.5 py-0.5 text-left text-[11px] text-foreground transition-colors hover:border-border-hover hover:bg-muted/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [overflow-wrap:anywhere]"
                    key={`${prompt}-${idx}`}
                    onClick={() => {
                      setTrialInitialPrompt(prompt);
                      setTrialOpen(true);
                    }}
                    type="button"
                  >
                    {prompt}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {preview.plan.comes.length > 0 ? (
            <div>
              <p className="font-medium text-foreground">
                {t(m.planComesHeading)}
              </p>
              <ul className="mt-1 space-y-0.5 text-[11px] text-muted-foreground">
                {preview.plan.comes.map((item, idx) => (
                  <li
                    className="[overflow-wrap:anywhere]"
                    key={`${item.kind}-${item.name}-${idx}`}
                  >
                    <span className="font-medium text-foreground">
                      {item.name}
                    </span>
                    {item.detail ? ` — ${item.detail}` : ""}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          {preview.plan.stripped.length > 0 ? (
            <div>
              <p className="font-medium text-foreground">
                {t(m.planStrippedHeading)}
              </p>
              <ul className="mt-1 space-y-0.5 text-[11px] text-muted-foreground">
                {preview.plan.stripped.map((item, idx) => (
                  <li
                    className="[overflow-wrap:anywhere]"
                    key={`${item.kind}-${item.name}-${idx}`}
                  >
                    <span className="font-medium text-foreground">
                      {item.name}
                    </span>
                    {` — ${item.reason}`}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          {preview.plan.required_connectors.length > 0 ? (
            <div>
              <p className="font-medium text-foreground">
                {t(m.planConnectorsHeading)}
              </p>
              <div className="mt-1 flex flex-wrap gap-1">
                {preview.plan.required_connectors.map((conn) => (
                  <span
                    className="max-w-full break-all rounded-md border border-border bg-background px-1.5 py-0.5 font-mono text-[11px]"
                    key={conn}
                  >
                    {conn}
                  </span>
                ))}
              </div>
            </div>
          ) : null}

          {preview.plan.warnings.length > 0 ? (
            <div>
              <p className="font-medium text-foreground">
                {t(m.planWarningsHeading)}
              </p>
              <ul className="mt-1 list-disc space-y-0.5 pl-4 text-[11px] text-(--app-status-warning-text)">
                {preview.plan.warnings.map((warning, idx) => (
                  <li
                    className="[overflow-wrap:anywhere]"
                    key={`${warning}-${idx}`}
                  >
                    {warning}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      ) : null}

      {importedName ? (
        <p
          className="flex items-center gap-1.5 rounded-xl border border-(--app-status-success-border) bg-(--app-status-success-surface) px-3 py-2 text-xs text-(--app-status-success-text) [overflow-wrap:anywhere]"
          role="status"
        >
          <Icon className="shrink-0" icon={CheckmarkCircle02Icon} size={14} />
          <span>{t(m.importSuccess, { name: importedName })}</span>
        </p>
      ) : null}

      {errorMessage ? (
        <p
          className="text-xs text-(--app-status-danger-text) [overflow-wrap:anywhere]"
          role="alert"
        >
          {errorMessage}
        </p>
      ) : null}

      <div className="flex flex-wrap justify-end gap-2">
        <Button
          data-voice-risk="never"
          disabled={!file || busyMode !== null}
          onClick={() => void runImport(true)}
          size="compact"
          tone="secondary"
          type="button"
        >
          {t(busyMode === "preview" ? m.previewingAction : m.previewAction)}
        </Button>
        {!preview ? (
          <Button
            data-testid="agent-package-quick-trial-button"
            data-voice-risk="never"
            disabled={!file || busyMode !== null || Boolean(blocked)}
            onClick={() => {
              setTrialInitialPrompt(null);
              setTrialOpen(true);
            }}
            size="compact"
            tone="secondary"
            type="button"
          >
            <Icon icon={SparklesIcon} size={13} />
            {t(m.trySandboxAction)}
          </Button>
        ) : null}
        <Button
          data-voice-risk="never"
          disabled={!file || !hasRuntimeTarget || busyMode !== null}
          onClick={() => void runImport(false)}
          size="compact"
          tone="primary"
          type="button"
        >
          <Icon icon={Upload01Icon} size={13} />
          {t(busyMode === "import" ? m.importingAction : m.confirmImportAction)}
        </Button>
      </div>

      {trialOpen && file ? (
        <AgentPackageTrialModal
          canImport={hasRuntimeTarget}
          file={file}
          initialManifest={preview?.manifest ?? null}
          initialPrompt={trialInitialPrompt}
          onClose={() => {
            setTrialOpen(false);
            setTrialInitialPrompt(null);
          }}
          onConfirmImport={() => {
            setTrialOpen(false);
            setTrialInitialPrompt(null);
            void runImport(false);
          }}
          tenantId={tenantId}
        />
      ) : null}
    </div>
  );
}
