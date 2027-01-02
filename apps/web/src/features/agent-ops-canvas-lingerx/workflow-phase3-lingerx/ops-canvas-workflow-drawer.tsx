import {
  Cancel01Icon,
  CheckmarkCircle02Icon,
} from "@hugeicons/core-free-icons";
import { useEffect, useId, useRef } from "react";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { opsCanvasPhase3Messages as p3 } from "./ops-canvas-phase3.messages";
import {
  UNBOUND_VALUE,
  useWorkflowDrawerController,
  type OpsCanvasWorkflowDrawerProps,
} from "./ops-canvas-workflow-drawer-state";
import { WorkflowExportPanel } from "./ops-canvas-workflow-export-panel";
import { WorkflowImportPanel } from "./ops-canvas-workflow-import-panel";
import {
  OPS_CANVAS_WORKFLOW_MAX_BYTES,
  canApplyWorkflowDiff,
  utf8ByteLength,
} from "./ops-canvas-workflow-model";
import {
  downloadWorkflowYamlFile,
  sanitizeWorkflowDownloadFilename,
} from "./ops-canvas-workflow-queries";

export type { OpsCanvasWorkflowDrawerProps } from "./ops-canvas-workflow-drawer-state";

/**
 * Lazy-loaded `.linger-workflow.yaml` workbench drawer:
 * - Export current Ops Canvas workflow template with deterministic formatting.
 * - Validate & compute risk-tiered Diff against current canvas.
 * - Gate `elevated` risk updates behind mandatory explicit human confirmation.
 * - Preview (`dryRun: true`) or atomically apply (`dryRun: false`) with idempotency.
 */
