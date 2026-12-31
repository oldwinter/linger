import type { components } from "@linger/wire-contracts/teamhub-public/types";
import { queryOptions } from "@tanstack/react-query";

import {
  startSilentAuthenticationRequest,
  teamHubData,
} from "@/features/teamhub/teamhub-api";
import {
  TeamHubError,
  type TeamHubClient,
} from "@/features/teamhub/teamhub-client";

export type EnterpriseEdition = components["schemas"]["EnterpriseEdition"];
export type EnterpriseLicenseState =
  components["schemas"]["EnterpriseLicenseState"];
export type EnterpriseRole = components["schemas"]["EnterpriseRole"];
export type EnterpriseMembershipStatus =
  components["schemas"]["EnterpriseMembershipStatus"];
export type EnterpriseInvitationStatus =
  components["schemas"]["EnterpriseInvitationStatus"];
export type EnterpriseSSOProtocol =
  components["schemas"]["EnterpriseSSOProtocol"];
export type EnterpriseAuditCategory =
  components["schemas"]["EnterpriseAuditCategory"];
export type EnterpriseAuditOutcome =
  components["schemas"]["EnterpriseAuditOutcome"];
export type EnterpriseAuditSeverity =
  components["schemas"]["EnterpriseAuditSeverity"];
export type EnterpriseInferenceProviderKind =
  components["schemas"]["EnterpriseInferenceProviderKind"];
export type EnterpriseInferenceNodeStatus =
  components["schemas"]["EnterpriseInferenceNodeStatus"];
export type EnterpriseInferenceHealthStatus =
  components["schemas"]["EnterpriseInferenceHealthStatus"];
export type EnterpriseInferenceQuotaScope =
  components["schemas"]["EnterpriseInferenceQuotaScope"];

export type EnterpriseLicenseModules =
  components["schemas"]["EnterpriseLicenseModules"];
export type EnterpriseLicenseEnvelope =
  components["schemas"]["EnterpriseLicenseEnvelope"];
export type EnterpriseLicenseDecision =
  components["schemas"]["EnterpriseLicenseDecision"];
export type EnterpriseOrganization =
  components["schemas"]["EnterpriseOrganization"];
export type EnterpriseStatusResponse =
  components["schemas"]["EnterpriseStatusResponse"];
export type EnterpriseLicenseResponse =
  components["schemas"]["EnterpriseLicenseResponse"];
export type EnterpriseMember = components["schemas"]["EnterpriseMember"];
export type EnterpriseMemberListResponse =
  components["schemas"]["EnterpriseMemberListResponse"];
export type EnterpriseMemberInvitation =
  components["schemas"]["EnterpriseMemberInvitation"];
export type EnterpriseMemberInvitationListResponse =
  components["schemas"]["EnterpriseMemberInvitationListResponse"];
export type CreateEnterpriseMemberInvitationResponse =
  components["schemas"]["CreateEnterpriseMemberInvitationResponse"];
export type OffboardEnterpriseMemberResponse =
  components["schemas"]["OffboardEnterpriseMemberResponse"];
export type PublicEnterpriseSSOProvider =
  components["schemas"]["PublicEnterpriseSSOProvider"];
export type PublicEnterpriseSSOProviderListResponse =
  components["schemas"]["PublicEnterpriseSSOProviderListResponse"];
export type StartEnterpriseSSOLoginRequest =
  components["schemas"]["StartEnterpriseSSOLoginRequest"];
export type StartEnterpriseSSOLoginResponse =
  components["schemas"]["StartEnterpriseSSOLoginResponse"];
export type EnterpriseSSOProvider =
  components["schemas"]["EnterpriseSSOProvider"];
export type EnterpriseSSOProviderListResponse =
  components["schemas"]["EnterpriseSSOProviderListResponse"];
export type EnterpriseSecurityPolicy =
  components["schemas"]["EnterpriseSecurityPolicy"];
export type UpdateEnterpriseSecurityPolicyRequest =
  components["schemas"]["UpdateEnterpriseSecurityPolicyRequest"];
export type EnterpriseAuditEvent =
  components["schemas"]["EnterpriseAuditEvent"];
export type EnterpriseAuditEventListResponse =
  components["schemas"]["EnterpriseAuditEventListResponse"];
export type EnterpriseAuditExportReport =
  components["schemas"]["EnterpriseAuditExportReport"];
export type EnterpriseInferenceNode =
  components["schemas"]["EnterpriseInferenceNode"];
