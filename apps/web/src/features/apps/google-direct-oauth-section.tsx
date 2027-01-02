import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import { useParams } from "react-router";
import type { components } from "@linger/wire-contracts/teamhub-public/types";

import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Select, SelectItem } from "@/components/ui/select";
import { StatusPill } from "@/components/ui/status-pill";
import { teamHubData, teamHubDone } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import { type Translate, type Translation, translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";
import { useTranslation } from "@/i18n/use-translation";
import { formatUpdatedAt } from "@/lib/date-format";
import { cn } from "@/lib/cn";
import { formatSafeUiError } from "@/lib/safe-error-detail";

import { googleDirectOAuthMessages as m } from "./google-direct-oauth.messages";

type GoogleAuthMode = components["schemas"]["GoogleAuthMode"];
type GoogleDirectOAuthConfigView =
  components["schemas"]["GoogleDirectOAuthConfigView"];
type GoogleDirectOAuthScope = components["schemas"]["GoogleDirectOAuthScope"];
type GoogleDirectServiceKey = components["schemas"]["GoogleDirectServiceKey"];
type GoogleDirectServiceStatus =
  components["schemas"]["GoogleDirectServiceStatus"];

const DEFAULT_SCOPES: readonly GoogleDirectOAuthScope[] = [
  "gmail.readonly",
  "calendar.readonly",
  "drive.readonly",
];

const SCOPE_LABELS: Record<GoogleDirectOAuthScope, Message> = {
  "gmail.readonly": m.scopeGmailReadonly,
  "gmail.compose": m.scopeGmailCompose,
  "calendar.readonly": m.scopeCalendarReadonly,
  "calendar.events": m.scopeCalendarEvents,
  "drive.readonly": m.scopeDriveReadonly,
  "drive.file": m.scopeDriveFile,
};

const SERVICE_LABELS: Record<GoogleDirectServiceKey, Message> = {
  gmail: m.serviceGmail,
  google_calendar: m.serviceCalendar,
  googledrive: m.serviceDrive,
};

function serviceLabel(service: string, t: Translate): string {
  return Object.hasOwn(SERVICE_LABELS, service)
    ? t(SERVICE_LABELS[service as GoogleDirectServiceKey])
    : service;
}

function scopeLabel(scope: string, t: Translate): string {
  return Object.hasOwn(SCOPE_LABELS, scope)
    ? t(SCOPE_LABELS[scope as GoogleDirectOAuthScope])
    : scope;
}

interface DraftFormState {
  authMode: GoogleAuthMode;
  clientId: string;
  clientSecret: string;
  scopes: GoogleDirectOAuthScope[];
}

export function googleDirectOAuthQueryKey(tenantId: string) {
  return ["teamhub", tenantId, "connectors", "google-direct"] as const;
}

export function googleDirectOAuthQueryOptions(
  client: TeamHubClient,
  tenantId: string,
) {
  return {
    enabled: tenantId.length > 0,
    queryFn: () =>
      teamHubData(
        client.api.GET("/v0/tenants/{tenantId}/connectors/google-direct", {
          params: { path: { tenantId } },
        }),
      ),
    queryKey: googleDirectOAuthQueryKey(tenantId),
    retry: false,
  };
}

export function isDirectGoogleOAuthConnected(
  config?: GoogleDirectOAuthConfigView,
): boolean {
  return config?.status === "connected" || config?.status === "expired";
}

export function matchesGoogleDirectQuery(
  normalizedQuery: string,
  t: Translate = translate,
): boolean {
  if (!normalizedQuery) return true;
  const haystacks = [
    "google",
    "gmail",
    "calendar",
    "drive",
    "oauth",
    "direct",
    "self-hosted",
    "composio",
    t(m.cardTitle),
    t(m.cardSubtitle),
    t(m.serviceGmail),
    t(m.serviceCalendar),
    t(m.serviceDrive),
    t(m.searchKeywords),
  ];
  return haystacks.some((text) =>
    (text ?? "").toLowerCase().includes(normalizedQuery),
  );
}

function buildCliConnectCommand(
  clientId: string,
  scopes: readonly GoogleDirectOAuthScope[],
): string {
  const safeId = (clientId ?? "").trim() || "<YOUR_GOOGLE_CLIENT_ID>";
  const safeScopes = Array.isArray(scopes) ? scopes : [];
  const scopeList = (safeScopes.length > 0 ? safeScopes : DEFAULT_SCOPES).join(
    ",",
  );
  return `linger-computer google connect --client-id "${safeId}" --client-secret-stdin --scopes "${scopeList}"`;
}

function statusPillProps(
  config: GoogleDirectOAuthConfigView,
  t: Translate,
): {
  label: string;
  tone: "danger" | "info" | "neutral" | "success" | "warning";
} {
  switch (config.status) {
    case "connected":
      return {
        label: config.token_healthy ? t(m.statusConnected) : t(m.statusExpired),
        tone: config.token_healthy ? "success" : "warning",
      };
    case "configured":
      return { label: t(m.statusConfigured), tone: "info" };
    case "expired":
      return { label: t(m.statusExpired), tone: "warning" };
    case "error":
      return { label: t(m.statusError), tone: "danger" };
    default:
      return { label: t(m.statusNotConfigured), tone: "neutral" };
  }
}

function serviceBadgeText(
  service: GoogleDirectServiceStatus,
  t: Translate,
): { label: string; tone: "info" | "neutral" | "success" } {
  if (service.composio_connected && service.direct_oauth_enabled) {
    const preferred =
      service.effective_auth_mode === "composio"
        ? t(m.authModeComposio)
        : t(m.authModeDirect);
    return {
      label: t(m.authModeBoth, { preferred }),
      tone: "success",
    };
  }
  if (service.direct_oauth_enabled) {
    return { label: t(m.authModeDirect), tone: "success" };
  }
  if (service.composio_connected) {
    return { label: t(m.authModeComposio), tone: "info" };
  }
  return { label: t(m.authModeNone), tone: "neutral" };
}

/**
 * Self-hosted Direct Google OAuth configuration card mounted on the Connected
 * Apps page. Coexists alongside Composio accounts without touching them.
 */
export function GoogleDirectOAuthSection({
  className,
  tenantId: explicitTenantId,
}: {
  className?: string;
  tenantId?: string;
}) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const translation = useTranslation();
  const { t } = translation;
  const params = useParams<{ tenantId?: string }>();
  const routeTenantId = explicitTenantId ?? params.tenantId;

  const tenantsQuery = useQuery({
    enabled: !routeTenantId,
    queryFn: () => teamHubData(client.api.GET("/v0/tenants")),
    queryKey: ["teamhub", "tenants", "direct-google-fallback"],
    retry: false,
    staleTime: 60_000,
  });
  const tenantItems = Array.isArray(tenantsQuery.data?.items)
    ? tenantsQuery.data.items
    : [];
  const tenantId = routeTenantId ?? tenantItems[0]?.id ?? "";

  const configQuery = useQuery(googleDirectOAuthQueryOptions(client, tenantId));

  const [expanded, setExpanded] = useState(false);
  const [showGuide, setShowGuide] = useState(false);
  const [draft, setDraft] = useState<DraftFormState | null>(null);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [feedbackNotice, setFeedbackNotice] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState<string | null>(null);
  const [confirmDisconnectOpen, setConfirmDisconnectOpen] = useState(false);
  const [disconnectError, setDisconnectError] = useState<string | null>(null);
  const sectionRef = useRef<HTMLElement>(null);
  const copyTimerRef = useRef<number | null>(null);
  const saveInFlightRef = useRef(false);
  const disconnectInFlightRef = useRef(false);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const clientIdInputId = useId();
  const clientSecretInputId = useId();
  const authModeSelectId = useId();

  const data = configQuery.data;
  const configuredScopes = Array.isArray(data?.scopes) ? data.scopes : [];
  const availableScopes = Array.isArray(data?.available_scopes)
    ? data.available_scopes.filter((scope) => Boolean(scope))
    : [];
  const currentForm: DraftFormState = draft ?? {
    authMode: data?.auth_mode ?? "direct_oauth",
    clientId: data?.client_id ?? "",
    clientSecret: "",
    scopes:
      configuredScopes.length > 0 ? [...configuredScopes] : [...DEFAULT_SCOPES],
  };

  function updateDraft(patch: Partial<DraftFormState>) {
    setValidationError(null);
    setFeedbackNotice(null);
    setDraft({ ...currentForm, ...patch });
  }

  function toggleScope(scope: GoogleDirectOAuthScope) {
    const exists = currentForm.scopes.includes(scope);
    const nextScopes = exists
      ? currentForm.scopes.filter((item) => item !== scope)
      : [...currentForm.scopes, scope];
    updateDraft({ scopes: nextScopes });
  }

  const saveMutation = useMutation({
    mutationFn: (payload: {
      authMode: GoogleAuthMode;
      clientId: string;
      clientSecret?: string;
      scopes: GoogleDirectOAuthScope[];
      status?: "configured" | "connected";
    }) =>
      teamHubData(
        client.api.PUT("/v0/tenants/{tenantId}/connectors/google-direct", {
          body: {
            auth_mode: payload.authMode,
            client_id: payload.clientId,
            ...(payload.clientSecret
              ? { client_secret: payload.clientSecret }
              : {}),
            scopes: payload.scopes,
            ...(payload.status ? { status: payload.status } : {}),
          },
          params: { path: { tenantId } },
        }),
      ),
    onError: (err) => {
      setFeedbackNotice(null);
      setValidationError(formatSafeUiError(err, t(m.actionFailed)));
    },
    onSuccess: (updated) => {
      queryClient.setQueryData(googleDirectOAuthQueryKey(tenantId), updated);
      setDraft(null);
      setValidationError(null);
      setFeedbackNotice(t(m.savedNotice));
    },
    onSettled: () => {
      saveInFlightRef.current = false;
    },
  });

  const disconnectMutation = useMutation({
    mutationFn: () =>
      teamHubDone(
        client.api.DELETE("/v0/tenants/{tenantId}/connectors/google-direct", {
          params: { path: { tenantId } },
        }),
      ),
    onError: (err) => {
      const message = formatSafeUiError(err, t(m.actionFailed));
      setFeedbackNotice(null);
      setValidationError(message);
      setDisconnectError(message);
    },
    onSuccess: async () => {
      setDraft(null);
      setValidationError(null);
      setDisconnectError(null);
      setConfirmDisconnectOpen(false);
      setFeedbackNotice(t(m.disconnectedNotice));
      await queryClient.invalidateQueries({
        queryKey: googleDirectOAuthQueryKey(tenantId),
      });
    },
    onSettled: () => {
      disconnectInFlightRef.current = false;
    },
  });

  function handleSave(event: FormEvent) {
    event.preventDefault();
    if (saveInFlightRef.current) return;
    const trimmedId = (currentForm.clientId ?? "").trim();
    if (!trimmedId) {
      setValidationError(t(m.validationClientIdRequired));
      return;
    }
    if (currentForm.scopes.length === 0) {
      setValidationError(t(m.validationScopeRequired));
      return;
    }
    saveInFlightRef.current = true;
    saveMutation.mutate({
      authMode: currentForm.authMode,
      clientId: trimmedId,
      clientSecret: (currentForm.clientSecret ?? "").trim() || undefined,
      scopes: currentForm.scopes,
    });
  }

  async function handleCopyCommand(command: string) {
    setCopyError(null);
    try {
      if (!navigator.clipboard?.writeText) {
        throw new Error("clipboard unavailable");
      }
      await navigator.clipboard.writeText(command);
      setCopied(true);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        setCopied(false);
        copyTimerRef.current = null;
      }, 2000);
    } catch {
      setCopied(false);
      setCopyError(t(m.copyFailed));
    }
  }

  if (!tenantId && !tenantsQuery.isPending) {
    return null;
  }

  const cliCommand = buildCliConnectCommand(
    currentForm.clientId,
    currentForm.scopes,
  );
  const pill = data ? statusPillProps(data, t) : null;

  return (
    <section
      aria-label={t(m.cardTitle)}
      className={cn(
        "rounded-xl border border-border bg-card/60 p-4",
        className,
      )}
      ref={sectionRef}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 basis-60">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-medium text-foreground">
              {t(m.cardTitle)}
            </h3>
            {pill ? (
              <StatusPill tone={pill.tone}>{pill.label}</StatusPill>
            ) : null}
          </div>
          <p className="mt-1 text-xs text-muted-foreground">
            {t(m.cardSubtitle)}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            aria-expanded={showGuide}
            onClick={() => {
              setCopyError(null);
              setShowGuide((prev) => !prev);
            }}
            size="compact"
            tone="secondary"
            type="button"
          >
            {t(m.startLocalOAuth)}
          </Button>
          <Button
            aria-expanded={expanded}
            data-voice-close
            onClick={() => setExpanded((prev) => !prev)}
            size="compact"
            tone="secondary"
            type="button"
          >
            {expanded ? t(m.configureToggleClose) : t(m.configureToggleOpen)}
          </Button>
        </div>
      </div>

      {configQuery.isPending ? (
        <p className="mt-3 text-xs text-muted-foreground" role="status">
          {t(m.loading)}
        </p>
      ) : configQuery.error ? (
        <div className="mt-3 flex items-center gap-3" role="alert">
          <p className="text-xs text-app-danger">
            {formatSafeUiError(configQuery.error, t(m.loadFailed))}
          </p>
          <Button
            onClick={() => void configQuery.refetch()}
            size="compact"
            tone="secondary"
            type="button"
          >
            {t(commonMessages.retry)}
          </Button>
        </div>
      ) : data ? (
        <>
          <TokenHealthRow config={data} translation={translation} />
          <ServiceCoexistenceGrid
            services={
              Array.isArray(data.services) ? data.services.filter(Boolean) : []
            }
            t={t}
          />

          {!data.storage_available ? (
            <p className="mt-3 text-xs text-app-danger" role="alert">
              {t(m.storageUnavailable)}
            </p>
          ) : null}

          {showGuide ? (
            <SetupGuidePanel
              cliCommand={cliCommand}
              copied={copied}
              copyError={copyError}
              onCopy={() => void handleCopyCommand(cliCommand)}
              redirectPattern={data.loopback_redirect_pattern ?? ""}
              t={t}
            />
          ) : null}

          {expanded ? (
            <form
              className="mt-4 space-y-4 border-t border-border pt-4"
              onSubmit={handleSave}
            >
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label
                    className="block text-xs font-medium text-foreground"
                    htmlFor={clientIdInputId}
                  >
                    {t(m.clientIdLabel)}
                  </label>
                  <input
                    aria-invalid={
                      Boolean(validationError) && !currentForm.clientId.trim()
                    }
                    autoComplete="off"
                    className="mt-1 h-8 w-full rounded-md border border-border bg-background px-2.5 text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    id={clientIdInputId}
                    onChange={(event) =>
                      updateDraft({ clientId: event.target.value })
                    }
                    placeholder={t(m.clientIdPlaceholder)}
                    type="text"
                    value={currentForm.clientId}
                  />
                </div>
                <div>
                  <label
                    className="block text-xs font-medium text-foreground"
                    htmlFor={clientSecretInputId}
                  >
                    {t(m.clientSecretLabel)}
                  </label>
                  <input
                    autoComplete="new-password"
                    className="mt-1 h-8 w-full rounded-md border border-border bg-background px-2.5 text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    id={clientSecretInputId}
                    onChange={(event) =>
                      updateDraft({ clientSecret: event.target.value })
                    }
                    placeholder={
                      data.client_secret_configured
                        ? t(m.clientSecretSavedPlaceholder)
                        : t(m.clientSecretNewPlaceholder)
                    }
                    type="password"
                    value={currentForm.clientSecret}
                  />
                  <p className="mt-1 text-[11px] text-muted-foreground">
                    {t(m.clientSecretHint)}
                  </p>
                </div>
              </div>

              <div>
                <label
                  className="block text-xs font-medium text-foreground"
                  htmlFor={authModeSelectId}
                >
                  {t(m.authModeLabel)}
                </label>
                <Select
                  aria-label={t(m.authModeLabel)}
                  className="mt-1 min-h-0 h-8 w-full rounded-md border border-input bg-background px-2.5 py-0 text-xs hover:border-border-hover hover:bg-accent focus-visible:border-foreground/70 aria-expanded:border-foreground/70 aria-expanded:bg-accent sm:w-auto"
                  id={authModeSelectId}
                  onValueChange={(next) =>
                    updateDraft({
                      authMode: next as GoogleAuthMode,
                    })
                  }
                  value={currentForm.authMode}
                  variant="field"
                >
                  <SelectItem value="direct_oauth">
                    {t(m.authModeOptionDirect)}
                  </SelectItem>
                  <SelectItem value="composio">
                    {t(m.authModeOptionComposio)}
                  </SelectItem>
                </Select>
              </div>

              <fieldset>
                <legend className="flex flex-wrap items-center gap-2 text-xs font-medium text-foreground">
                  <span>{t(m.scopesLabel)}</span>
                  <span className="font-normal text-muted-foreground">
                    {t(m.scopesSelectedCount, {
                      count: currentForm.scopes.length,
                    })}
                  </span>
                </legend>
                <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-2">
                  {availableScopes.map((scope) => {
                    const checked = currentForm.scopes.includes(scope.key);
                    const scopeId = `${clientIdInputId}-scope-${scope.key}`;
                    return (
                      <div
                        className="flex items-start gap-2 rounded-lg border border-border/70 px-2.5 py-2 text-xs hover:bg-accent/50"
                        key={scope.key}
                      >
                        <input
                          checked={checked}
                          className="mt-0.5 cursor-pointer"
                          id={scopeId}
                          onChange={() => toggleScope(scope.key)}
                          type="checkbox"
                        />
                        <label
                          className="min-w-0 flex-1 cursor-pointer"
                          htmlFor={scopeId}
                        >
                          <span className="flex items-center gap-1.5 font-medium text-foreground">
                            <span>{scope.key}</span>
                            <StatusPill
                              tone={
                                scope.access === "write" ? "warning" : "neutral"
                              }
                            >
                              {scope.access === "write"
                                ? t(m.scopeAccessWrite)
                                : t(m.scopeAccessRead)}
                            </StatusPill>
                          </span>
                          <span className="mt-0.5 block text-[11px] text-muted-foreground">
                            {scopeLabel(scope.key, t)}
                          </span>
                        </label>
                      </div>
                    );
                  })}
                </div>
              </fieldset>

              {validationError ? (
                <p className="text-xs text-app-danger" role="alert">
                  {validationError}
                </p>
              ) : null}
              {feedbackNotice ? (
                <p
                  className="text-xs text-[var(--app-status-success-text)]"
                  role="status"
                >
                  {feedbackNotice}
                </p>
              ) : null}

              <div className="flex flex-wrap items-center gap-2">
                <Button
                  disabled={
                    saveMutation.isPending || disconnectMutation.isPending
                  }
                  size="compact"
                  type="submit"
                >
                  {saveMutation.isPending ? t(m.savingConfig) : t(m.saveConfig)}
                </Button>
                {data.configured ? (
                  <Button
                    data-voice-risk="never"
                    disabled={
                      disconnectMutation.isPending || saveMutation.isPending
                    }
                    onClick={() => {
                      setDisconnectError(null);
                      setConfirmDisconnectOpen(true);
                    }}
                    size="compact"
                    tone="secondary"
                    type="button"
                  >
                    {disconnectMutation.isPending
                      ? t(m.disconnecting)
                      : t(m.disconnect)}
                  </Button>
                ) : null}
              </div>
            </form>
          ) : feedbackNotice ? (
            <p
              className="mt-2 text-xs text-[var(--app-status-success-text)]"
              role="status"
            >
              {feedbackNotice}
            </p>
          ) : null}

          <p className="mt-3 border-t border-border/60 pt-2.5 text-[11px] text-muted-foreground">
            {t(m.guardrailNotice)}
          </p>
        </>
      ) : null}

      {confirmDisconnectOpen ? (
        <ConfirmDialog
          confirmLabel={
            disconnectMutation.isPending
              ? t(m.disconnecting)
              : t(m.disconnectConfirmAction)
          }
          description={t(m.disconnectConfirmDescription)}
          error={disconnectError}
          onCancel={() => {
            setDisconnectError(null);
            setConfirmDisconnectOpen(false);
          }}
          onConfirm={() => {
            if (disconnectInFlightRef.current) return;
            disconnectInFlightRef.current = true;
            setDisconnectError(null);
            disconnectMutation.mutate();
          }}
          pending={disconnectMutation.isPending}
          returnFocusTo={() =>
            sectionRef.current?.querySelector<HTMLElement>(
              "button:not([disabled])",
            ) ?? null
          }
          title={t(m.disconnectConfirmTitle)}
        />
      ) : null}
    </section>
  );
}

