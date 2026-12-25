import {
  Cancel01Icon,
  LockIcon,
  PlusSignIcon,
  ShieldCheckIcon,
} from "@hugeicons/core-free-icons";
import { errorMessage } from "@linger/service-kit";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { Select, SelectItem } from "@/components/ui/select";
import { SettingsGroup, SettingsRow } from "@/components/ui/settings-group";
import { Skeleton } from "@/components/ui/skeleton";
import { StatusPill } from "@/components/ui/status-pill";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { useT } from "@/i18n/use-translation";
import { uxStateIsolationMessages as uxm } from "@/i18n/ux-state-isolation.messages";

import { validateRe2RegexRule } from "./enterprise-audit-utils";
import { enterpriseMessages as m } from "./enterprise.messages";
import { EnterpriseCompactItemRow } from "./enterprise-ui-primitives";
import {
  enterpriseSecurityPolicyQueryOptions,
  parseEnterpriseCustomRules,
  useUpdateEnterpriseSecurityPolicyMutation,
  type EnterpriseMCPPolicyMode,
  type EnterpriseModelSourcePolicy,
  type EnterpriseNetworkMode,
  type EnterpriseOrgGlossaryEntry,
  type EnterpriseOrgRegexRule,
  type EnterprisePrivacyFloorMode,
  type EnterpriseSecurityPolicy,
} from "./enterprise-queries";

export interface EnterprisePolicyTabProps {
  readonly client: TeamHubClient;
  readonly tenantId: string;
  readonly canWrite: boolean;
}

const BLOCKABLE_CATEGORIES = [
  "PRIVATE_KEY",
  "API_KEY",
  "CONTRACT",
  "SOURCE_CODE",
  "JWT",
  "BEARER_TOKEN",
  "SSN",
  "CREDIT_CARD",
  "INTERNAL_IP",
  "SECRET",
  "EMAIL",
  "PHONE",
] as const;

const GLOSSARY_CATEGORIES = [
  "COMPANY",
  "PERSON",
  "CUSTOM_TERM",
  "SECRET",
  "CONTRACT",
] as const;

interface PolicyDraft {
  networkMode: EnterpriseNetworkMode;
  allowedDomainsText: string;
  allowedCidrsText: string;
  privacyAirlockLocked: boolean;
  privacyMinMode: EnterprisePrivacyFloorMode;
  privacyRequiredCategories: string[];
  privacyOrgGlossary: EnterpriseOrgGlossaryEntry[];
  privacyOrgRegexRules: EnterpriseOrgRegexRule[];
  privacyDisallowCloudOverride: boolean;
  dlpRedactSecrets: boolean;
  mcpPolicyMode: EnterpriseMCPPolicyMode;
  allowedMcpServersText: string;
  modelSourcePolicy: EnterpriseModelSourcePolicy;
  allowedModelProvidersText: string;
  allowExternalApps: boolean;
  allowExternalChannels: boolean;
  allowWebSearch: boolean;
  allowLocalVaultMounts: boolean;
  requireSsoLogin: boolean;
  maxSessionTtlHours: string;
  auditRetentionDays: string;
}

function draftFromPolicy(policy: EnterpriseSecurityPolicy): PolicyDraft {
  const parsed = parseEnterpriseCustomRules(policy);
  return {
    networkMode: parsed.network_mode,
    allowedDomainsText: parsed.allowed_egress_domains.join("\n"),
    allowedCidrsText: (Array.isArray(policy.allowed_egress_cidrs)
      ? policy.allowed_egress_cidrs
      : []
    ).join("\n"),
    privacyAirlockLocked: parsed.privacy_airlock_locked,
    privacyMinMode: parsed.privacy_min_mode,
    privacyRequiredCategories: [...parsed.privacy_required_block_categories],
    privacyOrgGlossary: [...parsed.privacy_org_glossary],
    privacyOrgRegexRules: [...parsed.privacy_org_regex_rules],
    privacyDisallowCloudOverride: parsed.privacy_disallow_cloud_override,
    dlpRedactSecrets: policy.dlp_redact_secrets,
    mcpPolicyMode: parsed.mcp_policy_mode,
    allowedMcpServersText: (Array.isArray(policy.allowed_mcp_servers)
      ? policy.allowed_mcp_servers
      : []
    ).join(", "),
    modelSourcePolicy: parsed.model_source_policy,
    allowedModelProvidersText: (Array.isArray(policy.allowed_model_providers)
      ? policy.allowed_model_providers
      : []
    ).join(", "),
    allowExternalApps: parsed.allow_external_apps,
    allowExternalChannels: parsed.allow_external_channels,
    allowWebSearch: policy.allow_web_search,
    allowLocalVaultMounts: parsed.allow_local_vault_mounts,
    requireSsoLogin: policy.require_sso_login,
    maxSessionTtlHours: String(policy.max_session_ttl_hours),
    auditRetentionDays: String(policy.audit_retention_days),
  };
}