export default function OpsCanvasWorkflowDrawer({
  nodes,
  onClose,
  onImportApplied,
  projectedById,
  readOnly,
  simple,
  tenantId,
}: OpsCanvasWorkflowDrawerProps) {
  const t = useT();
  const titleId = useId();
  const tabsId = useId();
  const yamlFieldId = useId();
  const replaceToggleId = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const previousFocus =
      typeof document !== "undefined" &&
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    const dialogEl = dialogRef.current;
    if (dialogEl && !dialogEl.contains(document.activeElement)) {
      dialogEl.focus();
    }
    return () => {
      if (
        previousFocus &&
        previousFocus.isConnected &&
        typeof previousFocus.focus === "function"
      ) {
        previousFocus.focus();
      }
    };
  }, []);

  const {
    bindableOptionSet,
    bindableOptions,
    dispatchImport,
    exportCopied,
    exportData,
    exportError,
    exportPreviewOpen,
    exporting,
    handleChangeYaml,
    handleCopyYaml,
    handleFileChange,
    handleRunImport,
    handleValidateAndDiff,
    importMutation,
    importState,
    localNotice,
    rotateOperationId,
    runExport,
    setExportPreviewOpen,
    setLocalNotice,
    setTab,
    tab,
  } = useWorkflowDrawerController({
    nodes,
    onClose,
    onImportApplied,
    projectedById,
    readOnly,
    simple,
    tenantId,
  });

  const draftBytes = utf8ByteLength(importState.yamlDraft);
  const draftOverLimit = draftBytes > OPS_CANVAS_WORKFLOW_MAX_BYTES;
  const applyAllowed =
    !readOnly &&
    importState.checkedYaml === importState.yamlDraft &&
    Boolean(importState.validateResult?.valid) &&
    canApplyWorkflowDiff(
      importState.diffResult,
      importState.elevatedConfirmed,
    ) &&
    !importMutation.isPending &&
    !importState.checking;

  return (
    <dialog
      aria-labelledby={titleId}
      aria-modal="false"
      className="pointer-events-auto absolute right-4 top-16 z-40 m-0 flex max-w-[calc(100%-2rem)] flex-col overflow-hidden rounded-2xl border border-app-border-strong bg-app-surface/95 text-app-ink shadow-xl backdrop-blur-md focus:outline-none"
      data-testid="ops-canvas-workflow-drawer"
      data-voice-closable="true"
      open
      ref={dialogRef}
      style={{
        left: "auto",
        maxHeight: "calc(100% - 5.5rem)",
        width: "28rem",
      }}
      tabIndex={-1}
    >
      <div className="flex items-start justify-between gap-2 border-b border-border px-4 py-3">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold text-app-ink" id={titleId}>
            {t(p3.drawerTitle)}
          </h2>
          <p className="mt-0.5 text-2xs leading-4 text-app-muted">
            {t(p3.drawerSubtitle)}
          </p>
        </div>
        <button
          aria-label={t(p3.drawerCloseAria)}
          className="inline-flex size-7 shrink-0 items-center justify-center rounded-lg text-app-muted hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          data-testid="ops-canvas-workflow-drawer-close"
          data-voice-close=""
          disabled={importMutation.isPending}
          onClick={onClose}
          type="button"
        >
          <Icon icon={Cancel01Icon} size={14} />
        </button>
      </div>

      <div className="border-b border-border px-4 py-2">
        <div
          aria-label={t(p3.drawerTitle)}
          className="grid grid-cols-2 gap-1 rounded-xl border border-border bg-app-surface-soft p-1"
          role="tablist"
        >
          {(["export", "import"] as const).map((key) => (
            <button
              aria-controls={`${tabsId}-panel-${key}`}
              aria-selected={tab === key}
              className={cn(
                "rounded-lg px-2.5 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                tab === key
                  ? "bg-app-surface text-app-ink shadow-xs"
                  : "text-app-muted hover:text-app-ink",
              )}
              data-testid={`ops-canvas-workflow-tab-${key}`}
              data-voice-readonly=""
              id={`${tabsId}-tab-${key}`}
              key={key}
              onClick={() => setTab(key)}
              role="tab"
              type="button"
            >
              {t(key === "export" ? p3.tabExport : p3.tabImport)}
            </button>
          ))}
        </div>
      </div>

      <div
        aria-labelledby={`${tabsId}-tab-${tab}`}
        className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-3"
        id={`${tabsId}-panel-${tab}`}
        role="tabpanel"
      >
        {localNotice ? (
          <div
            className="flex items-center gap-2 rounded-xl border border-(--app-status-success-border) bg-(--app-status-success-surface) px-3 py-2 text-xs text-(--app-status-success-text)"
            data-testid="ops-canvas-workflow-local-notice"
            role="status"
          >
            <Icon className="shrink-0" icon={CheckmarkCircle02Icon} size={14} />
            <span className="min-w-0 flex-1 break-words">{localNotice}</span>
          </div>
        ) : null}

        {tab === "export" ? (
          <WorkflowExportPanel
            copied={exportCopied}
            exportData={exportData}
            exportError={exportError}
            exporting={exporting}
            onCopy={handleCopyYaml}
            onDownload={() => {
              if (
                !exportData ||
                typeof exportData.yaml !== "string" ||
                !exportData.yaml.trim()
              ) {
                return;
              }
              const safeFilename = sanitizeWorkflowDownloadFilename(
                exportData.filename,
              );
              if (downloadWorkflowYamlFile(exportData.yaml, safeFilename)) {
                setLocalNotice(
                  t(p3.exportNoticeDownloaded, {
                    filename: safeFilename,
                  }),
                );
              }
            }}
            onRefresh={runExport}
            onTogglePreview={() => setExportPreviewOpen((open) => !open)}
            previewOpen={exportPreviewOpen}
            simple={simple}
          />
        ) : (
          <WorkflowImportPanel
            applyAllowed={applyAllowed}
            bindableOptionSet={bindableOptionSet}
            bindableOptions={bindableOptions}
            draftBytes={draftBytes}
            draftOverLimit={draftOverLimit}
            dryRunPending={
              importMutation.isPending &&
              importMutation.variables?.body.dryRun === true
            }
            fileInputRef={fileInputRef}
            importing={importMutation.isPending}
            liveApplyPending={
              importMutation.isPending &&
              importMutation.variables?.body.dryRun === false
            }
            onChangeBinding={(stepId, nextVal) => {
              rotateOperationId();
              const chosen =
                nextVal === UNBOUND_VALUE
                  ? null
                  : (bindableOptions.find((opt) => opt.key === nextVal)
                      ?.source ?? null);
              dispatchImport({ source: chosen, stepId, type: "set_binding" });
            }}
            onChangeYaml={handleChangeYaml}
            onElevatedConfirmedChange={(confirmed) =>
              dispatchImport({ confirmed, type: "set_elevated_confirmed" })
            }
            onFileChange={handleFileChange}
            onReplaceExistingChange={(replaceExisting) => {
              rotateOperationId();
              dispatchImport({ replaceExisting, type: "set_replace_existing" });
            }}
            onRunImport={handleRunImport}
            onValidateAndDiff={handleValidateAndDiff}
            readOnly={readOnly}
            replaceToggleId={replaceToggleId}
            simple={simple}
            state={importState}
            yamlFieldId={yamlFieldId}
          />
        )}
      </div>
    </dialog>
  );
}
