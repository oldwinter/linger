import {
  ArrowDown01Icon,
  RefreshIcon,
  ServerStack01Icon,
  ViewIcon,
  ViewOffIcon,
} from "@hugeicons/core-free-icons";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  type FormEvent,
  lazy,
  type ReactNode,
  Suspense,
  useEffect,
  useEffectEvent,
  useId,
  useRef,
  useState,
} from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Spinner } from "@/components/ui/spinner";
import { StatusPill } from "@/components/ui/status-pill";
import { settingsCardClassName } from "@/features/settings/settings-ui";
import {
  formatGiB,
  formatTokenCapacity,
} from "@/features/system-monitor/system-monitor-format";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import type { Language, Translate } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import { useScopedActionLock } from "@/lib/use-scoped-action-lock";

import { ByokCombobox } from "./byok-combobox";
import {
  byokContextLabel,
  type ByokDraftState,
  initialByokDraft,
  isByokDraftDirty,
  savedEndpoint,
  normalizeByokFullUrl,
  parseByokFullUrl,
  parseHostedUrl,
} from "./byok-endpoint";
import {
  backendDisplayLabel,
  formatExpiryCompact,
  hasNativeMetadata,
} from "./byok-native-spec";
import { byokFailureCopy, byokProtocolLabels } from "./local-models-copy";
import { localModelsMessages as m } from "./local-models.messages";
import { magpieGatewayMessages } from "./magpie-gateway.messages";
import { invalidateOfflineComputer } from "./local-models-queries";
import type { ModelSourceSwitcher } from "./model-source-panel";
import {
  type ByokEndpointInput,
  type ByokInput,
  type ByokModel,
  type ByokTestRequest,
  listByokModels,
  type ModelSourceStatus,
  testByokEndpoint,
} from "./model-source-queries";
import {
  MAX_BYOK_DISPLAY_NAME_LENGTH,
  sanitizeByokDisplayName,
} from "./locmodel-ux-lingerx/byok-alias-helpers";
import { localModelsUxMessages as ux } from "./locmodel-ux-lingerx/local-models-ux.messages";

const MAX_RUNTIME_MODEL_SELECTOR_BYTES = 120;
const BYOK_SELECTOR_PREFIX_BYTES = "localmodels-byok/".length;
const HOSTED_SELECTOR_PREFIX_BYTES = "localmodels-byok-".length + 24 + 1;
const REMOTE_KIT_SELECTOR_PREFIX_BYTES =
  "localmodels-lib-remote.".length + 24 + 1;
const utf8Encoder = new TextEncoder();

function maxRawModelIdBytes(hosted: boolean, kit: boolean | undefined): number {
  const prefixBytes = hosted
    ? kit
      ? REMOTE_KIT_SELECTOR_PREFIX_BYTES
      : HOSTED_SELECTOR_PREFIX_BYTES
    : BYOK_SELECTOR_PREFIX_BYTES;
  return MAX_RUNTIME_MODEL_SELECTOR_BYTES - prefixBytes;
}

const LazyExternalCheckupStrip = lazy(async () => ({
  default: (await import("./health-checkup/checkup-strip"))
    .LocalModelCheckupStrip,
}));

function sameEndpointOrigin(
  savedUrl: string | undefined,
  nextOrigin: string | undefined,
) {
  const trimmedSaved = savedUrl?.trim();
  if (!trimmedSaved || !nextOrigin) return false;
  try {
    return new URL(trimmedSaved).origin === nextOrigin;
  } catch {
    return false;
  }
}

const failureCopy = (error: unknown, t: Translate) =>
  error instanceof TeamHubError
    ? byokFailureCopy(error.code, error.serverMessage ?? error.message, t)
    : byokFailureCopy(undefined, "", t);

function abortController(ref: { current: AbortController | null }) {
  ref.current?.abort();
  ref.current = null;
}

export {
  type ByokDraftState,
  initialByokDraft,
  isByokDraftDirty,
} from "./byok-endpoint";

type ByokDraftAction =
  | { type: "setAudio"; value: boolean }
  | { type: "normalizeUrl" }
  | { type: "setApiKey"; value: string }
  | { type: "setDisplayName"; value: string }
  | { type: "setModelId"; value: string }
  | { type: "setUrl"; value: string }
  | { type: "trimDisplayName" }
  | { type: "trimModelId" };

