import { ArrowDown01Icon, ArrowRight01Icon } from "@hugeicons/core-free-icons";
import {
  AnimatePresence,
  m as motionElem,
  useReducedMotion,
} from "motion/react";
import { useState } from "react";

import { Icon } from "@/components/ui/icon";
import { StatusPill } from "@/components/ui/status-pill";
import type { Language } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";

import {
  asNonEmptyString,
  asRecord,
  asString,
  clampPct,
  finiteNumber,
  formatInteger,
  formatMs,
  formatRate,
} from "./system-monitor-format";
import { systemMonitorMessages as m } from "./system-monitor.messages";
import type {
  SystemTelemetryInference,
  SystemTelemetryRequest,
  SystemTelemetrySlot,
} from "./system-monitor-queries";

function stageBadgeTone(
  stage: SystemTelemetryRequest["stage"],
): "info" | "neutral" | "success" | "warning" {
  switch (stage) {
    case "decoding":
      return "success";
    case "prefilling":
      return "info";
    case "queued":
      return "warning";
    case "completed":
    default:
      return "neutral";
  }
}

function resolveDisplayedSlots(
  inference: SystemTelemetryInference | null | undefined,
): readonly SystemTelemetrySlot[] {
  const slots = Array.isArray(inference?.slots)
    ? inference.slots.filter(
        (slot): slot is SystemTelemetrySlot => asRecord(slot) !== null,
      )
    : [];
  if (slots.length > 0) {
    return slots.slice(0, 8);
  }
  const totalSlots = finiteNumber(inference?.total_slots) ?? 0;
  if (!(totalSlots > 0)) {
    return [];
  }
  const requests = Array.isArray(inference?.requests)
    ? inference.requests.filter(
        (request): request is SystemTelemetryRequest =>
          asRecord(request) !== null,
      )
    : [];
  const loadedModels = Array.isArray(inference?.loaded_models)
    ? inference.loaded_models.filter(
        (model): model is NonNullable<typeof model> => asRecord(model) !== null,
      )
    : [];
  return Array.from({ length: Math.min(8, totalSlots) }, (_, index) => {
    const matchingReq = requests.find(
      (request) =>
        request.slot_id === index &&
        (request.stage === "prefilling" || request.stage === "decoding"),
    );
    return {
      id: index,
      model_id:
        asNonEmptyString(matchingReq?.model_id) ??
        asNonEmptyString(loadedModels[0]?.id) ??
        "local",
      busy: Boolean(matchingReq),
      n_ctx: finiteNumber(loadedModels[0]?.context_window),
      prompt_tokens: finiteNumber(matchingReq?.prompt_tokens),
      prompt_processed: finiteNumber(matchingReq?.prompt_processed),
      cached_prompt_tokens: finiteNumber(matchingReq?.cached_prompt_tokens),
      decoded_tokens: finiteNumber(matchingReq?.decoded_tokens),
      live_decode_tok_s: finiteNumber(matchingReq?.live_decode_tok_s),
      client: asNonEmptyString(matchingReq?.client),
    };
  });
}

export function InferenceLedgerPanel({
  inference,
}: {
  readonly inference: SystemTelemetryInference | null | undefined;
}) {
  const { language, t } = useTranslation();
  const requests = Array.isArray(inference?.requests)
    ? inference.requests.filter(
        (request): request is SystemTelemetryRequest =>
          asRecord(request) !== null,
      )
    : [];
  const [expandedReqId, setExpandedReqId] = useState<string | null>(
    () => asNonEmptyString(requests[0]?.id) ?? null,
  );
  const displayedSlots = resolveDisplayedSlots(inference);

  return (
    <section
      aria-label={t(m.ledgerRegion)}
      className="rounded-xl border border-border bg-card p-4 lg:col-span-7"
    >
      <div className="flex items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold text-foreground">
            {t(m.ledgerTitle)}
          </h2>
          <p className="text-xs text-muted-foreground">{t(m.ledgerSubtitle)}</p>
        </div>
      </div>

      <SlotStripGrid
        inference={inference}
        language={language}
        slots={displayedSlots}
      />

      {requests.length > 0 ? (
        <div className="mt-3 divide-y divide-border overflow-hidden rounded-xl border border-border">
          {requests.slice(0, 8).map((request, index) => {
            const reqKey = asNonEmptyString(request.id) ?? `req-${index}`;
            return (
              <RequestLedgerRow
                isOpen={expandedReqId === reqKey}
                key={reqKey}
                language={language}
                onToggle={() =>
                  setExpandedReqId(expandedReqId === reqKey ? null : reqKey)
                }
                request={request}
                requestKey={reqKey}
              />
            );
          })}
        </div>
      ) : (
        <div className="mt-3 border-t border-border/60 px-1 pt-5 pb-3 text-center text-xs text-muted-foreground">
          {t(m.noRequestsYet)}
        </div>
      )}
    </section>
  );
}

