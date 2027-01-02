import { SquareLock02Icon, PencilEdit01Icon } from "@hugeicons/core-free-icons";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { flushSync } from "react-dom";

import { AutoHeight } from "@/components/ui/auto-height";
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
import { ConnectedAppIcon } from "./connected-app-identity";
import {
  CardActions,
  CardButton,
  CardHeader,
  CardRememberCheckbox,
} from "./card-shell";
import { cardsMessages } from "./cards.messages";

/** Hero Row for Gmail, Outlook, and Feishu Mail approval and draft cards. */
export function MailCardHeader({
  action,
  appKey,
  readOnly,
  subtitle,
  title,
}: {
  action?: ReactNode;
  appKey: string;
  readOnly: boolean;
  subtitle?: ReactNode;
  title: ReactNode;
}) {
  const t = useT();
  const badge = readOnly ? (
    <>
      <span className="card-hero-badge">
        <Icon icon={SquareLock02Icon} size={12} />
        {t(cardsMessages.readOnly)}
      </span>
      {action}
    </>
  ) : (
    action
  );
  return (
    <CardHeader
      badge={badge}
      icon={
        <ConnectedAppIcon
          appKey={appKey}
          className="size-[22px] shrink-0 object-contain"
          size={22}
        />
      }
      iconVariant="brand"
      subtitle={subtitle}
      title={title}
    />
  );
}

/**
 * What a card row's toggle reveals. It eases open and shut; once opened it
 * stays mounted so closing can ease too.
 */
export function CardRowDetails({
  children,
  open,
}: {
  children: ReactNode;
  open: boolean;
}) {
  const [shown, setShown] = useState(open);
  if (open && !shown) setShown(true);
  if (!shown) return null;
  return (
    <AutoHeight appear open={open}>
      <div className="flex flex-col gap-2 pt-2 pb-1">{children}</div>
    </AutoHeight>
  );
}

const subtleControl =
  "transition-colors duration-150 disabled:opacity-45 motion-reduce:transition-none";