function byokDraftReducer(
  state: ByokDraftState,
  action: ByokDraftAction,
  baselineDisplayName: string,
): ByokDraftState {
  switch (action.type) {
    case "setAudio":
      return { ...state, audio: action.value };
    case "setUrl":
      return { ...state, urlValue: action.value };
    case "normalizeUrl":
      return { ...state, urlValue: normalizeByokFullUrl(state.urlValue) };
    case "setApiKey":
      return { ...state, apiKey: action.value };
    case "setDisplayName": {
      const nextSanitized = sanitizeByokDisplayName(action.value);
      const baseSanitized = sanitizeByokDisplayName(baselineDisplayName);
      const aliasIntent: "clear" | "set" | undefined =
        nextSanitized === baseSanitized
          ? undefined
          : nextSanitized === ""
            ? "clear"
            : "set";
      return { ...state, aliasIntent, displayName: action.value };
    }
    case "trimDisplayName": {
      const nextSanitized = sanitizeByokDisplayName(state.displayName);
      const baseSanitized = sanitizeByokDisplayName(baselineDisplayName);
      const aliasIntent: "clear" | "set" | undefined =
        nextSanitized === baseSanitized
          ? state.aliasIntent === "clear" && nextSanitized === ""
            ? "clear"
            : undefined
          : nextSanitized === ""
            ? "clear"
            : "set";
      return {
        ...state,
        aliasIntent,
        displayName: nextSanitized,
      };
    }
    case "setModelId":
      return { ...state, modelId: action.value };
    case "trimModelId":
      return { ...state, modelId: state.modelId.trim() };
  }
}

/**
 * The person's own endpoint, edited in place as one full URL, an API key, and
 * a model ID. The API key goes
 * to the Computer, which keeps it private; Linger never shows it again.
 */
