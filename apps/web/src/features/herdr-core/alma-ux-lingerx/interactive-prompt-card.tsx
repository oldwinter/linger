import {
  Alert01Icon,
  ArrowDown01Icon,
  Cancel01Icon,
  CheckmarkSquare02Icon,
  CommandLineIcon,
  FlashIcon,
  SentIcon,
  SquareIcon,
} from "@hugeicons/core-free-icons";
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { interfaceLayoutMessages as lm } from "@/features/rooms/interface-mode/interface-layout.messages";
import { resolveLayoutPolicyFromContext } from "@/features/rooms/interface-mode/layout-policy";
import { useInterfaceMode } from "@/features/rooms/interface-mode/workspace-context";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { HerdrCoreApiError, type HerdrCoreClient } from "../api";
import { herdrCoreMessages as m } from "../herdr-core.messages";
import { terminalDisplayName, terminalStatusWord } from "../tree";
import type { HerdrCoreTerminal } from "../types";
import { herdrCoreUxMessages as ux } from "./herdr-core-ux.messages";
import {
  isFreeTextOption,
  isSameAsk,
  moveKeys,
  parsePrompt,
  type PendingPrompt,
  type PromptOption,
} from "./prompt-parser";

export interface InteractivePromptCardProps {
  readonly client: HerdrCoreClient;
  readonly terminal: HerdrCoreTerminal;
  readonly screenText: string | undefined;
  readonly canWrite: boolean;
  readonly compact?: boolean;
  readonly className?: string;
  readonly onSent?: (feedbackText: string) => void;
  readonly onRefresh?: () => void;
  readonly onTakeOver?: () => void;
  readonly onDismiss?: () => void;
}

interface CardNotice {
  readonly tone: "warning" | "danger";
  readonly text: string;
}

function promptFingerprint(prompt: PendingPrompt | null): string {
  if (!prompt) return "";
  return JSON.stringify([
    prompt.kind,
    prompt.question,
    prompt.context?.title ?? "",
    prompt.context?.detail ?? [],
    prompt.context?.command ?? "",
    prompt.context?.notes ?? [],
    prompt.context?.raw ?? null,
    prompt.options.map((o) => [o.number, o.label, o.checked]),
    prompt.submit?.label ?? "",
  ]);
}

function buildBlockedGuard(terminal: HerdrCoreTerminal) {
  if (
    typeof terminal.created_ms === "number" &&
    typeof terminal.turn === "number" &&
    typeof terminal.status_ms === "number" &&
    terminal.status_ms > 0
  ) {
    return {
      created_ms: terminal.created_ms,
      turn: terminal.turn,
      status_ms: terminal.status_ms,
    };
  }
  return undefined;
}

/**
 * Structured interactive prompt / approval card rendered from live terminal
 * screen text. Performs a mandatory fresh `GET /terminal/read` + `isSameAsk`
 * double-check before transmitting any keystroke or reply.
 */