/** Editing a denial replaces every approval action until the editor closes. */
export function DecisionActions({
  approveDisabled: externalApproveDisabled = false,
  approveDisabledReason,
  approveLabel,
  approveRisk,
  denyLabel,
  denyRisk,
  disabled,
  loading = false,
  onApprove,
  onDeny,
  reasonMode,
  remember,
}: {
  approveDisabled?: boolean;
  approveDisabledReason?: string;
  approveLabel: string;
  approveRisk?: VoiceRisk;
  denyLabel: string;
  denyRisk?: VoiceRisk;
  disabled: boolean;
  loading?: boolean;
  onApprove: () => void;
  onDeny: (reason?: string) => void;
  reasonMode: "none" | "optional" | "required";
  remember?: {
    approveLabel?: string;
    label: string;
    onApprove: () => void;
    voiceRisk?: VoiceRisk;
  };
}) {
  const t = useT();
  const approvalUx = useOptionalApprovalUxCard();
  const [composing, setComposing] = useState(false);
  const [draft, setDraft] = useState("");
  const [rememberChecked, setRememberChecked] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const reason = draft.trim();
  const toggleLabel = t(
    reason ? cardsMessages.continueReason : cardsMessages.addReason,
  );
  const approveBlocked = Boolean(approvalUx?.approveBlocked);
  const approveDisabled =
    disabled || approveBlocked || Boolean(externalApproveDisabled);
  const approveGuardTitle = externalApproveDisabled
    ? approveDisabledReason
    : approvalUx?.cooldownActive
      ? t(approvalUxMessages.cooldownGuardedHint)
      : approvalUx?.requiresExpandBeforeApprove
        ? t(approvalUxMessages.expandToReviewHint)
        : undefined;

  const triggerPrimaryApprove = () => {
    if (approveDisabled) return;
    if (remember && rememberChecked) remember.onApprove();
    else onApprove();
  };
  const triggerDenyAction = () => {
    if (disabled) return;
    if (reasonMode === "required") editReason(true);
    else onDeny();
  };
  const latestHandlersRef = useRef({
    triggerDenyAction,
    triggerPrimaryApprove,
  });
  useLayoutEffect(() => {
    latestHandlersRef.current = {
      triggerDenyAction,
      triggerPrimaryApprove,
    };
  });

  useEffect(() => {
    if (!approvalUx) return;
    approvalUx.reportDenyReasonComposing(composing);
  }, [approvalUx, composing]);

  const effectiveApproveLabel =
    remember && rememberChecked
      ? (remember.approveLabel ?? approveLabel)
      : approveLabel;

  useEffect(() => {
    if (!approvalUx) return;
    if (composing) {
      approvalUx.registerActions([]);
      return;
    }
    const actions: ApprovalShortcutAction[] = [
      {
        disabled: approveDisabled,
        id: "approve",
        invoke: () => latestHandlersRef.current.triggerPrimaryApprove(),
        kind: "approve",
        caption: effectiveApproveLabel,
      },
      {
        disabled,
        id: "deny",
        invoke: () => latestHandlersRef.current.triggerDenyAction(),
        kind: "deny",
        caption: denyLabel,
      },
    ];
    approvalUx.registerActions(actions);
    return () => {
      approvalUx.registerActions([]);
    };
  }, [
    approvalUx,
    approveDisabled,
    composing,
    denyLabel,
    disabled,
    effectiveApproveLabel,
  ]);

  function editReason(next: boolean) {
    flushSync(() => setComposing(next));
    (next ? inputRef : toggleRef).current?.focus({ preventScroll: true });
  }

  function submitReason() {
    if (reason && !disabled) onDeny(reason);
  }

  function onReasonKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (isImeComposition(event)) return;
    if (event.key === "Enter") {
      event.preventDefault();
      submitReason();
    } else if (event.key === "Escape") {
      event.preventDefault();
      editReason(false);
    }
  }

  const groupLabel = t(cardsMessages.approvalActions);
  if (composing) {
    return (
      <>
        {null}
        <CardActions label={groupLabel}>
          <input
            aria-label={t(cardsMessages.denyReasonLabel)}
            className="card-action-row ui-field-control w-full min-w-0 px-3 text-sm placeholder:text-app-placeholder"
            disabled={disabled}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={onReasonKeyDown}
            placeholder={t(cardsMessages.denyReasonPlaceholder)}
            ref={inputRef}
            value={draft}
          />
          <CardButton
            data-voice-close=""
            disabled={disabled}
            onClick={() => editReason(false)}
            tone="subtle"
          >
            {t(commonMessages.cancel)}
          </CardButton>
          <CardButton
            data-voice-risk={denyRisk ?? "confirm"}
            disabled={disabled || !reason}
            loading={loading}
            onClick={submitReason}
            tone="primary"
          >
            {t(cardsMessages.denyWithReason)}
          </CardButton>
        </CardActions>
      </>
    );
  }

  const rememberControl = remember ? (
    <CardRememberCheckbox
      checked={rememberChecked}
      disabled={disabled}
      label={remember.label}
      onChange={setRememberChecked}
      voiceRisk={remember.voiceRisk ?? "never"}
    />
  ) : undefined;

  return (
    <>
      <ApprovalExpandGuardBar />
      <CardActions label={groupLabel} leading={rememberControl}>
        {reasonMode === "optional" ? (
          <div className="card-deny">
            <button
              className={cn(
                "card-deny-action min-w-0 rounded-l-full pl-3.5 pr-2.5 text-[13.5px] font-medium whitespace-nowrap",
                subtleControl,
              )}
              data-voice-risk={denyRisk}
              disabled={disabled}
              onClick={() => onDeny()}
              type="button"
            >
              {denyLabel}
              <ApprovalShortcutKbd keys={["2"]} tone="secondary" />
            </button>
            <span aria-hidden="true" className="card-deny-sep" />
            <button
              aria-label={toggleLabel}
              className={cn(
                "card-deny-action group/tip relative inline-flex w-8 shrink-0 items-center justify-center rounded-r-full",
                subtleControl,
                reason ? "text-app-ink" : "text-app-muted",
              )}
              disabled={disabled}
              onClick={() => editReason(true)}
              ref={toggleRef}
              type="button"
            >
              <Icon icon={PencilEdit01Icon} size={13} />
              {reason ? (
                <span
                  aria-hidden="true"
                  className="absolute top-1.5 right-1.5 size-1.5 rounded-full bg-app-ink"
                />
              ) : null}
              <HoverTip>{toggleLabel}</HoverTip>
            </button>
          </div>
        ) : (
          <CardButton
            tone="subtle"
            data-voice-risk={denyRisk}
            disabled={disabled}
            onClick={() =>
              reasonMode === "required" ? editReason(true) : onDeny()
            }
            ref={toggleRef}
            type="button"
          >
            {denyLabel}
            <ApprovalShortcutKbd keys={["2"]} tone="secondary" />
          </CardButton>
        )}
        <CardButton
          className="min-w-0 max-w-full"
          data-approval-cooldown={
            approvalUx?.cooldownActive ? "active" : undefined
          }
          data-approval-expand-guard={
            approvalUx?.requiresExpandBeforeApprove ? "active" : undefined
          }
          data-voice-risk={
            remember && rememberChecked
              ? (remember.voiceRisk ?? "never")
              : approveRisk
          }
          disabled={approveDisabled}
          loading={loading}
          onClick={triggerPrimaryApprove}
          title={approveGuardTitle}
          tone="primary"
        >
          {effectiveApproveLabel}
          <ApprovalShortcutKbd
            keys={["1", t(approvalUxMessages.keyboardShortcutEnter)]}
            tone="primary"
          />
        </CardButton>
      </CardActions>
    </>
  );
}

