import {
  CheckmarkCircle02Icon,
  Copy01Icon,
  Delete02Icon,
  Edit02Icon,
  Key01Icon,
  PlusSignIcon,
  Tick02Icon,
  UserAdd01Icon,
} from "@hugeicons/core-free-icons";
import { errorMessage } from "@linger/service-kit";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Field } from "@/components/ui/field";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Select, SelectItem } from "@/components/ui/select";
import { SettingsGroup, SettingsRow } from "@/components/ui/settings-group";
import { Skeleton } from "@/components/ui/skeleton";
import { StatusPill } from "@/components/ui/status-pill";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { uxStateIsolationMessages as uxm } from "@/i18n/ux-state-isolation.messages";
import { writeClipboardText } from "@/lib/clipboard";

import { enterpriseMessages as m } from "./enterprise.messages";
import {
  EnterpriseEmptyStateNote,
  EnterpriseSecretCode,
} from "./enterprise-ui-primitives";
import {
  enterpriseInvitationsQueryOptions,
  enterpriseMembersQueryOptions,
  enterpriseSSOProvidersQueryOptions,
  useCreateEnterpriseInvitationMutation,
  useCreateEnterpriseSSOProviderMutation,
  useDeleteEnterpriseSSOProviderMutation,
  useOffboardEnterpriseMemberMutation,
  useRevokeEnterpriseInvitationMutation,
  useUpdateEnterpriseMemberMutation,
  useUpdateEnterpriseSSOProviderMutation,
  type EnterpriseMember,
  type EnterpriseMembershipStatus,
  type EnterpriseRole,
  type EnterpriseSSOProvider,
} from "./enterprise-queries";

export interface EnterpriseIdentityTabProps {
  readonly client: TeamHubClient;
  readonly tenantId: string;
  readonly canWrite: boolean;
  readonly isOwner?: boolean;
}

type SSOPresetId =
  | "keycloak"
  | "okta"
  | "azure_ad"
  | "feishu"
  | "wecom"
  | "authing"
  | "generic";

interface SSOPresetTemplate {
  id: SSOPresetId;
  slug: string;
  displayName: string;
  issuerPlaceholder: string;
  roleClaimName: string;
  scopes: string[];
}

const SSO_PRESETS: readonly SSOPresetTemplate[] = [
  {
    id: "keycloak",
    slug: "keycloak-intranet",
    displayName: "Keycloak SSO",
    issuerPlaceholder: "https://idp.internal.corp/realms/engineering",
    roleClaimName: "realm_access.roles",
    scopes: ["openid", "profile", "email"],
  },
  {
    id: "okta",
    slug: "okta-sso",
    displayName: "Okta SSO",
    issuerPlaceholder: "https://corp.okta.com/oauth2/default",
    roleClaimName: "groups",
    scopes: ["openid", "profile", "email", "groups"],
  },
  {
    id: "azure_ad",
    slug: "entra-id",
    displayName: "Microsoft Entra ID",
    issuerPlaceholder: "https://login.microsoftonline.com/<tenant-id>/v2.0",
    roleClaimName: "roles",
    scopes: ["openid", "profile", "email"],
  },
  {
    id: "feishu",
    slug: "feishu-sso",
    displayName: "Feishu / Lark SSO",
    issuerPlaceholder: "https://open.feishu.cn",
    roleClaimName: "groups",
    scopes: ["openid", "profile", "email"],
  },
  {
    id: "wecom",
    slug: "wecom-sso",
    displayName: "WeCom SSO",
    issuerPlaceholder: "https://open.work.weixin.qq.com",
    roleClaimName: "department",
    scopes: ["openid", "profile", "email"],
  },
  {
    id: "authing",
    slug: "authing-sso",
    displayName: "Authing SSO",
    issuerPlaceholder: "https://corp.authing.cn/oidc",
    roleClaimName: "roles",
    scopes: ["openid", "profile", "email"],
  },
  {
    id: "generic",
    slug: "corp-oidc",
    displayName: "Enterprise OIDC",
    issuerPlaceholder: "https://sso.internal.corp",
    roleClaimName: "groups",
    scopes: ["openid", "profile", "email"],
  },
];

const ASSIGNABLE_ROLES: readonly EnterpriseRole[] = [
  "owner",
  "security_admin",
  "auditor",
  "member",
];

function roleLabelMessage(role: string) {
  switch (role) {
    case "owner":
      return m.roleOwner;
    case "admin":
      return m.roleAdmin;
    case "security_admin":
      return m.roleSecurityAdmin;
    case "auditor":
      return m.roleAuditor;
    case "member":
      return m.roleMember;
    default:
      return m.roleUnknown;
  }
}

function memberStatusMessage(status: string) {
  switch (status) {
    case "active":
      return m.memberStatusActive;
    case "invited":
      return m.memberStatusInvited;
    case "suspended":
      return m.memberStatusSuspended;
    case "offboarded":
      return m.memberStatusOffboarded;
    default:
      return m.memberStatusUnknown;
  }
}

function invitationStatusMessage(status: string) {
  switch (status) {
    case "pending":
      return m.inviteStatusPending;
    case "accepted":
      return m.inviteStatusAccepted;
    case "revoked":
      return m.inviteStatusRevoked;
    case "expired":
      return m.inviteStatusExpired;
    default:
      return m.inviteStatusUnknown;
  }
}

function memberStatusTone(
  status: string,
): "success" | "info" | "warning" | "neutral" {
  switch (status) {
    case "active":
      return "success";
    case "invited":
      return "info";
    case "suspended":
      return "warning";
    case "offboarded":
    default:
      return "neutral";
  }
}

