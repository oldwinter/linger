import {
  ArrowRight02Icon,
  Key01Icon,
  ViewIcon,
  ViewOffIcon,
} from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { useSearchParams } from "react-router";

import {
  desktopDiagnostics,
  useDesktopLocalWorkspaceState,
} from "@/app/desktop-shell";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { UpstreamAttributionFooter } from "@/components/upstream-attribution";
import {
  publicEnterpriseSSOProvidersQueryOptions,
  resolveSafeEnterpriseSsoRedirectUrl,
  startEnterpriseSSOLogin,
  type PublicEnterpriseSSOProvider,
} from "@/features/enterprise/enterprise-discovery";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";

import { authMessages as m } from "./auth.messages";
import { AuthShell } from "./auth-shell";
import { safeAuthenticationReturnTo } from "./authentication-return-to";
import {
  clearDesktopLocalAccountSignedOut,
  desktopLocalAccount,
} from "./desktop-local-account";
import { siteDataMessages } from "./site-data.messages";
import {
  type AuthenticationResult,
  formatAuthenticationError,
  useTeamHubAuthentication,
} from "./teamhub-authentication";

type AuthenticationController = ReturnType<typeof useTeamHubAuthentication>;

export function TeamHubLoginPage({
  onAuthenticated,
}: {
  onAuthenticated?: (result: AuthenticationResult) => Promise<void> | void;
}) {
  const [searchParams, setSearchParams] = useSearchParams();
  const returnTo = safeAuthenticationReturnTo(searchParams.get("return_to"));
  const authentication = useTeamHubAuthentication({
    onAuthenticated,
    returnTo,
  });
  const workspaceState = useDesktopLocalWorkspaceState();
  const { client } = useTeamHubRuntime();
  const t = useT();
  const [ssoError, setSsoError] = useState<string | null>(null);
  const [startingSsoSlug, setStartingSsoSlug] = useState<string | null>(null);
  const startingSsoRef = useRef(false);
  // Chromium can report cookieEnabled even when it rejects the session cookie.
  // Only an explicit denial on the top-level login page rules out signing in.
  const storageAccess = useQuery({
    queryKey: ["auth", "storage-access"],
    queryFn: () => document.hasStorageAccess(),
    enabled:
      workspaceState === "remote" &&
      window.top === window &&
      typeof document.hasStorageAccess === "function",
    retry: false,
  });
  const ssoProvidersQuery = useQuery({
    ...publicEnterpriseSSOProvidersQueryOptions(client),
    enabled: workspaceState === "remote",
  });
  const rawSsoProviders = ssoProvidersQuery.data?.enterprise_mode
    ? ssoProvidersQuery.data.providers
    : [];
  const ssoProviders: readonly PublicEnterpriseSSOProvider[] = Array.isArray(
    rawSsoProviders,
  )
    ? rawSsoProviders.filter(
        (provider): provider is PublicEnterpriseSSOProvider =>
          Boolean(
            provider &&
            typeof provider === "object" &&
            typeof provider.slug === "string" &&
            provider.slug.trim().length > 0,
          ),
      )
    : [];
  const hasSsoProviders = ssoProviders.length > 0;
  const ssoOnlyEnforced =
    hasSsoProviders &&
    ssoProviders.some((provider) => Boolean(provider?.enforce_sso_only));

  async function handleStartSso(provider: PublicEnterpriseSSOProvider) {
    if (startingSsoRef.current) return;
    startingSsoRef.current = true;
    setSsoError(null);
    clearExpiredNotice();
    setStartingSsoSlug(provider.slug);
    try {
      const result = await startEnterpriseSSOLogin(client, provider.slug, {
        ...(returnTo ? { post_login_path: returnTo } : {}),
      });
      const safeRedirectUrl = resolveSafeEnterpriseSsoRedirectUrl(
        result?.authorization_url,
      );
      if (!safeRedirectUrl) {
        setSsoError(t(m.ssoInvalidRedirectUrl));
        return;
      }
      window.location.assign(safeRedirectUrl);
    } catch {
      setSsoError(t(m.ssoStartFailed));
    } finally {
      startingSsoRef.current = false;
      setStartingSsoSlug(null);
    }
  }
  const hasAttemptFeedback = Boolean(
    authentication.state.error ||
    authentication.state.fieldErrors.email ||
    authentication.state.fieldErrors.password,
  );
  const authenticationNotice =
    !hasAttemptFeedback && searchParams.get("reason") === "session-expired"
      ? t(m.sessionExpired)
      : null;

  function clearExpiredNotice() {
    if (!searchParams.has("reason")) return;
    const next = new URLSearchParams(searchParams);
    next.delete("reason");
    setSearchParams(next, { replace: true });
  }

  if (workspaceState !== "remote") {
    return (
      <LocalWorkspaceLaunchSurface
        authentication={authentication}
        ready={workspaceState === "local"}
      />
    );
  }

  if (storageAccess.data === false) {
    return (
      <AuthShell
        subtitle={t(siteDataMessages.help)}
        title={t(siteDataMessages.blocked)}
      >
        <Button
          className="w-full"
          onClick={() => window.location.reload()}
          size="large"
          tone="primary"
        >
          {t(commonMessages.tryAgain)}
        </Button>
      </AuthShell>
    );
  }

  return (
    <AuthShell subtitle={t(m.loginSubtitle)} title={t(m.loginTitle)}>
      {authenticationNotice ? (
        <div className="mb-4">
          <FormFeedback tone="danger">{authenticationNotice}</FormFeedback>
        </div>
      ) : null}
      {ssoError ? (
        <div className="mb-4">
          <FormFeedback tone="danger">{ssoError}</FormFeedback>
        </div>
      ) : null}
      {hasSsoProviders ? (
        <div
          className="mb-4 flex flex-col gap-2.5"
          data-enterprise-sso-section="true"
        >
          {ssoProviders.map((provider) => (
            <Button
              className="w-full"
              data-enterprise-sso-button={provider.slug}
              disabled={
                authentication.state.isSubmitting || startingSsoSlug !== null
              }
              key={provider.id || provider.slug}
              loading={startingSsoSlug === provider.slug}
              onClick={() => void handleStartSso(provider)}
              size="large"
              tone={ssoOnlyEnforced ? "primary" : "secondary"}
              type="button"
            >
              {startingSsoSlug === provider.slug ? null : (
                <Icon icon={Key01Icon} size={16} />
              )}
              <span>
                {t(m.ssoSignInWith, {
                  provider: provider.display_name || provider.slug,
                })}
              </span>
            </Button>
          ))}
          {ssoOnlyEnforced ? (
            <p className="text-center text-xs text-muted-foreground">
              {t(m.ssoOnlyNotice)}
            </p>
          ) : (
            <div className="flex items-center gap-3 py-1 text-xs text-muted-foreground">
              <span className="h-px flex-1 bg-border" />
              <span>{t(m.ssoDivider)}</span>
              <span className="h-px flex-1 bg-border" />
            </div>
          )}
        </div>
      ) : null}
      {ssoOnlyEnforced ? null : (
        <AuthenticationForm
          authentication={authentication}
          onAttemptStart={clearExpiredNotice}
        />
      )}
    </AuthShell>
  );
}

