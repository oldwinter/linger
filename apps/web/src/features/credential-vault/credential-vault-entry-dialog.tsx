import { ViewIcon, ViewOffIcon } from "@hugeicons/core-free-icons";
import { errorMessage } from "@linger/service-kit";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Select, SelectItem } from "@/components/ui/select";
import { useT } from "@/i18n/use-translation";
import { uxResilienceSecurityMessages as uxr } from "@/i18n/ux-resilience-security.messages";
import { cn } from "@/lib/cn";

import { credentialVaultMessages as m } from "./credential-vault.messages";
import type {
  CredentialVaultEntrySummary,
  CredentialVaultKind,
  CredentialVaultSaveInput,
} from "./desktop-bridge";
import { isValidVaultSaveInput } from "./vault-normalize";

const CONTACT_FIELD_KEYS = [
  { key: "full_name", label: m.contactFullName, type: "text" },
  { key: "email", label: m.contactEmail, type: "email" },
  { key: "phone", label: m.contactPhone, type: "tel" },
  { key: "address", label: m.contactAddress, type: "text" },
  { key: "company", label: m.contactCompany, type: "text" },
  { key: "postal_code", label: m.contactPostalCode, type: "text" },
  { key: "city", label: m.contactCity, type: "text" },
  { key: "country", label: m.contactCountry, type: "text" },
] as const;

export interface CredentialVaultEntryDialogProps {
  readonly editingEntry: CredentialVaultEntrySummary | null;
  readonly initialContactFields?: Readonly<Record<string, string>>;
  readonly initialUsername?: string;
  readonly initialNotes?: string;
  readonly onClose: () => void;
  readonly onSave: (
    input: CredentialVaultSaveInput,
  ) => Promise<CredentialVaultEntrySummary>;
}