function presetLabelMessage(preset: SSOPresetId) {
  switch (preset) {
    case "keycloak":
      return m.ssoPresetKeycloak;
    case "okta":
      return m.ssoPresetOkta;
    case "azure_ad":
      return m.ssoPresetAzureAd;
    case "feishu":
      return m.ssoPresetFeishu;
    case "wecom":
      return m.ssoPresetWeCom;
    case "authing":
      return m.ssoPresetAuthing;
    case "generic":
      return m.ssoPresetGeneric;
  }
}

function isEnterpriseRole(value: string): value is EnterpriseRole {
  return (
    value === "owner" ||
    value === "admin" ||
    value === "security_admin" ||
    value === "auditor" ||
    value === "member"
  );
}

function isMembershipStatus(
  value: string,
): value is EnterpriseMembershipStatus {
  return (
    value === "active" ||
    value === "invited" ||
    value === "suspended" ||
    value === "offboarded"
  );
}

interface SSOFormState {
  editingId: string | null;
  preset: SSOPresetId;
  slug: string;
  displayName: string;
  issuerUrl: string;
  clientId: string;
  clientSecret: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  jwksUri: string;
  staticJwksJson: string;
  roleClaimName: string;
  allowedEmailDomains: string;
  defaultRole: EnterpriseRole;
  enabled: boolean;
  jitProvisioning: boolean;
  enforceSsoOnly: boolean;
}

function createEmptySSOForm(): SSOFormState {
  const first = SSO_PRESETS[0]!;
  return {
    editingId: null,
    preset: first.id,
    slug: "",
    displayName: "",
    issuerUrl: "",
    clientId: "",
    clientSecret: "",
    authorizationEndpoint: "",
    tokenEndpoint: "",
    jwksUri: "",
    staticJwksJson: "",
    roleClaimName: first.roleClaimName,
    allowedEmailDomains: "",
    defaultRole: "member",
    enabled: true,
    jitProvisioning: true,
    enforceSsoOnly: false,
  };
}

function ssoFormFromProvider(provider: EnterpriseSSOProvider): SSOFormState {
  const extra =
    provider.extra_config && typeof provider.extra_config === "object"
      ? (provider.extra_config as Record<string, unknown>)
      : {};
  const presetRaw = typeof extra.preset === "string" ? extra.preset : "generic";
  const preset: SSOPresetId = SSO_PRESETS.some((p) => p.id === presetRaw)
    ? (presetRaw as SSOPresetId)
    : "generic";
  return {
    editingId: provider.id,
    preset,
    slug: provider.slug,
    displayName: provider.display_name,
    issuerUrl: provider.issuer_url,
    clientId: provider.client_id,
    clientSecret: "",
    authorizationEndpoint: provider.authorization_endpoint,
    tokenEndpoint: provider.token_endpoint,
    jwksUri: provider.jwks_uri,
    staticJwksJson:
      typeof extra.static_jwks_json === "string" ? extra.static_jwks_json : "",
    roleClaimName: provider.role_claim_name,
    allowedEmailDomains: (Array.isArray(provider.allowed_email_domains)
      ? provider.allowed_email_domains
      : []
    ).join(", "),
    defaultRole: provider.default_role,
    enabled: provider.enabled,
    jitProvisioning: provider.jit_provisioning_enabled,
    enforceSsoOnly: provider.enforce_sso_only,
  };
}