function LocalWorkspaceLaunchSurface({
  authentication,
  ready,
}: {
  authentication: AuthenticationController;
  ready: boolean;
}) {
  const t = useT();
  const [phase, setPhase] = useState<"loading" | "recovery">("loading");
  const [attempt, setAttempt] = useState(0);
  const [diagnostics] = useState(desktopDiagnostics);
  const [savingDiagnostics, setSavingDiagnostics] = useState(false);
  const [diagnosticsFailed, setDiagnosticsFailed] = useState(false);
  const signInRef = useRef(authentication.signInWithDesktopAccount);
  useEffect(() => {
    signInRef.current = authentication.signInWithDesktopAccount;
  }, [authentication.signInWithDesktopAccount]);

  useEffect(() => {
    if (!ready) return;
    let active = true;
    clearDesktopLocalAccountSignedOut();
    const account = desktopLocalAccount();
    if (!account) {
      setPhase("recovery");
      return;
    }
    void (async () => {
      const available = await account.available().catch(() => false);
      if (!active) return;
      if (!available) {
        setPhase("recovery");
        return;
      }
      const ok = await signInRef.current(account);
      if (active && !ok) {
        setPhase("recovery");
      }
    })();
    return () => {
      active = false;
    };
  }, [attempt, ready]);

  function handleRetry() {
    setDiagnosticsFailed(false);
    setPhase("loading");
    setAttempt((current) => current + 1);
  }

  function handleSaveDiagnostics() {
    if (!diagnostics || savingDiagnostics) return;
    setDiagnosticsFailed(false);
    setSavingDiagnostics(true);
    void diagnostics
      .save()
      .catch(() => setDiagnosticsFailed(true))
      .finally(() => setSavingDiagnostics(false));
  }

  return (
    <main className="auth-local-stage flex min-h-dvh flex-col items-center bg-background px-6 py-8 text-foreground">
      <div className="flex w-full flex-1 flex-col items-center justify-center py-4">
        {phase === "loading" ? (
          <section
            aria-live="polite"
            className="flex max-w-[380px] flex-col items-center text-center"
            role="status"
          >
            <div className="auth-local-icon">
              <img
                alt=""
                aria-hidden="true"
                className="size-full object-cover"
                draggable={false}
                src="/favicon.svg"
              />
            </div>
            <h1 className="mt-5 text-[17px] font-[580] tracking-[-0.015em] text-foreground">
              {t(m.localOpeningTitle)}
            </h1>
            <p className="mt-1.5 text-[13px] leading-[1.55] text-muted-foreground">
              {t(m.localOpeningSubtitle)}
            </p>
            <div aria-hidden="true" className="auth-local-pulse-dots">
              <span />
              <span />
              <span />
            </div>
          </section>
        ) : (
          <section
            aria-labelledby="local-recovery-title"
            className="flex w-full max-w-[396px] flex-col items-center rounded-2xl border border-border/80 bg-card px-6 pt-7 pb-6 text-center shadow-xs"
          >
            <div className="auth-local-icon">
              <img
                alt=""
                aria-hidden="true"
                className="size-full object-cover"
                draggable={false}
                src="/favicon.svg"
              />
            </div>
            <h1
              className="mt-5 text-[17px] font-[580] tracking-[-0.015em] text-foreground"
              id="local-recovery-title"
            >
              {t(m.localWaitingTitle)}
            </h1>
            <p className="mt-1.5 text-[13px] leading-[1.55] text-muted-foreground">
              {t(m.localWaitingSubtitle)}
            </p>
            {diagnosticsFailed ? (
              <p className="mt-3 text-xs text-app-danger" role="alert">
                {t(m.saveDiagnosticsFailed)}
              </p>
            ) : null}
            <div className="mt-5 flex flex-wrap items-center justify-center gap-2.5">
              <Button onClick={handleRetry} tone="primary" type="button">
                {t(m.retryConnection)}
              </Button>
              {diagnostics ? (
                <Button
                  disabled={savingDiagnostics}
                  onClick={handleSaveDiagnostics}
                  type="button"
                >
                  {t(m.saveDiagnostics)}
                </Button>
              ) : null}
            </div>
          </section>
        )}
      </div>
      <footer className="pt-4">
        <UpstreamAttributionFooter />
      </footer>
    </main>
  );
}

