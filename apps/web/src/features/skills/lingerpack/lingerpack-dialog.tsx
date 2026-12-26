import {
  Alert02Icon,
  Download01Icon,
  ShieldCheckIcon,
  Upload04Icon,
} from "@hugeicons/core-free-icons";
import { useMemo, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import {
  SegmentedTabs,
  type SegmentedTab,
} from "@/components/ui/segmented-tabs";
import { showToast } from "@/components/ui/toast-store";
import {
  upsertCustomFillInTemplates,
  useCustomFillInTemplates,
  type CustomFillInTemplate,
} from "@/features/rooms/chat/fill-in-templates-lingerx/custom-templates-store";
import type { TeamHubTenantAgent } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";

import { lingerpackV1Messages as m } from "./lingerpack-v1.messages";
import {
  exportSanitizedLingerPack,
  inspectLingerPackJson,
  LINGERPACK_MAX_BYTES,
  type ExportLingerPackResult,
  type LingerPackV1,
} from "./lingerpack-v1-model";

type BlueprintDialogTab = "import" | "export";

export interface LingerPackDialogProps {
  readonly agents: readonly TeamHubTenantAgent[];
  readonly initialTab?: BlueprintDialogTab;
  readonly onClose: () => void;
  readonly onImportPack?: (pack: LingerPackV1) => Promise<void> | void;
}

function downloadJsonFile(filename: string, content: string): void {
  const blob = new Blob([content], { type: "application/json;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

/**
 * Pure declarative `.lingerpack.json` Import & Export dialog (#46).
 * Reuses `#2004`'s explicit trust-review confirmation pattern on import and
 * runs client-side dual-layer redaction verification on export.
 */
export default function LingerPackDialog({
  agents,
  initialTab = "import",
  onClose,
  onImportPack,
}: LingerPackDialogProps) {
  const t = useT();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const customTemplates = useCustomFillInTemplates();

  const [activeTab, setActiveTab] = useState<BlueprintDialogTab>(initialTab);
  const [rawImportJson, setRawImportJson] = useState("");
  const [trustConfirmed, setTrustConfirmed] = useState(false);
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [showSampleChecks, setShowSampleChecks] = useState(false);

  // Export state
  const [selectedAgentId, setSelectedAgentId] = useState<string>(
    () => agents[0]?.actor.id ?? "",
  );
  const [packName, setPackName] = useState<string>(
    () => agents[0]?.actor.display_name ?? "",
  );
  const [authorLabel, setAuthorLabel] = useState("workspace-author");
  const [includeTemplates, setIncludeTemplates] = useState(true);
  const [includeRules, setIncludeRules] = useState(true);
  const [exportResult, setExportResult] =
    useState<ExportLingerPackResult | null>(null);

  const inspection = useMemo(
    () => (rawImportJson.trim() ? inspectLingerPackJson(rawImportJson) : null),
    [rawImportJson],
  );

  const tabs: readonly SegmentedTab<BlueprintDialogTab>[] = [
    { id: "import", label: t(m.tabImport) },
    { id: "export", label: t(m.tabExport) },
  ];

  const hasPersistedImport = Boolean(onImportPack);
  const templateCount = inspection?.pack?.fill_in_templates.length ?? 0;
  const sessionBlockedNoTemplates = !hasPersistedImport && templateCount === 0;

  async function handleFileSelected(file: File | null | undefined) {
    if (!file) return;
    if (file.size > LINGERPACK_MAX_BYTES) {
      setRawImportJson("");
      setTrustConfirmed(false);
      setShowSampleChecks(false);
      setImportError(
        t(m.importFileTooLargeError, {
          maxKiB: Math.round(LINGERPACK_MAX_BYTES / 1024),
        }),
      );
      if (fileInputRef.current) fileInputRef.current.value = "";
      return;
    }
    const text = await file.text();
    setRawImportJson(text);
    setTrustConfirmed(false);
    setImportError(null);
    setShowSampleChecks(false);
  }

  async function handleConfirmImport() {
    if (!inspection?.ok || !inspection.safeToImport || !inspection.pack) return;
    if (!trustConfirmed || importing || sessionBlockedNoTemplates) return;
    setImporting(true);
    setImportError(null);
    try {
      const pack = inspection.pack;
      const incomingTemplates: CustomFillInTemplate[] =
        pack.fill_in_templates.map((item) => ({
          body: item.body,
          icon: item.icon ?? "doc",
          id: item.id,
          sourcePackName: pack.name,
          title: item.title,
        }));
      if (incomingTemplates.length > 0) {
        upsertCustomFillInTemplates(incomingTemplates);
      }
      await onImportPack?.(pack);
      showToast({
        message: hasPersistedImport
          ? t(m.importSuccessToast, {
              templates: incomingTemplates.length,
            })
          : t(m.importSuccessSessionOnlyToast, {
              templates: incomingTemplates.length,
            }),
        tone: "success",
      });
      onClose();
    } catch {
      setImportError(t(m.importFailedError));
    } finally {
      setImporting(false);
    }
  }

  function handleBuildSanitizedExport() {
    const selectedAgent =
      agents.find((item) => item.actor.id === selectedAgentId) ?? agents[0];
    if (!selectedAgent) return;
    const skillRefs = (selectedAgent.skill_bindings ?? []).map((binding) => ({
      required: true,
      skill_slug: binding.skill_id,
    }));
    const result = exportSanitizedLingerPack({
      authorLabel,
      description:
        selectedAgent.description ||
        `Declarative blueprint for ${selectedAgent.actor.display_name}`,
      displayName: selectedAgent.actor.display_name,
      fillInTemplates: includeTemplates ? customTemplates : [],
      modelHint: selectedAgent.runtime?.model,
      name: packName.trim() || selectedAgent.actor.display_name,
      packId: packName.trim() || selectedAgent.actor.display_name,
      roleSummary:
        selectedAgent.description || selectedAgent.actor.display_name,
      ...(includeRules
        ? {
            rulesInstructions:
              "Process dropped files in Inbox/ and save the final summary to Outbox/.",
          }
        : {}),
      sampleChecks: [],
      skillRefs,
      systemPrompt:
        selectedAgent.instructions ||
        "Follow workspace instructions carefully.",
    });
    setExportResult(result);
  }

  const promptBytes = inspection?.pack
    ? new TextEncoder().encode(inspection.pack.persona.system_prompt).byteLength
    : 0;

  return (
    <ModalDialog
      className="max-w-2xl"
      onClose={onClose}
      size="lg"
      title={t(m.dialogTitle)}
    >
      <div
        className="flex flex-col gap-4 px-5 pb-5 pt-2 text-xs"
        data-testid="lingerpack-dialog"
      >
        <SegmentedTabs
          items={tabs}
          label={t(m.dialogTitle)}
          onChange={(next) => setActiveTab(next)}
          value={activeTab}
        />

        {activeTab === "import" ? (
          <div className="space-y-3" data-testid="lingerpack-import-panel">
            <div className="flex flex-col gap-2 rounded-xl border border-dashed border-border bg-muted/20 p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <p className="font-semibold text-foreground">
                    {t(m.importDropTitle)}
                  </p>
                  <p className="mt-0.5 text-[11px] text-muted-foreground">
                    {t(m.importDropHint)}
                  </p>
                </div>
                <input
                  accept=".json,.lingerpack.json,application/json"
                  className="hidden"
                  data-testid="lingerpack-file-input"
                  onChange={(event) =>
                    void handleFileSelected(event.target.files?.[0])
                  }
                  ref={fileInputRef}
                  type="file"
                />
                <Button
                  onClick={() => fileInputRef.current?.click()}
                  size="compact"
                  tone="secondary"
                  type="button"
                >
                  <Icon icon={Upload04Icon} size={13} />
                  {t(m.importChooseFile)}
                </Button>
              </div>
              <label className="space-y-1">
                <span className="text-[11px] font-medium text-muted-foreground">
                  {t(m.importPasteLabel)}
                </span>
                <textarea
                  className="min-h-24 w-full rounded-lg border border-border bg-background p-2 font-mono text-[11px] text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  data-testid="lingerpack-json-textarea"
                  onChange={(event) => {
                    setRawImportJson(event.target.value);
                    setTrustConfirmed(false);
                    setImportError(null);
                    setShowSampleChecks(false);
                  }}
                  placeholder={t(m.importPastePlaceholder)}
                  rows={4}
                  value={rawImportJson}
                />
              </label>
            </div>

            {inspection && (!inspection.ok || !inspection.safeToImport) ? (
              <div
                className="space-y-1.5 rounded-xl border border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)] p-3 text-[var(--app-status-danger-text)]"
                data-testid="lingerpack-audit-blocked"
                role="alert"
              >
                <div className="flex items-center gap-1.5 font-semibold">
                  <Icon icon={Alert02Icon} size={14} />
                  <span>{t(m.auditBlockedTitle)}</span>
                </div>
                <ul className="list-disc space-y-0.5 pl-4 text-[11px]">
                  {inspection.errors.slice(0, 5).map((err, idx) => (
                    <li key={idx}>{err}</li>
                  ))}
                  {inspection.residualFindings
                    .slice(0, 5)
                    .map((finding, idx) => (
                      <li key={`f-${idx}`}>
                        {finding.category} ({finding.field})
                      </li>
                    ))}
                </ul>
              </div>
            ) : null}

            {inspection?.ok && inspection.safeToImport && inspection.pack ? (
              <section
                className="space-y-3 rounded-xl border border-border bg-muted/25 p-3.5"
                data-testid="lingerpack-audit-card"
              >
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="inline-flex items-center gap-1 rounded-full bg-[var(--app-status-success-surface)] px-2 py-0.5 text-[10px] font-medium text-[var(--app-status-success-text)]">
                    <Icon icon={ShieldCheckIcon} size={11} />
                    {t(m.auditSafeBadge)}
                  </span>
                  <span className="inline-flex items-center rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-foreground">
                    {t(m.auditDraftOnlyBadge)}
                  </span>
                  <span className="inline-flex items-center rounded-full bg-[var(--app-status-success-surface)] px-2 py-0.5 text-[10px] font-medium text-[var(--app-status-success-text)]">
                    {t(m.auditZeroSecretsBadge)}
                  </span>
                  {inspection.pack.verification_seal.total > 0 ? (
                    <span className="inline-flex items-center rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium tabular-nums text-muted-foreground">
                      {t(m.auditRehearsalSeal, {
                        passed: inspection.pack.verification_seal.passed,
                        total: inspection.pack.verification_seal.total,
                      })}
                    </span>
                  ) : null}
                </div>

                <div className="space-y-1">
                  <p className="text-sm font-semibold text-foreground">
                    {inspection.pack.name}
                  </p>
                  {inspection.pack.description ? (
                    <p className="text-muted-foreground">
                      {inspection.pack.description}
                    </p>
                  ) : null}
                </div>

                <ul className="space-y-1 text-[11px] text-foreground">
                  <li>
                    {t(m.auditSummaryPersona)}:{" "}
                    <span className="font-medium">
                      {inspection.pack.persona.display_name}
                    </span>{" "}
                    (
                    {t(m.auditSummaryPromptBytes, {
                      bytes: promptBytes,
                    })}
                    )
                  </li>
                  <li>
                    {t(m.auditSummaryTemplates, {
                      count: inspection.pack.fill_in_templates.length,
                    })}
                  </li>
                  <li>
                    {t(m.auditSummarySkills, {
                      count: inspection.pack.skill_refs.length,
                    })}
                  </li>
                  {inspection.pack.rules_template ? (
                    <li>{t(m.auditSummaryRulesOff)}</li>
                  ) : null}
                  {inspection.pack.sample_checks.length > 0 ? (
                    <li className="flex flex-wrap items-center gap-2">
                      <span>
                        {t(m.auditSummaryChecks, {
                          count: inspection.pack.sample_checks.length,
                        })}
                      </span>
                      <Button
                        aria-expanded={showSampleChecks}
                        data-testid="lingerpack-sample-preview-btn"
                        data-voice-close={showSampleChecks ? "" : undefined}
                        onClick={() => setShowSampleChecks((prev) => !prev)}
                        size="compact"
                        tone="secondary"
                        type="button"
                      >
                        {showSampleChecks
                          ? t(m.auditHideSampleChecks)
                          : t(m.auditViewSampleChecks)}
                      </Button>
                    </li>
                  ) : null}
                </ul>

                {showSampleChecks &&
                inspection.pack.sample_checks.length > 0 ? (
                  <div
                    className="space-y-1.5 rounded-lg border border-border/70 bg-background/80 p-2.5 text-[11px]"
                    data-testid="lingerpack-sample-checks-list"
                  >
                    <p className="text-[10px] font-medium text-muted-foreground">
                      {t(m.auditSampleChecksNote)}
                    </p>
                    <ul className="space-y-1.5">
                      {inspection.pack.sample_checks.map((chk) => (
                        <li
                          className="rounded-md bg-muted/40 p-2 text-foreground"
                          key={chk.name}
                        >
                          <p className="font-semibold">{chk.name}</p>
                          <p className="mt-0.5 text-muted-foreground">
                            {chk.input}
                          </p>
                          <p className="mt-0.5 font-mono text-[10px] text-muted-foreground">
                            expected: {chk.expected_contains.join(", ")}
                            {chk.forbidden_contains?.length
                              ? ` · forbidden: ${chk.forbidden_contains.join(", ")}`
                              : ""}
                          </p>
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}

                {sessionBlockedNoTemplates ? (
                  <p
                    className="rounded-lg border border-border bg-background/80 p-2.5 text-[11px] leading-4 text-muted-foreground"
                    data-testid="lingerpack-session-no-templates"
                    role="status"
                  >
                    {t(m.sessionNoTemplatesNotice)}
                  </p>
                ) : (
                  /* Explicit #2004-style Trust Confirmation Gate */
                  <label className="flex cursor-pointer items-start gap-2 rounded-lg border border-border bg-background/80 p-2.5 text-[11px] leading-4 text-foreground">
                    <input
                      checked={trustConfirmed}
                      className="mt-0.5"
                      data-testid="lingerpack-trust-checkbox"
                      onChange={(event) =>
                        setTrustConfirmed(event.target.checked)
                      }
                      type="checkbox"
                    />
                    <span>
                      {hasPersistedImport
                        ? t(m.trustConfirmCheckbox)
                        : t(m.trustConfirmSessionOnlyCheckbox, {
                            count: templateCount,
                          })}
                    </span>
                  </label>
                )}
              </section>
            ) : null}

            {importError ? (
              <p
                className="text-[11px] text-[var(--app-status-danger-text)]"
                role="alert"
              >
                {importError}
              </p>
            ) : null}

            <div className="flex items-center justify-end gap-2">
              <Button
                data-voice-close=""
                onClick={onClose}
                size="compact"
                tone="ghost"
                type="button"
              >
                {t(m.closeAction)}
              </Button>
              <Button
                data-testid="lingerpack-confirm-import-btn"
                data-voice-risk="confirm"
                disabled={
                  !inspection?.ok ||
                  !inspection.safeToImport ||
                  !trustConfirmed ||
                  importing ||
                  sessionBlockedNoTemplates
                }
                loading={importing}
                onClick={() => void handleConfirmImport()}
                size="compact"
                tone="primary"
                type="button"
              >
                {hasPersistedImport
                  ? t(m.importConfirmAction)
                  : t(m.importConfirmSessionOnlyAction)}
              </Button>
            </div>
          </div>
        ) : (
          <div className="space-y-3" data-testid="lingerpack-export-panel">
            {agents.length === 0 ? (
              <p className="rounded-lg bg-muted/40 p-3 text-muted-foreground">
                {t(m.exportNoAgents)}
              </p>
            ) : (
              <>
                <label className="block space-y-1">
                  <span className="text-[11px] font-medium text-muted-foreground">
                    {t(m.exportAgentLabel)}
                  </span>
                  <select
                    className="w-full rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs text-foreground"
                    data-testid="lingerpack-export-agent-select"
                    onChange={(event) => {
                      const nextId = event.target.value;
                      setSelectedAgentId(nextId);
                      const found = agents.find((a) => a.actor.id === nextId);
                      if (found) setPackName(found.actor.display_name);
                      setExportResult(null);
                    }}
                    value={selectedAgentId}
                  >
                    {agents.map((agent) => (
                      <option key={agent.actor.id} value={agent.actor.id}>
                        {agent.actor.display_name}
                      </option>
                    ))}
                  </select>
                </label>

                <div className="grid gap-2.5 sm:grid-cols-2">
                  <label className="space-y-1">
                    <span className="text-[11px] font-medium text-muted-foreground">
                      {t(m.exportPackNameLabel)}
                    </span>
                    <input
                      className="w-full rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs text-foreground"
                      maxLength={120}
                      onChange={(event) => {
                        setPackName(event.target.value);
                        setExportResult(null);
                      }}
                      type="text"
                      value={packName}
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-[11px] font-medium text-muted-foreground">
                      {t(m.exportAuthorLabel)}
                    </span>
                    <input
                      className="w-full rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs text-foreground"
                      maxLength={80}
                      onChange={(event) => {
                        setAuthorLabel(event.target.value);
                        setExportResult(null);
                      }}
                      type="text"
                      value={authorLabel}
                    />
                  </label>
                </div>

                <div className="space-y-1.5">
                  <label className="flex items-center gap-2 text-[11px] text-foreground">
                    <input
                      checked={includeTemplates}
                      onChange={(event) => {
                        setIncludeTemplates(event.target.checked);
                        setExportResult(null);
                      }}
                      type="checkbox"
                    />
                    <span>
                      {t(m.exportIncludeTemplates, {
                        count: customTemplates.length,
                      })}
                    </span>
                  </label>
                  <label className="flex items-center gap-2 text-[11px] text-foreground">
                    <input
                      checked={includeRules}
                      onChange={(event) => {
                        setIncludeRules(event.target.checked);
                        setExportResult(null);
                      }}
                      type="checkbox"
                    />
                    <span>{t(m.exportIncludeRules)}</span>
                  </label>
                </div>

                {exportResult ? (
                  exportResult.ok ? (
                    <div
                      className="space-y-2 rounded-xl border border-border bg-muted/25 p-3"
                      data-testid="lingerpack-export-preview"
                    >
                      <p className="flex items-center gap-1.5 text-[11px] font-medium text-[var(--app-status-success-text)]">
                        <Icon icon={ShieldCheckIcon} size={13} />
                        {exportResult.redactionSummary.totalRedactions > 0
                          ? t(m.exportRedactionSummary, {
                              count:
                                exportResult.redactionSummary.totalRedactions,
                              fields:
                                exportResult.redactionSummary
                                  .redactedFieldsCount,
                            })
                          : t(m.exportCleanSummary)}
                      </p>
                      <pre className="max-h-44 overflow-auto rounded-lg border border-border/70 bg-background p-2 font-mono text-[10px] leading-4 text-foreground">
                        {exportResult.jsonText}
                      </pre>
                    </div>
                  ) : (
                    <p
                      className="rounded-lg border border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)] p-2.5 text-[11px] text-[var(--app-status-danger-text)]"
                      role="alert"
                    >
                      {t(m.exportBlockedError)}
                    </p>
                  )
                ) : null}

                <div className="flex items-center justify-end gap-2">
                  <Button
                    data-voice-close=""
                    onClick={onClose}
                    size="compact"
                    tone="ghost"
                    type="button"
                  >
                    {t(m.closeAction)}
                  </Button>
                  <Button
                    data-testid="lingerpack-export-preview-btn"
                    onClick={handleBuildSanitizedExport}
                    size="compact"
                    tone="secondary"
                    type="button"
                  >
                    {t(m.exportPreviewAction)}
                  </Button>
                  {exportResult?.ok ? (
                    <Button
                      data-testid="lingerpack-export-download-btn"
                      onClick={() =>
                        downloadJsonFile(
                          `${exportResult.pack.pack_id}.lingerpack.json`,
                          exportResult.jsonText,
                        )
                      }
                      size="compact"
                      tone="primary"
                      type="button"
                    >
                      <Icon icon={Download01Icon} size={13} />
                      {t(m.exportDownloadAction)}
                    </Button>
                  ) : null}
                </div>
              </>
            )}
          </div>
        )}
      </div>
    </ModalDialog>
  );
}
