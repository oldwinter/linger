import {
  AlertCircleIcon,
  Cancel01Icon,
  Clock01Icon,
  LockKeyIcon,
  ShieldCheckIcon,
  Tick02Icon,
  ViewIcon,
  ViewOffIcon,
} from "@hugeicons/core-free-icons";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";

import { Button } from "@/components/ui/button";
import { Icon, type IconSvgElement } from "@/components/ui/icon";
import {
  desktopCredentialVault,
  type CredentialVaultEntrySummary,
  type DesktopCredentialVaultBridge,
} from "@/features/credential-vault/desktop-bridge";
import {
  hasUnsafeVaultErrorDetail,
  vaultErrorMessage,
} from "@/features/credential-vault/vault-error";
import {
  TeamHubError,
  TeamHubTransportError,
} from "@/features/teamhub/teamhub-error";
import { teamHubErrorMessages } from "@/features/teamhub/teamhub-error.messages";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";

import { decisionCardHeading } from "./card-prompts";
import {
  CardActions,
  CardError,
  CardBox,
  CardDone,
  type ReceiptTone,
} from "./card-shell";
import type {
  DecisionMessageCard,
  RoomCardDecision,
} from "./room-message-card-contract";
import { secureFormMessages as m } from "./secure-form.messages";

const UNMASKED_FIELD_TYPES = new Set<string>([
  "username",
  "email",
  "phone",
  "text",
]);

/**
 * Fail-closed masking: only explicitly allowlisted non-secret field types
 * render as plaintext; unknown forward field_type enums (e.g. "cvv_pin")
 * default to masked password inputs.
 */
function isMaskedFieldType(fieldType: string | undefined): boolean {
  return !UNMASKED_FIELD_TYPES.has(fieldType ?? "");
}

function htmlInputType(
  fieldType: string | undefined,
  revealed: boolean,
): string {
  if (isMaskedFieldType(fieldType)) {
    return revealed ? "text" : "password";
  }
  if (fieldType === "email") return "email";
  if (fieldType === "phone") return "tel";
  return "text";
}

type SecureFormErrorState =
  | { readonly kind: "message"; readonly message: Message<string> }
  | { readonly kind: "text"; readonly text: string };

function isValidSecureFormStatus(
  value: unknown,
): value is "filled" | "page_changed_retry" {
  return value === "filled" || value === "page_changed_retry";
}

const STRUCTURED_TEAMHUB_ERROR_MESSAGES: Readonly<
  Record<string, Message<string>>
> = {
  INTERNAL_ERROR: teamHubErrorMessages.internal,
  LOCAL_COMPUTER_OFFLINE: teamHubErrorMessages.computerOffline,
  RATE_LIMITED: teamHubErrorMessages.rateLimited,
  SERVICE_UNAVAILABLE: teamHubErrorMessages.unavailable,
  UNAUTHENTICATED: teamHubErrorMessages.unauthenticated,
  UNAVAILABLE: teamHubErrorMessages.unavailable,
};

function resolveSecureFormDecisionError(cause: unknown): SecureFormErrorState {
  if (cause instanceof TeamHubTransportError) {
    return {
      kind: "message",
      message: teamHubErrorMessages.unreachable,
    };
  }
  if (cause instanceof TeamHubError) {
    const code = typeof cause.code === "string" ? cause.code : "";
    if (Object.hasOwn(STRUCTURED_TEAMHUB_ERROR_MESSAGES, code)) {
      return {
        kind: "message",
        message: STRUCTURED_TEAMHUB_ERROR_MESSAGES[code]!,
      };
    }
    if (typeof cause.status === "number" && cause.status >= 500) {
      return {
        kind: "message",
        message: teamHubErrorMessages.unavailable,
      };
    }
    const trimmed = cause.message.trim();
    const serverDetail = cause.serverMessage?.trim() ?? "";
    if (
      trimmed &&
      !hasUnsafeVaultErrorDetail(trimmed) &&
      !hasUnsafeVaultErrorDetail(serverDetail)
    ) {
      return { kind: "text", text: trimmed };
    }
  }
  return {
    kind: "message",
    message: vaultErrorMessage(cause, m.failedReceipt),
  };
}