export function CredentialVaultEntryDialog({
  editingEntry,
  initialContactFields,
  initialNotes,
  initialUsername,
  onClose,
  onSave,
}: CredentialVaultEntryDialogProps) {
  const t = useT();
  const allowAgentReadId = useId();
  const isEditing = editingEntry !== null;

  const [kind, setKind] = useState<CredentialVaultKind>(
    editingEntry?.kind === "login" ||
      editingEntry?.kind === "totp" ||
      editingEntry?.kind === "contact"
      ? editingEntry.kind
      : "login",
  );
  const [title, setTitle] = useState(
    typeof editingEntry?.title === "string" ? editingEntry.title : "",
  );
  const [vaultRef, setVaultRef] = useState(
    typeof editingEntry?.vault_ref === "string" ? editingEntry.vault_ref : "",
  );
  const [domainsText, setDomainsText] = useState(
    Array.isArray(editingEntry?.domains)
      ? editingEntry.domains
          .filter((d): d is string => typeof d === "string")
          .join(", ")
      : "",
  );
  const [tagsText, setTagsText] = useState(
    Array.isArray(editingEntry?.tags)
      ? editingEntry.tags
          .filter((tag): tag is string => typeof tag === "string")
          .join(", ")
      : "",
  );
  const [username, setUsername] = useState(initialUsername ?? "");
  const [showPassword, setShowPassword] = useState(false);
  const [showTotp, setShowTotp] = useState(false);
  const passwordInputRef = useRef<HTMLInputElement | null>(null);
  const totpInputRef = useRef<HTMLInputElement | null>(null);
  const secretInputsRef = useRef<Set<HTMLInputElement>>(new Set());
  const savingRef = useRef(false);
  const mountedRef = useRef(true);
  const [totpDigits, setTotpDigits] = useState<6 | 8>(
    editingEntry?.totp_digits === 8 ? 8 : 6,
  );
  const [totpPeriod, setTotpPeriod] = useState<number>(
    editingEntry?.totp_period ?? 30,
  );
  const [totpAlgorithm, setTotpAlgorithm] = useState<
    "SHA1" | "SHA256" | "SHA512"
  >(
    editingEntry?.totp_algorithm === "SHA256" ||
      editingEntry?.totp_algorithm === "SHA512"
      ? editingEntry.totp_algorithm
      : "SHA1",
  );
  const [allowAgentRead, setAllowAgentRead] = useState(
    editingEntry?.allow_agent_read ?? false,
  );
  const [contactFields, setContactFields] = useState<Record<string, string>>(
    () => ({ ...(initialContactFields ?? {}) }),
  );
  const [notes, setNotes] = useState(initialNotes ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const clearSecretInputs = () => {
    if (passwordInputRef.current) passwordInputRef.current.value = "";
    if (totpInputRef.current) totpInputRef.current.value = "";
    for (const el of secretInputsRef.current) {
      el.value = "";
    }
  };

  useEffect(() => {
    mountedRef.current = true;
    const inputs = secretInputsRef.current;
    return () => {
      mountedRef.current = false;
      for (const el of inputs) {
        el.value = "";
      }
      inputs.clear();
    };
  }, []);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (savingRef.current || busy) return;
    savingRef.current = true;
    setError(null);

    const parsedDomains = domainsText
      .split(/[\n,]+/u)
      .map((item) => item.trim())
      .filter(Boolean);
    const parsedTags = tagsText
      .split(/[\n,]+/u)
      .map((item) => item.trim())
      .filter(Boolean);
    const currentPassword = passwordInputRef.current?.value ?? "";
    const currentTotpInput = totpInputRef.current?.value ?? "";

    const input: CredentialVaultSaveInput = {
      ...(vaultRef.trim() ? { vault_ref: vaultRef.trim().toLowerCase() } : {}),
      kind,
      title: title.trim(),
      domains: parsedDomains,
      ...(parsedTags.length > 0 ? { tags: parsedTags } : {}),
      ...(notes.trim() ? { notes: notes.trim() } : {}),
      ...(kind === "login"
        ? {
            ...(username.trim() ? { username: username.trim() } : {}),
            ...(currentPassword ? { password: currentPassword } : {}),
          }
        : {}),
      ...(kind === "totp"
        ? {
            ...(currentTotpInput.trim()
              ? { totp_input: currentTotpInput.trim() }
              : {}),
            totp_digits: totpDigits,
            totp_period: totpPeriod,
            totp_algorithm: totpAlgorithm,
          }
        : {}),
      ...(kind === "contact"
        ? {
            allow_agent_read: allowAgentRead,
            contact_fields: Object.fromEntries(
              Object.entries(contactFields)
                .map(([k, v]): [string, string] => [k, v.trim()])
                .filter(([, v]) => v.length > 0),
            ),
          }
        : {}),
    };

    if (!isValidVaultSaveInput(input)) {
      setError(t(uxr.vaultSaveFailedFallback));
      savingRef.current = false;
      return;
    }

    setBusy(true);
    try {
      await onSave(input);
      clearSecretInputs();
      if (mountedRef.current) {
        onClose();
      }
    } catch (cause) {
      // Preserve typed password / TOTP inputs on save failure so the user can
      // fix validation or network errors and retry without re-typing secrets.
      if (mountedRef.current) {
        setError(errorMessage(cause) || t(uxr.vaultSaveFailedFallback));
      }
    } finally {
      savingRef.current = false;
      setBusy(false);
    }
  }

  const handleClose = () => {
    if (savingRef.current || busy) return;
    onClose();
  };

  return (
    <ModalDialog
      closeDisabled={busy}
      description={t(m.dialogDescription)}
      footer={
        <div className="flex items-center justify-end gap-2">
          <Button
            data-voice-risk="never"
            disabled={busy}
            onClick={handleClose}
            size="compact"
            tone="secondary"
            type="button"
          >
            {t(m.cancelAction)}
          </Button>
          <Button
            data-voice-risk="never"
            form="credential-vault-entry-form"
            loading={busy}
            size="compact"
            tone="primary"
            type="submit"
          >
            {busy ? t(m.savingAction) : t(m.saveAction)}
          </Button>
        </div>
      }
      onClose={handleClose}
      size="md"
      title={isEditing ? t(m.dialogEditTitle) : t(m.dialogAddTitle)}
    >
      <form
        className="flex flex-col gap-4 px-5 py-4"
        id="credential-vault-entry-form"
        onSubmit={(event) => void handleSubmit(event)}
      >
        {error ? <FormFeedback tone="danger">{error}</FormFeedback> : null}

        <div className="flex flex-col gap-1.5">
          <span className="text-xs font-medium text-foreground">
            {t(m.labelKind)}
          </span>
          <div
            className="grid grid-cols-3 gap-1.5"
            role="radiogroup"
            aria-label={t(m.labelKind)}
          >
            {(
              [
                ["login", m.kindLogin],
                ["totp", m.kindTotp],
                ["contact", m.kindContact],
              ] as const
            ).map(([optionKind, labelMsg]) => (
              <button
                aria-checked={kind === optionKind}
                className={cn(
                  "rounded-lg border px-2.5 py-2 text-xs font-medium transition-colors",
                  kind === optionKind
                    ? "border-primary bg-primary/10 text-foreground"
                    : "border-border bg-background text-muted-foreground hover:bg-muted/50",
                  isEditing && kind !== optionKind && "opacity-50",
                )}
                data-voice-risk="never"
                disabled={isEditing || busy}
                key={optionKind}
                onClick={() => setKind(optionKind)}
                role="radio"
                type="button"
              >
                {t(labelMsg)}
              </button>
            ))}
          </div>
        </div>

        <label className="flex flex-col gap-1 text-xs">
          <span className="font-medium text-foreground">{t(m.labelTitle)}</span>
          <input
            autoComplete="off"
            className="h-9 rounded-lg border border-border bg-background px-3 text-sm text-foreground focus:border-ring focus:outline-none"
            disabled={busy}
            maxLength={120}
            onChange={(event) => setTitle(event.target.value)}
            placeholder={t(m.placeholderTitle)}
            required
            type="text"
            value={title}
          />
        </label>

        <label className="flex flex-col gap-1 text-xs">
          <span className="font-medium text-foreground">
            {t(m.labelDomains)}
          </span>
          <input
            autoComplete="off"
            className="h-9 rounded-lg border border-border bg-background px-3 font-mono text-xs text-foreground focus:border-ring focus:outline-none"
            disabled={busy}
            onChange={(event) => setDomainsText(event.target.value)}
            placeholder={t(m.placeholderDomains)}
            required
            type="text"
            value={domainsText}
          />
          <span className="text-[11px] text-muted-foreground">
            {t(m.hintDomains)}
          </span>
        </label>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label className="flex flex-col gap-1 text-xs">
            <span className="font-medium text-foreground">
              {t(m.labelVaultRef)}
            </span>
            <input
              autoComplete="off"
              className="h-9 rounded-lg border border-border bg-background px-3 font-mono text-xs text-foreground focus:border-ring focus:outline-none disabled:opacity-60"
              disabled={isEditing || busy}
              maxLength={64}
              onChange={(event) => setVaultRef(event.target.value)}
              placeholder={t(m.placeholderVaultRef)}
              type="text"
              value={vaultRef}
            />
            <span className="text-[11px] text-muted-foreground">
              {t(m.hintVaultRef)}
            </span>
          </label>

          <label className="flex flex-col gap-1 text-xs">
            <span className="font-medium text-foreground">
              {t(m.labelTags)}
            </span>
            <input
              autoComplete="off"
              className="h-9 rounded-lg border border-border bg-background px-3 text-xs text-foreground focus:border-ring focus:outline-none"
              disabled={busy}
              onChange={(event) => setTagsText(event.target.value)}
              placeholder={t(m.placeholderTags)}
              type="text"
              value={tagsText}
            />
          </label>
        </div>

        {kind === "login" ? (
          <div className="flex flex-col gap-3 rounded-xl border border-border/80 bg-muted/20 p-3">
            <label className="flex flex-col gap-1 text-xs">
              <span className="font-medium text-foreground">
                {t(m.labelUsername)}
              </span>
              <input
                autoComplete="off"
                className="h-9 rounded-lg border border-border bg-background px-3 text-sm text-foreground focus:border-ring focus:outline-none"
                disabled={busy}
                onChange={(event) => setUsername(event.target.value)}
                type="text"
                value={username}
              />
            </label>
            <label className="flex flex-col gap-1 text-xs">
              <span className="font-medium text-foreground">
                {t(m.labelPassword)}
              </span>
              <div className="relative flex items-center">
                <input
                  autoComplete="new-password"
                  className="h-9 w-full rounded-lg border border-border bg-background pr-9 pl-3 font-mono text-sm text-foreground focus:border-ring focus:outline-none"
                  data-1p-ignore="true"
                  disabled={busy}
                  placeholder={
                    isEditing ? t(m.placeholderPasswordKeep) : undefined
                  }
                  ref={(el) => {
                    passwordInputRef.current = el;
                    if (el) secretInputsRef.current.add(el);
                  }}
                  spellCheck={false}
                  type={showPassword ? "text" : "password"}
                />
                <button
                  aria-label={
                    showPassword ? t(m.hideValueAria) : t(m.showValueAria)
                  }
                  className={cn(
                    "absolute right-2 rounded p-1",
                    "text-muted-foreground hover:text-foreground",
                  )}
                  data-voice-risk="never"
                  onClick={() => setShowPassword((prev) => !prev)}
                  type="button"
                >
                  <Icon
                    icon={showPassword ? ViewOffIcon : ViewIcon}
                    size={15}
                  />
                </button>
              </div>
            </label>
          </div>
        ) : null}

        {kind === "totp" ? (
          <div className="flex flex-col gap-3 rounded-xl border border-border/80 bg-muted/20 p-3">
            <label className="flex flex-col gap-1 text-xs">
              <span className="font-medium text-foreground">
                {t(m.labelTotpInput)}
              </span>
              <div className="relative flex items-center">
                <input
                  autoComplete="off"
                  className="h-9 w-full rounded-lg border border-border bg-background pr-9 pl-3 font-mono text-xs text-foreground focus:border-ring focus:outline-none"
                  data-1p-ignore="true"
                  disabled={busy}
                  placeholder={
                    isEditing
                      ? t(m.placeholderTotpKeep)
                      : t(m.placeholderTotpInput)
                  }
                  ref={(el) => {
                    totpInputRef.current = el;
                    if (el) secretInputsRef.current.add(el);
                  }}
                  required={!isEditing}
                  spellCheck={false}
                  type={showTotp ? "text" : "password"}
                />
                <button
                  aria-label={
                    showTotp ? t(m.hideValueAria) : t(m.showValueAria)
                  }
                  className={cn(
                    "absolute right-2 rounded p-1",
                    "text-muted-foreground hover:text-foreground",
                  )}
                  data-voice-risk="never"
                  onClick={() => setShowTotp((prev) => !prev)}
                  type="button"
                >
                  <Icon icon={showTotp ? ViewOffIcon : ViewIcon} size={15} />
                </button>
              </div>
              <span className="text-[11px] text-muted-foreground">
                {t(m.hintTotp)}
              </span>
            </label>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
              <div className="flex flex-col gap-1 text-xs">
                <span className="font-medium text-foreground">
                  {t(m.labelTotpDigits)}
                </span>
                <Select
                  aria-label={t(m.labelTotpDigits)}
                  className="h-8 text-xs"
                  disabled={busy}
                  onValueChange={(val) =>
                    setTotpDigits(Number(val) === 8 ? 8 : 6)
                  }
                  value={String(totpDigits)}
                >
                  <SelectItem value="6">6</SelectItem>
                  <SelectItem value="8">8</SelectItem>
                </Select>
              </div>
              <label className="flex flex-col gap-1 text-xs">
                <span className="font-medium text-foreground">
                  {t(m.labelTotpPeriod)}
                </span>
                <input
                  className="h-8 rounded-lg border border-border bg-background px-2 text-xs text-foreground"
                  disabled={busy}
                  max={120}
                  min={15}
                  onChange={(event) =>
                    setTotpPeriod(
                      Math.max(
                        15,
                        Math.min(120, Number(event.target.value) || 30),
                      ),
                    )
                  }
                  type="number"
                  value={totpPeriod}
                />
              </label>
              <div className="flex flex-col gap-1 text-xs">
                <span className="font-medium text-foreground">
                  {t(m.labelTotpAlgorithm)}
                </span>
                <Select
                  aria-label={t(m.labelTotpAlgorithm)}
                  className="h-8 text-xs"
                  disabled={busy}
                  onValueChange={(val) => {
                    if (
                      val === "SHA1" ||
                      val === "SHA256" ||
                      val === "SHA512"
                    ) {
                      setTotpAlgorithm(val);
                    }
                  }}
                  value={totpAlgorithm}
                >
                  <SelectItem value="SHA1">SHA1</SelectItem>
                  <SelectItem value="SHA256">SHA256</SelectItem>
                  <SelectItem value="SHA512">SHA512</SelectItem>
                </Select>
              </div>
            </div>
          </div>
        ) : null}

        {kind === "contact" ? (
          <div className="flex flex-col gap-3 rounded-xl border border-border/80 bg-muted/20 p-3">
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              {CONTACT_FIELD_KEYS.map((field) => (
                <label className="flex flex-col gap-1 text-xs" key={field.key}>
                  <span className="font-medium text-foreground">
                    {t(field.label)}
                  </span>
                  <input
                    autoComplete="off"
                    className="h-8 rounded-lg border border-border bg-background px-2.5 text-xs text-foreground focus:border-ring focus:outline-none"
                    disabled={busy}
                    onChange={(event) =>
                      setContactFields((prev) => ({
                        ...prev,
                        [field.key]: event.target.value,
                      }))
                    }
                    type={field.type}
                    value={contactFields[field.key] ?? ""}
                  />
                </label>
              ))}
            </div>
            <div className="flex items-start gap-2 rounded-lg border border-border/70 bg-background px-3 py-2 text-xs">
              <input
                checked={allowAgentRead}
                className="mt-0.5 accent-primary"
                data-voice-risk="never"
                disabled={busy}
                id={allowAgentReadId}
                onChange={(event) => setAllowAgentRead(event.target.checked)}
                type="checkbox"
              />
              <div className="flex flex-col gap-0.5">
                <label
                  className="font-medium text-foreground"
                  htmlFor={allowAgentReadId}
                >
                  {t(m.labelAllowAgentRead)}
                </label>
                <span className="text-[11px] text-muted-foreground">
                  {t(m.hintAllowAgentRead)}
                </span>
              </div>
            </div>
          </div>
        ) : null}

        <label className="flex flex-col gap-1 text-xs">
          <span className="font-medium text-foreground">{t(m.labelNotes)}</span>
          <textarea
            className="min-h-16 rounded-lg border border-border bg-background px-3 py-2 text-xs text-foreground focus:border-ring focus:outline-none"
            disabled={busy}
            onChange={(event) => setNotes(event.target.value)}
            value={notes}
          />
        </label>
      </form>
    </ModalDialog>
  );
}