export function InteractivePromptCard({
  client,
  terminal,
  screenText,
  canWrite,
  compact = false,
  className,
  onSent,
  onRefresh,
  onTakeOver,
  onDismiss,
}: InteractivePromptCardProps) {
  const t = useT();
  const simplifyApprovalCards =
    resolveLayoutPolicyFromContext(useInterfaceMode()).simplifyApprovalCards;
  const parsedFromProp = useMemo(
    () => (screenText ? parsePrompt(screenText) : null),
    [screenText],
  );
  const propFingerprint = useMemo(
    () => promptFingerprint(parsedFromProp),
    [parsedFromProp],
  );

  const [overridePrompt, setOverridePrompt] = useState<PendingPrompt | null>(
    null,
  );
  const [dismissedCleared, setDismissedCleared] = useState(false);
  const [phase, setPhase] = useState<"idle" | "verifying" | "sending">("idle");
  const [notice, setNotice] = useState<CardNotice | null>(null);
  const [showRawPreview, setShowRawPreview] = useState(false);
  const [simplifiedDetailsOpen, setSimplifiedDetailsOpen] = useState(false);
  const detailsPanelId = useId();
  const [customReplyOpen, setCustomReplyOpen] = useState(false);
  const [customReplyText, setCustomReplyText] = useState("");
  const abortRef = useRef<AbortController | null>(null);
  const busyRef = useRef(false);
  const prevPropFingerprintRef = useRef(propFingerprint);

  useEffect(() => {
    if (prevPropFingerprintRef.current !== propFingerprint) {
      prevPropFingerprintRef.current = propFingerprint;
      setOverridePrompt(null);
      setDismissedCleared(false);
      setNotice(null);
    }
  }, [propFingerprint]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      busyRef.current = false;
    };
  }, [terminal.address, terminal.created_ms]);

  const activePrompt = dismissedCleared
    ? null
    : (overridePrompt ?? parsedFromProp);

  if (!activePrompt) {
    if (dismissedCleared && notice) {
      return (
        <section
          aria-label={t(ux.promptCardTitle)}
          className={cn(
            "flex min-w-0 shrink-0 items-center justify-between gap-2 rounded-xl border border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)]/80 px-3 py-2 text-xs text-[var(--app-status-warning-text)] shadow-xs",
            className,
          )}
          data-testid="herdr-prompt-dismissed-notice"
          role="status"
        >
          <div className="flex min-w-0 items-center gap-1.5">
            <Icon className="shrink-0" icon={Alert01Icon} size={13} />
            <span className="[overflow-wrap:anywhere]">{notice.text}</span>
          </div>
          <button
            aria-label={t(ux.promptCardDismiss)}
            className="shrink-0 rounded-md p-1 text-current/80 transition-colors hover:bg-card/60 hover:text-current focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-voice-close=""
            onClick={() => setNotice(null)}
            type="button"
          >
            <Icon icon={Cancel01Icon} size={12} />
          </button>
        </section>
      );
    }
    return null;
  }

  const isLive = terminal.state === "live";
  const displayName = terminalDisplayName(terminal);
  const isBusy = phase !== "idle";
  const hasFreeTextOption =
    activePrompt.options.some((_, idx) =>
      isFreeTextOption(activePrompt, idx),
    ) || terminal.status?.kind === "question";
  const hasContextPanel = Boolean(
    activePrompt.context &&
    (activePrompt.context.title ||
      activePrompt.context.detail.length > 0 ||
      activePrompt.context.command ||
      activePrompt.context.notes.length > 0 ||
      activePrompt.context.raw),
  );
  const trimmedScreenText = screenText?.trimEnd() ?? "";
  const hasSimplifiedDetails = Boolean(
    activePrompt.context?.command ||
    activePrompt.context?.raw ||
    trimmedScreenText,
  );

  async function verifyScreenUnchanged(
    expectedPrompt: PendingPrompt,
  ): Promise<PendingPrompt | null> {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setPhase("verifying");
    setNotice(null);

    const latestRead = await client.readTerminal(
      terminal.address,
      120,
      controller.signal,
    );
    if (controller.signal.aborted) return null;

    const latestPrompt = parsePrompt(latestRead.text ?? "");
    if (!latestPrompt) {
      setDismissedCleared(true);
      setOverridePrompt(null);
      setNotice({
        tone: "warning",
        text: t(ux.promptCardPromptDismissed),
      });
      onRefresh?.();
      return null;
    }

    if (!isSameAsk(expectedPrompt, latestPrompt)) {
      setOverridePrompt(latestPrompt);
      setDismissedCleared(false);
      setNotice({
        tone: "warning",
        text: t(ux.promptCardScreenChanged),
      });
      onRefresh?.();
      return null;
    }

    return latestPrompt;
  }

  async function handleOptionAction(option: PromptOption, index: number) {
    if (!canWrite || !isLive || !activePrompt || busyRef.current || isBusy) {
      return;
    }
    busyRef.current = true;
    try {
      const latestPrompt = await verifyScreenUnchanged(activePrompt);
      if (!latestPrompt) return;

      const isCheckbox = option.checked !== null;
      if (isCheckbox && latestPrompt.cursor === null) {
        return;
      }

      setPhase("sending");
      const keys = isCheckbox
        ? [...moveKeys(latestPrompt, index, { confirm: false }), "space"]
        : moveKeys(latestPrompt, index, { confirm: true });

      if (keys.length === 0) return;

      const blocked =
        terminalStatusWord(terminal) === "blocked"
          ? buildBlockedGuard(terminal)
          : undefined;
      await client.sendKeys({
        address: terminal.address,
        keys,
        ...(blocked ? { blocked } : {}),
      });
      if (!isCheckbox) {
        onSent?.(`${option.label} → ${displayName}`);
      }
      onRefresh?.();
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") return;
      const message =
        error instanceof HerdrCoreApiError
          ? error.message
          : error instanceof Error
            ? error.message
            : String(error);
      setNotice({ tone: "danger", text: message });
    } finally {
      busyRef.current = false;
      setPhase("idle");
    }
  }

  async function handleSubmitMultiSelect() {
    if (
      !canWrite ||
      !isLive ||
      !activePrompt?.submit ||
      busyRef.current ||
      isBusy
    ) {
      return;
    }
    busyRef.current = true;
    try {
      const latestPrompt = await verifyScreenUnchanged(activePrompt);
      if (!latestPrompt || !latestPrompt.submit) return;

      setPhase("sending");
      const keys = moveKeys(latestPrompt, 0, {
        confirm: true,
        targetSubmit: true,
      });
      if (keys.length === 0) return;
      const blocked =
        terminalStatusWord(terminal) === "blocked"
          ? buildBlockedGuard(terminal)
          : undefined;
      await client.sendKeys({
        address: terminal.address,
        keys,
        ...(blocked ? { blocked } : {}),
      });
      onSent?.(`${latestPrompt.submit.label} → ${displayName}`);
      onRefresh?.();
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") return;
      setNotice({
        tone: "danger",
        text: error instanceof Error ? error.message : String(error),
      });
    } finally {
      busyRef.current = false;
      setPhase("idle");
    }
  }

  async function handleCustomReplySubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const reply = customReplyText.trim();
    if (
      !canWrite ||
      !isLive ||
      !activePrompt ||
      busyRef.current ||
      isBusy ||
      !reply
    ) {
      return;
    }

    busyRef.current = true;
    try {
      const latestPrompt = await verifyScreenUnchanged(activePrompt);
      if (!latestPrompt) return;

      setPhase("sending");
      const freeTextIndex = latestPrompt.options.findIndex((_, idx) =>
        isFreeTextOption(latestPrompt, idx),
      );
      const isBlocked = terminalStatusWord(terminal) === "blocked";
      const blocked = isBlocked ? buildBlockedGuard(terminal) : undefined;
      if (freeTextIndex >= 0 && latestPrompt.cursor !== null) {
        const navKeys = moveKeys(latestPrompt, freeTextIndex, {
          confirm: false,
        });
        if (navKeys.length > 0) {
          await client.sendKeys({
            address: terminal.address,
            keys: navKeys,
            ...(blocked ? { blocked } : {}),
          });
        }
      }

      await client.sendPrompt({
        address: terminal.address,
        text: reply,
        ...(isBlocked ? { if: "blocked" as const } : {}),
        ...(blocked ? { blocked } : {}),
        ...(typeof terminal.turn === "number" ? { turn: terminal.turn } : {}),
      });
      setCustomReplyText("");
      setCustomReplyOpen(false);
      onSent?.(`${reply} → ${displayName}`);
      onRefresh?.();
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") return;
      setNotice({
        tone: "danger",
        text: error instanceof Error ? error.message : String(error),
      });
    } finally {
      busyRef.current = false;
      setPhase("idle");
    }
  }

  function handleCustomReplyKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setCustomReplyOpen(false);
    }
  }

  return (
    <section
      aria-label={activePrompt.question || t(ux.promptCardTitle)}
      className={cn(
        "flex min-w-0 shrink-0 flex-col overflow-hidden rounded-xl border border-[var(--app-status-warning-border)] bg-card shadow-xs",
        className,
      )}
      data-prompt-kind={activePrompt.kind}
      data-testid="herdr-interactive-prompt-card"
    >
      {/* Header */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/80 bg-[var(--app-status-warning-surface)]/70 px-3 py-1.5">
        <div className="flex min-w-0 items-center gap-1.5 text-xs font-semibold text-[var(--app-status-warning-text)]">
          <Icon className="shrink-0" icon={Alert01Icon} size={13} />
          <span className="truncate">
            {activePrompt.context?.title || t(ux.promptCardTitle)}
          </span>
          <span className="shrink-0 rounded-full bg-card/80 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground tabular-nums">
            {t(ux.promptCardOptionCount, {
              count: activePrompt.options.length,
            })}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {!simplifyApprovalCards && screenText ? (
            <button
              aria-expanded={showRawPreview}
              className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-muted/70 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => setShowRawPreview((v) => !v)}
              type="button"
            >
              <span>{t(ux.promptCardRawScreenToggle)}</span>
              <Icon
                className={cn(
                  "transition-transform",
                  showRawPreview && "rotate-180",
                )}
                icon={ArrowDown01Icon}
                size={11}
              />
            </button>
          ) : null}
          {onDismiss ? (
            <button
              aria-label={t(ux.promptCardDismiss)}
              className="rounded-md p-1 text-muted-foreground transition-colors hover:bg-muted/70 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              data-voice-close=""
              onClick={onDismiss}
              type="button"
            >
              <Icon icon={Cancel01Icon} size={12} />
            </button>
          ) : null}
        </div>
      </div>

      {/* Scrollable upper region: question, command context, notes */}
      <div
        className={cn(
          "workspace-scrollbar flex flex-col gap-2 overflow-y-auto px-3 py-2 text-xs",
          compact ? "max-h-28" : "max-h-40",
        )}
        data-testid="herdr-prompt-card-context"
      >
        {activePrompt.question ? (
          <p className="font-medium leading-snug text-foreground [overflow-wrap:anywhere]">
            {activePrompt.question}
          </p>
        ) : null}

        {hasContextPanel && activePrompt.context ? (
          <div className="flex flex-col gap-1.5">
            {activePrompt.context.clipped ? (
              <p className="text-[11px] text-muted-foreground">
                {t(ux.promptCardClippedHint)}
              </p>
            ) : null}
            {activePrompt.context.detail.map((line, idx) => (
              <p
                className="text-[11px] leading-snug text-muted-foreground [overflow-wrap:anywhere]"
                key={`detail-${idx}`}
              >
                {line}
              </p>
            ))}
            {activePrompt.context.notes.length > 0 ? (
              <div className="flex flex-col gap-1 rounded-lg border border-[var(--app-status-warning-border)]/70 bg-[var(--app-status-warning-surface)]/50 px-2.5 py-1.5 text-[11px] text-[var(--app-status-warning-text)]">
                {activePrompt.context.notes.map((note, idx) => (
                  <p className="m-0 leading-snug" key={`note-${idx}`}>
                    {note}
                  </p>
                ))}
              </div>
            ) : null}
            {!simplifyApprovalCards ? (
              <>
                {activePrompt.context.command ? (
                  <div className="flex items-start gap-1.5 rounded-lg border border-border bg-muted/45 px-2.5 py-1.5 font-mono text-[11px] text-foreground">
                    <Icon
                      className="mt-0.5 shrink-0 text-muted-foreground"
                      icon={CommandLineIcon}
                      size={12}
                    />
                    <pre className="m-0 min-w-0 flex-1 whitespace-pre-wrap break-words">
                      {activePrompt.context.command}
                    </pre>
                  </div>
                ) : null}
                {activePrompt.context.raw ? (
                  <pre className="m-0 max-h-24 overflow-auto whitespace-pre-wrap rounded-lg border border-border bg-muted/35 p-2 font-mono text-[11px] text-muted-foreground [overflow-wrap:anywhere]">
                    {activePrompt.context.raw}
                  </pre>
                ) : null}
              </>
            ) : null}
          </div>
        ) : null}

        {simplifyApprovalCards && hasSimplifiedDetails ? (
          <div className="flex flex-col gap-1.5">
            <button
              aria-controls={detailsPanelId}
              aria-expanded={simplifiedDetailsOpen}
              className="inline-flex w-fit items-center gap-1 rounded-md px-1 py-0.5 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              data-testid="herdr-prompt-details-toggle"
              data-voice-close={simplifiedDetailsOpen ? "" : undefined}
              onClick={() => setSimplifiedDetailsOpen((v) => !v)}
              type="button"
            >
              <span>
                {t(
                  simplifiedDetailsOpen
                    ? lm.approvalHideDetails
                    : lm.approvalViewDetails,
                )}
              </span>
              <Icon
                className={cn(
                  "transition-transform duration-150 motion-reduce:transition-none",
                  simplifiedDetailsOpen && "rotate-180",
                )}
                icon={ArrowDown01Icon}
                size={11}
              />
            </button>
            {simplifiedDetailsOpen ? (
              <div
                className="flex flex-col gap-1.5"
                data-testid="herdr-prompt-details-body"
                id={detailsPanelId}
              >
                {activePrompt.context?.command ? (
                  <div className="flex items-start gap-1.5 rounded-lg border border-border bg-muted/45 px-2.5 py-1.5 font-mono text-[11px] text-foreground">
                    <Icon
                      className="mt-0.5 shrink-0 text-muted-foreground"
                      icon={CommandLineIcon}
                      size={12}
                    />
                    <pre className="m-0 min-w-0 flex-1 whitespace-pre-wrap break-words">
                      {activePrompt.context.command}
                    </pre>
                  </div>
                ) : null}
                {activePrompt.context?.raw ? (
                  <pre className="m-0 max-h-24 overflow-auto whitespace-pre-wrap rounded-lg border border-border bg-muted/35 p-2 font-mono text-[11px] text-muted-foreground [overflow-wrap:anywhere]">
                    {activePrompt.context.raw}
                  </pre>
                ) : null}
                {!activePrompt.context?.command &&
                !activePrompt.context?.raw &&
                trimmedScreenText ? (
                  <pre
                    className="m-0 max-h-28 overflow-auto whitespace-pre-wrap rounded-lg border border-border bg-muted/40 p-2 font-mono text-[11px] leading-relaxed text-foreground [overflow-wrap:anywhere]"
                    data-testid="herdr-prompt-raw-screen"
                  >
                    {trimmedScreenText}
                  </pre>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}

        {showRawPreview && screenText ? (
          <pre
            className="m-0 max-h-28 overflow-auto whitespace-pre-wrap rounded-lg border border-border bg-muted/40 p-2 font-mono text-[11px] leading-relaxed text-foreground [overflow-wrap:anywhere]"
            data-testid="herdr-prompt-raw-screen"
          >
            {screenText.trimEnd()}
          </pre>
        ) : null}
      </div>

      {/* Inline pre-send notice (screen changed / dismissed / error) */}
      {notice ? (
        <div
          className={cn(
            "mx-3 mb-1.5 flex items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-[11px]",
            notice.tone === "danger"
              ? "border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)] text-[var(--app-status-danger-text)]"
              : "border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] text-[var(--app-status-warning-text)]",
          )}
          data-testid="herdr-prompt-card-notice"
          role={notice.tone === "danger" ? "alert" : "status"}
        >
          <span className="min-w-0 flex-1 break-words">{notice.text}</span>
          <button
            aria-label={t(ux.promptCardDismiss)}
            className="shrink-0 rounded p-0.5 opacity-75 hover:opacity-100"
            data-voice-close=""
            onClick={() => setNotice(null)}
            type="button"
          >
            <Icon icon={Cancel01Icon} size={11} />
          </button>
        </div>
      ) : null}

      {/* Fixed lower region: structured options, multi-select Submit, custom reply */}
      <div
        className="flex shrink-0 flex-col gap-1.5 border-t border-border/80 bg-muted/20 px-3 py-2"
        data-testid="herdr-prompt-card-actions"
      >
        <div className="flex flex-col gap-1">
          {activePrompt.options.map((option, index) => {
            const isCheckbox = option.checked !== null;
            const isPrimaryChoice =
              !isCheckbox &&
              (option.selected ||
                (activePrompt.cursor === null && index === 0));
            return (
              <button
                aria-checked={isCheckbox ? Boolean(option.checked) : undefined}
                className={cn(
                  "flex min-h-8 w-full items-center gap-2 rounded-lg border px-2.5 py-1.5 text-left text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-55",
                  isPrimaryChoice
                    ? "border-foreground/40 bg-card font-medium text-foreground shadow-outline hover:bg-muted/60"
                    : "border-border bg-card/85 text-foreground hover:border-foreground/30 hover:bg-muted/50",
                )}
                data-testid={`herdr-prompt-option-${option.number}`}
                data-voice-risk="never"
                disabled={!canWrite || !isLive || isBusy}
                key={`${option.number}:${option.label}`}
                onClick={() => void handleOptionAction(option, index)}
                role={isCheckbox ? "checkbox" : undefined}
                type="button"
              >
                <span className="inline-flex size-5 shrink-0 items-center justify-center rounded-md border border-border bg-muted/60 font-mono text-[10px] font-semibold text-muted-foreground tabular-nums">
                  {option.number}
                </span>
                {isCheckbox ? (
                  <Icon
                    className={cn(
                      "shrink-0",
                      option.checked
                        ? "text-foreground"
                        : "text-muted-foreground",
                    )}
                    icon={option.checked ? CheckmarkSquare02Icon : SquareIcon}
                    size={14}
                  />
                ) : null}
                <span className="min-w-0 flex-1 break-words leading-snug">
                  {option.label}
                </span>
                {option.selected ? (
                  <span
                    aria-hidden="true"
                    className="shrink-0 font-mono text-[10px] text-muted-foreground"
                  >
                    ❯
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>

        {/* Footer action row: Submit (multi-select), Custom reply toggle, status, Take Over */}
        <div className="flex flex-wrap items-center justify-between gap-1.5 pt-0.5">
          <div className="flex flex-wrap items-center gap-1.5">
            {activePrompt.submit ? (
              <Button
                data-testid="herdr-prompt-submit"
                data-voice-risk="never"
                disabled={!canWrite || !isLive || isBusy}
                loading={phase === "sending"}
                onClick={() => void handleSubmitMultiSelect()}
                size="compact"
                tone="primary"
                type="button"
              >
                {activePrompt.submit.label || t(ux.promptCardSubmit)}
              </Button>
            ) : null}

            {canWrite && isLive && hasFreeTextOption ? (
              <button
                aria-expanded={customReplyOpen}
                className="inline-flex h-7 items-center gap-1 rounded-md border border-border bg-card px-2 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                data-testid="herdr-prompt-custom-reply-toggle"
                onClick={() => setCustomReplyOpen((v) => !v)}
                type="button"
              >
                <span>{t(ux.promptCardCustomReplyLabel)}</span>
              </button>
            ) : null}

            {!canWrite && isLive ? (
              <span className="text-[11px] text-muted-foreground">
                {t(ux.promptCardReadOnlyHint)}
              </span>
            ) : null}
          </div>

          <div className="flex items-center gap-1.5">
            {phase === "verifying" ? (
              <span className="text-[11px] text-muted-foreground">
                {t(ux.promptCardVerifying)}
              </span>
            ) : phase === "sending" ? (
              <span className="text-[11px] text-muted-foreground">
                {t(ux.promptCardSending)}
              </span>
            ) : !simplifyApprovalCards && activePrompt.hints ? (
              <span className="truncate font-mono text-[10px] text-muted-foreground">
                {activePrompt.hints}
              </span>
            ) : null}

            {!canWrite && isLive && onTakeOver ? (
              <Button
                data-voice-risk="confirm"
                onClick={onTakeOver}
                size="compact"
                tone="primary"
                type="button"
              >
                <Icon icon={FlashIcon} size={12} />
                <span>{t(m.takeOverAction)}</span>
              </Button>
            ) : null}
          </div>
        </div>

        {customReplyOpen && canWrite && isLive ? (
          <form
            className="flex items-center gap-1.5 pt-1"
            data-testid="herdr-prompt-custom-reply-form"
            onSubmit={(event) => void handleCustomReplySubmit(event)}
          >
            <input
              aria-label={t(ux.promptCardCustomReplyPlaceholder)}
              className="h-8 min-w-0 flex-1 rounded-lg border border-border bg-card px-2.5 text-xs text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              data-testid="herdr-prompt-custom-reply-input"
              disabled={isBusy}
              onChange={(event) => setCustomReplyText(event.target.value)}
              onKeyDown={handleCustomReplyKeyDown}
              placeholder={t(ux.promptCardCustomReplyPlaceholder)}
              type="text"
              value={customReplyText}
            />
            <Button
              data-testid="herdr-prompt-custom-reply-submit"
              data-voice-risk="never"
              disabled={!customReplyText.trim() || isBusy}
              loading={phase === "sending"}
              size="compact"
              tone="primary"
              type="submit"
            >
              <Icon icon={SentIcon} size={12} />
              <span>{t(ux.promptCardCustomReplySend)}</span>
            </Button>
          </form>
        ) : null}
      </div>
    </section>
  );
}