export type EnterpriseInferenceNodeListResponse =
  components["schemas"]["EnterpriseInferenceNodeListResponse"];
export type EnterpriseInferenceQuota =
  components["schemas"]["EnterpriseInferenceQuota"];
export type EnterpriseInferenceQuotaListResponse =
  components["schemas"]["EnterpriseInferenceQuotaListResponse"];
export type EnterpriseInferenceToken =
  components["schemas"]["EnterpriseInferenceToken"];
export type EnterpriseInferenceTokenListResponse =
  components["schemas"]["EnterpriseInferenceTokenListResponse"];
export type CreateEnterpriseInferenceTokenResponse =
  components["schemas"]["CreateEnterpriseInferenceTokenResponse"];
export type EnterpriseInferenceUsageDailyRecord =
  components["schemas"]["EnterpriseInferenceUsageDailyRecord"];
export type EnterpriseInferenceUsageResponse =
  components["schemas"]["EnterpriseInferenceUsageResponse"];

export type EnterpriseNetworkMode =
  | "strict_airgap"
  | "lan_allowlist"
  | "unrestricted";
export type EnterprisePrivacyFloorMode =
  | "off"
  | "permissive"
  | "standard"
  | "strict";
export type EnterpriseMCPPolicyMode =
  | "unrestricted"
  | "allowlist_only"
  | "disabled";
export type EnterpriseModelSourcePolicy =
  | "any"
  | "local_and_pool_only"
  | "pool_only";

export interface EnterpriseOrgGlossaryEntry {
  term: string;
  category: string;
  case_sensitive?: boolean;
  whole_word?: boolean;
}

export interface EnterpriseOrgRegexRule {
  id: string;
  name?: string;
  pattern: string;
  category: string;
  replacement?: string;
  disabled?: boolean;
}

export interface ParsedEnterpriseCustomRules {
  network_mode: EnterpriseNetworkMode;
  allowed_egress_domains: string[];
  privacy_airlock_locked: boolean;
  privacy_min_mode: EnterprisePrivacyFloorMode;
  privacy_required_block_categories: string[];
  privacy_org_glossary: EnterpriseOrgGlossaryEntry[];
  privacy_org_regex_rules: EnterpriseOrgRegexRule[];
  privacy_disallow_cloud_override: boolean;
  mcp_policy_mode: EnterpriseMCPPolicyMode;
  allow_external_apps: boolean;
  allow_external_channels: boolean;
  allow_local_vault_mounts: boolean;
  model_source_policy: EnterpriseModelSourcePolicy;
}

export interface EffectivePrivacyPolicyLock {
  active: boolean;
  airgapZeroEgress: boolean;
  policyVersion: number;
  privacyAirlockLocked: boolean;
  minMode: EnterprisePrivacyFloorMode;
  requiredBlockCategories: string[];
  orgGlossary: EnterpriseOrgGlossaryEntry[];
  orgRegexRules: EnterpriseOrgRegexRule[];
  disallowCloudOverride: boolean;
  lockedFields: string[];
}

export const PRIVACY_FLOOR_RANK: Record<EnterprisePrivacyFloorMode, number> = {
  off: 0,
  permissive: 1,
  standard: 2,
  strict: 3,
};

export const enterpriseQueryKeys = {
  all: ["enterprise"] as const,
  publicSSOProviders: () => ["enterprise", "public-sso-providers"] as const,
  tenant: (tenantId: string) => ["enterprise", tenantId] as const,
  status: (tenantId: string) => ["enterprise", tenantId, "status"] as const,
  license: (tenantId: string) => ["enterprise", tenantId, "license"] as const,
  members: (tenantId: string, filters?: { role?: string; status?: string }) =>
    ["enterprise", tenantId, "members", filters ?? {}] as const,
  invitations: (tenantId: string) =>
    ["enterprise", tenantId, "invitations"] as const,
  ssoProviders: (tenantId: string) =>
    ["enterprise", tenantId, "sso-providers"] as const,
  securityPolicy: (tenantId: string) =>
    ["enterprise", tenantId, "security-policy"] as const,
  auditEvents: (
    tenantId: string,
    filters?: {
      category?: string;
      outcome?: string;
      action?: string;
      before_seq?: number;
    },
  ) => ["enterprise", tenantId, "audit-events", filters ?? {}] as const,
  inferenceNodes: (tenantId: string) =>
    ["enterprise", tenantId, "inference-nodes"] as const,
  inferenceQuotas: (tenantId: string) =>
    ["enterprise", tenantId, "inference-quotas"] as const,
  inferenceTokens: (tenantId: string) =>
    ["enterprise", tenantId, "inference-tokens"] as const,
  inferenceUsage: (tenantId: string, fromDate: string, toDate: string) =>
    ["enterprise", tenantId, "inference-usage", fromDate, toDate] as const,
};

