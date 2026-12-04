import {
  Cancel01Icon,
  Delete02Icon,
  LockIcon,
  PlusSignIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
} from "@hugeicons/core-free-icons";
import { useEffect, useId, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Select, SelectItem } from "@/components/ui/select";
import { SettingsGroup, SettingsRow } from "@/components/ui/settings-group";
import { StatusPill } from "@/components/ui/status-pill";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  ENTITY_CATEGORIES,
  type DecisionChoice,
  type EntityCategory,
  type GlossaryEntry,
  type PendingAirlockDecision,
  type PrivacyPolicyMode,
  type PrivacyPolicyState,
  type SessionAuditSummary,
} from "./api";
import { privacyRouterStrings as m } from "./privacy-router.messages";

const GLOSSARY_CATEGORIES: readonly EntityCategory[] = [
  "COMPANY",
  "PERSON",
  "CUSTOM_TERM",
  "SECRET",
];

function categoryMessage(category: EntityCategory) {
  switch (category) {
    case "API_KEY":
      return m.categoryApiKey;
    case "PRIVATE_KEY":
      return m.categoryPrivateKey;
    case "JWT":
      return m.categoryJwt;
    case "BEARER_TOKEN":
      return m.categoryBearerToken;
    case "INTERNAL_IP":
      return m.categoryInternalIp;
    case "EMAIL":
      return m.categoryEmail;
    case "PHONE":
      return m.categoryPhone;
    case "CREDIT_CARD":
      return m.categoryCreditCard;
    case "SSN":
      return m.categorySsn;
    case "SECRET":
      return m.categorySecret;
    case "PERSON":
      return m.categoryPerson;
    case "COMPANY":
      return m.categoryCompany;
    case "CUSTOM_TERM":
      return m.categoryCustomTerm;
    case "SOURCE_CODE":
      return m.categorySourceCode;
    case "CONTRACT":
      return m.categoryContract;
  }
}

function isPrivacyPolicyMode(value: string): value is PrivacyPolicyMode {
  return (
    value === "standard" ||
    value === "strict" ||
    value === "permissive" ||
    value === "off"
  );
}

function isEntityCategory(value: string): value is EntityCategory {
  return (ENTITY_CATEGORIES as readonly string[]).includes(value);
}

export interface PrivacyAirlockControlsProps {
  readonly policy: PrivacyPolicyState;
  readonly glossary: readonly GlossaryEntry[];
  readonly sessionAudit: SessionAuditSummary;
  readonly pendingDecisions: readonly PendingAirlockDecision[];
  readonly onPolicyModeChange: (mode: PrivacyPolicyMode) => void;
  readonly onUpdateGlossary: (entries: readonly GlossaryEntry[]) => void;
  readonly onPurgeSession: (sessionId: string) => void;
  readonly onSubmitDecision?: (
    decisionId: string,
    choice: DecisionChoice,
  ) => void;
  readonly isUpdatingPolicy?: boolean;
  readonly isUpdatingGlossary?: boolean;
  readonly isPurging?: boolean;
  readonly isSubmittingDecision?: boolean;
  readonly compact?: boolean;
}

/**
 * Secret-free audit breakdown, 3-tier policy controls, pending Decision Card
 * actions, and custom glossary editor shared between the popover and full view.
 */