/**
 * A hover and keyboard-focus label for an icon button; its parent is
 * `group/tip`. The name matters: the timeline's message row is a plain
 * `group`, and hovering it must not show every label in the card.
 */
function HoverTip({ children }: { children: ReactNode }) {
  return (
    <span
      aria-hidden="true"
      className="pointer-events-none absolute bottom-[calc(100%+6px)] right-0 z-20 whitespace-nowrap rounded-md bg-primary px-2 py-1 text-xs text-primary-foreground opacity-0 transition-opacity duration-150 group-hover/tip:opacity-100 group-hover/tip:delay-200 group-focus-visible/tip:opacity-100 motion-reduce:transition-none"
    >
      {children}
    </span>
  );
}

/** A titled, bordered block under an approval card's Details. */
export function DetailBlock({
  children,
  label,
}: {
  children: ReactNode;
  label: ReactNode;
}) {
  return (
    <section className="overflow-hidden rounded-[11px] border border-app-border">
      <h4 className="bg-muted/50 px-3 py-1.5 [overflow-wrap:anywhere] text-xs font-medium text-muted-foreground">
        {label}
      </h4>
      {children}
    </section>
  );
}

/** The full call as a block; JSON arguments are indented for reading. */
export function FullCallBlock({
  input,
  tool,
}: {
  input: string;
  tool: string;
}) {
  const t = useT();
  return (
    <DetailBlock label={t(cardsMessages.fullCall, { tool })}>
      <pre className="max-h-64 overflow-auto px-3 py-2 font-mono text-xs leading-5 text-app-ink">
        {formatInput(input)}
      </pre>
    </DetailBlock>
  );
}

function formatInput(input: string) {
  try {
    const parsed: unknown = JSON.parse(input);
    if (parsed !== null && typeof parsed === "object") {
      return JSON.stringify(parsed, null, 2);
    }
  } catch {
    // A shell command is not JSON; show it as written.
  }
  return input;
}