function isEnterpriseUnavailableError(error: unknown): boolean {
  if (!(error instanceof TeamHubError)) return false;
  return (
    error.status === 404 ||
    error.status === 501 ||
    error.code === "ENTERPRISE_MODE_DISABLED" ||
    error.code === "ENTERPRISE_NOT_IMPLEMENTED"
  );
}

export function canViewEnterpriseConsole(
  status: EnterpriseStatusResponse | null | undefined,
): boolean {
  if (!status?.enterprise_mode) return false;
  return (
    status.caller_role === "owner" ||
    status.caller_role === "admin" ||
    status.caller_role === "security_admin" ||
    status.caller_role === "auditor"
  );
}

export function isEnterpriseAuditorOnly(
  role: EnterpriseRole | undefined,
): boolean {
  return role === "auditor" || role === "member";
}

export function isEnterpriseOwner(
  status: EnterpriseStatusResponse | null | undefined,
): boolean {
  return status?.caller_role === "owner";
}

export function canMutateEnterpriseConsole(
  status: EnterpriseStatusResponse | null | undefined,
): boolean {
  if (!status?.enterprise_mode) return false;
  if (isEnterpriseAuditorOnly(status.caller_role)) return false;
  return Boolean(status.license?.allow_admin_write);
}

export function canEditEnterpriseOrganization(
  status: EnterpriseStatusResponse | null | undefined,
): boolean {
  if (!status?.enterprise_mode) return false;
  if (!isEnterpriseOwner(status)) return false;
  return Boolean(status.license?.allow_admin_write);
}

export function canInstallEnterpriseLicense(
  status: EnterpriseStatusResponse | null | undefined,
): boolean {
  if (!status?.enterprise_mode) return false;
  if (!isEnterpriseOwner(status)) return false;
  return Boolean(status.license?.allow_license_install);
}

export function publicEnterpriseSSOProvidersQueryOptions(
  client: TeamHubClient,
) {
  return queryOptions<PublicEnterpriseSSOProviderListResponse>({
    queryKey: enterpriseQueryKeys.publicSSOProviders(),
    queryFn: async ({ signal }) => {
      try {
        const data = await startSilentAuthenticationRequest(() =>
          teamHubData(
            client.api.GET("/v0/enterprise/sso/providers", { signal }),
          ),
        );
        return {
          enterprise_mode: Boolean(data?.enterprise_mode),
          providers: Array.isArray(data?.providers)
            ? data.providers.filter(
                (provider): provider is PublicEnterpriseSSOProvider =>
                  Boolean(
                    provider &&
                    typeof provider === "object" &&
                    typeof provider.slug === "string" &&
                    provider.slug.trim().length > 0,
                  ),
              )
            : [],
        };
      } catch (error) {
        if (isEnterpriseUnavailableError(error)) {
          return { enterprise_mode: false, providers: [] };
        }
        return { enterprise_mode: false, providers: [] };
      }
    },
    staleTime: 60_000,
    retry: false,
  });
}