export function PrivacyAirlockControls({
  compact = false,
  glossary,
  isPurging = false,
  isSubmittingDecision = false,
  isUpdatingGlossary = false,
  isUpdatingPolicy = false,
  onPolicyModeChange,
  onPurgeSession,
  onSubmitDecision,
  onUpdateGlossary,
  pendingDecisions,
  policy,
  sessionAudit,
}: PrivacyAirlockControlsProps) {
  const t = useT();
  const [newTerm, setNewTerm] = useState("");
  const [newCategory, setNewCategory] = useState<EntityCategory>("COMPANY");
  const [confirmPurgeOpen, setConfirmPurgeOpen] = useState(false);

  const activeCategories = ENTITY_CATEGORIES.filter(
    (category) => (sessionAudit.entity_counts[category] ?? 0) > 0,
  );

  function handleAddGlossaryTerm() {
    const trimmed = newTerm.trim();
    if (trimmed.length < 2) return;
    const exists = glossary.some(
      (entry) => entry.term.toLowerCase() === trimmed.toLowerCase(),
    );
    if (exists) {
      setNewTerm("");
      return;
    }
    onUpdateGlossary([
      ...glossary,
      { term: trimmed, category: newCategory, whole_word: true },
    ]);
    setNewTerm("");
  }

  function handleRemoveGlossaryTerm(term: string) {
    onUpdateGlossary(glossary.filter((entry) => entry.term !== term));
  }

  return (
    <div className={cn("flex flex-col", compact ? "gap-3.5" : "gap-5")}>
      <div className="flex items-start gap-2 rounded-lg bg-muted/70 px-3 py-2 text-xs text-muted-foreground">
        <Icon
          className="mt-0.5 shrink-0 text-app-success"
          icon={LockIcon}
          size={14}
        />
        <span>{t(m.shieldVolatileNotice)}</span>
      </div>

      {pendingDecisions.length > 0 ? (
        <section
          aria-label={t(m.shieldPendingTitle)}
          className="flex flex-col gap-2.5 rounded-xl border border-destructive/30 bg-(--app-status-danger-surface) p-3"
          data-privacy-decision-card="true"
        >
          <div className="flex items-center gap-2">
            <Icon
              className="shrink-0 text-destructive"
              icon={ShieldAlertIcon}
              size={16}
            />
            <div className="min-w-0 flex-1">
              <p className="text-xs font-semibold text-app-ink">
                {t(m.shieldPendingTitle)}
              </p>
              <p className="text-xs text-app-muted">
                {t(m.shieldPendingDescription)}
              </p>
            </div>
          </div>
          {pendingDecisions.map((decision) => (
            <div
              className="flex flex-col gap-2 rounded-lg bg-app-surface p-2.5 shadow-outline"
              key={decision.decision_id}
            >
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="font-mono text-[11px] text-app-muted">
                  {decision.endpoint}
                </span>
                {ENTITY_CATEGORIES.filter(
                  (cat) => (decision.entity_counts[cat] ?? 0) > 0,
                ).map((cat) => (
                  <StatusPill key={cat} tone="danger">
                    {t(categoryMessage(cat))} ×
                    {String(decision.entity_counts[cat] ?? 0)}
                  </StatusPill>
                ))}
              </div>
              {onSubmitDecision ? (
                <div className="flex flex-wrap items-center gap-1.5">
                  <Button
                    data-voice-risk="never"
                    disabled={isSubmittingDecision}
                    onClick={() =>
                      onSubmitDecision(
                        decision.decision_id,
                        "pseudonymize_and_send",
                      )
                    }
                    size="compact"
                    tone="primary"
                  >
                    {t(m.decisionPseudonymizeAndSend)}
                  </Button>
                  <Button
                    disabled={isSubmittingDecision}
                    onClick={() =>
                      onSubmitDecision(decision.decision_id, "fallback_local")
                    }
                    size="compact"
                    tone="secondary"
                  >
                    {t(m.decisionFallbackLocal)}
                  </Button>
                  <Button
                    data-voice-risk="never"
                    disabled={isSubmittingDecision}
                    onClick={() =>
                      onSubmitDecision(decision.decision_id, "abort")
                    }
                    size="compact"
                    tone="danger"
                  >
                    {t(m.decisionAbort)}
                  </Button>
                </div>
              ) : null}
            </div>
          ))}
        </section>
      ) : null}

      <div className="flex flex-col gap-2">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-medium text-app-ink">
            {t(m.shieldMaskedSummary, {
              masked: sessionAudit.total_masked,
              rehydrated: sessionAudit.total_rehydrated,
            })}
          </span>
          <Button
            data-privacy-purge-vault="true"
            data-voice-risk="never"
            loading={isPurging}
            onClick={() => setConfirmPurgeOpen(true)}
            size="compact"
            tone="danger"
          >
            <Icon icon={Delete02Icon} size={14} />
            {isPurging ? t(m.shieldPurgingVault) : t(m.shieldPurgeVault)}
          </Button>
          {confirmPurgeOpen ? (
            <ModalDialog
              closeOnBackdrop={!isPurging}
              description={t(m.shieldPurgeConfirmDescription)}
              footer={
                <>
                  <Button
                    disabled={isPurging}
                    onClick={() => setConfirmPurgeOpen(false)}
                    tone="secondary"
                  >
                    {t(commonMessages.cancel)}
                  </Button>
                  <Button
                    data-voice-risk="never"
                    loading={isPurging}
                    onClick={() => {
                      setConfirmPurgeOpen(false);
                      onPurgeSession(sessionAudit.session_id);
                    }}
                    tone="danger"
                  >
                    {t(m.shieldPurgeConfirmAction)}
                  </Button>
                </>
              }
              onClose={() => {
                if (!isPurging) setConfirmPurgeOpen(false);
              }}
              size="sm"
              title={t(m.shieldPurgeConfirmTitle)}
            >
              {null}
            </ModalDialog>
          ) : null}
        </div>

        {activeCategories.length === 0 ? (
          <p className="rounded-lg bg-muted/40 px-3 py-2.5 text-xs text-muted-foreground">
            {t(m.shieldNoEntities)}
          </p>
        ) : (
          <ul
            className="grid grid-cols-2 gap-1.5"
            data-privacy-category-list="true"
          >
            {activeCategories.map((category) => (
              <li
                className="flex items-center justify-between rounded-lg bg-muted/50 px-2.5 py-1.5 text-xs"
                key={category}
              >
                <span className="truncate text-app-ink">
                  {t(categoryMessage(category))}
                </span>
                <span className="font-mono font-semibold tabular-nums text-app-ink">
                  {String(sessionAudit.entity_counts[category] ?? 0)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="flex flex-col gap-1.5">
        <span className="text-xs font-medium text-app-ink">
          {t(m.shieldPolicyModeLabel)}
        </span>
        <Select
          aria-label={t(m.shieldPolicyModeAria)}
          disabled={isUpdatingPolicy}
          onValueChange={(value) => {
            if (isPrivacyPolicyMode(value)) {
              onPolicyModeChange(value);
            }
          }}
          value={policy.mode}
        >
          <SelectItem data-voice-risk="confirm" value="standard">
            {t(m.policyModeStandard)}
          </SelectItem>
          <SelectItem data-voice-risk="confirm" value="strict">
            {t(m.policyModeStrict)}
          </SelectItem>
          <SelectItem value="permissive">
            {t(m.policyModePermissive)}
          </SelectItem>
          <SelectItem value="off">{t(m.policyModeOff)}</SelectItem>
        </Select>
      </div>

      <div className="flex flex-col gap-2">
        <div>
          <p className="text-xs font-medium text-app-ink">
            {t(m.glossaryHeading)}
          </p>
          <p className="text-xs text-muted-foreground">{t(m.glossaryHint)}</p>
        </div>
        <div className="flex flex-wrap items-end gap-2">
          <div className="min-w-40 flex-1">
            <Field
              label={t(m.glossaryTermLabel)}
              onChange={(event) => setNewTerm(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  handleAddGlossaryTerm();
                }
              }}
              placeholder={t(m.glossaryTermPlaceholder)}
              value={newTerm}
            />
          </div>
          <div className="w-36">
            <Select
              aria-label={t(m.glossaryCategoryAria)}
              onValueChange={(value) => {
                if (isEntityCategory(value)) {
                  setNewCategory(value);
                }
              }}
              value={newCategory}
            >
              {GLOSSARY_CATEGORIES.map((cat) => (
                <SelectItem key={cat} value={cat}>
                  {t(categoryMessage(cat))}
                </SelectItem>
              ))}
            </Select>
          </div>
          <Button
            disabled={newTerm.trim().length < 2 || isUpdatingGlossary}
            loading={isUpdatingGlossary}
            onClick={handleAddGlossaryTerm}
            size="default"
            tone="primary"
          >
            <Icon icon={PlusSignIcon} size={14} />
            {t(m.glossaryAddAction)}
          </Button>
        </div>

        {glossary.length === 0 ? (
          <p className="text-xs text-muted-foreground">{t(m.glossaryEmpty)}</p>
        ) : (
          <ul
            className="flex flex-wrap gap-1.5"
            data-privacy-glossary-list="true"
          >
            {glossary.map((entry) => (
              <li
                className="inline-flex items-center gap-1.5 rounded-full bg-muted px-2.5 py-1 text-xs text-app-ink"
                key={`${entry.category}:${entry.term}`}
              >
                <span className="font-medium">{entry.term}</span>
                <span className="text-muted-foreground">
                  {t(categoryMessage(entry.category))}
                </span>
                <button
                  aria-label={t(m.glossaryRemoveAria, { term: entry.term })}
                  className="inline-flex h-4 w-4 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-background hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  data-voice-risk="never"
                  disabled={isUpdatingGlossary}
                  onClick={() => handleRemoveGlossaryTerm(entry.term)}
                  type="button"
                >
                  <Icon icon={Cancel01Icon} size={12} />
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

/** Full-width inline Privacy Airlock settings section for the settings page tab. */
export function PrivacyAirlockSettingsPanel(
  props: PrivacyAirlockControlsProps,
) {
  const t = useT();
  return (
    <SettingsGroup label={t(m.shieldPopoverTitle)}>
      <SettingsRow>
        <div className="w-full py-2">
          <PrivacyAirlockControls {...props} compact={false} />
        </div>
      </SettingsRow>
    </SettingsGroup>
  );
}

export type PrivacyShieldPopoverProps = PrivacyAirlockControlsProps;

/**
 * Interactive Privacy Shield badge and audit popover showing masked entity
 * counts by category (never raw secrets), 3-tier policy controls, pending
 * Decision Card actions, and custom glossary management.
 */
export function PrivacyShieldPopover(props: PrivacyShieldPopoverProps) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const dialogId = useId();
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  const hasPendingBlock = props.pendingDecisions.length > 0;
  const totalMasked = props.sessionAudit.total_masked;
  const isOff = props.policy.mode === "off";

  useEffect(() => {
    if (!open) return;

    function handleKeyDown(event: KeyboardEvent) {
      if (document.querySelector("dialog[open]")) return;
      if (event.key === "Escape") {
        event.preventDefault();
        setOpen(false);
        triggerRef.current?.focus();
      }
    }

    function handlePointerDown(event: MouseEvent) {
      if (document.querySelector("dialog[open]")) return;
      const target = event.target;
      if (
        target instanceof Node &&
        containerRef.current &&
        !containerRef.current.contains(target)
      ) {
        setOpen(false);
      }
    }

    document.addEventListener("keydown", handleKeyDown);
    document.addEventListener("mousedown", handlePointerDown);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
      document.removeEventListener("mousedown", handlePointerDown);
    };
  }, [open]);

  return (
    <div className="relative inline-flex" ref={containerRef}>
      <button
        aria-controls={open ? dialogId : undefined}
        aria-expanded={open}
        aria-haspopup="dialog"
        className={cn(
          "inline-flex h-8 items-center gap-2 rounded-full border px-3 text-xs font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          hasPendingBlock
            ? "border-destructive/40 bg-(--app-status-danger-surface) text-destructive"
            : isOff
              ? "border-border bg-muted text-muted-foreground"
              : "border-(--app-status-success-border) bg-(--app-status-success-surface) text-app-success",
        )}
        data-privacy-shield-trigger="true"
        onClick={() => setOpen((current) => !current)}
        ref={triggerRef}
        type="button"
      >
        <Icon
          icon={hasPendingBlock ? ShieldAlertIcon : ShieldCheckIcon}
          size={14}
        />
        <span>{t(m.shieldBadgeLabel)}</span>
        <span className="font-mono tabular-nums">
          {totalMasked > 0
            ? t(m.shieldActiveCount, { count: totalMasked })
            : t(m.shieldClean)}
        </span>
      </button>

      {open ? (
        <div
          aria-label={t(m.shieldPopoverTitle)}
          className="absolute right-0 top-full z-40 mt-2 w-96 max-w-[calc(100vw-2rem)] rounded-2xl border border-border bg-popover p-4 text-app-ink shadow-xl"
          data-privacy-shield-popover="true"
          id={dialogId}
          role="dialog"
        >
          <div className="mb-3 flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Icon
                className={
                  hasPendingBlock ? "text-destructive" : "text-app-success"
                }
                icon={hasPendingBlock ? ShieldAlertIcon : ShieldCheckIcon}
                size={16}
              />
              <h2 className="text-sm font-semibold text-app-ink">
                {t(m.shieldPopoverTitle)}
              </h2>
            </div>
            <StatusPill
              tone={hasPendingBlock ? "danger" : isOff ? "neutral" : "success"}
            >
              {props.policy.mode.toUpperCase()}
            </StatusPill>
          </div>

          <PrivacyAirlockControls {...props} compact />
        </div>
      ) : null}
    </div>
  );
}