function AuthenticationForm({
  authentication,
  onAttemptStart,
  submitTone = "primary",
}: {
  authentication: AuthenticationController;
  onAttemptStart: () => void;
  submitTone?: "primary" | "secondary";
}) {
  const {
    email,
    error,
    fieldErrors,
    isSubmitting,
    password,
    submittingMethod,
  } = authentication.state;
  const { changeField, handleSubmit } = authentication;
  const credentialsSubmitting = submittingMethod === "credentials";
  const t = useT();
  const emailError = formatAuthenticationError(fieldErrors.email, t);
  const passwordError = formatAuthenticationError(fieldErrors.password, t);
  const formError =
    !emailError && !passwordError
      ? formatAuthenticationError(error, t)
      : undefined;

  return (
    <form
      className="auth-form"
      noValidate
      onSubmit={(event) => {
        onAttemptStart();
        void handleSubmit(event);
      }}
    >
      <Field
        autoComplete="email"
        disabled={isSubmitting}
        error={emailError}
        label={t(m.email)}
        onChange={(event) => changeField("email", event.target.value)}
        placeholder={t(m.emailPlaceholder)}
        type="email"
        value={email}
      />
      <PasswordField
        autoComplete="current-password"
        disabled={isSubmitting}
        error={passwordError}
        label={t(m.password)}
        onChange={(value) => changeField("password", value)}
        value={password}
      />
      {formError ? (
        <FormFeedback tone="danger">{formError}</FormFeedback>
      ) : null}
      <Button
        className="auth-submit w-full"
        disabled={isSubmitting}
        loading={credentialsSubmitting}
        size="large"
        type="submit"
        tone={submitTone}
      >
        <span>{t(m.logIn)}</span>
        {credentialsSubmitting ? null : (
          <Icon icon={ArrowRight02Icon} size={16} />
        )}
      </Button>
    </form>
  );
}

function PasswordField({
  autoComplete,
  disabled,
  error,
  label,
  onChange,
  value,
}: {
  autoComplete: string;
  disabled?: boolean;
  error?: string;
  label: string;
  onChange: (value: string) => void;
  value: string;
}) {
  const [visible, setVisible] = useState(false);
  const t = useT();

  return (
    <Field
      autoComplete={autoComplete}
      disabled={disabled}
      error={error}
      label={label}
      onChange={(event) => onChange(event.target.value)}
      suffix={
        <button
          aria-label={t(visible ? m.hidePassword : m.showPassword)}
          aria-pressed={visible}
          className="grid size-8 place-items-center rounded-md text-app-muted outline-none hover:bg-app-hover hover:text-app-ink focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
          disabled={disabled}
          onClick={() => setVisible((current) => !current)}
          type="button"
        >
          {visible ? (
            <Icon icon={ViewOffIcon} size={16} />
          ) : (
            <Icon icon={ViewIcon} size={16} />
          )}
        </button>
      }
      type={visible ? "text" : "password"}
      value={value}
    />
  );
}