function splitTokens(raw: string): string[] {
  return raw
    .split(/[\n,]/u)
    .map((item) => item.trim())
    .filter(Boolean);
}

function policyFingerprint(
  tenantId: string,
  policy: EnterpriseSecurityPolicy,
): string {
  return JSON.stringify({
    tenantId,
    version: policy.policy_version,
    updatedAt: policy.updated_at ?? "",
    draft: draftFromPolicy(policy),
  });
}

export function EnterprisePolicyTab({
  canWrite,
  client,
  tenantId,
}: EnterprisePolicyTabProps) {
  const t = useT();
  const policyQuery = useQuery(
    enterpriseSecurityPolicyQueryOptions(client, tenantId),
  );
  const updatePolicy = useUpdateEnterpriseSecurityPolicyMutation(
    client,
    tenantId,
  );
  const savePolicyPendingRef = useRef(false);

  const [draft, setDraftState] = useState<PolicyDraft | null>(null);
  const [isDirty, setIsDirty] = useState(false);
  const [remoteUpdatedWhileDirty, setRemoteUpdatedWhileDirty] = useState(false);
  const syncedPolicyKeyRef = useRef<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  const [newGlossaryTerm, setNewGlossaryTerm] = useState("");
  const [newGlossaryCategory, setNewGlossaryCategory] = useState("COMPANY");

  const [newRegexName, setNewRegexName] = useState("");
  const [newRegexPattern, setNewRegexPattern] = useState("");
  const [newRegexCategory, setNewRegexCategory] = useState("CONTRACT");
  const [newRegexReplacement, setNewRegexReplacement] = useState("");
  const [regexSample, setRegexSample] = useState("");

  const setDraft: typeof setDraftState = useCallback((updater) => {
    setIsDirty(true);
    setDraftState(updater);
  }, []);

  useEffect(() => {
    setDraftState(null);
    setIsDirty(false);
    setRemoteUpdatedWhileDirty(false);
    syncedPolicyKeyRef.current = null;
    setNotice(null);
    setErrorBanner(null);
    setNewGlossaryTerm("");
    setNewRegexName("");
    setNewRegexPattern("");
    setNewRegexReplacement("");
    setRegexSample("");
  }, [tenantId]);

  useEffect(() => {
    if (!policyQuery.data) return;
    const nextKey = policyFingerprint(tenantId, policyQuery.data);
    if (syncedPolicyKeyRef.current === nextKey) return;
    if (!isDirty || syncedPolicyKeyRef.current === null) {
      syncedPolicyKeyRef.current = nextKey;
      setDraftState(draftFromPolicy(policyQuery.data));
      setRemoteUpdatedWhileDirty(false);
      return;
    }
    setRemoteUpdatedWhileDirty(true);
  }, [isDirty, policyQuery.data, tenantId]);

  function handleReloadLatestPolicy() {
    if (!policyQuery.data) return;
    syncedPolicyKeyRef.current = policyFingerprint(tenantId, policyQuery.data);
    setDraftState(draftFromPolicy(policyQuery.data));
    setIsDirty(false);
    setRemoteUpdatedWhileDirty(false);
    setNotice(null);
  }

  const regexValidation = validateRe2RegexRule(newRegexPattern, regexSample);

  function regexErrorMessage(code: typeof regexValidation.errorCode) {
    switch (code) {
      case "empty":
        return m.policyRegexErrEmpty;
      case "too_long":
        return m.policyRegexErrTooLong;
      case "unsupported_re2":
        return m.policyRegexErrUnsupportedRe2;
      case "invalid_syntax":
        return m.policyRegexErrInvalidSyntax;
      case "matches_empty":
        return m.policyRegexErrMatchesEmpty;
      case "repeat_too_large":
        return m.policyRegexErrRepeatTooLarge;
      case null:
        return m.policyRegexValidNoSample;
    }
  }

  function applyStrictAirgapPreset() {
    setDraft((prev) =>
      prev
        ? {
            ...prev,
            networkMode: "strict_airgap",
            allowedDomainsText: "",
            allowedCidrsText: "",
            privacyAirlockLocked: true,
            privacyMinMode: "strict",
            privacyRequiredCategories: [
              "PRIVATE_KEY",
              "CONTRACT",
              "SOURCE_CODE",
            ],
            privacyDisallowCloudOverride: true,
            dlpRedactSecrets: true,
            mcpPolicyMode: "disabled",
            allowedMcpServersText: "",
            modelSourcePolicy: "pool_only",
            allowExternalApps: false,
            allowExternalChannels: false,
            allowWebSearch: false,
            allowLocalVaultMounts: false,
          }
        : prev,
    );
  }

  function handleAddGlossaryTerm() {
    const term = newGlossaryTerm.trim();
    if (term.length < 2 || !draft) return;
    if (
      draft.privacyOrgGlossary.some(
        (item) => item.term.toLowerCase() === term.toLowerCase(),
      )
    ) {
      setNewGlossaryTerm("");
      return;
    }
    setDraft({
      ...draft,
      privacyOrgGlossary: [
        ...draft.privacyOrgGlossary,
        { term, category: newGlossaryCategory, whole_word: true },
      ],
    });
    setNewGlossaryTerm("");
  }

  function handleAddRegexRule() {
    if (!draft || !regexValidation.valid) return;
    const ruleId = `org-re2-${String(draft.privacyOrgRegexRules.length + 1)}-${String(Date.now())}`;
    setDraft({
      ...draft,
      privacyOrgRegexRules: [
        ...draft.privacyOrgRegexRules,
        {
          id: ruleId,
          name: newRegexName.trim() || ruleId,
          pattern: newRegexPattern.trim(),
          category: newRegexCategory,
          replacement: newRegexReplacement.trim() || undefined,
        },
      ],
    });
    setNewRegexName("");
    setNewRegexPattern("");
    setNewRegexReplacement("");
  }

  function handleSavePolicy() {
    if (!draft || savePolicyPendingRef.current || updatePolicy.isPending) {
      return;
    }
    savePolicyPendingRef.current = true;
    setNotice(null);
    setErrorBanner(null);

    const airgapZeroEgress = draft.networkMode === "strict_airgap";
    const blockPublicCloudModels = draft.modelSourcePolicy !== "any";
    const allowExternalMcp = draft.mcpPolicyMode !== "disabled";

    const lockedFields: string[] = [];
    if (airgapZeroEgress)
      lockedFields.push("network_mode", "airgap_zero_egress");
    if (draft.privacyAirlockLocked) {
      lockedFields.push("privacy_airlock_locked", "privacy_mode");
    }
    if (draft.privacyMinMode !== "off") lockedFields.push("privacy_min_mode");
    if (draft.privacyRequiredCategories.length > 0) {
      lockedFields.push("privacy_required_block_categories");
    }
    if (draft.privacyOrgGlossary.length > 0) {
      lockedFields.push("privacy_org_glossary");
    }
    if (draft.privacyDisallowCloudOverride) {
      lockedFields.push("privacy_disallow_cloud_override");
    }
    if (blockPublicCloudModels) lockedFields.push("model_source_policy");

    updatePolicy.mutate(
      {
        airgap_zero_egress: airgapZeroEgress,
        block_public_cloud_models: blockPublicCloudModels,
        allowed_model_providers: splitTokens(draft.allowedModelProvidersText),
        allowed_egress_cidrs: airgapZeroEgress
          ? []
          : splitTokens(draft.allowedCidrsText),
        allow_external_mcp: allowExternalMcp,
        allowed_mcp_servers:
          draft.mcpPolicyMode === "allowlist_only"
            ? splitTokens(draft.allowedMcpServersText)
            : [],
        allow_web_search: draft.allowWebSearch,
        allow_mobile_relay: draft.allowExternalChannels,
        allow_skill_external_install: draft.allowExternalApps,
        require_sso_login: draft.requireSsoLogin,
        max_session_ttl_hours: Math.max(
          1,
          Math.min(8760, Number(draft.maxSessionTtlHours) || 72),
        ),
        audit_retention_days: Math.max(
          30,
          Math.min(3650, Number(draft.auditRetentionDays) || 365),
        ),
        dlp_redact_secrets: draft.dlpRedactSecrets,
        locked_fields: lockedFields,
        custom_rules: {
          network_mode: draft.networkMode,
          allowed_egress_domains: airgapZeroEgress
            ? []
            : splitTokens(draft.allowedDomainsText),
          privacy_airlock_locked: draft.privacyAirlockLocked,
          privacy_min_mode: draft.privacyMinMode,
          privacy_required_block_categories: draft.privacyRequiredCategories,
          privacy_org_glossary: draft.privacyOrgGlossary,
          privacy_org_regex_rules: draft.privacyOrgRegexRules,
          privacy_disallow_cloud_override: draft.privacyDisallowCloudOverride,
          mcp_policy_mode: draft.mcpPolicyMode,
          allow_external_apps: draft.allowExternalApps,
          allow_external_channels: draft.allowExternalChannels,
          allow_local_vault_mounts: draft.allowLocalVaultMounts,
          model_source_policy: draft.modelSourcePolicy,
        },
      },
      {
        onSuccess: (saved) => {
          setIsDirty(false);
          setRemoteUpdatedWhileDirty(false);
          if (saved) {
            syncedPolicyKeyRef.current = policyFingerprint(tenantId, saved);
            setDraftState(draftFromPolicy(saved));
          }
          setNotice(t(m.policySavedNotice));
        },
        onError: (err) => setErrorBanner(errorMessage(err)),
        onSettled: () => {
          savePolicyPendingRef.current = false;
        },
      },
    );
  }

  if (policyQuery.isLoading) {
    return (
      <div className="flex flex-col gap-4" data-enterprise-tab-panel="policy">
        <Skeleton className="h-40 w-full rounded-xl" />
        <Skeleton className="h-56 w-full rounded-xl" />
      </div>
    );
  }

  if (policyQuery.isError || !policyQuery.data) {
    return (
      <div
        className="flex flex-col gap-3"
        data-enterprise-policy-error="true"
        data-enterprise-tab-panel="policy"
      >
        <FormFeedback tone="danger">
          {(policyQuery.isError ? errorMessage(policyQuery.error) : "") ||
            t(m.policyLoadError)}
        </FormFeedback>
        <div>
          <Button
            loading={policyQuery.isFetching}
            onClick={() => void policyQuery.refetch()}
            size="compact"
            tone="secondary"
          >
            {t(m.retryAction)}
          </Button>
        </div>
      </div>
    );
  }

  if (!draft) {
    return (
      <div className="flex flex-col gap-4" data-enterprise-tab-panel="policy">
        <Skeleton className="h-40 w-full rounded-xl" />
        <Skeleton className="h-56 w-full rounded-xl" />
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-5" data-enterprise-tab-panel="policy">
      <div className="flex flex-col gap-3 rounded-xl border border-border bg-card px-4 py-3 shadow-xs sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <Icon icon={LockIcon} size={16} />
            <h2 className="text-sm font-semibold text-foreground">
              {t(m.policyHeading)}
            </h2>
            {policyQuery.data ? (
              <StatusPill tone="info">
                {t(m.policyVersionBadge, {
                  version: policyQuery.data.policy_version,
                })}
              </StatusPill>
            ) : null}
          </div>
          <p className="mt-1 text-xs text-muted-foreground">
            {t(m.policyDescription)}
          </p>
        </div>

        {canWrite ? (
          <div className="flex flex-wrap items-center gap-2">
            <Button
              data-voice-risk="never"
              onClick={applyStrictAirgapPreset}
              size="compact"
              tone="secondary"
            >
              <Icon icon={ShieldCheckIcon} size={14} />
              {t(m.policyPresetAirgapAction)}
            </Button>
            <Button
              data-enterprise-save-policy="true"
              data-voice-risk="never"
              loading={updatePolicy.isPending}
              onClick={handleSavePolicy}
              size="compact"
              tone="primary"
            >
              {updatePolicy.isPending
                ? t(m.policySavingAction)
                : t(m.policySaveAction)}
            </Button>
          </div>
        ) : null}
      </div>

      {errorBanner ? (
        <FormFeedback tone="danger">{errorBanner}</FormFeedback>
      ) : null}
      {notice ? <FormFeedback tone="info">{notice}</FormFeedback> : null}
      {remoteUpdatedWhileDirty ? (
        <div
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-muted/40 px-4 py-3 text-xs text-foreground"
          data-enterprise-policy-remote-updated="true"
          role="status"
        >
          <span>{t(uxm.policyRemoteUpdatedNotice)}</span>
          <Button
            onClick={handleReloadLatestPolicy}
            size="compact"
            tone="secondary"
            type="button"
          >
            {t(uxm.policyReloadLatestAction)}
          </Button>
        </div>
      ) : null}

      <SettingsGroup label={t(m.policyNetworkHeading)}>
        <SettingsRow>
          <div className="flex w-full flex-col gap-3 py-1">
            <div className="flex flex-col gap-1.5">
              <span className="text-xs font-medium text-foreground">
                {t(m.policyNetworkModeLabel)}
              </span>
              <Select
                aria-label={t(m.policyNetworkModeLabel)}
                disabled={!canWrite}
                onValueChange={(value) => {
                  if (
                    value === "strict_airgap" ||
                    value === "lan_allowlist" ||
                    value === "unrestricted"
                  ) {
                    setDraft({ ...draft, networkMode: value });
                  }
                }}
                value={draft.networkMode}
                variant="field"
              >
                <SelectItem value="strict_airgap">
                  {t(m.policyNetworkStrictAirgap)}
                </SelectItem>
                <SelectItem value="lan_allowlist">
                  {t(m.policyNetworkLanAllowlist)}
                </SelectItem>
                <SelectItem value="unrestricted">
                  {t(m.policyNetworkUnrestricted)}
                </SelectItem>
              </Select>
            </div>

            {draft.networkMode !== "strict_airgap" ? (
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="flex flex-col gap-1.5">
                  <label
                    className="text-xs font-medium text-foreground"
                    htmlFor="enterprise-policy-domains"
                  >
                    {t(m.policyAllowedDomainsLabel)}
                  </label>
                  <textarea
                    className="min-h-20 w-full resize-y rounded-lg border border-border bg-background p-2.5 font-mono text-xs text-foreground placeholder:text-app-placeholder disabled:cursor-not-allowed disabled:opacity-60"
                    disabled={!canWrite}
                    id="enterprise-policy-domains"
                    onChange={(event) =>
                      setDraft({
                        ...draft,
                        allowedDomainsText: event.target.value,
                      })
                    }
                    placeholder={t(m.policyAllowedDomainsPlaceholder)}
                    value={draft.allowedDomainsText}
                  />
                </div>
                <div className="flex flex-col gap-1.5">
                  <label
                    className="text-xs font-medium text-foreground"
                    htmlFor="enterprise-policy-cidrs"
                  >
                    {t(m.policyAllowedCidrsLabel)}
                  </label>
                  <textarea
                    className="min-h-20 w-full resize-y rounded-lg border border-border bg-background p-2.5 font-mono text-xs text-foreground placeholder:text-app-placeholder disabled:cursor-not-allowed disabled:opacity-60"
                    disabled={!canWrite}
                    id="enterprise-policy-cidrs"
                    onChange={(event) =>
                      setDraft({
                        ...draft,
                        allowedCidrsText: event.target.value,
                      })
                    }
                    placeholder={t(m.policyAllowedCidrsPlaceholder)}
                    value={draft.allowedCidrsText}
                  />
                </div>
              </div>
            ) : null}
          </div>
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup label={t(m.policyAirlockHeading)}>
        <SettingsRow>
          <div className="flex w-full flex-col gap-4 py-2">
            <div className="flex flex-col gap-2 text-xs text-foreground">
              <label className="inline-flex items-center gap-2">
                <input
                  checked={draft.privacyAirlockLocked}
                  disabled={!canWrite}
                  onChange={(event) =>
                    setDraft({
                      ...draft,
                      privacyAirlockLocked: event.target.checked,
                    })
                  }
                  type="checkbox"
                />
                <span>{t(m.policyAirlockLockLabel)}</span>
              </label>
              <label className="inline-flex items-center gap-2">
                <input
                  checked={draft.privacyDisallowCloudOverride}
                  disabled={!canWrite}
                  onChange={(event) =>
                    setDraft({
                      ...draft,
                      privacyDisallowCloudOverride: event.target.checked,
                    })
                  }
                  type="checkbox"
                />
                <span>{t(m.policyDisallowCloudOverrideLabel)}</span>
              </label>
              <label className="inline-flex items-center gap-2">
                <input
                  checked={draft.dlpRedactSecrets}
                  disabled={!canWrite}
                  onChange={(event) =>
                    setDraft({
                      ...draft,
                      dlpRedactSecrets: event.target.checked,
                    })
                  }
                  type="checkbox"
                />
                <span>{t(m.policyDlpRedactSecretsLabel)}</span>
              </label>
            </div>

            <div className="flex flex-col gap-1.5">
              <span className="text-xs font-medium text-foreground">
                {t(m.policyAirlockMinModeLabel)}
              </span>
              <Select
                aria-label={t(m.policyAirlockMinModeLabel)}
                disabled={!canWrite}
                onValueChange={(value) => {
                  if (
                    value === "off" ||
                    value === "permissive" ||
                    value === "standard" ||
                    value === "strict"
                  ) {
                    setDraft({ ...draft, privacyMinMode: value });
                  }
                }}
                value={draft.privacyMinMode}
                variant="field"
              >
                <SelectItem value="off">
                  {t(m.policyAirlockFloorOff)}
                </SelectItem>
                <SelectItem value="permissive">
                  {t(m.policyAirlockFloorPermissive)}
                </SelectItem>
                <SelectItem data-voice-risk="confirm" value="standard">
                  {t(m.policyAirlockFloorStandard)}
                </SelectItem>
                <SelectItem data-voice-risk="confirm" value="strict">
                  {t(m.policyAirlockFloorStrict)}
                </SelectItem>
              </Select>
            </div>

            <div className="flex flex-col gap-1.5">
              <span className="text-xs font-medium text-foreground">
                {t(m.policyRequiredCategoriesLabel)}
              </span>
              <div className="flex flex-wrap gap-1.5">
                {BLOCKABLE_CATEGORIES.map((category) => {
                  const selected =
                    draft.privacyRequiredCategories.includes(category);
                  return (
                    <Button
                      aria-pressed={selected}
                      disabled={!canWrite}
                      key={category}
                      onClick={() => {
                        setDraft({
                          ...draft,
                          privacyRequiredCategories: selected
                            ? draft.privacyRequiredCategories.filter(
                                (item) => item !== category,
                              )
                            : [...draft.privacyRequiredCategories, category],
                        });
                      }}
                      size="compact"
                      tone={selected ? "primary" : "secondary"}
                    >
                      {selected ? <Icon icon={LockIcon} size={12} /> : null}
                      <span>{category}</span>
                    </Button>
                  );
                })}
              </div>
            </div>

            <div className="flex flex-col gap-2 border-t border-border/80 pt-3">
              <div>
                <p className="text-xs font-medium text-foreground">
                  {t(m.policyOrgGlossaryHeading)}
                </p>
                <p className="text-xs text-muted-foreground">
                  {t(m.policyOrgGlossaryHint)}
                </p>
              </div>
              {canWrite ? (
                <div className="flex flex-wrap items-end gap-2">
                  <div className="w-full min-w-[12rem] flex-1 sm:w-auto">
                    <Field
                      label={t(m.policyOrgGlossaryTermLabel)}
                      onChange={(event) =>
                        setNewGlossaryTerm(event.target.value)
                      }
                      placeholder={t(m.policyOrgGlossaryTermPlaceholder)}
                      value={newGlossaryTerm}
                    />
                  </div>
                  <div className="w-full sm:w-40">
                    <Select
                      aria-label={t(m.policyOrgGlossaryCategoryLabel)}
                      onValueChange={setNewGlossaryCategory}
                      value={newGlossaryCategory}
                      variant="field"
                    >
                      {GLOSSARY_CATEGORIES.map((cat) => (
                        <SelectItem key={cat} value={cat}>
                          {cat}
                        </SelectItem>
                      ))}
                    </Select>
                  </div>
                  <Button
                    disabled={newGlossaryTerm.trim().length < 2}
                    onClick={handleAddGlossaryTerm}
                    size="default"
                    tone="secondary"
                  >
                    <Icon icon={PlusSignIcon} size={14} />
                    {t(m.policyOrgGlossaryAddAction)}
                  </Button>
                </div>
              ) : null}
              {draft.privacyOrgGlossary.length === 0 ? (
                <p className="text-xs text-muted-foreground">
                  {t(m.policyOrgGlossaryEmpty)}
                </p>
              ) : (
                <ul className="flex flex-wrap gap-1.5">
                  {draft.privacyOrgGlossary.map((entry) => (
                    <li
                      className="inline-flex items-center gap-1.5 rounded-md bg-muted px-2.5 py-1 text-xs text-app-ink"
                      key={`${entry.category}:${entry.term}`}
                    >
                      <Icon icon={LockIcon} size={12} />
                      <span className="font-medium">{entry.term}</span>
                      <span className="text-muted-foreground">
                        {entry.category}
                      </span>
                      {canWrite ? (
                        <button
                          aria-label={t(m.policyOrgGlossaryRemoveAction, {
                            term: entry.term,
                          })}
                          className="inline-flex items-center justify-center rounded-full text-muted-foreground hover:text-foreground"
                          data-voice-risk="never"
                          onClick={() =>
                            setDraft({
                              ...draft,
                              privacyOrgGlossary:
                                draft.privacyOrgGlossary.filter(
                                  (item) => item.term !== entry.term,
                                ),
                            })
                          }
                          type="button"
                        >
                          <Icon icon={Cancel01Icon} size={12} />
                        </button>
                      ) : null}
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className="flex flex-col gap-2 border-t border-border/80 pt-3">
              <div>
                <p className="text-xs font-medium text-foreground">
                  {t(m.policyRegexHeading)}
                </p>
                <p className="text-xs text-muted-foreground">
                  {t(m.policyRegexHint)}
                </p>
              </div>
              {canWrite ? (
                <div className="flex flex-col gap-2.5 rounded-xl border border-border/80 bg-muted/30 p-3">
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    <Field
                      label={t(m.policyRegexNameLabel)}
                      onChange={(event) => setNewRegexName(event.target.value)}
                      placeholder={t(m.policyRegexNamePlaceholder)}
                      value={newRegexName}
                    />
                    <Field
                      label={t(m.policyRegexPatternLabel)}
                      onChange={(event) =>
                        setNewRegexPattern(event.target.value)
                      }
                      placeholder={t(m.policyRegexPatternPlaceholder)}
                      value={newRegexPattern}
                    />
                  </div>
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    <div className="flex flex-col gap-1.5">
                      <span className="text-xs font-medium text-foreground">
                        {t(m.policyRegexCategoryLabel)}
                      </span>
                      <Select
                        aria-label={t(m.policyRegexCategoryLabel)}
                        onValueChange={setNewRegexCategory}
                        value={newRegexCategory}
                        variant="field"
                      >
                        {BLOCKABLE_CATEGORIES.map((cat) => (
                          <SelectItem key={cat} value={cat}>
                            {cat}
                          </SelectItem>
                        ))}
                      </Select>
                    </div>
                    <Field
                      label={t(m.policyRegexReplacementLabel)}
                      onChange={(event) =>
                        setNewRegexReplacement(event.target.value)
                      }
                      placeholder={t(m.policyRegexReplacementPlaceholder)}
                      value={newRegexReplacement}
                    />
                  </div>
                  <div className="flex flex-col gap-1.5">
                    <label
                      className="text-xs font-medium text-foreground"
                      htmlFor="enterprise-policy-regex-sample"
                    >
                      {t(m.policyRegexSampleLabel)}
                    </label>
                    <textarea
                      className="min-h-16 w-full resize-y rounded-lg border border-border bg-background p-2.5 font-mono text-xs text-foreground placeholder:text-app-placeholder"
                      id="enterprise-policy-regex-sample"
                      onChange={(event) => setRegexSample(event.target.value)}
                      placeholder={t(m.policyRegexSamplePlaceholder)}
                      value={regexSample}
                    />
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div data-enterprise-regex-validation="true">
                      {newRegexPattern.trim() ? (
                        regexValidation.valid ? (
                          <StatusPill tone="success">
                            {regexSample.trim()
                              ? t(m.policyRegexValidPreview, {
                                  count: regexValidation.matches.length,
                                })
                              : t(m.policyRegexValidNoSample)}
                          </StatusPill>
                        ) : (
                          <StatusPill tone="danger">
                            {t(regexErrorMessage(regexValidation.errorCode))}
                          </StatusPill>
                        )
                      ) : null}
                    </div>
                    <Button
                      data-enterprise-add-regex="true"
                      disabled={!regexValidation.valid}
                      onClick={handleAddRegexRule}
                      size="compact"
                      tone="secondary"
                    >
                      <Icon icon={PlusSignIcon} size={14} />
                      {t(m.policyRegexAddAction)}
                    </Button>
                  </div>
                </div>
              ) : null}

              {draft.privacyOrgRegexRules.length === 0 ? (
                <p className="text-xs text-muted-foreground">
                  {t(m.policyRegexEmpty)}
                </p>
              ) : (
                <div className="flex flex-col gap-1.5">
                  {draft.privacyOrgRegexRules.map((rule) => (
                    <EnterpriseCompactItemRow key={rule.id}>
                      <div className="min-w-0 flex-1">
                        <span className="font-medium text-foreground">
                          {rule.name || rule.id}
                        </span>
                        <span className="ml-2 font-mono text-muted-foreground">
                          {rule.pattern}
                        </span>
                      </div>
                      <div className="flex items-center gap-2">
                        <StatusPill tone="neutral">{rule.category}</StatusPill>
                        {canWrite ? (
                          <button
                            aria-label={t(m.policyRegexRemoveAction, {
                              name: rule.name || rule.id,
                            })}
                            className="inline-flex items-center justify-center rounded-full text-muted-foreground hover:text-foreground"
                            data-voice-risk="never"
                            onClick={() =>
                              setDraft({
                                ...draft,
                                privacyOrgRegexRules:
                                  draft.privacyOrgRegexRules.filter(
                                    (item) => item.id !== rule.id,
                                  ),
                              })
                            }
                            type="button"
                          >
                            <Icon icon={Cancel01Icon} size={12} />
                          </button>
                        ) : null}
                      </div>
                    </EnterpriseCompactItemRow>
                  ))}
                </div>
              )}
            </div>
          </div>
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup label={t(m.policySurfaceHeading)}>
        <SettingsRow>
          <div className="flex w-full flex-col gap-3 py-2">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="flex flex-col gap-1.5">
                <span className="text-xs font-medium text-foreground">
                  {t(m.policyMcpModeLabel)}
                </span>
                <Select
                  aria-label={t(m.policyMcpModeLabel)}
                  disabled={!canWrite}
                  onValueChange={(value) => {
                    if (
                      value === "unrestricted" ||
                      value === "allowlist_only" ||
                      value === "disabled"
                    ) {
                      setDraft({ ...draft, mcpPolicyMode: value });
                    }
                  }}
                  value={draft.mcpPolicyMode}
                  variant="field"
                >
                  <SelectItem value="unrestricted">
                    {t(m.policyMcpUnrestricted)}
                  </SelectItem>
                  <SelectItem value="allowlist_only">
                    {t(m.policyMcpAllowlistOnly)}
                  </SelectItem>
                  <SelectItem data-voice-risk="confirm" value="disabled">
                    {t(m.policyMcpDisabled)}
                  </SelectItem>
                </Select>
              </div>
              <div className="flex flex-col gap-1.5">
                <span className="text-xs font-medium text-foreground">
                  {t(m.policyModelSourceLabel)}
                </span>
                <Select
                  aria-label={t(m.policyModelSourceLabel)}
                  disabled={!canWrite}
                  onValueChange={(value) => {
                    if (
                      value === "any" ||
                      value === "local_and_pool_only" ||
                      value === "pool_only"
                    ) {
                      setDraft({ ...draft, modelSourcePolicy: value });
                    }
                  }}
                  value={draft.modelSourcePolicy}
                  variant="field"
                >
                  <SelectItem value="any">
                    {t(m.policyModelSourceAny)}
                  </SelectItem>
                  <SelectItem
                    data-voice-risk="confirm"
                    value="local_and_pool_only"
                  >
                    {t(m.policyModelSourceLocalAndPool)}
                  </SelectItem>
                  <SelectItem value="pool_only">
                    {t(m.policyModelSourcePoolOnly)}
                  </SelectItem>
                </Select>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              {draft.mcpPolicyMode === "allowlist_only" ? (
                <Field
                  disabled={!canWrite}
                  label={t(m.policyAllowedMcpLabel)}
                  onChange={(event) =>
                    setDraft({
                      ...draft,
                      allowedMcpServersText: event.target.value,
                    })
                  }
                  placeholder={t(m.policyAllowedMcpPlaceholder)}
                  value={draft.allowedMcpServersText}
                />
              ) : null}
              <Field
                disabled={!canWrite}
                label={t(m.policyAllowedProvidersLabel)}
                onChange={(event) =>
                  setDraft({
                    ...draft,
                    allowedModelProvidersText: event.target.value,
                  })
                }
                placeholder={t(m.policyAllowedProvidersPlaceholder)}
                value={draft.allowedModelProvidersText}
              />
            </div>

            <div className="grid grid-cols-1 gap-2 text-xs text-foreground sm:grid-cols-2">
              <label className="inline-flex items-center gap-2">
                <input
                  checked={draft.allowExternalApps}
                  disabled={!canWrite}
                  onChange={(event) =>
                    setDraft({
                      ...draft,
                      allowExternalApps: event.target.checked,
                    })
                  }
                  type="checkbox"
                />
                <span>{t(m.policyAllowExternalAppsLabel)}</span>
              </label>
              <label className="inline-flex items-center gap-2">
                <input
                  checked={draft.allowExternalChannels}
                  disabled={!canWrite}
                  onChange={(event) =>
                    setDraft({
                      ...draft,
                      allowExternalChannels: event.target.checked,
                    })
                  }
                  type="checkbox"
                />
                <span>{t(m.policyAllowExternalChannelsLabel)}</span>
              </label>
              <label className="inline-flex items-center gap-2">
                <input
                  checked={draft.allowWebSearch}
                  disabled={!canWrite}
                  onChange={(event) =>
                    setDraft({
                      ...draft,
                      allowWebSearch: event.target.checked,
                    })
                  }
                  type="checkbox"
                />
                <span>{t(m.policyAllowWebSearchLabel)}</span>
              </label>
              <label className="inline-flex items-center gap-2">
                <input
                  checked={draft.allowLocalVaultMounts}
                  disabled={!canWrite}
                  onChange={(event) =>
                    setDraft({
                      ...draft,
                      allowLocalVaultMounts: event.target.checked,
                    })
                  }
                  type="checkbox"
                />
                <span>{t(m.policyAllowLocalVaultLabel)}</span>
              </label>
              <label className="inline-flex items-center gap-2">
                <input
                  checked={draft.requireSsoLogin}
                  disabled={!canWrite}
                  onChange={(event) =>
                    setDraft({
                      ...draft,
                      requireSsoLogin: event.target.checked,
                    })
                  }
                  type="checkbox"
                />
                <span>{t(m.policyRequireSsoLabel)}</span>
              </label>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field
                disabled={!canWrite}
                label={t(m.policyMaxSessionHoursLabel)}
                onChange={(event) =>
                  setDraft({ ...draft, maxSessionTtlHours: event.target.value })
                }
                type="number"
                value={draft.maxSessionTtlHours}
              />
              <Field
                disabled={!canWrite}
                label={t(m.policyAuditRetentionDaysLabel)}
                onChange={(event) =>
                  setDraft({ ...draft, auditRetentionDays: event.target.value })
                }
                type="number"
                value={draft.auditRetentionDays}
              />
            </div>
          </div>
        </SettingsRow>
      </SettingsGroup>
    </div>
  );
}