export function EnterpriseIdentityTab({
  canWrite,
  client,
  isOwner = true,
  tenantId,
}: EnterpriseIdentityTabProps) {
  const t = useT();
  const assignableRoles = isOwner
    ? ASSIGNABLE_ROLES
    : ASSIGNABLE_ROLES.filter((role) => role !== "owner");

  const [roleFilter, setRoleFilter] = useState<string>("all");
  const [statusFilter, setStatusFilter] = useState<string>("all");
  const [notice, setNotice] = useState<string | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  const [ssoDialogOpen, setSsoDialogOpen] = useState(false);
  const [ssoModalError, setSsoModalError] = useState<string | null>(null);
  const [ssoForm, setSsoForm] = useState<SSOFormState>(createEmptySSOForm);
  const [ssoTestFeedback, setSsoTestFeedback] = useState<{
    tone: "info" | "danger";
    text: string;
  } | null>(null);
  const [deletingProvider, setDeletingProvider] =
    useState<EnterpriseSSOProvider | null>(null);

  const [offboardingMember, setOffboardingMember] =
    useState<EnterpriseMember | null>(null);
  const [offboardReason, setOffboardReason] = useState("");

  const [inviteDialogOpen, setInviteDialogOpen] = useState(false);
  const [inviteModalError, setInviteModalError] = useState<string | null>(null);
  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteRole, setInviteRole] = useState<EnterpriseRole>("member");
  const [inviteTtlHours, setInviteTtlHours] = useState("168");
  const [issuedInviteToken, setIssuedInviteToken] = useState<string | null>(
    null,
  );
  const [inviteCopied, setInviteCopied] = useState(false);

  useEffect(() => {
    setRoleFilter("all");
    setStatusFilter("all");
    setNotice(null);
    setErrorBanner(null);
    setSsoDialogOpen(false);
    setSsoModalError(null);
    setSsoForm(createEmptySSOForm());
    setSsoTestFeedback(null);
    setDeletingProvider(null);
    setOffboardingMember(null);
    setOffboardReason("");
    setInviteDialogOpen(false);
    setInviteModalError(null);
    setInviteEmail("");
    setInviteRole("member");
    setIssuedInviteToken(null);
    setInviteCopied(false);
  }, [tenantId]);

  useEffect(() => {
    if (!issuedInviteToken) return;
    const timer = window.setTimeout(() => {
      setIssuedInviteToken(null);
      setInviteCopied(false);
    }, 60_000);
    return () => window.clearTimeout(timer);
  }, [issuedInviteToken]);

  function closeSsoDialog() {
    setSsoDialogOpen(false);
    setSsoModalError(null);
    setSsoForm((prev) => ({ ...prev, clientSecret: "" }));
  }

  function closeInviteDialog() {
    setInviteDialogOpen(false);
    setInviteModalError(null);
  }

  const providersQuery = useQuery(
    enterpriseSSOProvidersQueryOptions(client, tenantId),
  );
  const membersQuery = useQuery(
    enterpriseMembersQueryOptions(client, tenantId, {
      ...(roleFilter !== "all" && isEnterpriseRole(roleFilter)
        ? { role: roleFilter }
        : {}),
      ...(statusFilter !== "all" && isMembershipStatus(statusFilter)
        ? { status: statusFilter }
        : {}),
    }),
  );
  const invitationsQuery = useQuery(
    enterpriseInvitationsQueryOptions(client, tenantId),
  );

  const createSSO = useCreateEnterpriseSSOProviderMutation(client, tenantId);
  const updateSSO = useUpdateEnterpriseSSOProviderMutation(client, tenantId);
  const deleteSSO = useDeleteEnterpriseSSOProviderMutation(client, tenantId);
  const updateMember = useUpdateEnterpriseMemberMutation(client, tenantId);
  const offboardMember = useOffboardEnterpriseMemberMutation(client, tenantId);
  const createInvite = useCreateEnterpriseInvitationMutation(client, tenantId);
  const revokeInvite = useRevokeEnterpriseInvitationMutation(client, tenantId);

  const ssoSavePendingRef = useRef(false);
  const ssoTogglePendingRef = useRef(new Set<string>());
  const ssoDeletePendingRef = useRef(false);
  const memberRolePendingRef = useRef(new Set<string>());
  const offboardPendingRef = useRef(false);
  const createInvitePendingRef = useRef(false);
  const revokeInvitePendingRef = useRef(new Set<string>());

  const providers = Array.isArray(providersQuery.data?.providers)
    ? providersQuery.data.providers
    : [];
  const members = Array.isArray(membersQuery.data?.members)
    ? membersQuery.data.members
    : [];
  const invitations = Array.isArray(invitationsQuery.data?.invitations)
    ? invitationsQuery.data.invitations
    : [];

  function applyPreset(presetId: SSOPresetId) {
    const template = SSO_PRESETS.find((item) => item.id === presetId);
    if (!template) return;
    setSsoForm((prev) => ({
      ...prev,
      preset: template.id,
      slug: prev.editingId ? prev.slug : template.slug,
      displayName: prev.displayName || template.displayName,
      roleClaimName: template.roleClaimName,
    }));
  }

  function handleTestConnectivity(target: {
    slug: string;
    issuerUrl: string;
    clientId: string;
    staticJwksJson: string;
  }) {
    const issuer = target.issuerUrl.trim();
    const clientId = target.clientId.trim();
    let validUrl = false;
    try {
      const parsed = new URL(issuer);
      validUrl = parsed.protocol === "https:" || parsed.protocol === "http:";
    } catch {
      // Invalid URL syntax leaves validUrl false.
    }
    if (!validUrl || !clientId) {
      setSsoTestFeedback({ tone: "danger", text: t(m.ssoTestInvalid) });
      return;
    }
    const hasStaticJwks = target.staticJwksJson.trim().length > 0;
    if (hasStaticJwks) {
      try {
        const parsed = JSON.parse(target.staticJwksJson) as Record<
          string,
          unknown
        >;
        if (!Array.isArray(parsed.keys)) {
          setSsoTestFeedback({ tone: "danger", text: t(m.ssoTestInvalid) });
          return;
        }
      } catch {
        setSsoTestFeedback({ tone: "danger", text: t(m.ssoTestInvalid) });
        return;
      }
    }
    setSsoTestFeedback({
      tone: "info",
      text: t(m.ssoTestOk, {
        slug: target.slug || "oidc",
        mode: t(
          hasStaticJwks
            ? m.ssoTestModeStaticJwks
            : m.ssoTestModeRemoteDiscovery,
        ),
      }),
    });
  }

  function handleSaveSSO() {
    if (
      ssoSavePendingRef.current ||
      createSSO.isPending ||
      updateSSO.isPending
    ) {
      return;
    }
    setErrorBanner(null);
    setSsoModalError(null);
    setNotice(null);
    const domains = ssoForm.allowedEmailDomains
      .split(",")
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean);
    const extraConfig: Record<string, unknown> = {
      preset: ssoForm.preset,
      ...(ssoForm.staticJwksJson.trim()
        ? { static_jwks_json: ssoForm.staticJwksJson.trim() }
        : {}),
    };

    ssoSavePendingRef.current = true;
    const releaseSsoSave = () => {
      ssoSavePendingRef.current = false;
    };

    if (ssoForm.editingId) {
      updateSSO.mutate(
        {
          providerId: ssoForm.editingId,
          body: {
            display_name: ssoForm.displayName.trim(),
            enabled: ssoForm.enabled,
            issuer_url: ssoForm.issuerUrl.trim(),
            client_id: ssoForm.clientId.trim(),
            ...(ssoForm.clientSecret.trim()
              ? { client_secret: ssoForm.clientSecret.trim() }
              : {}),
            authorization_endpoint: ssoForm.authorizationEndpoint.trim(),
            token_endpoint: ssoForm.tokenEndpoint.trim(),
            jwks_uri: ssoForm.jwksUri.trim(),
            allowed_email_domains: domains,
            default_role: ssoForm.defaultRole,
            role_claim_name: ssoForm.roleClaimName.trim(),
            jit_provisioning_enabled: ssoForm.jitProvisioning,
            enforce_sso_only: ssoForm.enforceSsoOnly,
            extra_config: extraConfig,
          },
        },
        {
          onSuccess: () => {
            closeSsoDialog();
            setNotice(t(m.ssoSavedNotice));
          },
          onError: (error) => setSsoModalError(errorMessage(error)),
          onSettled: releaseSsoSave,
        },
      );
      return;
    }

    const template = SSO_PRESETS.find((item) => item.id === ssoForm.preset);
    createSSO.mutate(
      {
        slug: ssoForm.slug.trim().toLowerCase(),
        display_name: ssoForm.displayName.trim(),
        protocol: "oidc",
        enabled: ssoForm.enabled,
        issuer_url: ssoForm.issuerUrl.trim(),
        client_id: ssoForm.clientId.trim(),
        ...(ssoForm.clientSecret.trim()
          ? { client_secret: ssoForm.clientSecret.trim() }
          : {}),
        authorization_endpoint: ssoForm.authorizationEndpoint.trim(),
        token_endpoint: ssoForm.tokenEndpoint.trim(),
        jwks_uri: ssoForm.jwksUri.trim(),
        scopes: template?.scopes ?? ["openid", "profile", "email"],
        allowed_email_domains: domains,
        default_role: ssoForm.defaultRole,
        role_claim_name: ssoForm.roleClaimName.trim(),
        jit_provisioning_enabled: ssoForm.jitProvisioning,
        enforce_sso_only: ssoForm.enforceSsoOnly,
        extra_config: extraConfig,
      },
      {
        onSuccess: () => {
          closeSsoDialog();
          setNotice(t(m.ssoSavedNotice));
        },
        onError: (error) => setSsoModalError(errorMessage(error)),
        onSettled: releaseSsoSave,
      },
    );
  }

  function handleConfirmOffboard() {
    if (
      !offboardingMember ||
      offboardPendingRef.current ||
      offboardMember.isPending
    ) {
      return;
    }
    offboardPendingRef.current = true;
    setErrorBanner(null);
    setNotice(null);
    const targetEmail = offboardingMember.email;
    offboardMember.mutate(
      {
        memberId: offboardingMember.id,
        body: offboardReason.trim()
          ? { reason: offboardReason.trim() }
          : undefined,
      },
      {
        onSuccess: (result) => {
          setOffboardingMember(null);
          setOffboardReason("");
          setNotice(
            t(m.memberOffboardSuccess, {
              email: targetEmail,
              sessions: result.revoked_sessions_count,
              tokens: result.revoked_inference_tokens_count,
            }),
          );
        },
        onError: (error) => setErrorBanner(errorMessage(error)),
        onSettled: () => {
          offboardPendingRef.current = false;
        },
      },
    );
  }

  function handleCreateInvitation() {
    if (createInvitePendingRef.current || createInvite.isPending) return;
    setErrorBanner(null);
    setInviteModalError(null);
    setNotice(null);
    const trimmedEmail = inviteEmail.trim();
    if (!trimmedEmail) return;
    createInvitePendingRef.current = true;
    const ttl = Math.max(1, Math.min(720, Number(inviteTtlHours) || 168));
    createInvite.mutate(
      {
        email: trimmedEmail,
        role: !isOwner && inviteRole === "owner" ? "member" : inviteRole,
        ttl_hours: ttl,
      },
      {
        onSuccess: (result) => {
          setInviteDialogOpen(false);
          setInviteModalError(null);
          setInviteEmail("");
          setIssuedInviteToken(result.invite_token);
          setInviteCopied(false);
        },
        onError: (error) => setInviteModalError(errorMessage(error)),
        onSettled: () => {
          createInvitePendingRef.current = false;
        },
      },
    );
  }

  function handleCopyInviteToken() {
    if (!issuedInviteToken) return;
    void writeClipboardText(issuedInviteToken)
      .then(() => {
        setInviteCopied(true);
      })
      .catch(() => undefined);
  }

  return (
    <div className="flex flex-col gap-5" data-enterprise-tab-panel="identity">
      {errorBanner ? (
        <FormFeedback tone="danger">{errorBanner}</FormFeedback>
      ) : null}
      {notice ? <FormFeedback tone="info">{notice}</FormFeedback> : null}
      {ssoTestFeedback ? (
        <FormFeedback tone={ssoTestFeedback.tone}>
          {ssoTestFeedback.text}
        </FormFeedback>
      ) : null}

      <SettingsGroup
        action={
          canWrite ? (
            <Button
              data-enterprise-add-sso="true"
              onClick={() => {
                setSsoForm(createEmptySSOForm());
                setSsoModalError(null);
                setSsoTestFeedback(null);
                setSsoDialogOpen(true);
              }}
              size="compact"
              tone="primary"
            >
              <Icon icon={PlusSignIcon} size={14} />
              {t(m.ssoAddProviderAction)}
            </Button>
          ) : null
        }
        label={t(m.ssoProvidersHeading)}
      >
        <SettingsRow>
          <div className="flex w-full flex-col gap-3 py-1">
            <p className="text-xs text-muted-foreground">
              {t(m.ssoProvidersDescription)}
            </p>
            {providersQuery.isLoading ? (
              <Skeleton className="h-16 w-full rounded-lg" />
            ) : providers.length === 0 ? (
              <EnterpriseEmptyStateNote>
                {t(m.ssoEmpty)}
              </EnterpriseEmptyStateNote>
            ) : (
              <div className="flex flex-col gap-2">
                {providers.map((provider) => {
                  const extra =
                    provider.extra_config &&
                    typeof provider.extra_config === "object"
                      ? (provider.extra_config as Record<string, unknown>)
                      : {};
                  const staticJwks =
                    typeof extra.static_jwks_json === "string"
                      ? extra.static_jwks_json
                      : "";
                  return (
                    <div
                      className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border/80 bg-card p-3"
                      data-enterprise-sso-provider={provider.slug}
                      key={provider.id}
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Icon icon={Key01Icon} size={14} />
                          <span className="text-sm font-medium text-foreground">
                            {provider.display_name}
                          </span>
                          <span className="font-mono text-xs text-muted-foreground">
                            {provider.slug}
                          </span>
                          <StatusPill
                            tone={provider.enabled ? "success" : "neutral"}
                          >
                            {t(
                              provider.enabled
                                ? m.ssoEnabledBadge
                                : m.ssoDisabledBadge,
                            )}
                          </StatusPill>
                          {staticJwks ? (
                            <StatusPill tone="info">
                              {t(m.ssoStaticJwksBadge)}
                            </StatusPill>
                          ) : null}
                          {provider.enforce_sso_only ? (
                            <StatusPill tone="warning">
                              {t(m.ssoEnforcedBadge)}
                            </StatusPill>
                          ) : null}
                        </div>
                        <p className="mt-1 truncate font-mono text-xs text-muted-foreground">
                          {provider.issuer_url || "—"}
                        </p>
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Button
                          onClick={() =>
                            handleTestConnectivity({
                              slug: provider.slug,
                              issuerUrl: provider.issuer_url,
                              clientId: provider.client_id,
                              staticJwksJson: staticJwks,
                            })
                          }
                          size="compact"
                          tone="secondary"
                        >
                          <Icon icon={CheckmarkCircle02Icon} size={14} />
                          {t(m.ssoTestConnectivity)}
                        </Button>
                        {canWrite ? (
                          <>
                            <Button
                              disabled={updateSSO.isPending}
                              onClick={() => {
                                if (
                                  ssoTogglePendingRef.current.has(provider.id)
                                )
                                  return;
                                ssoTogglePendingRef.current.add(provider.id);
                                updateSSO.mutate(
                                  {
                                    providerId: provider.id,
                                    body: { enabled: !provider.enabled },
                                  },
                                  {
                                    onSuccess: () =>
                                      setNotice(t(m.ssoSavedNotice)),
                                    onError: (err) =>
                                      setErrorBanner(errorMessage(err)),
                                    onSettled: () => {
                                      ssoTogglePendingRef.current.delete(
                                        provider.id,
                                      );
                                    },
                                  },
                                );
                              }}
                              size="compact"
                              tone="secondary"
                            >
                              {t(
                                provider.enabled
                                  ? m.ssoDisableAction
                                  : m.ssoEnableAction,
                              )}
                            </Button>
                            <Button
                              onClick={() => {
                                setSsoForm(ssoFormFromProvider(provider));
                                setSsoModalError(null);
                                setSsoDialogOpen(true);
                              }}
                              size="compact"
                              tone="secondary"
                            >
                              <Icon icon={Edit02Icon} size={14} />
                              {t(m.ssoEditAction)}
                            </Button>
                            <Button
                              data-voice-risk="never"
                              onClick={() => setDeletingProvider(provider)}
                              size="compact"
                              tone="danger"
                            >
                              <Icon icon={Delete02Icon} size={14} />
                              {t(m.ssoDeleteAction)}
                            </Button>
                          </>
                        ) : null}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup
        action={
          canWrite ? (
            <Button
              data-enterprise-create-invite="true"
              onClick={() => {
                setInviteModalError(null);
                setInviteDialogOpen(true);
              }}
              size="compact"
              tone="secondary"
            >
              <Icon icon={UserAdd01Icon} size={14} />
              {t(m.inviteCreateAction)}
            </Button>
          ) : null
        }
        label={t(m.membersHeading)}
        meta={
          membersQuery.data
            ? t(m.membersSeatsMeta, {
                used: membersQuery.data.occupied_seats,
                cap: membersQuery.data.seat_cap,
              })
            : undefined
        }
      >
        <SettingsRow>
          <div className="flex w-full flex-col gap-3 py-1">
            <div className="flex flex-wrap items-center gap-2">
              <div className="w-44">
                <Select
                  aria-label={t(m.membersFilterRoleAria)}
                  onValueChange={setRoleFilter}
                  value={roleFilter}
                  variant="field"
                >
                  <SelectItem value="all">{t(m.filterAll)}</SelectItem>
                  {ASSIGNABLE_ROLES.map((role) => (
                    <SelectItem key={role} value={role}>
                      {t(roleLabelMessage(role))}
                    </SelectItem>
                  ))}
                </Select>
              </div>
              <div className="w-44">
                <Select
                  aria-label={t(m.membersFilterStatusAria)}
                  onValueChange={setStatusFilter}
                  value={statusFilter}
                  variant="field"
                >
                  <SelectItem value="all">{t(m.filterAll)}</SelectItem>
                  <SelectItem value="active">
                    {t(m.memberStatusActive)}
                  </SelectItem>
                  <SelectItem value="invited">
                    {t(m.memberStatusInvited)}
                  </SelectItem>
                  <SelectItem value="suspended">
                    {t(m.memberStatusSuspended)}
                  </SelectItem>
                  <SelectItem value="offboarded">
                    {t(m.memberStatusOffboarded)}
                  </SelectItem>
                </Select>
              </div>
            </div>

            {membersQuery.isLoading ? (
              <Skeleton className="h-24 w-full rounded-lg" />
            ) : members.length === 0 ? (
              <EnterpriseEmptyStateNote>
                {t(m.membersEmpty)}
              </EnterpriseEmptyStateNote>
            ) : (
              <div className="divide-y divide-border rounded-xl border border-border/80 bg-card">
                {members.map((member) => (
                  <div
                    className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5"
                    data-enterprise-member={member.email}
                    key={member.id}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="truncate text-sm font-medium text-foreground">
                          {member.email}
                        </span>
                        <StatusPill tone={memberStatusTone(member.status)}>
                          {t(memberStatusMessage(member.status))}
                        </StatusPill>
                        <StatusPill
                          tone={member.seat_occupied ? "info" : "neutral"}
                        >
                          {t(
                            member.seat_occupied
                              ? m.memberSeatOccupied
                              : m.memberSeatReclaimed,
                          )}
                        </StatusPill>
                      </div>
                      {member.department ? (
                        <p className="mt-0.5 text-xs text-muted-foreground">
                          {member.department}
                        </p>
                      ) : null}
                    </div>

                    <div className="flex max-w-full min-w-0 flex-wrap items-center gap-2">
                      {canWrite &&
                      member.status !== "offboarded" &&
                      (isOwner || member.role !== "owner") ? (
                        <>
                          <div
                            className="w-40 max-w-full min-w-0 shrink-0 overflow-hidden"
                            title={
                              isEnterpriseRole(member.role)
                                ? t(roleLabelMessage(member.role))
                                : `${t(m.roleUnknown)} (${String(member.role)})`
                            }
                          >
                            <Select
                              aria-label={t(m.memberRoleAria, {
                                email: member.email,
                              })}
                              className="w-full max-w-full min-w-0 overflow-hidden [&>span]:truncate"
                              disabled={updateMember.isPending}
                              onValueChange={(nextRole) => {
                                if (
                                  !isEnterpriseRole(nextRole) ||
                                  (!isOwner && nextRole === "owner") ||
                                  memberRolePendingRef.current.has(member.id)
                                ) {
                                  return;
                                }
                                memberRolePendingRef.current.add(member.id);
                                updateMember.mutate(
                                  {
                                    memberId: member.id,
                                    body: { role: nextRole },
                                  },
                                  {
                                    onSuccess: () =>
                                      setNotice(
                                        t(m.memberRoleUpdatedNotice, {
                                          email: member.email,
                                        }),
                                      ),
                                    onError: (err) =>
                                      setErrorBanner(errorMessage(err)),
                                    onSettled: () => {
                                      memberRolePendingRef.current.delete(
                                        member.id,
                                      );
                                    },
                                  },
                                );
                              }}
                              value={member.role}
                              variant="field"
                            >
                              {!assignableRoles.includes(member.role) ? (
                                <SelectItem
                                  disabled
                                  key={member.role}
                                  value={member.role}
                                >
                                  {isEnterpriseRole(member.role)
                                    ? t(roleLabelMessage(member.role))
                                    : `${t(m.roleUnknown)} (${String(member.role)})`}
                                </SelectItem>
                              ) : null}
                              {assignableRoles.map((role) => (
                                <SelectItem key={role} value={role}>
                                  {t(roleLabelMessage(role))}
                                </SelectItem>
                              ))}
                            </Select>
                          </div>
                          <Button
                            data-enterprise-offboard-member={member.id}
                            data-voice-risk="never"
                            onClick={() => {
                              setOffboardReason("");
                              setOffboardingMember(member);
                            }}
                            size="compact"
                            tone="danger"
                          >
                            <Icon icon={Delete02Icon} size={14} />
                            {t(m.memberOffboardAction)}
                          </Button>
                        </>
                      ) : (
                        <StatusPill tone="neutral">
                          {t(roleLabelMessage(member.role))}
                        </StatusPill>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </SettingsRow>
      </SettingsGroup>

      {issuedInviteToken ? (
        <div
          className="flex flex-col gap-2 rounded-xl border border-border bg-card p-4 shadow-xs"
          data-enterprise-invite-token-banner="true"
        >
          <p className="text-sm font-semibold text-foreground">
            {t(m.inviteTokenBannerTitle)}
          </p>
          <p className="text-xs text-muted-foreground">
            {t(m.inviteTokenBannerHint)}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <EnterpriseSecretCode>{issuedInviteToken}</EnterpriseSecretCode>
            <Button
              onClick={handleCopyInviteToken}
              size="compact"
              tone="primary"
            >
              <Icon icon={inviteCopied ? Tick02Icon : Copy01Icon} size={14} />
              {t(inviteCopied ? m.inviteCopiedAction : m.inviteCopyAction)}
            </Button>
            <Button
              data-voice-close=""
              onClick={() => {
                setIssuedInviteToken(null);
                setInviteCopied(false);
              }}
              size="compact"
              tone="secondary"
            >
              {t(uxm.dismissSecretAction)}
            </Button>
          </div>
        </div>
      ) : null}

      <SettingsGroup label={t(m.invitationsHeading)}>
        <SettingsRow>
          <div className="flex w-full flex-col gap-2 py-1">
            {invitationsQuery.isLoading ? (
              <Skeleton className="h-14 w-full rounded-lg" />
            ) : invitations.length === 0 ? (
              <EnterpriseEmptyStateNote>
                {t(m.invitationsEmpty)}
              </EnterpriseEmptyStateNote>
            ) : (
              invitations.map((inv) => (
                <div
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/80 bg-card px-3 py-2"
                  key={inv.id}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="truncate text-xs font-medium text-foreground">
                        {inv.email}
                      </span>
                      <StatusPill tone="neutral">
                        {t(roleLabelMessage(inv.role))}
                      </StatusPill>
                      <StatusPill
                        tone={inv.status === "pending" ? "info" : "neutral"}
                      >
                        {t(invitationStatusMessage(inv.status))}
                      </StatusPill>
                    </div>
                  </div>
                  {canWrite && inv.status === "pending" ? (
                    <Button
                      data-voice-risk="confirm"
                      disabled={revokeInvite.isPending}
                      onClick={() => {
                        if (revokeInvitePendingRef.current.has(inv.id)) return;
                        revokeInvitePendingRef.current.add(inv.id);
                        revokeInvite.mutate(inv.id, {
                          onSuccess: () => setNotice(t(m.inviteRevokedNotice)),
                          onError: (err) => setErrorBanner(errorMessage(err)),
                          onSettled: () => {
                            revokeInvitePendingRef.current.delete(inv.id);
                          },
                        });
                      }}
                      size="compact"
                      tone="danger"
                    >
                      {t(m.inviteRevokeAction)}
                    </Button>
                  ) : null}
                </div>
              ))
            )}
          </div>
        </SettingsRow>
      </SettingsGroup>

      {ssoDialogOpen ? (
        <ModalDialog
          footer={
            <>
              <Button
                data-voice-close=""
                disabled={createSSO.isPending || updateSSO.isPending}
                onClick={closeSsoDialog}
                size="compact"
                tone="secondary"
              >
                {t(commonMessages.cancel)}
              </Button>
              <Button
                disabled={
                  !ssoForm.displayName.trim() ||
                  (!ssoForm.editingId && !ssoForm.slug.trim()) ||
                  createSSO.isPending ||
                  updateSSO.isPending
                }
                loading={createSSO.isPending || updateSSO.isPending}
                onClick={handleSaveSSO}
                size="compact"
                tone="primary"
              >
                {t(ssoForm.editingId ? m.ssoUpdateSubmit : m.ssoCreateSubmit)}
              </Button>
            </>
          }
          onClose={closeSsoDialog}
          size="lg"
          title={t(
            ssoForm.editingId
              ? uxm.ssoEditProviderTitle
              : m.ssoAddProviderAction,
          )}
        >
          <div className="flex flex-col gap-3 px-5 py-4">
            {ssoModalError ? (
              <FormFeedback tone="danger">{ssoModalError}</FormFeedback>
            ) : null}
            <div className="flex flex-col gap-1.5">
              <span className="text-xs font-medium text-foreground">
                {t(m.ssoPresetHeading)}
              </span>
              <div className="flex flex-wrap gap-1.5">
                {SSO_PRESETS.map((preset) => (
                  <Button
                    key={preset.id}
                    onClick={() => applyPreset(preset.id)}
                    size="compact"
                    tone={
                      ssoForm.preset === preset.id ? "primary" : "secondary"
                    }
                  >
                    {t(presetLabelMessage(preset.id))}
                  </Button>
                ))}
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field
                disabled={Boolean(ssoForm.editingId)}
                label={t(m.ssoSlugLabel)}
                onChange={(event) =>
                  setSsoForm((prev) => ({ ...prev, slug: event.target.value }))
                }
                placeholder={t(m.ssoSlugPlaceholder)}
                value={ssoForm.slug}
              />
              <Field
                label={t(m.ssoDisplayNameLabel)}
                onChange={(event) =>
                  setSsoForm((prev) => ({
                    ...prev,
                    displayName: event.target.value,
                  }))
                }
                placeholder={t(m.ssoDisplayNamePlaceholder)}
                value={ssoForm.displayName}
              />
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field
                label={t(m.ssoIssuerUrlLabel)}
                onChange={(event) =>
                  setSsoForm((prev) => ({
                    ...prev,
                    issuerUrl: event.target.value,
                  }))
                }
                placeholder={t(m.ssoIssuerUrlPlaceholder)}
                value={ssoForm.issuerUrl}
              />
              <Field
                label={t(m.ssoClientIdLabel)}
                onChange={(event) =>
                  setSsoForm((prev) => ({
                    ...prev,
                    clientId: event.target.value,
                  }))
                }
                placeholder={t(m.ssoClientIdPlaceholder)}
                value={ssoForm.clientId}
              />
            </div>

            <Field
              label={t(m.ssoClientSecretLabel)}
              onChange={(event) =>
                setSsoForm((prev) => ({
                  ...prev,
                  clientSecret: event.target.value,
                }))
              }
              placeholder={t(m.ssoClientSecretPlaceholder)}
              type="password"
              value={ssoForm.clientSecret}
            />

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field
                label={t(m.ssoRoleClaimLabel)}
                onChange={(event) =>
                  setSsoForm((prev) => ({
                    ...prev,
                    roleClaimName: event.target.value,
                  }))
                }
                value={ssoForm.roleClaimName}
              />
              <Field
                label={t(m.ssoAllowedDomainsLabel)}
                onChange={(event) =>
                  setSsoForm((prev) => ({
                    ...prev,
                    allowedEmailDomains: event.target.value,
                  }))
                }
                placeholder={t(m.ssoAllowedDomainsPlaceholder)}
                value={ssoForm.allowedEmailDomains}
              />
            </div>

            <div className="flex flex-col gap-1.5">
              <label
                className="text-xs font-medium text-foreground"
                htmlFor="enterprise-sso-static-jwks"
              >
                {t(m.ssoStaticJwksLabel)}
              </label>
              <textarea
                className="min-h-20 w-full resize-y rounded-lg border border-border bg-background p-2.5 font-mono text-xs text-foreground placeholder:text-app-placeholder focus-visible:border-ring focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                id="enterprise-sso-static-jwks"
                onChange={(event) =>
                  setSsoForm((prev) => ({
                    ...prev,
                    staticJwksJson: event.target.value,
                  }))
                }
                placeholder={t(m.ssoStaticJwksPlaceholder)}
                value={ssoForm.staticJwksJson}
              />
              <p className="text-xs text-muted-foreground">
                {t(m.ssoStaticJwksHint)}
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-4 text-xs text-foreground">
              <label className="inline-flex items-center gap-2">
                <input
                  checked={ssoForm.enabled}
                  onChange={(event) =>
                    setSsoForm((prev) => ({
                      ...prev,
                      enabled: event.target.checked,
                    }))
                  }
                  type="checkbox"
                />
                <span>{t(m.ssoEnabledLabel)}</span>
              </label>
              <label className="inline-flex items-center gap-2">
                <input
                  checked={ssoForm.jitProvisioning}
                  onChange={(event) =>
                    setSsoForm((prev) => ({
                      ...prev,
                      jitProvisioning: event.target.checked,
                    }))
                  }
                  type="checkbox"
                />
                <span>{t(m.ssoJitLabel)}</span>
              </label>
              <label className="inline-flex items-center gap-2">
                <input
                  checked={ssoForm.enforceSsoOnly}
                  onChange={(event) =>
                    setSsoForm((prev) => ({
                      ...prev,
                      enforceSsoOnly: event.target.checked,
                    }))
                  }
                  type="checkbox"
                />
                <span>{t(m.ssoEnforceOnlyLabel)}</span>
              </label>
            </div>
          </div>
        </ModalDialog>
      ) : null}

      {deletingProvider ? (
        <ConfirmDialog
          confirmLabel={t(m.ssoDeleteAction)}
          confirmTone="danger"
          description={t(m.ssoDeleteConfirmDescription, {
            name: deletingProvider.display_name,
            slug: deletingProvider.slug,
          })}
          onCancel={() => setDeletingProvider(null)}
          onConfirm={() => {
            if (ssoDeletePendingRef.current || deleteSSO.isPending) return;
            ssoDeletePendingRef.current = true;
            const targetId = deletingProvider.id;
            deleteSSO.mutate(targetId, {
              onSuccess: () => {
                setDeletingProvider(null);
                setNotice(t(m.ssoDeletedNotice));
              },
              onError: (err) => setErrorBanner(errorMessage(err)),
              onSettled: () => {
                ssoDeletePendingRef.current = false;
              },
            });
          }}
          pending={deleteSSO.isPending}
          title={t(m.ssoDeleteConfirmTitle)}
          voiceRisk="never"
        />
      ) : null}

      {offboardingMember ? (
        <ConfirmDialog
          confirmLabel={t(m.memberOffboardConfirmAction)}
          confirmTone="danger"
          description={t(m.memberOffboardConfirmDescription, {
            email: offboardingMember.email,
          })}
          onCancel={() => setOffboardingMember(null)}
          onConfirm={handleConfirmOffboard}
          pending={offboardMember.isPending}
          title={t(m.memberOffboardConfirmTitle)}
          voiceRisk="never"
        >
          <div className="px-5 py-3">
            <Field
              label={t(m.memberOffboardReasonLabel)}
              onChange={(event) => setOffboardReason(event.target.value)}
              placeholder={t(m.memberOffboardReasonPlaceholder)}
              value={offboardReason}
            />
          </div>
        </ConfirmDialog>
      ) : null}

      {inviteDialogOpen ? (
        <ModalDialog
          footer={
            <>
              <Button
                data-voice-close=""
                disabled={createInvite.isPending}
                onClick={closeInviteDialog}
                size="compact"
                tone="secondary"
              >
                {t(commonMessages.cancel)}
              </Button>
              <Button
                disabled={!inviteEmail.trim() || createInvite.isPending}
                loading={createInvite.isPending}
                onClick={handleCreateInvitation}
                size="compact"
                tone="primary"
              >
                {t(m.inviteSubmitAction)}
              </Button>
            </>
          }
          onClose={closeInviteDialog}
          size="sm"
          title={t(m.inviteCreateAction)}
        >
          <div className="flex flex-col gap-3 px-5 py-4">
            {inviteModalError ? (
              <FormFeedback tone="danger">{inviteModalError}</FormFeedback>
            ) : null}
            <Field
              label={t(m.inviteEmailLabel)}
              onChange={(event) => setInviteEmail(event.target.value)}
              placeholder={t(m.inviteEmailPlaceholder)}
              type="email"
              value={inviteEmail}
            />
            <div className="flex flex-col gap-1.5">
              <span className="text-sm font-medium text-foreground">
                {t(m.inviteRoleLabel)}
              </span>
              <Select
                aria-label={t(m.inviteRoleLabel)}
                onValueChange={(value) => {
                  if (isEnterpriseRole(value)) setInviteRole(value);
                }}
                value={inviteRole}
                variant="field"
              >
                {assignableRoles.map((role) => (
                  <SelectItem key={role} value={role}>
                    {t(roleLabelMessage(role))}
                  </SelectItem>
                ))}
              </Select>
            </div>
            <Field
              label={t(m.inviteTtlLabel)}
              onChange={(event) => setInviteTtlHours(event.target.value)}
              type="number"
              value={inviteTtlHours}
            />
          </div>
        </ModalDialog>
      ) : null}
    </div>
  );
}