export function ByokPanel({
  collapsibleManual = false,
  computerId,
  disabled,
  draft,
  hosted = false,
  onDraftChange,
  status,
  switcher,
  tenantId,
  visible = true,
}: {
  /** Folds an unconfigured manual form behind a secondary toggle when Magpie onboarding sits above it. */
  collapsibleManual?: boolean;
  computerId: string;
  hosted?: boolean;
  disabled: boolean;
  /** Preserved form state across Local model ↔ BYOK tab switches on one Computer. */
  draft?: ByokDraftState;
  onDraftChange: (draft: ByokDraftState | null) => void;
  status: ModelSourceStatus;
  switcher: ModelSourceSwitcher;
  tenantId: string;
  visible?: boolean;
}) {
  const { language, t } = useTranslation();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const saved = savedEndpoint(status, hosted);
  const initialDraft = initialByokDraft(status, hosted);
  const initialUrl = initialDraft.urlValue;
  const initialModelId = initialDraft.modelId;
  const initialDisplayName = initialDraft.displayName ?? "";
  const hasSavedConfig = !initialDraft.editing;
  const currentDraft = draft ?? initialDraft;
  const { apiKey, displayName = "", modelId, urlValue } = currentDraft;

  function dispatchDraft(action: ByokDraftAction) {
    const next = byokDraftReducer(currentDraft, action, initialDisplayName);
    if (hosted && (action.type === "setUrl" || action.type === "setApiKey")) {
      next.audio = false;
    }
    onDraftChange({ ...next, editing: true });
  }

  const [apiKeyVisible, setApiKeyVisible] = useState(false);
  const [confirmRemoval, setConfirmRemoval] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [manualExpanded, setManualExpanded] = useState(false);
  const ids = useId();
  const manualFormCollapsed =
    !hosted &&
    collapsibleManual &&
    !hasSavedConfig &&
    !manualExpanded &&
    !isByokDraftDirty(currentDraft, status, hosted);

  const parsedUrl = hosted
    ? parseHostedUrl(urlValue)
    : parseByokFullUrl(urlValue, {
        preserveEmptyEndpointForUrl:
          saved.configured && !saved.endpoint ? initialUrl : undefined,
        preserveProtocol: saved.configured ? saved.protocol : undefined,
        preserveSaved:
          saved.configured && saved.base_url
            ? {
                baseUrl: saved.base_url,
                endpoint: saved.endpoint ?? "",
                fullUrl: initialUrl,
                path: saved.path ?? "",
                protocol: saved.protocol,
              }
            : undefined,
      });
  const urlInvalid = urlValue.trim() !== "" && !parsedUrl;
  // Never reuse a saved key when the owner points BYOK at a different host.
  const canReuseSavedKey =
    saved.key_saved &&
    (!saved.base_url || sameEndpointOrigin(saved.base_url, parsedUrl?.origin));
  const originChangedWithSavedKey =
    saved.key_saved &&
    Boolean(saved.base_url) &&
    Boolean(parsedUrl?.origin) &&
    !sameEndpointOrigin(saved.base_url, parsedUrl?.origin);

  const address: ByokEndpointInput | null = parsedUrl
    ? {
        base_url: parsedUrl.baseUrl,
        endpoint: parsedUrl.endpoint,
        path: parsedUrl.path,
        protocol: parsedUrl.protocol,
        ...(apiKey
          ? { api_key: apiKey }
          : canReuseSavedKey
            ? { reuse_saved_key: true }
            : {}),
      }
    : null;
  const aliasUnsupported = status.byok_display_name_supported !== true;
  const trimmedModelId = modelId.trim();
  const sanitizedDisplayName = sanitizeByokDisplayName(displayName);
  const sanitizedInitialDisplayName =
    sanitizeByokDisplayName(initialDisplayName);
  const aliasEdited =
    !hosted &&
    (Boolean(currentDraft.aliasIntent) ||
      sanitizedDisplayName !== sanitizedInitialDisplayName);
  // Fail closed whenever the user has an explicit pending alias set or clear
  // intent (even alongside URL/key/model edits) and live capability is not true:
  // never silently strip the alias intent and save without it.
  const aliasIntentBlocked = aliasEdited && aliasUnsupported;
  // Tri-state display_name wire semantics:
  // - undefined (omitted): preserve existing alias (or alias unsupported with no pending intent)
  // - "": explicit clear when user emptied an existing saved alias
  // - non-empty string: explicit set/rename
  const wireDisplayName: string | undefined =
    hosted || aliasUnsupported
      ? undefined
      : aliasEdited
        ? currentDraft.aliasIntent === "clear"
          ? ""
          : sanitizedDisplayName
        : sanitizedDisplayName !== ""
          ? sanitizedDisplayName
          : undefined;
  const input: ByokInput | null = address
    ? {
        ...address,
        model_id: trimmedModelId,
        ...(wireDisplayName !== undefined
          ? { display_name: wireDisplayName }
          : {}),
      }
    : null;
  // The Computer decides whether the endpoint needs a key: one on this
  // computer or the local network may have none.
  const active = hosted
    ? Boolean(status.self_hosted?.active)
    : status.mode === "byok" && !status.self_hosted?.active;
  const dirty = isByokDraftDirty(currentDraft, status, hosted);

  const modelsAbortRef = useRef<AbortController | null>(null);
  const testAbortRef = useRef<AbortController | null>(null);
  const probeLock = useScopedActionLock(tenantId, computerId);
  const modelsLockSeqRef = useRef<number | undefined>(undefined);
  const testLockSeqRef = useRef<number | undefined>(undefined);

  useEffect(() => {
    modelsLockSeqRef.current = undefined;
    testLockSeqRef.current = undefined;
    return () => {
      abortController(modelsAbortRef);
      abortController(testAbortRef);
    };
  }, [computerId, tenantId]);

  function releaseProbeLock(key: "models" | "test") {
    const ref = key === "models" ? modelsLockSeqRef : testLockSeqRef;
    probeLock.release(ref.current, key);
    ref.current = undefined;
  }

  function syncOfflineIfNeeded(error: unknown) {
    if (
      error instanceof TeamHubError &&
      error.code === "LOCAL_COMPUTER_OFFLINE"
    ) {
      void invalidateOfflineComputer(queryClient, tenantId, computerId);
    }
  }

  const models = useMutation({
    mutationFn: async ({
      body,
    }: {
      readonly body: ByokEndpointInput;
      readonly openMenu?: boolean;
      readonly seq: number;
    }) => {
      abortController(modelsAbortRef);
      const controller = new AbortController();
      modelsAbortRef.current = controller;
      try {
        return await listByokModels(
          client,
          tenantId,
          computerId,
          hosted ? { ...body, self_hosted: true } : body,
          controller.signal,
        );
      } catch (error) {
        if (!controller.signal.aborted) syncOfflineIfNeeded(error);
        throw error;
      } finally {
        if (modelsAbortRef.current === controller)
          modelsAbortRef.current = null;
      }
    },
    onSettled: (_data, _error, vars) => {
      if (modelsLockSeqRef.current === vars.seq)
        modelsLockSeqRef.current = undefined;
      probeLock.release(vars.seq, "models");
    },
    onSuccess: (_data, vars) => {
      if (vars.openMenu) setMenuOpen(true);
    },
  });
  const test = useMutation({
    mutationFn: async ({
      body,
    }: {
      readonly body: ByokTestRequest;
      readonly seq: number;
    }) => {
      abortController(testAbortRef);
      const controller = new AbortController();
      testAbortRef.current = controller;
      try {
        return await testByokEndpoint(
          client,
          tenantId,
          computerId,
          body,
          controller.signal,
        );
      } catch (error) {
        if (!controller.signal.aborted) syncOfflineIfNeeded(error);
        throw error;
      } finally {
        if (testAbortRef.current === controller) testAbortRef.current = null;
      }
    },
    onSettled: (_data, _error, vars) => {
      if (testLockSeqRef.current === vars.seq)
        testLockSeqRef.current = undefined;
      probeLock.release(vars.seq, "test");
    },
  });
  const listed = Array.isArray(models.data?.models)
    ? models.data.models.filter(
        (item): item is ByokModel =>
          Boolean(item) &&
          typeof item === "object" &&
          typeof item.id === "string" &&
          item.id.trim().length > 0,
      )
    : [];
  const unchanged = hasSavedConfig && urlValue === initialUrl && apiKey === "";
  const kit = hosted
    ? (models.data?.kit ??
      (unchanged && models.isIdle ? status.self_hosted?.kit : undefined))
    : undefined;
  const audio = kit && (models.data?.audio ?? status.self_hosted?.kit);
  const maxModelIdBytes = maxRawModelIdBytes(hosted, kit);
  const modelIdTooLong =
    trimmedModelId !== "" &&
    utf8Encoder.encode(trimmedModelId).length > maxModelIdBytes;
  const complete = Boolean(
    input &&
    trimmedModelId !== "" &&
    !modelIdTooLong &&
    (!hosted ||
      (kit !== undefined &&
        (models.data
          ? listed.some((item) => item.id === trimmedModelId)
          : unchanged && modelId === initialModelId))),
  );
  const successfulTestData =
    test.isSuccess && test.data.ok === true ? test.data : undefined;
  const testFailed = test.isError || (test.isSuccess && test.data.ok !== true);
  const detectedBackend = hosted
    ? undefined
    : (successfulTestData?.detected_backend ?? models.data?.detected_backend);
  const detectedBackendLabel = backendDisplayLabel(detectedBackend, t);
  const loadedNativeModels = hosted
    ? []
    : listed.filter((model) => model.state === "loaded");
  const matchedListedModel = trimmedModelId
    ? listed.find((model) => model.id === trimmedModelId)
    : undefined;
  const testedModelInfo = successfulTestData?.model_info;
  const inspectedModel: ByokModel | undefined = hosted
    ? undefined
    : hasNativeMetadata(testedModelInfo)
      ? testedModelInfo
      : hasNativeMetadata(matchedListedModel)
        ? matchedListedModel
        : undefined;

  const modelOptions = listed.map((model) => {
    const ctxText =
      model.loaded_context_window && model.max_context_window
        ? `${formatTokenCapacity(model.loaded_context_window)}/${formatTokenCapacity(model.max_context_window)}`
        : model.context_window
          ? byokContextLabel(model.context_window, t)
          : model.max_context_window
            ? byokContextLabel(model.max_context_window, t)
            : undefined;
    const memText =
      model.vram_bytes && model.vram_bytes > 0
        ? t(m.byokNativeVramValue, {
            vram: formatGiB(model.vram_bytes, language),
          })
        : model.size_bytes && model.size_bytes > 0
          ? formatGiB(model.size_bytes, language)
          : undefined;
    return {
      detail:
        [
          model.state === "loaded" ? t(m.byokStateLoaded) : undefined,
          model.name && model.name !== model.id ? model.name : undefined,
          model.quantization,
          model.parameter_size,
          ctxText,
          memText,
          model.concurrency
            ? t(m.hostedConcurrency, { count: model.concurrency })
            : undefined,
        ]
          .filter(Boolean)
          .join(" · ") || undefined,
      value: model.id,
    };
  });

  function resetTest() {
    abortController(testAbortRef);
    releaseProbeLock("test");
    test.reset();
  }
  function resetAll() {
    abortController(modelsAbortRef);
    releaseProbeLock("models");
    models.reset();
    setMenuOpen(false);
    resetTest();
  }
  const abortHiddenProbes = useEffectEvent(() => {
    abortController(modelsAbortRef);
    releaseProbeLock("models");
    if (models.isPending) models.reset();
    abortController(testAbortRef);
    releaseProbeLock("test");
    if (test.isPending) test.reset();
  });
  useEffect(() => {
    if (!visible) abortHiddenProbes();
  }, [visible]);

  function submitByok() {
    if (!input || !parsedUrl || !complete || disabled || aliasIntentBlocked) {
      return;
    }
    abortController(modelsAbortRef);
    releaseProbeLock("models");
    if (models.isPending) models.reset();
    abortController(testAbortRef);
    releaseProbeLock("test");
    if (test.isPending) test.reset();
    if (hosted) {
      switcher.request({
        self_hosted: input,
        mode: kit ? "local" : "byok",
        runtime: "pi",
        ...(kit ? { kit_audio: Boolean(audio && currentDraft.audio) } : {}),
      });
      return;
    }
    const directPi = status.direct_pi === true;
    const legacyRuntime =
      !directPi &&
      status.mode === "byok" &&
      saved.configured &&
      normalizeByokFullUrl(urlValue) === initialUrl
        ? status.runtime
        : parsedUrl.protocol === "anthropic"
          ? "claude"
          : parsedUrl.protocol === "openai-responses"
            ? "codex"
            : "pi";
    switcher.request({
      byok: input,
      mode: "byok",
      runtime: directPi ? "pi" : legacyRuntime,
    });
  }

  function save(event: FormEvent) {
    event.preventDefault();
    submitByok();
  }

  function runListModels(openMenu: boolean) {
    if (disabled || !address) return;
    const token = probeLock.tryAcquire(tenantId, computerId, "models");
    if (!token) return;
    modelsLockSeqRef.current = token.seq;
    try {
      models.mutate({ body: address, openMenu, seq: token.seq });
    } catch (error) {
      releaseProbeLock("models");
      throw error;
    }
  }

  function runTest() {
    if (disabled) return;
    if (hosted) {
      runListModels(false);
      return;
    }
    if (!input) return;
    const token = probeLock.tryAcquire(tenantId, computerId, "test");
    if (!token) return;
    testLockSeqRef.current = token.seq;
    try {
      test.mutate({ body: { byok: input }, seq: token.seq });
    } catch (error) {
      releaseProbeLock("test");
      throw error;
    }
  }

  function cancelEditing() {
    setApiKeyVisible(false);
    onDraftChange(null);
    resetAll();
  }

  // The last test answers in place until the input it describes changes.
  const testResultNode = successfulTestData ? (
    <p
      className="flex items-center gap-1.5 truncate text-xs text-muted-foreground"
      role="status"
    >
      <span>{t(m.byokConnected)}</span>
      {detectedBackendLabel ? (
        <span className="town-badge town-badge-neutral">
          {detectedBackendLabel}
        </span>
      ) : null}
    </p>
  ) : testFailed ? (
    <p
      className="text-xs text-app-danger [overflow-wrap:anywhere]"
      role="alert"
    >
      {t(m.byokCouldNotConnect)}: {failureCopy(test.error, t)}
    </p>
  ) : null;

  const urlHintId = `${ids}-url-hint`;
  const modelHintId = `${ids}-model-hint`;

  if (manualFormCollapsed) {
    return (
      <div className="mt-4">
        <button
          aria-expanded={false}
          className="flex w-full items-center justify-between gap-2 rounded-2xl border border-border/60 bg-card px-5 py-3.5 text-left text-sm font-medium text-muted-foreground shadow-outline transition-colors duration-150 hover:bg-muted/35 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
          data-byok-manual-toggle=""
          onClick={() => setManualExpanded(true)}
          type="button"
        >
          <span>{t(magpieGatewayMessages.manualByokToggle)}</span>
          <Icon icon={ArrowDown01Icon} size={15} />
        </button>
      </div>
    );
  }

  const localExternalBackend =
    detectedBackend === "ollama" ||
    detectedBackend === "lmstudio" ||
    detectedBackend === "llamacpp"
      ? detectedBackend
      : undefined;

  // One endpoint per Computer, so its settings are the page: no summary to
  // open, and Save appears once something changes.
  return (
    <>
      {!hosted && localExternalBackend ? (
        <Suspense fallback={null}>
          <LazyExternalCheckupStrip
            className="mb-4 mt-0"
            client={client}
            computerId={computerId}
            externalEngineHint={localExternalBackend}
            offline={disabled}
            readOnlyExternal
            tenantId={tenantId}
          />
        </Suspense>
      ) : null}
      <form aria-label={t(hosted ? m.modeHosted : m.modeByok)} onSubmit={save}>
        <div className={settingsCardClassName}>
          <ByokRow
            description={
              hosted
                ? t(m.hostedHint)
                : [
                    parsedUrl
                      ? byokProtocolLabels[parsedUrl.protocol]
                      : undefined,
                    detectedBackendLabel,
                  ]
                    .filter(Boolean)
                    .join(" · ") || undefined
            }
            htmlFor={`${ids}-url`}
            label={t(hosted ? m.hostedUrl : m.byokUrl)}
          >
            <input
              aria-describedby={
                urlInvalid
                  ? urlHintId
                  : originChangedWithSavedKey
                    ? `${ids}-key-hint`
                    : undefined
              }
              aria-invalid={urlInvalid || undefined}
              autoComplete="off"
              className="ui-field-control ui-field-quiet w-full text-sm"
              disabled={disabled}
              id={`${ids}-url`}
              inputMode="url"
              onBlur={() => dispatchDraft({ type: "normalizeUrl" })}
              onChange={(event) => {
                dispatchDraft({ type: "setUrl", value: event.target.value });
                resetAll();
              }}
              placeholder={
                hosted
                  ? "https://models.example.com"
                  : "https://api.openai.com/v1/chat/completions"
              }
              spellCheck={false}
              value={urlValue}
            />
            {urlInvalid ? (
              <p className="mt-1.5 text-xs text-app-danger" id={urlHintId}>
                {t(hosted ? m.hostedUrlInvalid : m.byokUrlInvalid)}
              </p>
            ) : originChangedWithSavedKey ? (
              <p
                className="mt-1.5 text-xs text-muted-foreground"
                id={`${ids}-key-hint`}
              >
                {t(m.byokOriginKeyHint)}
              </p>
            ) : null}
          </ByokRow>

          <ByokRow htmlFor={`${ids}-key`} label={t(m.apiKey)}>
            <div className="relative">
              <input
                autoComplete="new-password"
                className="ui-field-control ui-field-quiet w-full pr-9 text-sm"
                disabled={disabled}
                id={`${ids}-key`}
                onChange={(event) => {
                  dispatchDraft({
                    type: "setApiKey",
                    value: event.target.value,
                  });
                  resetAll();
                }}
                placeholder={canReuseSavedKey ? t(m.keySavedHint) : undefined}
                type={apiKeyVisible ? "text" : "password"}
                value={apiKey}
              />
              {apiKey ? (
                <button
                  aria-label={t(
                    apiKeyVisible ? m.byokMaskApiKey : m.byokShowApiKey,
                  )}
                  aria-pressed={apiKeyVisible}
                  className="absolute inset-y-0 right-1 my-auto grid size-7 place-items-center rounded-md text-muted-foreground transition-colors duration-150 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
                  data-voice-risk="never"
                  disabled={disabled}
                  onClick={() => setApiKeyVisible((visible) => !visible)}
                  title={t(apiKeyVisible ? m.byokMaskApiKey : m.byokShowApiKey)}
                  type="button"
                >
                  <Icon
                    icon={apiKeyVisible ? ViewOffIcon : ViewIcon}
                    size={14}
                  />
                </button>
              ) : null}
            </div>
          </ByokRow>

          <ByokRow htmlFor={`${ids}-model`} label={t(m.model)}>
            <ByokCombobox
              aria-describedby={
                modelIdTooLong || models.isError ? modelHintId : undefined
              }
              aria-invalid={modelIdTooLong || undefined}
              disabled={disabled}
              id={`${ids}-model`}
              label={t(m.model)}
              onCommit={() => dispatchDraft({ type: "trimModelId" })}
              onOpenChange={setMenuOpen}
              onValueChange={(value) => {
                dispatchDraft({ type: "setModelId", value });
                resetTest();
              }}
              open={menuOpen}
              options={modelOptions}
              placeholder="provider/model-name"
              trailing={
                <Button
                  aria-busy={models.isPending || undefined}
                  aria-label={t(m.listModels)}
                  disabled={disabled || !address || models.isPending}
                  onClick={() => runListModels(true)}
                  className="size-7!"
                  size="compactIcon"
                  title={t(m.listModels)}
                  tone="ghost"
                >
                  {models.isPending ? (
                    <Spinner size={14} />
                  ) : (
                    <Icon icon={RefreshIcon} size={14} />
                  )}
                </Button>
              }
              value={modelId}
            />
            {modelIdTooLong ? (
              <p
                className="mt-1.5 text-xs text-app-danger [overflow-wrap:anywhere]"
                id={modelHintId}
              >
                {t(m.byokModelIdTooLong, { max: maxModelIdBytes })}
              </p>
            ) : models.isError ? (
              <p
                className="mt-1.5 text-xs text-app-danger [overflow-wrap:anywhere]"
                id={modelHintId}
              >
                {failureCopy(models.error, t)}
              </p>
            ) : null}
          </ByokRow>

          {hosted ? (
            audio ? (
              <ByokRow htmlFor={`${ids}-audio`} label={t(m.hostedAudio)}>
                <input
                  checked={Boolean(currentDraft.audio)}
                  disabled={disabled}
                  id={`${ids}-audio`}
                  onChange={(event) =>
                    dispatchDraft({
                      type: "setAudio",
                      value: event.target.checked,
                    })
                  }
                  type="checkbox"
                />
              </ByokRow>
            ) : null
          ) : (
            <ByokRow
              description={
                aliasUnsupported
                  ? t(ux.byokAliasUpgradeRequired)
                  : t(ux.byokAliasDescription)
              }
              htmlFor={`${ids}-display-name`}
              label={t(ux.byokAliasLabel)}
            >
              <input
                autoComplete="off"
                className="ui-field-control ui-field-quiet w-full text-sm"
                data-byok-display-name-input=""
                disabled={disabled || aliasUnsupported}
                id={`${ids}-display-name`}
                maxLength={MAX_BYOK_DISPLAY_NAME_LENGTH}
                onBlur={() => dispatchDraft({ type: "trimDisplayName" })}
                onChange={(event) => {
                  dispatchDraft({
                    type: "setDisplayName",
                    value: event.target.value,
                  });
                }}
                placeholder={
                  trimmedModelId
                    ? t(ux.byokAliasPlaceholder, { model: trimmedModelId })
                    : t(ux.byokAliasPlaceholderEmpty)
                }
                spellCheck={false}
                value={displayName}
              />
              {aliasIntentBlocked ? (
                <p
                  className="mt-1.5 text-xs text-app-warning"
                  data-byok-alias-upgrade-blocked=""
                  role="alert"
                >
                  {t(ux.byokAliasUpgradeRequired)}
                </p>
              ) : null}
            </ByokRow>
          )}
        </div>

        {!hosted && (inspectedModel || loadedNativeModels.length > 0) ? (
          <div
            className="mt-3 space-y-2.5 rounded-2xl border border-border/70 bg-card px-4 py-3 text-xs tabular-nums"
            data-byok-native-spec=""
          >
            {loadedNativeModels.length > 0 && detectedBackendLabel ? (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] font-medium text-muted-foreground">
                    {t(m.byokNativeLoadedStrip, {
                      backend: detectedBackendLabel,
                    })}
                  </span>
                  <span className="town-badge town-badge-neutral">
                    {detectedBackendLabel}
                  </span>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {loadedNativeModels.map((model) => {
                    const selected = model.id === trimmedModelId;
                    return (
                      <button
                        className={cn(
                          "inline-flex items-center gap-1.5 rounded-lg border px-2 py-1 font-mono text-[11px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                          selected
                            ? "border-foreground/35 bg-muted text-foreground"
                            : "border-border/70 bg-background/70 text-muted-foreground hover:border-border-hover hover:text-foreground",
                        )}
                        disabled={disabled}
                        key={model.id}
                        onClick={() => {
                          dispatchDraft({
                            type: "setModelId",
                            value: model.id,
                          });
                          resetTest();
                        }}
                        type="button"
                      >
                        <span
                          aria-hidden="true"
                          className="size-1.5 rounded-full bg-telemetry-ok"
                        />
                        <span>{model.id}</span>
                        {model.vram_bytes && model.vram_bytes > 0 ? (
                          <span className="text-muted-foreground">
                            · {formatGiB(model.vram_bytes, language)}
                          </span>
                        ) : null}
                      </button>
                    );
                  })}
                </div>
              </div>
            ) : null}

            {inspectedModel ? (
              <ByokNativeSpecDetail
                backendLabel={
                  backendDisplayLabel(
                    inspectedModel.detected_backend ?? detectedBackend,
                    t,
                  ) ?? undefined
                }
                language={language}
                model={inspectedModel}
                t={t}
              />
            ) : null}
          </div>
        ) : null}

        <div className="mt-3 flex min-h-7 items-center gap-2 px-1">
          <div className="min-w-0 flex-1">
            {kit !== undefined ? (
              <div
                className="flex items-center gap-1.5 text-xs text-muted-foreground"
                role="status"
              >
                {kit ? <Icon icon={ServerStack01Icon} size={16} /> : null}
                {[
                  t(kit ? m.hostedKit : m.hostedStandard),
                  models.data && !listed.length ? t(m.hostedEmpty) : null,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </div>
            ) : (
              testResultNode
            )}
          </div>
          {hosted && hasSavedConfig && !dirty ? (
            <Button
              data-voice-risk="never"
              disabled={disabled}
              onClick={() => setConfirmRemoval(true)}
              size="compact"
              tone="ghost"
              type="button"
            >
              {t(m.hostedRemove)}
            </Button>
          ) : null}
          {confirmRemoval ? (
            <ModalDialog
              footer={
                <>
                  <Button
                    onClick={() => setConfirmRemoval(false)}
                    type="button"
                  >
                    {t(commonMessages.cancel)}
                  </Button>
                  <Button
                    data-voice-risk="never"
                    disabled={disabled}
                    onClick={() => {
                      setConfirmRemoval(false);
                      resetAll();
                      switcher.request({
                        forget_self_hosted: true,
                        mode: "byok",
                      });
                    }}
                    tone="danger"
                    type="button"
                  >
                    {t(m.hostedConfirmRemove)}
                  </Button>
                </>
              }
              onClose={() => setConfirmRemoval(false)}
              size="md"
              title={t(m.hostedRemove)}
            >
              <p className="px-5 py-4 text-sm text-muted-foreground">
                {t(m.hostedRemoveHelp)}
              </p>
            </ModalDialog>
          ) : null}
          <Button
            disabled={
              disabled ||
              (hosted
                ? !address || models.isPending
                : !complete || test.isPending)
            }
            loading={hosted ? models.isPending : test.isPending}
            onClick={runTest}
            size="compact"
            tone="subtle"
          >
            {t(m.byokTest)}
          </Button>
          {dirty && hasSavedConfig ? (
            <Button
              disabled={disabled}
              onClick={cancelEditing}
              size="compact"
              tone="ghost"
            >
              {t(commonMessages.cancel)}
            </Button>
          ) : null}
          {dirty || !hasSavedConfig ? (
            <Button
              data-voice-risk="never"
              disabled={disabled || !complete || aliasIntentBlocked}
              loading={
                hosted
                  ? Boolean(switcher.pending?.self_hosted)
                  : switcher.pending?.mode === "byok"
              }
              size="compact"
              tone="primary"
              type="submit"
            >
              {t(
                active
                  ? commonMessages.save
                  : hosted
                    ? m.hostedSave
                    : m.saveAndSwitch,
              )}
            </Button>
          ) : !active ? (
            <Button
              data-voice-risk="never"
              disabled={disabled || !complete || aliasIntentBlocked}
              loading={
                hosted
                  ? Boolean(switcher.pending?.self_hosted)
                  : switcher.pending?.mode === "byok"
              }
              onClick={submitByok}
              size="compact"
              tone="primary"
            >
              {t(m.switchModel)}
            </Button>
          ) : null}
        </div>
      </form>
    </>
  );
}

/** A BYOK setting laid out like every other Settings row. */
function ByokRow({
  children,
  description,
  htmlFor,
  label,
}: {
  children: ReactNode;
  description?: string;
  htmlFor: string;
  label: string;
}) {
  // A SettingRow whose label is a <label>: fields are 36px, so the padding is
  // trimmed to keep the row at the shared 56px.
  return (
    <div className="flex min-h-14 flex-col gap-3 px-4 py-2.5 sm:flex-row sm:items-center sm:justify-between">
      <div className="min-w-0">
        <label
          className="block text-sm font-medium text-foreground"
          htmlFor={htmlFor}
        >
          {label}
        </label>
        {description ? (
          <p className="mt-0.5 text-xs text-muted-foreground">{description}</p>
        ) : null}
      </div>
      <div className="w-full shrink-0 sm:w-[26rem]">{children}</div>
    </div>
  );
}

function ByokNativeSpecDetail({
  backendLabel,
  language,
  model,
  t,
}: {
  readonly backendLabel?: string;
  readonly language: Language;
  readonly model: ByokModel;
  readonly t: Translate;
}) {
  const memoryParts: string[] = [];
  if (model.vram_bytes && model.vram_bytes > 0) {
    memoryParts.push(
      t(m.byokNativeVramValue, {
        vram: formatGiB(model.vram_bytes, language),
      }),
    );
  }
  if (model.size_bytes && model.size_bytes > 0) {
    memoryParts.push(
      t(m.byokNativeSizeValue, {
        size: formatGiB(model.size_bytes, language),
      }),
    );
  }

  const contextText =
    model.loaded_context_window && model.max_context_window
      ? t(m.byokNativeContextLoadedOfMax, {
          loaded: formatTokenCapacity(model.loaded_context_window),
          max: formatTokenCapacity(model.max_context_window),
        })
      : model.loaded_context_window
        ? formatTokenCapacity(model.loaded_context_window)
        : model.max_context_window
          ? formatTokenCapacity(model.max_context_window)
          : model.context_window
            ? formatTokenCapacity(model.context_window)
            : null;

  const archParts = [
    model.architecture,
    model.parameter_size,
    model.quantization,
    model.publisher,
  ].filter(
    (part): part is string =>
      typeof part === "string" && part.trim().length > 0,
  );

  const capabilities = Array.isArray(model.capabilities)
    ? model.capabilities.filter(
        (cap): cap is string =>
          typeof cap === "string" && cap.trim().length > 0,
      )
    : [];
  const expiresAt =
    typeof model.expires_at === "string" ? model.expires_at.trim() : "";
  const buildInfo =
    typeof model.build_info === "string" ? model.build_info.trim() : "";

  return (
    <div
      className="space-y-2 border-t border-border/60 pt-2.5 first:border-t-0 first:pt-0"
      data-byok-model-detail={model.id}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="truncate font-mono text-xs font-medium text-foreground">
            {model.id}
          </span>
          {backendLabel ? (
            <span className="town-badge town-badge-neutral">
              {backendLabel}
            </span>
          ) : null}
          {model.state === "loaded" ? (
            <StatusPill tone="success">{t(m.byokStateLoaded)}</StatusPill>
          ) : model.state === "not_loaded" ? (
            <StatusPill tone="neutral">{t(m.byokStateNotLoaded)}</StatusPill>
          ) : null}
        </div>
        <span className="text-[11px] text-muted-foreground">
          {t(m.byokNativeSpecTitle)}
        </span>
      </div>

      <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
        {memoryParts.length > 0 ? (
          <div className="rounded-lg bg-muted/40 px-2.5 py-1.5">
            <div className="text-[10.5px] text-muted-foreground">
              {t(m.byokNativeMemoryLabel)}
            </div>
            <div className="mt-0.5 font-mono text-foreground">
              {memoryParts.join(" · ")}
            </div>
          </div>
        ) : null}
        {contextText ? (
          <div className="rounded-lg bg-muted/40 px-2.5 py-1.5">
            <div className="text-[10.5px] text-muted-foreground">
              {t(m.byokNativeContextLabel)}
            </div>
            <div className="mt-0.5 font-mono text-foreground">
              {contextText}
            </div>
          </div>
        ) : null}
        {archParts.length > 0 ? (
          <div className="rounded-lg bg-muted/40 px-2.5 py-1.5">
            <div className="text-[10.5px] text-muted-foreground">
              {t(m.byokNativeArchLabel)}
            </div>
            <div className="mt-0.5 truncate font-mono text-foreground">
              {archParts.join(" · ")}
            </div>
          </div>
        ) : null}
      </div>

      {capabilities.length > 0 || expiresAt || buildInfo ? (
        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
          <div className="flex flex-wrap items-center gap-1.5">
            {capabilities.map((cap) => (
              <span className="town-badge town-badge-neutral" key={cap}>
                {cap}
              </span>
            ))}
          </div>
          <div className="flex flex-wrap items-center gap-2 font-mono">
            {expiresAt ? (
              <span>
                {t(m.byokNativeExpiresLabel)}{" "}
                <strong className="text-foreground">
                  {formatExpiryCompact(expiresAt, language)}
                </strong>
              </span>
            ) : null}
            {buildInfo ? (
              <span className="truncate">
                {t(m.byokNativeBuildLabel)}: {buildInfo}
              </span>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}