export function resolveSafeEnterpriseSsoRedirectUrl(
  rawUrl: unknown,
): string | null {
  if (typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return null;
    }
    if (!parsed.hostname) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

export async function startEnterpriseSSOLogin(
  client: TeamHubClient,
  providerSlug: string,
  body: StartEnterpriseSSOLoginRequest = {},
  signal?: AbortSignal,
): Promise<StartEnterpriseSSOLoginResponse> {
  return await startSilentAuthenticationRequest(() =>
    teamHubData(
      client.api.POST("/v0/enterprise/sso/{providerSlug}/start", {
        params: { path: { providerSlug } },
        body,
        signal,
      }),
    ),
  );
}

export function enterpriseStatusQueryOptions(
  client: TeamHubClient,
  tenantId: string,
) {
  return queryOptions<EnterpriseStatusResponse | null>({
    queryKey: enterpriseQueryKeys.status(tenantId),
    queryFn: async ({ signal }) => {
      try {
        return await teamHubData(
          client.api.GET("/v0/tenants/{tenantId}/enterprise/status", {
            params: { path: { tenantId } },
            signal,
          }),
        );
      } catch (error) {
        if (
          isEnterpriseUnavailableError(error) ||
          (error instanceof TeamHubError && error.status === 403)
        ) {
          return null;
        }
        throw error;
      }
    },
    staleTime: 30_000,
    retry: false,
  });
}

export function enterpriseSecurityPolicyQueryOptions(
  client: TeamHubClient,
  tenantId: string,
) {
  return queryOptions<EnterpriseSecurityPolicy | null>({
    queryKey: enterpriseQueryKeys.securityPolicy(tenantId),
    queryFn: async ({ signal }) => {
      try {
        return await teamHubData(
          client.api.GET("/v0/tenants/{tenantId}/enterprise/security-policy", {
            params: { path: { tenantId } },
            signal,
          }),
        );
      } catch (error) {
        if (
          isEnterpriseUnavailableError(error) ||
          (error instanceof TeamHubError && error.status === 403)
        ) {
          return null;
        }
        throw error;
      }
    },
    staleTime: 30_000,
    refetchOnWindowFocus: false,
    retry: false,
  });
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string");
}

function asNetworkMode(
  value: unknown,
  airgapZeroEgress: boolean,
  hasCidrs: boolean,
): EnterpriseNetworkMode {
  if (
    value === "strict_airgap" ||
    value === "lan_allowlist" ||
    value === "unrestricted"
  ) {
    return value;
  }
  if (airgapZeroEgress) return "strict_airgap";
  if (hasCidrs) return "lan_allowlist";
  return "unrestricted";
}

function asPrivacyFloorMode(
  value: unknown,
  dlpRedactSecrets: boolean,
): EnterprisePrivacyFloorMode {
  if (
    value === "off" ||
    value === "permissive" ||
    value === "standard" ||
    value === "strict"
  ) {
    return value;
  }
  return dlpRedactSecrets ? "standard" : "off";
}

function asMCPPolicyMode(
  value: unknown,
  allowExternalMcp: boolean,
  allowedServers: readonly string[],
): EnterpriseMCPPolicyMode {
  if (
    value === "unrestricted" ||
    value === "allowlist_only" ||
    value === "disabled"
  ) {
    return value;
  }
  if (!allowExternalMcp) return "disabled";
  if (allowedServers.length > 0) return "allowlist_only";
  return "unrestricted";
}

function asModelSourcePolicy(
  value: unknown,
  blockPublicCloudModels: boolean,
): EnterpriseModelSourcePolicy {
  if (
    value === "any" ||
    value === "local_and_pool_only" ||
    value === "pool_only"
  ) {
    return value;
  }
  return blockPublicCloudModels ? "local_and_pool_only" : "any";
}

function asGlossaryEntries(value: unknown): EnterpriseOrgGlossaryEntry[] {
  if (!Array.isArray(value)) return [];
  const entries: EnterpriseOrgGlossaryEntry[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const raw = item as Record<string, unknown>;
    const term = typeof raw.term === "string" ? raw.term.trim() : "";
    const category =
      typeof raw.category === "string" && raw.category.trim()
        ? raw.category.trim().toUpperCase()
        : "CUSTOM_TERM";
    if (!term) continue;
    entries.push({
      term,
      category,
      case_sensitive: Boolean(raw.case_sensitive),
      whole_word: raw.whole_word === undefined ? true : Boolean(raw.whole_word),
    });
  }
  return entries;
}

function asRegexRules(value: unknown): EnterpriseOrgRegexRule[] {
  if (!Array.isArray(value)) return [];
  const rules: EnterpriseOrgRegexRule[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const raw = item as Record<string, unknown>;
    const pattern = typeof raw.pattern === "string" ? raw.pattern : "";
    if (!pattern.trim()) continue;
    const id =
      typeof raw.id === "string" && raw.id.trim()
        ? raw.id.trim()
        : `rule-${rules.length + 1}`;
    const category =
      typeof raw.category === "string" && raw.category.trim()
        ? raw.category.trim().toUpperCase()
        : "CUSTOM_TERM";
    rules.push({
      id,
      name: typeof raw.name === "string" ? raw.name : undefined,
      pattern,
      category,
      replacement:
        typeof raw.replacement === "string" ? raw.replacement : undefined,
      disabled: Boolean(raw.disabled),
    });
  }
  return rules;
}

export function parseEnterpriseCustomRules(
  policy: EnterpriseSecurityPolicy,
): ParsedEnterpriseCustomRules {
  const raw =
    policy.custom_rules &&
    typeof policy.custom_rules === "object" &&
    !Array.isArray(policy.custom_rules)
      ? (policy.custom_rules as Record<string, unknown>)
      : {};
  const locked = new Set(asStringArray(policy.locked_fields));
  const allowedEgressCidrs = asStringArray(policy.allowed_egress_cidrs);
  const allowedMcpServers = asStringArray(policy.allowed_mcp_servers);

  return {
    network_mode: asNetworkMode(
      raw.network_mode,
      policy.airgap_zero_egress === true,
      allowedEgressCidrs.length > 0,
    ),
    allowed_egress_domains: asStringArray(raw.allowed_egress_domains),
    privacy_airlock_locked:
      typeof raw.privacy_airlock_locked === "boolean"
        ? raw.privacy_airlock_locked
        : locked.has("privacy_airlock_locked") ||
          locked.has("privacy_mode") ||
          locked.has("dlp_redact_secrets"),
    privacy_min_mode: asPrivacyFloorMode(
      raw.privacy_min_mode,
      policy.dlp_redact_secrets === true,
    ),
    privacy_required_block_categories: asStringArray(
      raw.privacy_required_block_categories,
    ).map((cat) => cat.trim().toUpperCase()),
    privacy_org_glossary: asGlossaryEntries(raw.privacy_org_glossary),
    privacy_org_regex_rules: asRegexRules(raw.privacy_org_regex_rules),
    privacy_disallow_cloud_override: Boolean(
      raw.privacy_disallow_cloud_override,
    ),
    mcp_policy_mode: asMCPPolicyMode(
      raw.mcp_policy_mode,
      policy.allow_external_mcp === true,
      allowedMcpServers,
    ),
    allow_external_apps:
      typeof raw.allow_external_apps === "boolean"
        ? raw.allow_external_apps
        : policy.allow_skill_external_install === true,
    allow_external_channels:
      typeof raw.allow_external_channels === "boolean"
        ? raw.allow_external_channels
        : policy.allow_mobile_relay === true,
    allow_local_vault_mounts:
      typeof raw.allow_local_vault_mounts === "boolean"
        ? raw.allow_local_vault_mounts
        : policy.airgap_zero_egress !== true,
    model_source_policy: asModelSourcePolicy(
      raw.model_source_policy,
      policy.block_public_cloud_models === true,
    ),
  };
}

export function extractEffectivePrivacyPolicyLock(
  policy: EnterpriseSecurityPolicy | null | undefined,
): EffectivePrivacyPolicyLock | null {
  if (!policy || typeof policy !== "object" || Array.isArray(policy)) {
    return null;
  }
  const parsed = parseEnterpriseCustomRules(policy);
  const lockedFields = asStringArray(policy.locked_fields);
  const airgapZeroEgress = policy.airgap_zero_egress === true;
  const hasAnyPrivacyConstraint =
    airgapZeroEgress ||
    parsed.privacy_airlock_locked ||
    parsed.privacy_min_mode !== "off" ||
    parsed.privacy_required_block_categories.length > 0 ||
    parsed.privacy_org_glossary.length > 0 ||
    parsed.privacy_org_regex_rules.length > 0 ||
    parsed.privacy_disallow_cloud_override ||
    lockedFields.some(
      (field) =>
        typeof field === "string" &&
        (field.startsWith("privacy_") || field === "dlp_redact_secrets"),
    );

  if (!hasAnyPrivacyConstraint) return null;

  return {
    active: true,
    airgapZeroEgress,
    policyVersion:
      typeof policy.policy_version === "number" &&
      Number.isFinite(policy.policy_version)
        ? policy.policy_version
        : 0,
    privacyAirlockLocked: parsed.privacy_airlock_locked,
    minMode: parsed.privacy_min_mode,
    requiredBlockCategories: parsed.privacy_required_block_categories,
    orgGlossary: parsed.privacy_org_glossary,
    orgRegexRules: parsed.privacy_org_regex_rules,
    disallowCloudOverride: parsed.privacy_disallow_cloud_override,
    lockedFields,
  };
}

export function isPrivacyModeAllowedByOrgFloor(
  candidate: EnterprisePrivacyFloorMode,
  floor: EnterprisePrivacyFloorMode,
): boolean {
  return PRIVACY_FLOOR_RANK[candidate] >= PRIVACY_FLOOR_RANK[floor];
}