export interface SecureFormDecisionProps {
  readonly card: DecisionMessageCard;
  readonly currentActorId?: string;
  readonly messageId: string;
  readonly onDecision: (decision: RoomCardDecision) => Promise<void> | void;
  /** Optional Desktop bridge override for unit tests. */
  readonly bridgeOverride?: DesktopCredentialVaultBridge | null;
}

/**
 * Inline zero-plaintext Secure Form card. Typed values flow strictly over the
 * local Desktop IPC -> local-daemon Unix socket straight into the verified DOM
 * on target_domain; TeamHub and the waiting Agent receive ONLY a status
 * (`filled` | `page_changed_retry` | `deny`) and an optional opaque `vault_ref`.
 */
export function SecureFormDecision({
  bridgeOverride,
  card,
  currentActorId,
  messageId,
  onDecision,
}: SecureFormDecisionProps) {
  const t = useT();
  const saveToVaultId = useId();
  const bridge =
    bridgeOverride !== undefined ? bridgeOverride : desktopCredentialVault();
  const owner =
    Boolean(currentActorId) && currentActorId === card.decision_owner?.id;
  const view =
    card.secure_form && typeof card.secure_form === "object"
      ? card.secure_form
      : null;
  const targetDomain =
    typeof view?.target_domain === "string" ? view.target_domain.trim() : "";
  const fields = Array.isArray(view?.fields)
    ? view.fields.filter(
        (field): field is NonNullable<typeof view>["fields"][number] =>
          Boolean(field) &&
          typeof field === "object" &&
          typeof (field as { id?: unknown }).id === "string",
      )
    : [];
  const allowSaveToVault = view?.allow_save_to_vault !== false;

  const inputRefs = useRef<Record<string, HTMLInputElement | null>>({});
  const submittingRef = useRef(false);
  const mountedRef = useRef(true);
  const [revealedFields, setRevealedFields] = useState<Record<string, boolean>>(
    {},
  );
  // Default unchecked: one-time fill wiped from memory immediately after injection.
  const [saveToVault, setSaveToVault] = useState(false);
  const [matchingEntries, setMatchingEntries] = useState<
    readonly CredentialVaultEntrySummary[]
  >([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<SecureFormErrorState | null>(null);

  const clearInputElements = () => {
    for (const el of Object.values(inputRefs.current)) {
      if (el) el.value = "";
    }
    setRevealedFields({});
  };

  // Wipe DOM input values on unmount.
  useEffect(() => {
    mountedRef.current = true;
    const refs = inputRefs.current;
    return () => {
      mountedRef.current = false;
      for (const el of Object.values(refs)) {
        if (el) el.value = "";
      }
      setRevealedFields({});
    };
  }, []);

  // Load metadata-only matching vault entries for quick-pick when pending.
  useEffect(() => {
    if (!bridge || !owner || card.status !== "pending" || !targetDomain) {
      return;
    }
    let cancelled = false;
    void bridge
      .list({ domain: targetDomain })
      .then((items) => {
        if (cancelled) return;
        const normalized = Array.isArray(items)
          ? items.filter(
              (item): item is CredentialVaultEntrySummary =>
                Boolean(item) &&
                typeof item === "object" &&
                typeof (item as Partial<CredentialVaultEntrySummary>)
                  .vault_ref === "string" &&
                typeof (item as Partial<CredentialVaultEntrySummary>).title ===
                  "string",
            )
          : [];
        setMatchingEntries(normalized);
      })
      .catch(() => {
        if (!cancelled) setMatchingEntries([]);
      });
    return () => {
      cancelled = true;
    };
  }, [bridge, card.status, owner, targetDomain]);

  async function submitLocalFill(existingVaultRef?: string) {
    if (!bridge || !view || !targetDomain || submittingRef.current || busy) {
      return;
    }
    const snapshotValues: Record<string, string> = {};
    if (!existingVaultRef) {
      for (const field of fields) {
        snapshotValues[field.id] = inputRefs.current[field.id]?.value ?? "";
      }
      const missing = fields.some(
        (field) => field.required && !(snapshotValues[field.id] ?? "").trim(),
      );
      if (missing) {
        for (const key of Object.keys(snapshotValues)) {
          snapshotValues[key] = "";
        }
        setError({ kind: "message", message: m.missingRequired });
        return;
      }
    }

    submittingRef.current = true;
    setBusy(true);
    setError(null);
    let fillResult: unknown;
    try {
      try {
        fillResult = await bridge.submitSecureForm({
          decision_id: card.decision_id,
          ...(view.agent_id ? { agent_id: view.agent_id } : {}),
          target_domain: targetDomain,
          ...(view.target_url_origin
            ? { expected_page_url: view.target_url_origin }
            : {}),
          ...(existingVaultRef ? { existing_vault_ref: existingVaultRef } : {}),
          fields: fields.map((field) => ({
            id: field.id,
            label: field.label,
            field_type: field.field_type,
            ...(field.browser_ref ? { browser_ref: field.browser_ref } : {}),
            ...(field.vault_field ? { vault_field: field.vault_field } : {}),
            value: existingVaultRef ? "" : (snapshotValues[field.id] ?? ""),
          })),
          save_to_vault: !existingVaultRef && allowSaveToVault && saveToVault,
          ...(view.suggested_vault_title
            ? { vault_title: view.suggested_vault_title }
            : {}),
          ...(view.vault_kind ? { vault_kind: view.vault_kind } : {}),
        });
      } catch (bridgeCause) {
        clearInputElements();
        if (mountedRef.current) {
          setError({
            kind: "message",
            message: vaultErrorMessage(bridgeCause, m.failedReceipt),
          });
        }
        return;
      }

      // Immediately clear typed DOM values before settling.
      clearInputElements();

      const fillRecord =
        fillResult &&
        typeof fillResult === "object" &&
        !Array.isArray(fillResult)
          ? (fillResult as {
              readonly status?: unknown;
              readonly saved_vault_ref?: unknown;
            })
          : null;
      if (!fillRecord || !isValidSecureFormStatus(fillRecord.status)) {
        if (mountedRef.current) {
          setError({
            kind: "message",
            message: vaultErrorMessage(
              fillRecord ?? fillResult,
              m.failedReceipt,
            ),
          });
        }
        return;
      }

      const savedVaultRef =
        fillRecord.status === "filled" &&
        typeof fillRecord.saved_vault_ref === "string" &&
        fillRecord.saved_vault_ref.trim().length > 0
          ? fillRecord.saved_vault_ref
          : undefined;

      await onDecision({
        decision: fillRecord.status,
        expectedVersion: card.version,
        messageId,
        requestId: card.decision_id,
        ...(savedVaultRef ? { savedVaultRef } : {}),
      });
    } catch (cause) {
      clearInputElements();
      if (mountedRef.current) {
        setError(resolveSecureFormDecisionError(cause));
      }
    } finally {
      for (const key of Object.keys(snapshotValues)) {
        snapshotValues[key] = "";
      }
      submittingRef.current = false;
      setBusy(false);
    }
  }

  async function handleFormSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    await submitLocalFill();
  }

  async function handleDecline() {
    if (submittingRef.current || busy) return;
    submittingRef.current = true;
    setBusy(true);
    setError(null);
    clearInputElements();
    try {
      await onDecision({
        decision: "deny",
        expectedVersion: card.version,
        messageId,
        requestId: card.decision_id,
      });
    } catch (cause) {
      if (mountedRef.current) {
        setError(resolveSecureFormDecisionError(cause));
      }
    } finally {
      submittingRef.current = false;
      setBusy(false);
    }
  }

  const settled =
    card.status === "pending" ? null : secureFormReceipt(card, targetDomain, t);

  return (
    <CardBox heading={decisionCardHeading(card, t)} label={t(m.cardLabel)}>
      <div
        className="flex items-start gap-2.5 rounded-xl border border-(--app-status-success-border) bg-(--app-status-success-surface) px-3 py-2.5 text-xs"
        data-secure-form-trust-banner="true"
      >
        <Icon
          className="mt-0.5 shrink-0 text-(--app-status-success-text)"
          icon={ShieldCheckIcon}
          size={16}
        />
        <div className="flex min-w-0 flex-col gap-0.5">
          <p className="font-medium text-foreground">
            {targetDomain
              ? t(m.trustBanner, { domain: targetDomain })
              : t(m.trustBannerFallback)}
          </p>
          <p className="text-[11px] leading-relaxed text-muted-foreground">
            {t(m.trustSubline)}
          </p>
        </div>
      </div>

      {settled ? (
        <CardDone icon={settled.icon} text={settled.text} tone={settled.tone} />
      ) : owner ? (
        !view || !targetDomain ? (
          <div
            className="flex flex-col gap-2.5 rounded-xl border border-border bg-muted/30 p-3 text-xs"
            data-secure-form-unavailable="true"
            role="alert"
          >
            <div className="flex items-start gap-2">
              <Icon
                className="mt-0.5 shrink-0 text-muted-foreground"
                icon={AlertCircleIcon}
                size={15}
              />
              <div>
                <p className="font-medium text-foreground">
                  {t(m.unavailableTitle)}
                </p>
                <p className="mt-0.5 text-muted-foreground">
                  {t(m.unavailableBody)}
                </p>
              </div>
            </div>
            <CardActions>
              <Button
                data-voice-risk="never"
                disabled={busy}
                onClick={() => void handleDecline()}
                size="large"
                tone="subtle"
                type="button"
              >
                {t(m.declineAction)}
              </Button>
            </CardActions>
          </div>
        ) : !bridge ? (
          <div
            className="flex flex-col gap-2.5 rounded-xl border border-border bg-muted/30 p-3 text-xs"
            data-secure-form-desktop-required="true"
          >
            <div className="flex items-start gap-2">
              <Icon
                className="mt-0.5 shrink-0 text-muted-foreground"
                icon={LockKeyIcon}
                size={15}
              />
              <div>
                <p className="font-medium text-foreground">
                  {t(m.desktopRequiredTitle)}
                </p>
                <p className="mt-0.5 text-muted-foreground">
                  {t(m.desktopRequiredBody)}
                </p>
              </div>
            </div>
            <CardActions>
              <Button
                data-voice-risk="never"
                disabled={busy}
                onClick={() => void handleDecline()}
                size="large"
                tone="subtle"
                type="button"
              >
                {t(m.declineAction)}
              </Button>
            </CardActions>
          </div>
        ) : (
          <form
            className="flex flex-col gap-3"
            data-secure-form-interactive="true"
            onSubmit={(event) => void handleFormSubmit(event)}
          >
            {matchingEntries.length > 0 ? (
              <div
                className="flex flex-col gap-1.5 rounded-xl border border-border/80 bg-muted/20 p-2.5 text-xs"
                data-secure-form-vault-matches="true"
              >
                <span className="text-[11px] font-medium text-muted-foreground">
                  {t(m.existingVaultHeading, { domain: targetDomain })}
                </span>
                <div className="flex flex-wrap gap-1.5">
                  {matchingEntries.slice(0, 4).map((entry) => (
                    <Button
                      data-voice-risk="never"
                      disabled={busy}
                      key={entry.vault_ref}
                      onClick={() => void submitLocalFill(entry.vault_ref)}
                      size="compact"
                      tone="secondary"
                      type="button"
                    >
                      <Icon icon={LockKeyIcon} size={13} />
                      {t(m.existingVaultUseAction, { title: entry.title })}
                    </Button>
                  ))}
                </div>
              </div>
            ) : null}

            <div className="flex flex-col gap-2.5">
              {fields.map((field) => {
                const masked = isMaskedFieldType(field.field_type);
                const revealed = Boolean(revealedFields[field.id]);
                return (
                  <label className="flex flex-col gap-1 text-xs" key={field.id}>
                    <span className="font-medium text-foreground">
                      {field.label}
                      {field.required ? (
                        <span className="ml-0.5 text-destructive">*</span>
                      ) : null}
                    </span>
                    <div className="relative flex items-center">
                      <input
                        autoComplete="off"
                        className="h-9 w-full rounded-lg border border-border bg-background pr-9 pl-3 text-sm text-foreground focus-visible:border-ring focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        data-1p-ignore="true"
                        data-secure-form-field={field.id}
                        disabled={busy}
                        placeholder={field.placeholder}
                        ref={(el) => {
                          inputRefs.current[field.id] = el;
                        }}
                        required={Boolean(field.required)}
                        spellCheck={false}
                        type={htmlInputType(field.field_type, revealed)}
                      />
                      {masked ? (
                        <button
                          aria-label={t(
                            revealed ? m.hideValueAria : m.showValueAria,
                          )}
                          aria-pressed={revealed}
                          className="absolute right-2 rounded p-1 text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          data-voice-risk="never"
                          onClick={() =>
                            setRevealedFields((prev) => ({
                              ...prev,
                              [field.id]: !prev[field.id],
                            }))
                          }
                          type="button"
                        >
                          <Icon
                            icon={revealed ? ViewOffIcon : ViewIcon}
                            size={15}
                          />
                        </button>
                      ) : null}
                    </div>
                  </label>
                );
              })}
            </div>

            {allowSaveToVault ? (
              <div className="flex items-start gap-2 rounded-lg border border-border/70 bg-muted/20 px-3 py-2 text-xs">
                <input
                  checked={saveToVault}
                  className="mt-0.5 accent-primary"
                  data-secure-form-save-checkbox="true"
                  data-voice-risk="never"
                  disabled={busy}
                  id={saveToVaultId}
                  onChange={(event) => setSaveToVault(event.target.checked)}
                  type="checkbox"
                />
                <div className="flex flex-col gap-0.5">
                  <label
                    className="font-medium text-foreground"
                    htmlFor={saveToVaultId}
                  >
                    {t(m.saveToVaultLabel)}
                  </label>
                  <span className="text-[11px] text-muted-foreground">
                    {saveToVault
                      ? t(m.saveToVaultHintChecked, { domain: targetDomain })
                      : t(m.saveToVaultHintUnchecked)}
                  </span>
                </div>
              </div>
            ) : null}

            <CardActions>
              <Button
                data-voice-risk="never"
                loading={busy}
                size="large"
                tone="primary"
                type="submit"
              >
                <Icon icon={LockKeyIcon} size={15} />
                {busy
                  ? t(m.submittingAction)
                  : t(m.submitAction, { domain: targetDomain })}
              </Button>
              <Button
                data-voice-risk="never"
                disabled={busy}
                onClick={() => void handleDecline()}
                size="large"
                tone="subtle"
                type="button"
              >
                {t(m.declineAction)}
              </Button>
            </CardActions>
          </form>
        )
      ) : null}

      {error ? (
        <CardError>
          {error.kind === "message" ? t(error.message) : error.text}
        </CardError>
      ) : null}
    </CardBox>
  );
}

function secureFormReceipt(
  card: DecisionMessageCard,
  domain: string,
  t: ReturnType<typeof useT>,
): { icon: IconSvgElement; text: string; tone: ReceiptTone } {
  if (card.answer?.decision === "filled") {
    const savedRef = card.answer.saved_vault_ref;
    return {
      icon: Tick02Icon,
      text: savedRef
        ? t(m.filledSavedReceipt, { domain, vaultRef: savedRef })
        : t(m.filledReceipt, { domain }),
      tone: "success",
    };
  }
  if (card.answer?.decision === "page_changed_retry") {
    return {
      icon: AlertCircleIcon,
      text: t(m.pageChangedReceipt),
      tone: "muted",
    };
  }
  switch (card.status) {
    case "denied":
      return {
        icon: Cancel01Icon,
        text: t(m.declinedReceipt),
        tone: "muted",
      };
    case "expired":
      return {
        icon: Clock01Icon,
        text: t(m.expiredReceipt),
        tone: "muted",
      };
    default:
      return {
        icon: AlertCircleIcon,
        text: t(m.failedReceipt),
        tone: "danger",
      };
  }
}