function TokenHealthRow({
  config,
  translation,
}: {
  config: GoogleDirectOAuthConfigView;
  translation: Translation;
}) {
  const { t } = translation;
  if (
    !config.configured &&
    !config.account_email &&
    !config.token_expires_at &&
    !config.last_error
  ) {
    return null;
  }
  return (
    <div className="mt-2.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
      {config.account_email ? (
        <span>{t(m.connectedAccount, { email: config.account_email })}</span>
      ) : null}
      {config.connected ? (
        <span>
          {config.token_healthy ? t(m.tokenHealthy) : t(m.tokenNeedsRefresh)}
        </span>
      ) : null}
      {config.token_expires_at ? (
        <span>
          {t(m.tokenExpiresAt, {
            time: formatUpdatedAt(
              config.token_expires_at,
              undefined,
              translation,
            ),
          })}
        </span>
      ) : null}
      {typeof config.last_error === "string" && config.last_error.trim() ? (
        <span className="text-app-danger [overflow-wrap:anywhere]" role="alert">
          {formatSafeUiError({ message: config.last_error }, t(m.statusError))}
        </span>
      ) : null}
    </div>
  );
}

function ServiceCoexistenceGrid({
  services,
  t,
}: {
  services: readonly GoogleDirectServiceStatus[];
  t: Translate;
}) {
  const safeServices = Array.isArray(services)
    ? services.filter((service) => Boolean(service))
    : [];
  return (
    <div className="mt-3">
      <p className="text-[11px] font-medium text-muted-foreground">
        {t(m.servicesHeading)}
      </p>
      <div className="mt-1.5 grid grid-cols-1 gap-2 sm:grid-cols-3">
        {safeServices.map((service) => {
          const badge = serviceBadgeText(service, t);
          return (
            <div
              className="flex items-center justify-between gap-2 rounded-lg border border-border/70 bg-background/60 px-3 py-2"
              key={service.service}
            >
              <span className="truncate text-xs font-medium text-foreground">
                {serviceLabel(service.service ?? "", t)}
              </span>
              <StatusPill tone={badge.tone}>{badge.label}</StatusPill>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function SetupGuidePanel({
  cliCommand,
  copied,
  copyError,
  onCopy,
  redirectPattern,
  t,
}: {
  cliCommand: string;
  copied: boolean;
  copyError: string | null;
  onCopy: () => void;
  redirectPattern: string;
  t: Translate;
}) {
  return (
    <div className="mt-3 rounded-lg border border-border/80 bg-background/80 p-3 text-xs">
      <p className="font-medium text-foreground">{t(m.setupGuideTitle)}</p>
      <ol className="mt-1.5 space-y-1.5 text-muted-foreground">
        <li>{t(m.setupGuideStep1)}</li>
        <li>
          <span>{t(m.setupGuideStep2)} </span>
          <code className="break-all rounded bg-accent px-1.5 py-0.5 font-mono text-[11px] text-foreground">
            {redirectPattern}
          </code>
        </li>
        <li>{t(m.setupGuideStep3)}</li>
      </ol>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <code className="min-w-0 flex-1 overflow-x-auto break-all rounded bg-accent px-2.5 py-1.5 font-mono text-[11px] text-foreground">
          {cliCommand}
        </code>
        <Button onClick={onCopy} size="compact" tone="secondary" type="button">
          {copied ? t(m.copiedCommand) : t(m.copyCommand)}
        </Button>
      </div>
      {copyError ? (
        <p className="mt-1.5 text-xs text-app-danger" role="alert">
          {copyError}
        </p>
      ) : null}
    </div>
  );
}
