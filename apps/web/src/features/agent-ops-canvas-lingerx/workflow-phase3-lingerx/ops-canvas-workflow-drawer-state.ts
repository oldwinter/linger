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
  buildBindableCanvasOptions,
  createEmptyStepBindings,
  filterImportStepBindings,
  getStepBinding,
  hasOpenNestedOverlayPopup,
  isValidStepBindingSource,
  isValidWorkflowExportResponse,
  isValidWorkflowImportResponse,
  isValidWorkflowValidateResponse,
  serializeBindingValue,
  setStepBindingEntry,
  type BindableCanvasOption,
} from "./ops-canvas-workflow-drawer-guards";
import {
  OPS_CANVAS_WORKFLOW_MAX_BYTES,
  canApplyWorkflowDiff,
  formatWorkflowByteSize,
  generateWorkflowImportOperationId,
  utf8ByteLength,
} from "./ops-canvas-workflow-model";

export {
  createEmptyStepBindings,
  getStepBinding,
  isValidStepBindingSource,
  serializeBindingValue,
  type BindableCanvasOption,
};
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

function resetImportCheckState(
  state: WorkflowImportState,
  seq: number,
  overrides: Partial<WorkflowImportState> = {},
): WorkflowImportState {
  return {
    ...state,
    checkSeq: seq,
    checkedYaml: null,
    checking: false,
    diffResult: null,
    dryRunResult: null,
    elevatedConfirmed: false,
    importError: null,
    localValidationError: null,
    stepBindings: createEmptyStepBindings(),
    validateResult: null,
    ...overrides,
  };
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

export function workflowImportReducer(
  state: WorkflowImportState,
  action: WorkflowImportAction,
): WorkflowImportState {
  switch (action.type) {
    case "set_yaml":
      return action.seq < state.checkSeq
        ? state
        : resetImportCheckState(state, action.seq, {
            localValidationError: action.localError ?? null,
            yamlDraft: action.yaml,
          });
    case "set_local_error":
      return action.seq < state.checkSeq
        ? state
        : resetImportCheckState(state, action.seq, {
            localValidationError: action.error,
          });
    case "cancel_check":
      return action.seq < state.checkSeq
        ? state
        : resetImportCheckState(state, action.seq);
    case "file_pick_error":
      return action.seq !== state.checkSeq
        ? state
        : {
            ...state,
            checking: false,
            elevatedConfirmed: false,
            importError: action.error,
            stepBindings: createEmptyStepBindings(),
          };
    case "check_start":
      return action.seq < state.checkSeq
        ? state
        : resetImportCheckState(state, action.seq, { checking: true });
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
      return action.seq !== state.checkSeq
        ? state
        : { ...state, checking: false };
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
    case "set_binding":
      return {
        ...state,
        dryRunResult: null,
        elevatedConfirmed: false,
        importError: null,
        stepBindings: setStepBindingEntry(
          state.stepBindings,
          action.stepId,
          action.source,
        ),
      };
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
      isImeComposition(event) ||
      hasOpenNestedOverlayPopup()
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

  const bindableOptions = useMemo<BindableCanvasOption[]>(
    () => buildBindableCanvasOptions(nodes, projectedById, simple, t),
    [nodes, projectedById, simple, t],
  );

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
            if (!isValidWorkflowExportResponse(res)) {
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
        if (!isValidWorkflowValidateResponse(valRes)) {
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
    const { hasBindings, stepBindings: filteredBindings } =
      filterImportStepBindings(
        importState.validateResult?.template?.steps,
        bindableOptionSet,
        importState.stepBindings,
      );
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
          if (!isValidWorkflowImportResponse(res)) {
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
