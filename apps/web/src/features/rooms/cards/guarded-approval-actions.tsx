import {
  ArrowDown01Icon,
  ArrowUp02Icon,
  Cancel01Icon,
  PencilEdit01Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { flushSync } from "react-dom";

import { Button, buttonClassName } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import type { VoiceRisk } from "@/features/rooms/chat/voice-mode/voice-ui-bridge";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import { isImeComposition } from "@/lib/ime";

import {
  ApprovalExpandGuardBar,
  ApprovalShortcutKbd,
  useOptionalApprovalUxCard,
} from "./approval-ux-lingerx/approval-ux-card-context";
import { approvalUxMessages } from "./approval-ux-lingerx/approval-ux.messages";
import type { ApprovalShortcutAction } from "./approval-ux-lingerx/approval-ux-store";
import { cardsMessages } from "./cards.messages";
import { cliActionCardsMessages } from "./cli-action-confirmation.messages";

/**
 * One row in a card's box: a 32px muted icon square, one truncated line and
 * an optional 12px second line. With `onToggle` the row is a button that
 * opens and closes what sits under it.
 */
export function CardRow({
  detail,
  icon,
  onToggle,
  open = false,
  title,
  trailing,
}: {
  detail?: ReactNode;
  icon: ReactNode;
  onToggle?: () => void;
  open?: boolean;
  title: ReactNode;
  trailing?: ReactNode;
}) {
  const approvalUx = useOptionalApprovalUxCard();
  const toggleRef = useRef(onToggle);
  useLayoutEffect(() => {
    toggleRef.current = onToggle;
  });
  useEffect(() => {
    if (!approvalUx || !toggleRef.current) return;
    approvalUx.reportExpanded({
      open,
      triggerExpand: () => {
        if (!open) toggleRef.current?.();
      },
    });
  }, [approvalUx, open]);
  const body = (
    <>
      <span className="flex size-10 shrink-0 items-center justify-center [&>svg]:size-6 [&>img]:size-7 text-app-ink">
        {icon}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm text-app-ink">{title}</span>
        {detail ? (
          <span className="block truncate text-xs text-app-muted">
            {detail}
          </span>
        ) : null}
      </span>
      {onToggle ? (
        <Icon
          className={cn(
            "shrink-0 text-app-muted transition-transform duration-(--chat-resize-duration) ease-(--app-out-quint) motion-reduce:transition-none",
            open && "rotate-180",
          )}
          icon={ArrowDown01Icon}
          size={14}
        />
      ) : null}
      {trailing}
    </>
  );
  const rowClassName =
    "flex w-full min-w-0 items-center gap-2.5 rounded-lg p-2 text-left";
  return onToggle ? (
    <button
      aria-expanded={open}
      className={cn(
        rowClassName,
        "transition-colors duration-150 hover:bg-accent focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-app-focus motion-reduce:transition-none",
      )}
      onClick={onToggle}
      type="button"
    >
      {body}
    </button>
  ) : (
    <div className={rowClassName}>{body}</div>
  );
}

const subtleControl =
  "bg-secondary transition-colors duration-150 hover:bg-primary/[0.09] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-app-focus disabled:opacity-45 motion-reduce:transition-none";

function SecondConfirmBox({
  cancelRef,
  cancelText,
  confirmText,
  denyRisk,
  disabled,
  onCancel,
  onConfirm,
  onKeyDown,
  promptText,
  secondConfirmRisk,
}: {
  cancelRef: RefObject<HTMLButtonElement | null>;
  cancelText: string;
  confirmText: string;
  denyRisk?: VoiceRisk;
  disabled: boolean;
  onCancel: () => void;
  onConfirm: () => void;
  onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void;
  promptText: string;
  secondConfirmRisk?: VoiceRisk;
}) {
  const t = useT();
  return (
    <div
      aria-label={t(cardsMessages.approvalActions)}
      className="flex w-full flex-col gap-2 rounded-lg border border-app-danger-border bg-destructive/10 p-2.5"
      data-testid="second-confirm-box"
      role="group"
    >
      <p
        className="text-xs leading-5 text-app-ink [overflow-wrap:anywhere]"
        role="alert"
      >
        {promptText}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <button
          className={buttonClassName({
            className: "bg-app-surface",
            size: "large",
            tone: "secondary",
          })}
          data-testid="second-confirm-cancel"
          data-voice-risk={denyRisk}
          disabled={disabled}
          onClick={onCancel}
          onKeyDown={onKeyDown}
          ref={cancelRef}
          type="button"
        >
          {cancelText}
        </button>
        <Button
          aria-label={confirmText}
          data-testid="second-confirm-submit"
          data-voice-risk={secondConfirmRisk}
          disabled={disabled}
          onClick={onConfirm}
          onKeyDown={onKeyDown}
          size="large"
          tone="danger"
        >
          {confirmText}
        </Button>
      </div>
    </div>
  );
}

function DenyReasonControl({
  composing,
  denyLabel,
  denyRisk,
  denyShortcutKey,
  disabled,
  draft,
  hasDraft,
  inputRef,
  onDeny,
  onDraftChange,
  onKeyDown,
  onToggleComposing,
  reasonRequired,
  stacked,
  toggleLabel,
  toggleRef,
}: {
  composing: boolean;
  denyLabel: string;
  denyRisk?: VoiceRisk;
  denyShortcutKey?: string;
  disabled: boolean;
  draft: string;
  hasDraft: boolean;
  inputRef: RefObject<HTMLInputElement | null>;
  onDeny: (reason?: string) => void;
  onDraftChange: (value: string) => void;
  onKeyDown: (event: KeyboardEvent<HTMLInputElement>) => void;
  onToggleComposing: () => void;
  reasonRequired: boolean;
  stacked: boolean;
  toggleLabel: string;
  toggleRef: RefObject<HTMLButtonElement | null>;
}) {
  const t = useT();
  return (
    <div className={cn("flex min-w-0 gap-px", stacked && "w-full")}>
      <div className="grid min-w-0 flex-1">
        {/* Each layer hides on its own wrapper: the controls inside carry
            disabled:opacity, which would otherwise show a hidden layer. */}
        <div
          className={cn(
            "col-start-1 row-start-1 flex transition-opacity duration-[var(--app-floating-duration)] motion-reduce:transition-none",
            composing && "pointer-events-none opacity-0",
          )}
          data-testid="deny-plain-layer"
          inert={composing}
        >
          {/* Not the shared Button: its size class sets the radius outside
              Tailwind's layers, so a square right edge would be dropped. */}
          <button
            className={cn(
              "inline-flex h-9 w-full items-center justify-center whitespace-nowrap rounded-l-lg px-4 text-sm font-medium text-secondary-foreground",
              subtleControl,
            )}
            data-voice-risk={denyRisk}
            disabled={disabled}
            onClick={() => onDeny()}
            type="button"
          >
            {denyLabel}
            {denyShortcutKey ? (
              <ApprovalShortcutKbd keys={[denyShortcutKey]} tone="secondary" />
            ) : null}
          </button>
        </div>
        <div
          className={cn(
            "col-start-1 row-start-1 flex h-9 min-w-0 items-center gap-1 rounded-l-lg bg-secondary pr-1 pl-4 transition-opacity duration-[var(--app-floating-duration)] motion-reduce:transition-none",
            !composing && "pointer-events-none opacity-0",
          )}
          data-testid="deny-reason-layer"
          inert={!composing}
        >
          <input
            aria-label={t(cardsMessages.denyReasonLabel)}
            className="h-full w-0 min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-app-placeholder"
            disabled={disabled}
            onChange={(event) => onDraftChange(event.target.value)}
            onKeyDown={onKeyDown}
            placeholder={t(cardsMessages.denyReasonPlaceholder)}
            ref={inputRef}
            value={draft}
          />
          <button
            aria-label={t(cardsMessages.denyWithReason)}
            data-voice-risk={denyRisk ?? "confirm"}
            className="inline-flex size-7 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus disabled:opacity-45"
            disabled={disabled || (reasonRequired && !hasDraft)}
            onClick={() => onDeny(draft.trim())}
            type="button"
          >
            <Icon icon={ArrowUp02Icon} size={14} />
          </button>
        </div>
      </div>
      <button
        aria-label={toggleLabel}
        aria-pressed={composing}
        data-voice-close={composing && reasonRequired ? "" : undefined}
        data-voice-risk={
          denyRisk === "never"
            ? "never"
            : composing && !reasonRequired
              ? "confirm"
              : undefined
        }
        className={cn(
          "group/tip relative inline-flex size-9 shrink-0 items-center justify-center rounded-r-lg",
          subtleControl,
          composing ? "text-app-ink" : "text-app-muted",
        )}
        disabled={disabled}
        onClick={onToggleComposing}
        ref={toggleRef}
        type="button"
      >
        {composing ? (
          <Icon icon={Cancel01Icon} size={14} />
        ) : (
          <Icon icon={PencilEdit01Icon} size={14} />
        )}
        {hasDraft && !composing ? (
          <span
            aria-hidden="true"
            className="absolute top-1 right-1 size-1.5 rounded-full bg-app-ink"
          />
        ) : null}
        <HoverTip align="end">{toggleLabel}</HoverTip>
      </button>
    </div>
  );
}

function useGuardedDecisionShortcutRegistration({
  approvalUx,
  approveDisabled,
  approveLabel,
  composing,
  deny,
  denyLabel,
  disabled,
  hasRemember,
  isArmed,
  rememberLabel,
  requireSecondConfirm,
  triggerApprove,
  triggerRemember,
}: {
  approvalUx: ReturnType<typeof useOptionalApprovalUxCard>;
  approveDisabled: boolean;
  approveLabel: string;
  composing: boolean;
  deny: () => void;
  denyLabel: string;
  disabled: boolean;
  hasRemember: boolean;
  isArmed: boolean;
  rememberLabel?: string;
  requireSecondConfirm: boolean;
  triggerApprove: () => void;
  triggerRemember: () => void;
}) {
  const latestHandlersRef = useRef({
    deny,
    triggerApprove,
    triggerRemember,
  });
  useLayoutEffect(() => {
    latestHandlersRef.current = {
      deny,
      triggerApprove,
      triggerRemember,
    };
  });

  useEffect(() => {
    if (!approvalUx) return;
    approvalUx.reportSecondConfirmOpen(isArmed);
  }, [approvalUx, isArmed]);

  useEffect(() => {
    if (!approvalUx) return;
    approvalUx.reportDenyReasonComposing(composing);
  }, [approvalUx, composing]);

  useEffect(() => {
    if (!approvalUx) return;
    if (isArmed || composing) {
      approvalUx.registerActions([]);
      return;
    }
    const actions: ApprovalShortcutAction[] = [
      {
        disabled: approveDisabled,
        id: "approve",
        invoke: () => latestHandlersRef.current.triggerApprove(),
        kind: "approve",
        caption: approveLabel,
        opensSecondConfirm: requireSecondConfirm,
      },
    ];
    if (hasRemember && rememberLabel) {
      actions.push({
        disabled: approveDisabled,
        id: "remember",
        invoke: () => latestHandlersRef.current.triggerRemember(),
        kind: "approve_remember",
        caption: rememberLabel,
      });
    }
    actions.push({
      disabled,
      id: "deny",
      invoke: () => latestHandlersRef.current.deny(),
      kind: "deny",
      caption: denyLabel,
    });
    approvalUx.registerActions(actions);
    return () => {
      approvalUx.registerActions([]);
    };
  }, [
    approvalUx,
    approveDisabled,
    approveLabel,
    composing,
    denyLabel,
    disabled,
    hasRemember,
    isArmed,
    rememberLabel,
    requireSecondConfirm,
  ]);
}

/**
 * Approve, or the soft deny beside it. When `allowDenyReason` is enabled, the
 * pencil next to deny turns it into a reason field in place (approve shrinks
 * to a check mark to make room); pressing it again returns to a plain deny and
 * keeps the draft. When a denial needs a reason, deny opens the field and only
 * a written reason denies.
 */
export function DecisionActions({
  allowDenyReason = true,
  approveLabel: approveText,
  approveRisk = approveText === undefined ? "confirm" : undefined,
  approveTone = "primary",
  denyLabel: denyText,
  denyRisk = denyText === undefined ? "confirm" : undefined,
  disabled,
  onApprove,
  onApproveRemember,
  onDeny,
  reasonRequired = false,
  rememberLabel,
  requireSecondConfirm = false,
  secondConfirmCancelLabel,
  secondConfirmLabel,
  secondConfirmPrompt,
  secondConfirmRisk,
}: {
  allowDenyReason?: boolean;
  approveLabel?: string;
  /** What Voice Mode risks by approving, as on `data-voice-risk`. */
  approveRisk?: VoiceRisk;
  approveTone?: "primary" | "danger";
  denyLabel?: string;
  /** What Voice Mode risks by denying, as on `data-voice-risk`. */
  denyRisk?: VoiceRisk;
  disabled: boolean;
  onApprove: () => void;
  onApproveRemember?: () => void;
  onDeny: (reason?: string) => void;
  reasonRequired?: boolean;
  rememberLabel?: string;
  /** Require an in-place second confirmation step with focus on safe cancel. */
  requireSecondConfirm?: boolean;
  secondConfirmCancelLabel?: string;
  secondConfirmLabel?: string;
  secondConfirmPrompt?: string;
  secondConfirmRisk?: VoiceRisk;
}) {
  const t = useT();
  const approvalUx = useOptionalApprovalUxCard();
  const approveLabel = approveText ?? t(cardsMessages.approve);
  const denyLabel = denyText ?? t(cardsMessages.deny);
  const [composing, setComposing] = useState(false);
  const [armed, setArmed] = useState(false);
  const [draft, setDraft] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const approveButtonRef = useRef<HTMLButtonElement>(null);
  const cancelArmRef = useRef<HTMLButtonElement>(null);
  const hasDraft = draft.trim() !== "";
  const approveBlocked = Boolean(approvalUx?.approveBlocked);
  const approveDisabled = disabled || approveBlocked;
  const approveGuardTitle = approvalUx?.cooldownActive
    ? t(approvalUxMessages.cooldownGuardedHint)
    : approvalUx?.requiresExpandBeforeApprove
      ? t(approvalUxMessages.expandToReviewHint)
      : undefined;
  const isArmed = armed && requireSecondConfirm && !disabled && !composing;
  const toggleLabel = t(
    composing
      ? reasonRequired
        ? cardsMessages.closeReason
        : cardsMessages.denyWithoutReason
      : hasDraft
        ? cardsMessages.continueReason
        : cardsMessages.addReason,
  );

  function deny(reason?: string) {
    if (reasonRequired && !reason) {
      setComposingAndFocus(true);
      return;
    }
    setArmed(false);
    onDeny(reason);
  }

  function setComposingAndFocus(next: boolean) {
    flushSync(() => {
      if (next) setArmed(false);
      setComposing(next);
    });
    if (next) inputRef.current?.focus({ preventScroll: true });
    else toggleRef.current?.focus({ preventScroll: true });
  }

  function armSecondConfirm() {
    flushSync(() => {
      setComposing(false);
      setArmed(true);
    });
    // Default focus lands on the safe cancel button so muscle-memory Enter or
    // double-click cannot accidentally execute Tier C.
    cancelArmRef.current?.focus({ preventScroll: true });
  }

  function disarmSecondConfirm() {
    flushSync(() => setArmed(false));
    approveButtonRef.current?.focus({ preventScroll: true });
  }

  function onArmedButtonKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      disarmSecondConfirm();
    }
  }

  function onReasonKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    // Enter while an input method is composing picks a candidate.
    if (event.key === "Enter" && !isImeComposition(event)) {
      event.preventDefault();
      deny(draft.trim());
    } else if (event.key === "Escape") {
      event.preventDefault();
      setComposingAndFocus(false);
    }
  }

  const canComposeReason = allowDenyReason || reasonRequired;
  const hasRemember = Boolean(rememberLabel && onApproveRemember);
  const stacked = hasRemember && !composing;
  const denyShortcutKey = hasRemember ? "3" : "2";

  const triggerApprove = () => {
    if (approveDisabled) return;
    if (requireSecondConfirm) armSecondConfirm();
    else onApprove();
  };
  const triggerRemember = () => {
    if (approveDisabled) return;
    onApproveRemember?.();
  };
  useGuardedDecisionShortcutRegistration({
    approvalUx,
    approveDisabled,
    approveLabel,
    composing,
    deny,
    denyLabel,
    disabled,
    hasRemember,
    isArmed,
    rememberLabel,
    requireSecondConfirm,
    triggerApprove,
    triggerRemember,
  });

  if (isArmed) {
    return (
      <SecondConfirmBox
        cancelRef={cancelArmRef}
        cancelText={secondConfirmCancelLabel ?? t(commonMessages.cancel)}
        confirmText={
          secondConfirmLabel ?? t(cliActionCardsMessages.secondConfirmSubmit)
        }
        denyRisk={denyRisk}
        disabled={disabled}
        onCancel={disarmSecondConfirm}
        onConfirm={() => {
          setArmed(false);
          onApprove();
        }}
        onKeyDown={onArmedButtonKeyDown}
        promptText={
          secondConfirmPrompt ?? t(cliActionCardsMessages.secondConfirmPrompt)
        }
        secondConfirmRisk={secondConfirmRisk ?? approveRisk}
      />
    );
  }

  return (
    <div className="w-full">
      {!composing ? <ApprovalExpandGuardBar /> : null}
      <div
        aria-label={t(cardsMessages.approvalActions)}
        className={cn(
          "card-actions w-full gap-2",
          stacked
            ? "flex flex-col"
            : "grid transition-[grid-template-columns] duration-[var(--app-emphasized-duration)] ease-[var(--app-out-quint)] motion-reduce:transition-none",
          !stacked &&
            (composing
              ? "grid-cols-[0fr_1fr]"
              : "grid-cols-[auto_auto] justify-start"),
        )}
        role="group"
      >
        {hasRemember && composing ? (
          <span aria-hidden="true" />
        ) : (
          <button
            aria-label={approveLabel}
            className={buttonClassName({
              className: "group/tip w-full",
              size: composing ? "icon" : "large",
              tone: approveTone,
            })}
            data-approval-cooldown={
              approvalUx?.cooldownActive ? "active" : undefined
            }
            data-approval-expand-guard={
              approvalUx?.requiresExpandBeforeApprove ? "active" : undefined
            }
            data-approve-tone={approveTone}
            data-voice-risk={approveRisk}
            disabled={approveDisabled}
            onClick={triggerApprove}
            ref={approveButtonRef}
            title={approveGuardTitle}
            type="button"
          >
            {composing ? (
              <>
                <Icon icon={Tick02Icon} size={14} />
                <HoverTip align="start">{approveLabel}</HoverTip>
              </>
            ) : (
              <>
                {approveLabel}
                <ApprovalShortcutKbd
                  keys={["1", t(approvalUxMessages.keyboardShortcutEnter)]}
                  tone="primary"
                />
              </>
            )}
          </button>
        )}
        {hasRemember && !composing ? (
          <Button
            aria-label={rememberLabel}
            className="w-full"
            data-approval-cooldown={
              approvalUx?.cooldownActive ? "active" : undefined
            }
            data-approval-expand-guard={
              approvalUx?.requiresExpandBeforeApprove ? "active" : undefined
            }
            data-voice-risk="never"
            disabled={approveDisabled}
            onClick={triggerRemember}
            size="large"
            title={approveGuardTitle}
            tone="secondary"
          >
            {rememberLabel}
            <ApprovalShortcutKbd keys={["2"]} tone="secondary" />
          </Button>
        ) : null}
        {!canComposeReason ? (
          <Button
            className="w-full"
            data-voice-risk={denyRisk}
            disabled={disabled}
            onClick={() => onDeny()}
            size="large"
            tone="subtle"
          >
            {denyLabel}
            <ApprovalShortcutKbd keys={[denyShortcutKey]} tone="secondary" />
          </Button>
        ) : (
          <DenyReasonControl
            composing={composing}
            denyLabel={denyLabel}
            denyRisk={denyRisk}
            denyShortcutKey={denyShortcutKey}
            disabled={disabled}
            draft={draft}
            hasDraft={hasDraft}
            inputRef={inputRef}
            onDeny={deny}
            onDraftChange={setDraft}
            onKeyDown={onReasonKeyDown}
            onToggleComposing={() => setComposingAndFocus(!composing)}
            reasonRequired={reasonRequired}
            stacked={stacked}
            toggleLabel={toggleLabel}
            toggleRef={toggleRef}
          />
        )}
      </div>
    </div>
  );
}

/**
 * A hover and keyboard-focus label for an icon button; its parent is
 * `group/tip`. The name matters: the timeline's message row is a plain
 * `group`, and hovering it must not show every label in the card.
 */
function HoverTip({
  align,
  children,
}: {
  align: "end" | "start";
  children: ReactNode;
}) {
  return (
    <span
      aria-hidden="true"
      className={`pointer-events-none absolute bottom-[calc(100%+6px)] z-20 whitespace-nowrap rounded-md bg-primary px-2 py-1 text-xs text-primary-foreground opacity-0 transition-opacity duration-150 group-hover/tip:opacity-100 group-hover/tip:delay-200 group-focus-visible/tip:opacity-100 motion-reduce:transition-none ${align === "start" ? "left-0" : "right-0"}`}
    >
      {children}
    </span>
  );
}