function SlotStripGrid({
  inference,
  language,
  slots,
}: {
  readonly inference: SystemTelemetryInference | null | undefined;
  readonly language: Language;
  readonly slots: readonly SystemTelemetrySlot[];
}) {
  const { t } = useTranslation();
  const deferredCount = finiteNumber(inference?.requests_deferred) ?? 0;

  const safeSlots = Array.isArray(slots)
    ? slots.filter(
        (slot): slot is SystemTelemetrySlot => asRecord(slot) !== null,
      )
    : [];

  if (safeSlots.length === 0) {
    return (
      <div className="mt-3 space-y-2">
        <div className="rounded-lg bg-muted/40 px-3 py-2.5 text-xs text-muted-foreground">
          {t(m.noSlotsActive)}
        </div>
        {deferredCount > 0 ? (
          <div
            className="flex items-center justify-between gap-2 rounded-lg border border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)]/50 px-3 py-1.5 text-xs text-[var(--app-status-warning-text)]"
            data-requests-deferred=""
          >
            <span>
              {t(m.slotDeferredNotice, {
                count: formatInteger(deferredCount, language),
              })}
            </span>
            <StatusPill tone="warning">
              {t(m.deferredBadge, {
                count: formatInteger(deferredCount, language),
              })}
            </StatusPill>
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <div className="mt-3 space-y-2">
      <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
        {safeSlots.map((slot, index) => {
          const loadedModels = Array.isArray(inference?.loaded_models)
            ? inference.loaded_models.filter(
                (model): model is NonNullable<typeof model> =>
                  asRecord(model) !== null,
              )
            : [];
          const slotId = finiteNumber(slot.id) ?? index;
          const slotModelId = asString(slot.model_id);
          const slotClient = asNonEmptyString(slot.client);
          const slotNCtx = finiteNumber(slot.n_ctx);
          const modelCtx = finiteNumber(
            loadedModels.find((model) => model.id === slotModelId)
              ?.context_window,
          );
          const cap =
            slotNCtx && slotNCtx > 0 ? slotNCtx : (modelCtx ?? 32_768);
          const cached = finiteNumber(slot.cached_prompt_tokens) ?? 0;
          const processed = finiteNumber(slot.prompt_processed) ?? 0;
          const decoded = finiteNumber(slot.decoded_tokens) ?? 0;
          const liveDecode = finiteNumber(slot.live_decode_tok_s);
          const cachedPct = clampPct((cached / Math.max(1, cap)) * 100);
          const prefillPct = clampPct(
            (Math.max(0, processed - cached) / Math.max(1, cap)) * 100,
          );
          const decodePct = clampPct((decoded / Math.max(1, cap)) * 100);

          const statusDetail =
            slot.busy !== true
              ? t(m.slotIdle)
              : liveDecode != null && liveDecode > 0
                ? `${slotClient ? `${slotClient} \u00b7 ` : ""}${formatRate(liveDecode, language)} ${t(m.tokPerSec)}`
                : slotClient
                  ? `${slotClient} \u00b7 ${t(m.slotPrefilling)}`
                  : t(m.slotBusy);

          return (
            <div
              className="rounded-lg border border-border/80 bg-background/60 px-2.5 py-2 text-[11px] tabular-nums"
              key={`${slotModelId}-${slotId}`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="shrink-0 font-mono font-medium text-foreground">
                  {t(m.slotLabel, { id: slotId })}
                </span>
                <span className="min-w-0 truncate text-muted-foreground">
                  {statusDetail}
                </span>
              </div>
              <div className="mt-1.5 flex h-1.5 overflow-hidden rounded-full bg-muted">
                <span
                  style={{
                    width: `${cachedPct}%`,
                    backgroundColor: "var(--telemetry-kv)",
                  }}
                />
                <span
                  style={{
                    width: `${prefillPct}%`,
                    backgroundColor: "var(--telemetry-compute)",
                  }}
                />
                <span
                  style={{
                    width: `${decodePct}%`,
                    backgroundColor: "var(--telemetry-weights)",
                  }}
                />
              </div>
            </div>
          );
        })}
      </div>
      {deferredCount > 0 ? (
        <div
          className="flex items-center justify-between gap-2 rounded-lg border border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)]/50 px-3 py-1.5 text-xs text-[var(--app-status-warning-text)]"
          data-requests-deferred=""
        >
          <span>
            {t(m.slotDeferredNotice, {
              count: formatInteger(deferredCount, language),
            })}
          </span>
          <StatusPill tone="warning">
            {t(m.deferredBadge, {
              count: formatInteger(deferredCount, language),
            })}
          </StatusPill>
        </div>
      ) : null}
    </div>
  );
}

function RequestLedgerRow({
  isOpen,
  language,
  onToggle,
  request,
  requestKey,
}: {
  readonly isOpen: boolean;
  readonly language: Language;
  readonly onToggle: () => void;
  readonly request: SystemTelemetryRequest;
  readonly requestKey: string;
}) {
  const { t } = useTranslation();
  const reducedMotion = useReducedMotion();

  const stageText =
    request.stage === "queued"
      ? t(m.stageQueued)
      : request.stage === "prefilling"
        ? t(m.stagePrefilling)
        : request.stage === "decoding"
          ? t(m.stageDecoding)
          : request.stage === "completed"
            ? t(m.stageCompleted)
            : asString(request.stage);

  const clientLabel = asString(request.client);
  const modelNameLabel = asString(request.model_name);
  const liveDecodeTokS = finiteNumber(request.live_decode_tok_s);
  const contextUsedPct = finiteNumber(request.context_used_pct);
  const gw = Math.max(0, finiteNumber(request.gateway_ms) ?? 0);
  const pre = Math.max(0, finiteNumber(request.prefill_ms) ?? 0);
  const dec = Math.max(0, finiteNumber(request.decode_ms) ?? 0);
  const barTotal = Math.max(1, gw + pre + dec);
  const promptTokens = finiteNumber(request.prompt_tokens) ?? 0;
  const cachedPromptTokens = finiteNumber(request.cached_prompt_tokens) ?? 0;
  const cachedRatio =
    promptTokens > 0 && cachedPromptTokens > 0
      ? Math.min(1, Math.max(0, cachedPromptTokens / promptTokens))
      : 0;
  const cachedPre = pre * cachedRatio;
  const freshPre = Math.max(0, pre - cachedPre);
  const prefixHitPct =
    promptTokens > 0
      ? Math.round((cachedPromptTokens / promptTokens) * 100)
      : null;

  return (
    <div className="bg-background/40">
      <button
        aria-expanded={isOpen}
        className="flex w-full flex-col gap-1.5 px-3 py-2 text-left text-xs transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring motion-reduce:transition-none sm:flex-row sm:items-center sm:justify-between sm:gap-2"
        onClick={onToggle}
        type="button"
      >
        <div className="flex min-w-0 items-center gap-2">
          <Icon
            className="shrink-0 text-muted-foreground"
            icon={isOpen ? ArrowDown01Icon : ArrowRight01Icon}
            size={13}
          />
          <StatusPill tone={stageBadgeTone(request.stage)}>
            {stageText}
          </StatusPill>
          <span className="min-w-0 truncate font-medium text-foreground">
            {clientLabel}
          </span>
          <span className="hidden min-w-0 truncate text-muted-foreground sm:inline">
            {modelNameLabel}
          </span>
        </div>
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-0.5 pl-5 font-mono text-[11px] tabular-nums text-muted-foreground sm:justify-end sm:pl-0">
          <span>
            {t(m.requestTtft, {
              value: formatMs(request.ttft_ms, language),
            })}
          </span>
          <span>
            {formatInteger(request.decoded_tokens, language)} {t(m.tokensUnit)}
          </span>
          <span className="font-semibold text-foreground sm:w-18 sm:text-right">
            {liveDecodeTokS != null && liveDecodeTokS > 0
              ? `${formatRate(liveDecodeTokS, language)} ${t(m.tokPerSec)}`
              : t(m.unavailableValue)}
          </span>
        </div>
      </button>

      <AnimatePresence initial={false}>
        {isOpen ? (
          <motionElem.div
            animate={{ opacity: 1, y: 0 }}
            className="border-t border-border/60 bg-muted/30 px-3 py-2.5 text-[11px] tabular-nums"
            data-request-waterfall={requestKey}
            exit={{ opacity: 0, y: -2 }}
            initial={
              reducedMotion ? { opacity: 1, y: 0 } : { opacity: 0, y: -2 }
            }
            transition={{ duration: reducedMotion ? 0 : 0.14 }}
          >
            <div className="flex h-2.5 w-full overflow-hidden rounded-full bg-muted">
              {gw > 0 ? (
                <span
                  data-waterfall-segment="gateway"
                  style={{
                    width: `${(gw / barTotal) * 100}%`,
                    backgroundColor: "var(--telemetry-apps)",
                  }}
                  title={`${t(m.waterfallGateway)}: ${formatMs(request.gateway_ms, language)}`}
                />
              ) : null}
              {cachedPre > 0 ? (
                <span
                  data-waterfall-segment="cached-prefill"
                  style={{
                    width: `${(cachedPre / barTotal) * 100}%`,
                    backgroundColor: "var(--telemetry-kv)",
                  }}
                  title={`${t(m.waterfallPrefixHit)}: ${formatInteger(request.cached_prompt_tokens, language)}/${formatInteger(request.prompt_tokens, language)} ${t(m.tokensUnit)} (${prefixHitPct ?? 0}%)`}
                />
              ) : null}
              {freshPre > 0 ? (
                <span
                  data-waterfall-segment="fresh-prefill"
                  style={{
                    width: `${(freshPre / barTotal) * 100}%`,
                    backgroundColor: "var(--telemetry-compute)",
                  }}
                  title={`${t(m.waterfallFreshPrefill)}: ${formatMs(request.prefill_ms, language)}`}
                />
              ) : null}
              {dec > 0 ? (
                <span
                  data-waterfall-segment="decode"
                  style={{
                    width: `${(dec / barTotal) * 100}%`,
                    backgroundColor: "var(--telemetry-weights)",
                  }}
                  title={`${t(m.waterfallDecode)}: ${formatMs(request.decode_ms, language)}`}
                />
              ) : null}
            </div>
            <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-muted-foreground">
              <div className="flex flex-wrap items-center gap-3">
                <span className="inline-flex items-center gap-1">
                  <span
                    aria-hidden="true"
                    className="size-1.5 rounded-full"
                    style={{ backgroundColor: "var(--telemetry-apps)" }}
                  />
                  {t(m.waterfallGateway)}{" "}
                  <strong className="text-foreground">
                    {formatMs(request.gateway_ms, language)}
                  </strong>
                </span>
                <span className="inline-flex items-center gap-1">
                  <span
                    aria-hidden="true"
                    className="size-1.5 rounded-full"
                    style={{ backgroundColor: "var(--telemetry-compute)" }}
                  />
                  {t(m.waterfallPrefill)}{" "}
                  <strong className="text-foreground">
                    {formatMs(request.prefill_ms, language)}
                  </strong>{" "}
                  ({formatInteger(request.prompt_processed, language)}/
                  {formatInteger(request.prompt_tokens, language)}{" "}
                  {t(m.tokensUnit)})
                </span>
                {prefixHitPct != null ? (
                  <span className="inline-flex items-center gap-1">
                    <span
                      aria-hidden="true"
                      className="size-1.5 rounded-full"
                      style={{ backgroundColor: "var(--telemetry-kv)" }}
                    />
                    {t(m.waterfallPrefixHit)}{" "}
                    <strong className="text-foreground">{prefixHitPct}%</strong>
                  </span>
                ) : null}
              </div>
              <span className="inline-flex items-center gap-1">
                <span
                  aria-hidden="true"
                  className="size-1.5 rounded-full"
                  style={{ backgroundColor: "var(--telemetry-weights)" }}
                />
                {t(m.waterfallDecode)}{" "}
                <strong className="text-foreground">
                  {formatMs(request.decode_ms, language)}
                </strong>
                {contextUsedPct != null
                  ? ` \u00b7 ${t(m.waterfallContext, {
                      pct: formatInteger(contextUsedPct, language),
                    })}`
                  : ""}
              </span>
            </div>
          </motionElem.div>
        ) : null}
      </AnimatePresence>
    </div>
  );
}
