import {
  useEffect,
  useEffectEvent,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";

import { useOptionalTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";
import { isImeComposition } from "@/lib/ime";

import { nodeToHandoffSource } from "../ops-canvas-handoff-model";
import { truncateCodePoints } from "../ops-canvas-model";
import { extractOpsCanvasError } from "../ops-canvas-queries";
import type {
  OpsCanvasActionError,
  OpsCanvasHandoffSource,
  OpsCanvasNode,
  OpsCanvasProjectedNode,
  OpsCanvasWorkflowDiffResponse,
  OpsCanvasWorkflowExportResponse,
  OpsCanvasWorkflowImportResponse,
  OpsCanvasWorkflowValidateResponse,
} from "../ops-canvas-types";
import { opsCanvasPhase3Messages as p3 } from "./ops-canvas-phase3.messages";
import {
  OPS_CANVAS_WORKFLOW_MAX_BYTES,
  canApplyWorkflowDiff,
  formatBindingSourceKind,
  formatWorkflowByteSize,
  generateWorkflowImportOperationId,
  utf8ByteLength,
} from "./ops-canvas-workflow-model";
import {
  diffOpsCanvasWorkflow,
  exportOpsCanvasWorkflow,
  useImportOpsCanvasWorkflow,
  validateOpsCanvasWorkflow,
} from "./ops-canvas-workflow-queries";

export interface OpsCanvasWorkflowDrawerProps {
  readonly tenantId: string;
  readonly nodes: readonly OpsCanvasNode[];
  readonly projectedById: ReadonlyMap<string, OpsCanvasProjectedNode>;
  readonly simple: boolean;
  readonly readOnly: boolean;
  readonly onImportApplied?: (notice: string) => void;
  readonly onClose: () => void;
}

export type WorkflowDrawerTab = "export" | "import";

export interface BindableCanvasOption {
  readonly key: string;
  readonly label: string;
  readonly source: OpsCanvasHandoffSource;
}

export interface WorkflowImportState {
  readonly yamlDraft: string;
  readonly checkSeq: number;
  readonly checkedYaml: string | null;
  readonly checking: boolean;
  readonly validateResult: OpsCanvasWorkflowValidateResponse | null;
  readonly diffResult: OpsCanvasWorkflowDiffResponse | null;
  readonly elevatedConfirmed: boolean;
  readonly replaceExisting: boolean;
  readonly stepBindings: Readonly<Record<string, OpsCanvasHandoffSource>>;
  readonly importError: OpsCanvasActionError | null;
  readonly localValidationError: string | null;
  readonly dryRunResult: OpsCanvasWorkflowImportResponse | null;
}

export type WorkflowImportAction =
  | {
      readonly type: "set_yaml";
      readonly seq: number;
      readonly yaml: string;
      readonly localError?: string | null;
    }
  | {
      readonly type: "set_local_error";
      readonly seq: number;
      readonly error: string | null;
    }
  | { readonly type: "cancel_check"; readonly seq: number }
  | {
      readonly type: "file_pick_error";
      readonly seq: number;
      readonly error: OpsCanvasActionError;
    }
  | { readonly type: "check_start"; readonly seq: number }
  | {
      readonly type: "check_validated";
      readonly seq: number;
      readonly yaml: string;
      readonly result: OpsCanvasWorkflowValidateResponse;
    }
  | {
      readonly type: "check_diffed";
      readonly seq: number;
      readonly yaml: string;
      readonly result: OpsCanvasWorkflowDiffResponse;
    }
  | {
      readonly type: "check_error";
      readonly seq: number;
      readonly yaml: string;
      readonly error: OpsCanvasActionError;
    }
  | { readonly type: "check_done"; readonly seq: number }
  | { readonly type: "set_elevated_confirmed"; readonly confirmed: boolean }
  | { readonly type: "set_replace_existing"; readonly replaceExisting: boolean }
  | {
      readonly type: "set_binding";
      readonly stepId: string;
      readonly source: OpsCanvasHandoffSource | null;
    }
  | { readonly type: "import_start" }
  | {
      readonly type: "import_dry_run";
      readonly result: OpsCanvasWorkflowImportResponse;
    }
  | { readonly type: "import_error"; readonly error: OpsCanvasActionError };

export function createEmptyStepBindings(): Record<
  string,
  OpsCanvasHandoffSource
> {
  return Object.create(null) as Record<string, OpsCanvasHandoffSource>;
}

export function isValidStepBindingSource(
  value: unknown,
): value is OpsCanvasHandoffSource {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const candidate = value as { kind?: unknown; id?: unknown };
  return (
    typeof candidate.kind === "string" &&
    candidate.kind.trim().length > 0 &&
    typeof candidate.id === "string" &&
    candidate.id.trim().length > 0
  );
}

export function getStepBinding(
  stepBindings:
    | Readonly<Record<string, OpsCanvasHandoffSource>>
    | null
    | undefined,
  stepId: string,
): OpsCanvasHandoffSource | undefined {
  if (!stepBindings || typeof stepBindings !== "object") return undefined;
  if (!Object.hasOwn(stepBindings, stepId)) return undefined;
  const candidate = stepBindings[stepId];
  return isValidStepBindingSource(candidate) ? candidate : undefined;
}

function cloneStepBindings(
  bindings: Readonly<Record<string, OpsCanvasHandoffSource>>,
): Record<string, OpsCanvasHandoffSource> {
  const next = createEmptyStepBindings();
  for (const key of Object.keys(bindings)) {
    const value = getStepBinding(bindings, key);
    if (!value) continue;
    Object.defineProperty(next, key, {
      configurable: true,
      enumerable: true,
      value,
      writable: true,
    });
  }
  return next;
}

export const INITIAL_IMPORT_STATE: WorkflowImportState = {
  checkSeq: 0,
  checkedYaml: null,
  checking: false,
  diffResult: null,
  dryRunResult: null,
  elevatedConfirmed: false,
  importError: null,
  localValidationError: null,
  replaceExisting: false,
  stepBindings: createEmptyStepBindings(),
  validateResult: null,
  yamlDraft: "",
};

export const UNBOUND_VALUE = "__default__";

export function serializeBindingValue(source: OpsCanvasHandoffSource): string {
  return `${source.kind}:${source.id}`;
}

export function workflowImportReducer(
  state: WorkflowImportState,
  action: WorkflowImportAction,
): WorkflowImportState {
  switch (action.type) {
    case "set_yaml":
      if (action.seq < state.checkSeq) {
        return state;
      }
      return {
        ...state,
        checkSeq: action.seq,
        checkedYaml: null,
        checking: false,
        diffResult: null,
        dryRunResult: null,
        elevatedConfirmed: false,
        importError: null,
        localValidationError: action.localError ?? null,
        stepBindings: createEmptyStepBindings(),
        validateResult: null,
        yamlDraft: action.yaml,
      };
    case "set_local_error":
      if (action.seq < state.checkSeq) {
        return state;
      }
      return {
        ...state,
        checkSeq: action.seq,
        checkedYaml: null,
        checking: false,
        diffResult: null,
        dryRunResult: null,
        elevatedConfirmed: false,
        importError: null,
        localValidationError: action.error,
        stepBindings: createEmptyStepBindings(),
        validateResult: null,
      };
    case "cancel_check":
      if (action.seq < state.checkSeq) {
        return state;
      }
      return {
        ...state,
        checkSeq: action.seq,
        checkedYaml: null,
        checking: false,
        diffResult: null,
        dryRunResult: null,
        elevatedConfirmed: false,
        importError: null,
        localValidationError: null,
        stepBindings: createEmptyStepBindings(),
        validateResult: null,
      };
    case "file_pick_error":
      if (action.seq !== state.checkSeq) {
        return state;
      }
      return {
        ...state,
        checking: false,
        elevatedConfirmed: false,
        importError: action.error,
        stepBindings: createEmptyStepBindings(),
      };
    case "check_start":
      if (action.seq < state.checkSeq) {
        return state;
      }
      return {
        ...state,
        checkSeq: action.seq,
        checkedYaml: null,
        checking: true,
        diffResult: null,
        dryRunResult: null,
        elevatedConfirmed: false,
        importError: null,
        localValidationError: null,
        stepBindings: createEmptyStepBindings(),
        validateResult: null,
      };
    case "check_validated":
      if (action.seq !== state.checkSeq || action.yaml !== state.yamlDraft) {
        return state;
      }
      return {
        ...state,
        checkedYaml: action.yaml,
        validateResult: action.result,
      };
    case "check_diffed":
      if (action.seq !== state.checkSeq || action.yaml !== state.yamlDraft) {
        return state;
      }
      return {
        ...state,
        checkedYaml: action.yaml,
        diffResult: action.result,
        elevatedConfirmed: false,
      };
    case "check_error":
      if (action.seq !== state.checkSeq || action.yaml !== state.yamlDraft) {
        return state;
      }
      return {
        ...state,
        elevatedConfirmed: false,
        importError: action.error,
        stepBindings: createEmptyStepBindings(),
      };
    case "check_done":
      if (action.seq !== state.checkSeq) {
        return state;
      }
      return { ...state, checking: false };
    case "set_elevated_confirmed":
      return { ...state, elevatedConfirmed: action.confirmed };
    case "set_replace_existing":
      return {
        ...state,
        dryRunResult: null,
        elevatedConfirmed: false,
        importError: null,
        replaceExisting: action.replaceExisting,
      };
    case "set_binding": {
      const next = cloneStepBindings(state.stepBindings);
      if (action.source && isValidStepBindingSource(action.source)) {
        Object.defineProperty(next, action.stepId, {
          configurable: true,
          enumerable: true,
          value: action.source,
          writable: true,
        });
      } else {
        delete next[action.stepId];
      }
      return {
        ...state,
        dryRunResult: null,
        elevatedConfirmed: false,
        importError: null,
        stepBindings: next,
      };
    }
    case "import_start":
      return { ...state, importError: null, localValidationError: null };
    case "import_dry_run":
      return { ...state, dryRunResult: action.result };
    case "import_error":
      return {
        ...state,
        checking: false,
        elevatedConfirmed: false,
        importError: action.error,
      };
  }
}

export function useWorkflowDrawerController({
  nodes,
  onClose,
  onImportApplied,
  projectedById,
  readOnly,
  simple,
  tenantId,
}: Pick<
  OpsCanvasWorkflowDrawerProps,
  | "nodes"
  | "onClose"
  | "onImportApplied"
  | "projectedById"
  | "readOnly"
  | "simple"
  | "tenantId"
>) {
  const t = useT();
  const runtime = useOptionalTeamHubRuntime();
  const importMutation = useImportOpsCanvasWorkflow(tenantId);
  const [tab, setTab] = useState<WorkflowDrawerTab>("export");
  const [exporting, setExporting] = useState(false);
  const [exportData, setExportData] =
    useState<OpsCanvasWorkflowExportResponse | null>(null);
  const [exportError, setExportError] = useState<OpsCanvasActionError | null>(
    null,
  );
  const [exportCopied, setExportCopied] = useState(false);
  const [exportPreviewOpen, setExportPreviewOpen] = useState(false);
  const [localNotice, setLocalNotice] = useState<string | null>(null);
  const [importState, dispatchImport] = useReducer(
    workflowImportReducer,
    INITIAL_IMPORT_STATE,
  );

  const mountedRef = useRef(true);
  const activeTenantRef = useRef(tenantId);
  const exportInFlightRef = useRef(false);
  const checkSeqRef = useRef(0);
  const activeCheckSeqRef = useRef<number | null>(null);
  const importInFlightRef = useRef(false);
  const operationIdRef = useRef<string | null>(null);
  const copyResetTimerRef = useRef<number | null>(null);

  const isBusy = exporting || importState.checking || importMutation.isPending;

  useEffect(() => {
    mountedRef.current = true;
    const tenantChanged = activeTenantRef.current !== tenantId;
    activeTenantRef.current = tenantId;
    checkSeqRef.current += 1;
    activeCheckSeqRef.current = null;
    if (tenantChanged) {
      dispatchImport({ seq: checkSeqRef.current, type: "cancel_check" });
    }
    return () => {
      mountedRef.current = false;
      checkSeqRef.current += 1;
      activeCheckSeqRef.current = null;
      if (copyResetTimerRef.current !== null) {
        window.clearTimeout(copyResetTimerRef.current);
        copyResetTimerRef.current = null;
      }
    };
  }, [tenantId]);

  const handleEscapeKey = useEffectEvent((event: KeyboardEvent) => {
    if (
      event.key !== "Escape" ||
      event.defaultPrevented ||
      isImeComposition(event)
    ) {
      return;
    }
    // Let open nested Select listboxes, menus, or popovers consume Escape first.
    if (
      typeof document !== "undefined" &&
      document.querySelector(
        '[role="listbox"], [role="menu"], [data-radix-popper-content-wrapper], [aria-expanded="true"][aria-haspopup="listbox"], [aria-expanded="true"][aria-haspopup="menu"]',
      )
    ) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (!isBusy) onClose();
  });

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => handleEscapeKey(event);
    // Bubble on document so nested capture-phase popups (e.g. Select) close first,
    // while still intercepting Escape before window-level canvas shortcuts.
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);

  const nextCheckSeq = () => {
    checkSeqRef.current += 1;
    activeCheckSeqRef.current = null;
    return checkSeqRef.current;
  };

  const rotateOperationId = () => {
    operationIdRef.current = generateWorkflowImportOperationId();
  };

  const handleChangeYaml = (nextYaml: string) => {
    const seq = nextCheckSeq();
    rotateOperationId();
    dispatchImport({ seq, type: "set_yaml", yaml: nextYaml });
  };

  const bindableOptions = useMemo<BindableCanvasOption[]>(() => {
    const out: BindableCanvasOption[] = [];
    const seen = new Set<string>();
    for (const node of nodes) {
      const source = nodeToHandoffSource(node);
      if (!source) continue;
      const key = serializeBindingValue(source);
      if (seen.has(key)) continue;
      seen.add(key);
      const title = truncateCodePoints(
        projectedById.get(node.id)?.title ?? node.title ?? source.id,
        28,
      );
      const label = simple
        ? title
        : `${title} · ${formatBindingSourceKind(source.kind, t)}`;
      out.push({ key, label, source });
    }
    return out;
  }, [nodes, projectedById, simple, t]);

  const bindableOptionSet = useMemo(
    () => new Set(bindableOptions.map((item) => item.key)),
    [bindableOptions],
  );

  const runExport = () => {
    if (!runtime || exportInFlightRef.current) return;
    exportInFlightRef.current = true;
    const requestedTenant = tenantId;
    setExporting(true);
    setExportError(null);
    setLocalNotice(null);
    void exportOpsCanvasWorkflow(runtime.client, requestedTenant)
      .then(
        (res) => {
          if (
            mountedRef.current &&
            activeTenantRef.current === requestedTenant
          ) {
            if (
              !res ||
              typeof res !== "object" ||
              typeof res.yaml !== "string" ||
              !res.yaml.trim()
            ) {
              setExportData(null);
              setExportError({ code: "OPS_CANVAS_UNAVAILABLE" });
              return;
            }
            setExportData(res);
          }
        },
        (err: unknown) => {
          if (mountedRef.current && activeTenantRef.current === requestedTenant)
            setExportError(extractOpsCanvasError(err));
        },
      )
      .finally(() => {
        exportInFlightRef.current = false;
        if (mountedRef.current && activeTenantRef.current === requestedTenant)
          setExporting(false);
      });
  };

  const handleCopyYaml = () => {
    if (
      !exportData ||
      typeof exportData.yaml !== "string" ||
      !exportData.yaml ||
      !navigator.clipboard?.writeText
    ) {
      return;
    }
    void navigator.clipboard.writeText(exportData.yaml).then(
      () => {
        if (!mountedRef.current) return;
        setExportCopied(true);
        if (copyResetTimerRef.current !== null) {
          window.clearTimeout(copyResetTimerRef.current);
        }
        copyResetTimerRef.current = window.setTimeout(() => {
          copyResetTimerRef.current = null;
          if (mountedRef.current) setExportCopied(false);
        }, 2_000);
      },
      () => undefined,
    );
  };

  const handleFileChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    const filePickSeq = nextCheckSeq();
    const requestedTenant = tenantId;
    rotateOperationId();
    if (file.size > OPS_CANVAS_WORKFLOW_MAX_BYTES) {
      dispatchImport({
        error: t(p3.importTooLargeError, {
          size: formatWorkflowByteSize(file.size),
        }),
        seq: filePickSeq,
        type: "set_local_error",
      });
      return;
    }
    dispatchImport({ seq: filePickSeq, type: "cancel_check" });
    void file.text().then(
      (content) => {
        if (
          !mountedRef.current ||
          activeTenantRef.current !== requestedTenant ||
          checkSeqRef.current !== filePickSeq
        ) {
          return;
        }
        const seq = nextCheckSeq();
        rotateOperationId();
        const byteCount = utf8ByteLength(content);
        dispatchImport({
          localError:
            byteCount > OPS_CANVAS_WORKFLOW_MAX_BYTES
              ? t(p3.importTooLargeError, {
                  size: formatWorkflowByteSize(byteCount),
                })
              : null,
          seq,
          type: "set_yaml",
          yaml: content,
        });
      },
      (err: unknown) => {
        if (
          !mountedRef.current ||
          activeTenantRef.current !== requestedTenant ||
          checkSeqRef.current !== filePickSeq
        ) {
          return;
        }
        dispatchImport({
          error: extractOpsCanvasError(err),
          seq: filePickSeq,
          type: "file_pick_error",
        });
      },
    );
  };

  const handleValidateAndDiff = () => {
    if (!runtime || activeCheckSeqRef.current !== null) return;
    const yaml = importState.yamlDraft;
    if (!yaml.trim()) {
      const seq = nextCheckSeq();
      dispatchImport({
        error: t(p3.importEmptyError),
        seq,
        type: "set_local_error",
      });
      return;
    }
    const byteCount = utf8ByteLength(yaml);
    if (byteCount > OPS_CANVAS_WORKFLOW_MAX_BYTES) {
      const seq = nextCheckSeq();
      dispatchImport({
        error: t(p3.importTooLargeError, {
          size: formatWorkflowByteSize(byteCount),
        }),
        seq,
        type: "set_local_error",
      });
      return;
    }

    const seq = nextCheckSeq();
    activeCheckSeqRef.current = seq;
    const requestedTenant = tenantId;
    const isStillCurrent = () =>
      mountedRef.current &&
      activeTenantRef.current === requestedTenant &&
      checkSeqRef.current === seq;

    dispatchImport({ seq, type: "check_start" });
    void (async () => {
      try {
        const valRes = await validateOpsCanvasWorkflow(
          runtime.client,
          requestedTenant,
          { yaml },
        );
        if (!isStillCurrent()) return;
        if (
          !valRes ||
          typeof valRes !== "object" ||
          typeof valRes.valid !== "boolean"
        ) {
          dispatchImport({
            error: { code: "OPS_CANVAS_UNAVAILABLE" },
            seq,
            type: "check_error",
            yaml,
          });
          return;
        }
        dispatchImport({ result: valRes, seq, type: "check_validated", yaml });
        if (!valRes.valid) return;
        const diffRes = await diffOpsCanvasWorkflow(
          runtime.client,
          requestedTenant,
          { nextYaml: yaml },
        );
        if (!isStillCurrent()) return;
        dispatchImport({ result: diffRes, seq, type: "check_diffed", yaml });
      } catch (err: unknown) {
        if (!isStillCurrent()) return;
        dispatchImport({
          error: extractOpsCanvasError(err),
          seq,
          type: "check_error",
          yaml,
        });
      } finally {
        if (activeCheckSeqRef.current === seq) {
          activeCheckSeqRef.current = null;
        }
        if (isStillCurrent()) {
          dispatchImport({ seq, type: "check_done" });
        }
      }
    })();
  };

  const handleRunImport = (dryRun: boolean) => {
    if (readOnly || importInFlightRef.current) return;
    const yaml = importState.yamlDraft;
    if (
      importState.checkedYaml !== yaml ||
      !importState.validateResult?.valid
    ) {
      return;
    }
    if (
      !dryRun &&
      !canApplyWorkflowDiff(
        importState.diffResult,
        importState.elevatedConfirmed,
      )
    )
      return;
    const byteCount = utf8ByteLength(yaml);
    if (!yaml.trim() || byteCount > OPS_CANVAS_WORKFLOW_MAX_BYTES) {
      const seq = nextCheckSeq();
      dispatchImport({
        error:
          byteCount > OPS_CANVAS_WORKFLOW_MAX_BYTES
            ? t(p3.importTooLargeError, {
                size: formatWorkflowByteSize(byteCount),
              })
            : t(p3.importEmptyError),
        seq,
        type: "set_local_error",
      });
      return;
    }

    importInFlightRef.current = true;
    const requestedTenant = tenantId;
    dispatchImport({ type: "import_start" });
    // Defense-in-depth: only transmit own-property bindings for steps in the
    // currently validated template that actually require binding.
    const rawSteps = Array.isArray(importState.validateResult?.template?.steps)
      ? importState.validateResult.template.steps
      : [];
    const unboundStepIds = new Set<string>();
    for (const step of rawSteps) {
      if (!step || typeof step !== "object" || Array.isArray(step)) continue;
      if (typeof step.id !== "string" || !step.id) continue;
      const hint =
        typeof step.assigneeHint === "string" ? step.assigneeHint.trim() : "";
      if (!hint || !bindableOptionSet.has(hint)) {
        unboundStepIds.add(step.id);
      }
    }
    const filteredBindings = createEmptyStepBindings();
    let hasBindings = false;
    for (const stepId of Object.keys(importState.stepBindings)) {
      if (!unboundStepIds.has(stepId)) continue;
      const binding = getStepBinding(importState.stepBindings, stepId);
      if (!binding) continue;
      Object.defineProperty(filteredBindings, stepId, {
        configurable: true,
        enumerable: true,
        value: binding,
        writable: true,
      });
      hasBindings = true;
    }
    const opId = dryRun
      ? generateWorkflowImportOperationId()
      : (operationIdRef.current ??
        (operationIdRef.current = generateWorkflowImportOperationId()));

    importMutation.mutate(
      {
        body: {
          dryRun,
          operationId: opId,
          replaceExisting: importState.replaceExisting,
          ...(hasBindings ? { stepBindings: filteredBindings } : {}),
          yaml,
        },
        tenantId: requestedTenant,
      },
      {
        onError: (err) => {
          if (mountedRef.current && activeTenantRef.current === requestedTenant)
            dispatchImport({
              error: extractOpsCanvasError(err),
              type: "import_error",
            });
        },
        onSettled: () => {
          importInFlightRef.current = false;
        },
        onSuccess: (res) => {
          if (
            !mountedRef.current ||
            activeTenantRef.current !== requestedTenant
          )
            return;
          const validCounts =
            Boolean(res && typeof res === "object") &&
            typeof res.createdWireCount === "number" &&
            Number.isFinite(res.createdWireCount) &&
            typeof res.updatedWireCount === "number" &&
            Number.isFinite(res.updatedWireCount) &&
            typeof res.removedWireCount === "number" &&
            Number.isFinite(res.removedWireCount);
          if (!validCounts) {
            dispatchImport({
              error: { code: "OPS_CANVAS_UNAVAILABLE" },
              type: "import_error",
            });
            return;
          }
          if (dryRun) {
            dispatchImport({ result: res, type: "import_dry_run" });
          } else {
            operationIdRef.current = null;
            onImportApplied?.(
              t(p3.importAppliedNotice, {
                created: res.createdWireCount,
                removed: res.removedWireCount,
                updated: res.updatedWireCount,
              }),
            );
            onClose();
          }
        },
      },
    );
  };

  return {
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
  };
}
