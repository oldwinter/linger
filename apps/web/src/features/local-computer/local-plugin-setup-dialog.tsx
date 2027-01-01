import {
  ArrowDown01Icon,
  Delete02Icon,
  InformationCircleIcon,
  ViewIcon,
  ViewOffIcon,
} from "@hugeicons/core-free-icons";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import type {
  TeamHubPluginCapability,
  TeamHubPluginConfigureRequest,
  TeamHubPluginConfigureView,
  TeamHubPluginEnvKeySpec,
  TeamHubLocalComputerPlugin,
  TeamHubLocalComputerPage,
} from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import { sanitizeCompanionPublicUrl } from "@/lib/garden-payload-guards";

import { CommandLine, RuntimeSetupSteps } from "./computer-app-setup-dialog";
import { Hint } from "./computer-hint";
import { PluginLogo } from "./local-plugin-brand";
import { computersMessages } from "./computers.messages";
import {
  applyPluginConfigureView,
  localComputersQueryKey,
} from "./local-computer-queries";
import { configureLocalComputerPlugin } from "./local-plugin-api";
import {
  pluginRuntimeStatus,
  hasAcpRuntimeCapability,
  isStandaloneRuntime,
  localExecutionBlocked,
  needsRuntimeSetup,
  runtimeBlockedByPolicy,
  usableWithoutInstall,
} from "./local-plugin";
import { SetupProgress } from "./setup-progress";

type LocalComputer = TeamHubLocalComputerPage["items"][number];
type PluginSignInState = keyof typeof signInLabels;
type PluginSetupErrorAction = "save" | "install" | "sign_in" | "cancel";
interface PluginSetupError {
  action: PluginSetupErrorAction;
  message: string;
  code?: string;
}

export interface PluginSetupDialogProps {
  computer: LocalComputer;
  plugin: TeamHubLocalComputerPlugin;
  onClose: () => void;
  onSave: (
    body: TeamHubPluginConfigureRequest,
  ) => Promise<TeamHubPluginConfigureView>;
}

export function ComputerPluginSetupDialog({
  tenantId,
  computer,
  plugin,
  onClose,
}: Omit<PluginSetupDialogProps, "onSave"> & { tenantId: string }) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  return (
    <PluginSetupDialog
      key={[computer.computer_id, plugin.id].join(":")}
      computer={computer}
      plugin={plugin}
      onClose={onClose}
      onSave={async (body) => {
        try {
          const view = await configureLocalComputerPlugin(
            client,
            tenantId,
            computer.computer_id,
            plugin.id,
            body,
          );
          await applyPluginConfigureView(queryClient, client, tenantId, view);
          return view;
        } catch (error) {
          // The Computer can save the change even if its reply was lost.
          await queryClient.invalidateQueries({
            queryKey: localComputersQueryKey(tenantId),
          });
          throw error;
        }
      }}
    />
  );
}

function localPluginErrorText(
  error: unknown,
  t: Translate,
  authError: string,
): string {
  if (error instanceof TeamHubError) {
    switch (error.code) {
      case "LOCAL_PLUGIN_FORBIDDEN":
        return t(computersMessages.acpErrorForbidden);
      case "LOCAL_COMPUTER_OFFLINE":
        return t(computersMessages.acpErrorOffline);
      case "LOCAL_PLUGIN_AUTH_FAILED":
        return authError;
      case "LOCAL_PLUGIN_INVALID_CONFIG":
        return t(computersMessages.acpErrorInvalidConfig);
      case "LOCAL_PLUGIN_PROBE_FAILED":
        return t(computersMessages.acpErrorProbeFailed);
      case "LOCAL_PLUGIN_UNAVAILABLE":
        return t(computersMessages.acpErrorUnavailable);
      case "LOCAL_PLUGIN_UNCONFIRMED":
        return t(computersMessages.acpErrorTimeout);
    }
  }
  return t(computersMessages.acpErrorGeneric);
}

const signInLabels = {
  available: computersMessages.acpBrowserSignIn,
  failed: computersMessages.acpBrowserSignIn,
  pending: computersMessages.acpBrowserSignInPending,
  signed_in: computersMessages.acpBrowserSignInAgain,
};

const signInHints = {
  available: computersMessages.acpBrowserSignInHint,
  failed: computersMessages.acpBrowserSignInFailed,
  pending: computersMessages.acpBrowserSignInWaiting,
  signed_in: computersMessages.acpBrowserSignedIn,
};

function safeString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function normalizeAllowedEnv(raw: unknown): TeamHubPluginEnvKeySpec[] {
  if (!Array.isArray(raw)) return [];
  const specs: TeamHubPluginEnvKeySpec[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    const key = safeString(record.key).trim();
    if (!key) continue;
    const label = safeString(record.label).trim() || key;
    const placeholder =
      typeof record.placeholder === "string" ? record.placeholder : undefined;
    specs.push({
      key,
      label,
      required: Boolean(record.required),
      secret: Boolean(record.secret),
      ...(placeholder !== undefined ? { placeholder } : {}),
    });
  }
  return specs;
}

function normalizeStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is string => typeof item === "string");
}

function normalizeCapabilities(raw: unknown): TeamHubPluginCapability[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (item): item is TeamHubPluginCapability => typeof item === "string",
  );
}

function normalizeChannels(
  raw: unknown,
): TeamHubLocalComputerPlugin["channels"] {
  if (!Array.isArray(raw)) return undefined;
  return raw.filter(
    (
      item,
    ): item is NonNullable<TeamHubLocalComputerPlugin["channels"]>[number] =>
      Boolean(item) && typeof item === "object" && !Array.isArray(item),
  );
}

function normalizeConnectors(
  raw: unknown,
): TeamHubLocalComputerPlugin["connectors"] {
  if (!Array.isArray(raw)) return undefined;
  return raw.filter(
    (
      item,
    ): item is NonNullable<TeamHubLocalComputerPlugin["connectors"]>[number] =>
      Boolean(item) && typeof item === "object" && !Array.isArray(item),
  );
}

function normalizeInstallProgress(
  raw: unknown,
): NonNullable<TeamHubLocalComputerPlugin["install"]>["progress"] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  if (
    typeof record.completed !== "number" ||
    !Number.isFinite(record.completed)
  ) {
    return undefined;
  }
  const total =
    typeof record.total === "number" && Number.isFinite(record.total)
      ? record.total
      : undefined;
  return {
    completed: record.completed,
    ...(total !== undefined ? { total } : {}),
  };
}

function normalizeInstall(raw: unknown): TeamHubLocalComputerPlugin["install"] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const state = record.state;
  if (state !== "available" && state !== "installing" && state !== "failed") {
    return undefined;
  }
  const message =
    typeof record.message === "string" ? record.message : undefined;
  const progress = normalizeInstallProgress(record.progress);
  return {
    state,
    packages: normalizeStringArray(record.packages),
    ...(message !== undefined ? { message } : {}),
    ...(progress !== undefined ? { progress } : {}),
  };
}

function normalizeSignIn(raw: unknown): PluginSignInState | undefined {
  if (
    raw === "available" ||
    raw === "failed" ||
    raw === "pending" ||
    raw === "signed_in"
  ) {
    return raw;
  }
  return undefined;
}

export function PluginSetupDialog({
  computer,
  plugin,
  onClose,
  onSave,
}: PluginSetupDialogProps) {
  const t = useT();
  const formId = useId();
  const allowedEnv = normalizeAllowedEnv(plugin.allowed_env);
  const configuredEnvKeys = normalizeStringArray(plugin.configured_env_keys);
  const configuredSet = new Set(configuredEnvKeys);
  const pluginName = safeString(plugin.name) || safeString(plugin.id);
  const pluginDescription =
    typeof plugin.description === "string" ? plugin.description : undefined;
  const pluginInstallHint =
    typeof plugin.install_hint === "string" ? plugin.install_hint : undefined;
  const pluginMessage =
    typeof plugin.message === "string" ? plugin.message : undefined;
  const pluginIconSvg =
    typeof plugin.icon_svg === "string" ? plugin.icon_svg : undefined;
  const computerDisplayName =
    safeString(computer.display_name) || safeString(computer.computer_id);
  const safeDocsUrl = sanitizeCompanionPublicUrl(plugin.docs_url);
  const safeSubscriptionUrl = sanitizeCompanionPublicUrl(
    plugin.subscription_url,
  );
  const install = normalizeInstall(plugin.install);
  const normalizedSignIn = normalizeSignIn(plugin.sign_in);
  const normalizedPlugin: TeamHubLocalComputerPlugin = {
    ...plugin,
    allowed_env: allowedEnv,
    capabilities: normalizeCapabilities(plugin.capabilities),
    channels: normalizeChannels(plugin.channels),
    configured_env_keys: configuredEnvKeys,
    connectors: normalizeConnectors(plugin.connectors),
    description: pluginDescription,
    icon_svg: pluginIconSvg,
    install,
    install_hint: pluginInstallHint,
    message: pluginMessage,
    name: pluginName,
    sign_in: normalizedSignIn,
  };
  const setup = needsRuntimeSetup(normalizedPlugin);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [removing, setRemoving] = useState<TeamHubPluginEnvKeySpec | null>(
    null,
  );
  const [visibleKeys, setVisibleKeys] = useState<Record<string, boolean>>({});
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [busy, setBusy] = useState<"save" | "setup" | null>(null);
  const saving = busy !== null;
  const savingRef = useRef(false);
  const [errorState, setErrorState] = useState<PluginSetupError | null>(null);

  useEffect(() => {
    savingRef.current = false;
  }, [computer.computer_id, plugin.id]);

  const hasSecrets = allowedEnv.some((field) => field.secret);
  const primarySpecs = allowedEnv.filter(
    (spec) => spec.required || spec.secret,
  );
  const advancedSpecs = allowedEnv.filter(
    (spec) => !spec.required && !spec.secret,
  );
  const isRuntime = hasAcpRuntimeCapability(normalizedPlugin);
  const ready = pluginRuntimeStatus(normalizedPlugin) === "ready";
  // Saved values never enter the form. Empty input always preserves them.
  const env = Object.fromEntries<string>(
    allowedEnv.flatMap(({ key }) => {
      const value = drafts[key]?.trim();
      return value ? [[key, value]] : [];
    }),
  );
  const changed = Object.keys(env).length > 0;
  const checkOnly = ready && !changed;
  const installing = install?.state === "installing";
  const browserSignIn =
    plugin.installed && !install ? normalizedSignIn : undefined;
  const signingIn = browserSignIn === "pending";
  const clearingRequired =
    plugin.enabled &&
    removing?.required &&
    !(removing.secret && browserSignIn === "signed_in") &&
    isStandaloneRuntime(normalizedPlugin);
  // Some parts of a package can work before its programs are installed.
  const configurable = !install || usableWithoutInstall(normalizedPlugin);
  const executionBlocked = localExecutionBlocked(computer, normalizedPlugin);
  const blocked = runtimeBlockedByPolicy(computer, normalizedPlugin);
  const installBlocked = Boolean(install) && executionBlocked;
  const signInBlocked = Boolean(browserSignIn) && executionBlocked;
  const stalePolicyStartRefusal =
    errorState?.code === "LOCAL_PLUGIN_INVALID_CONFIG" &&
    ((errorState.action === "sign_in" && signInBlocked) ||
      (errorState.action === "install" && installBlocked));
  if (stalePolicyStartRefusal) {
    setErrorState(null);
  }
  const errorMessage = stalePolicyStartRefusal
    ? null
    : (errorState?.message ?? null);
  // The owner consents to the contents this dialog opened with.
  const [reviewed, setReviewed] = useState(plugin.fingerprint);
  const [wasInstalling, setWasInstalling] = useState(installing);
  if (wasInstalling !== installing) {
    setWasInstalling(installing);
    // A finished install adds only the packages the owner approved here.
    if (!installing && !install) setReviewed(plugin.fingerprint);
  }
  const replaced = plugin.fingerprint !== reviewed;
  const locked = computer.status !== "online" || replaced;

  async function save(request: TeamHubPluginConfigureRequest) {
    if (savingRef.current || saving || locked || (blocked && request.enabled))
      return;
    savingRef.current = true;
    setErrorState(null);
    // A CLI may already be signed in locally. Let its probe decide first.
    const missing = allowedEnv.find(
      (spec) =>
        spec.required &&
        !configuredSet.has(spec.key) &&
        !request.env?.[spec.key],
    );
    const authError = missing
      ? t(computersMessages.acpFieldRequired, { label: missing.label })
      : t(computersMessages.acpErrorAuthFailed);
    setRemoving(null);
    setBusy("save");
    try {
      const view = await onSave({
        ...request,
        ...(reviewed ? { fingerprint: reviewed } : {}),
      });
      if (
        request.enabled &&
        isStandaloneRuntime(normalizedPlugin) &&
        view?.plugin?.status === "authentication_required"
      ) {
        setErrorState({ action: "save", message: authError });
        return;
      }
      onClose();
    } catch (error) {
      setErrorState({
        action: "save",
        message: localPluginErrorText(error, t, authError),
        ...(error instanceof TeamHubError ? { code: error.code } : {}),
      });
    } finally {
      savingRef.current = false;
      setBusy(null);
    }
  }

  // The Computer continues in the background and reports its progress.
  async function runSetup(request: TeamHubPluginConfigureRequest) {
    if (
      savingRef.current ||
      saving ||
      locked ||
      (executionBlocked &&
        (request.install === true || request.sign_in === true))
    )
      return;
    const action: PluginSetupErrorAction =
      request.install === true
        ? "install"
        : request.sign_in === true
          ? "sign_in"
          : "cancel";
    savingRef.current = true;
    setErrorState(null);
    setBusy("setup");
    try {
      await onSave({
        ...request,
        ...(reviewed ? { fingerprint: reviewed } : {}),
      });
    } catch (error) {
      setErrorState({
        action,
        message: localPluginErrorText(
          error,
          t,
          t(computersMessages.acpErrorAuthFailed),
        ),
        ...(error instanceof TeamHubError ? { code: error.code } : {}),
      });
    } finally {
      savingRef.current = false;
      setBusy(null);
    }
  }

  function signIn() {
    if (signInBlocked) return;
    // The account replaces the key, so only the other settings go along.
    const settings = Object.fromEntries(
      allowedEnv.flatMap(({ key, secret }) =>
        !secret && env[key] ? [[key, env[key]]] : [],
      ),
    );
    void runSetup({
      enabled: true,
      sign_in: true,
      ...(Object.keys(settings).length > 0 ? { env: settings } : {}),
    });
  }

  const linkField = primarySpecs.find((spec) => spec.secret) ?? primarySpecs[0];
  const planLink = safeSubscriptionUrl ? (
    <a
      className="text-xs text-muted-foreground hover:text-foreground"
      href={safeSubscriptionUrl}
      rel="noopener noreferrer"
      target="_blank"
    >
      {t(computersMessages.acpSubscriptionLink)}
    </a>
  ) : null;
  const links =
    safeDocsUrl || (planLink && !browserSignIn) ? (
      <div className="flex shrink-0 items-center gap-3 text-xs text-muted-foreground">
        {safeDocsUrl ? (
          <a
            className="hover:text-foreground"
            href={safeDocsUrl}
            rel="noopener noreferrer"
            target="_blank"
          >
            {t(computersMessages.acpGetKeyLink)}
          </a>
        ) : null}
        {browserSignIn ? null : planLink}
      </div>
    ) : null;
  function renderEnvSpec(spec: TeamHubPluginEnvKeySpec) {
    const saved = configuredSet.has(spec.key);
    const draft = drafts[spec.key] ?? "";
    const isVisible = Boolean(visibleKeys[spec.key]);
    const removeLabel = t(computersMessages.acpRemoveValue, {
      label: spec.label,
    });
    return (
      <Field
        key={spec.key}
        autoComplete={spec.secret ? "new-password" : "off"}
        disabled={saving}
        className="[overflow-wrap:anywhere]"
        label={spec.label}
        labelAction={spec === linkField ? links : undefined}
        aria-description={
          saved ? t(computersMessages.acpReplaceValue) : undefined
        }
        onChange={(event) => {
          const value = event.target.value;
          setErrorState(null);
          setDrafts((current) => ({ ...current, [spec.key]: value }));
          if (!value && isVisible)
            setVisibleKeys((current) => ({ ...current, [spec.key]: false }));
        }}
        placeholder={
          saved
            ? spec.secret
              ? "••••••••••••"
              : t(computersMessages.acpSavedBadge)
            : (spec.placeholder ?? spec.key)
        }
        spellCheck={false}
        suffix={
          saved && !changed ? (
            <Button
              aria-label={removeLabel}
              title={removeLabel}
              size="icon"
              tone="ghost"
              disabled={
                saving ||
                locked ||
                (blocked && plugin.enabled && !spec.required)
              }
              data-voice-risk="never"
              onClick={() => setRemoving(spec)}
              type="button"
            >
              <Icon icon={Delete02Icon} size={16} />
            </Button>
          ) : spec.secret && (draft || !saved) ? (
            <Button
              aria-label={t(
                isVisible
                  ? computersMessages.acpHideSecret
                  : computersMessages.acpShowSecret,
              )}
              aria-pressed={isVisible}
              size="icon"
              tone="ghost"
              disabled={saving}
              onClick={() =>
                setVisibleKeys((current) => ({
                  ...current,
                  [spec.key]: !isVisible,
                }))
              }
              type="button"
            >
              <Icon icon={isVisible ? ViewOffIcon : ViewIcon} size={16} />
            </Button>
          ) : undefined
        }
        type={spec.secret && !isVisible ? "password" : "text"}
        value={draft}
      />
    );
  }

  return (
    <>
      <ModalDialog
        footer={
          <div className="flex w-full flex-wrap items-center justify-end gap-2">
            {!linkField && links ? (
              <div className="mr-auto">{links}</div>
            ) : null}
            {configurable && advancedSpecs.length > 0 ? (
              <button
                aria-expanded={advancedOpen}
                className="mr-auto flex items-center gap-1 rounded-sm py-1 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() => setAdvancedOpen((open) => !open)}
                type="button"
              >
                <span>{t(computersMessages.acpAdvancedOptions)}</span>
                <Icon
                  className={cn(
                    "transition-transform duration-150",
                    advancedOpen && "rotate-180",
                  )}
                  icon={ArrowDown01Icon}
                  size={14}
                />
              </button>
            ) : null}
            {setup && plugin.enabled ? (
              <Button
                disabled={saving || locked}
                onClick={() => void save({ enabled: false })}
              >
                {t(computersMessages.acpDisable)}
              </Button>
            ) : null}
            {/* Away from Install, so a double click cannot start and cancel. */}
            {installing ? (
              <Button
                disabled={saving || locked}
                loading={busy === "setup"}
                onClick={() => void runSetup({ install: false })}
              >
                {t(computersMessages.acpCancelInstall)}
              </Button>
            ) : null}
            {!checkOnly ? (
              <Button data-voice-close disabled={saving} onClick={onClose}>
                {t(
                  installing || signingIn
                    ? commonMessages.close
                    : commonMessages.cancel,
                )}
              </Button>
            ) : null}
            {configurable ? (
              <Button
                disabled={saving || locked || blocked}
                form={formId}
                loading={busy === "save"}
                tone={
                  checkOnly || ((install || browserSignIn) && !changed)
                    ? "secondary"
                    : "primary"
                }
                type="submit"
              >
                {t(
                  busy === "save"
                    ? computersMessages.acpSaving
                    : checkOnly
                      ? computersMessages.checkAgain
                      : setup || !plugin.enabled
                        ? computersMessages.acpSaveAndEnable
                        : computersMessages.acpSaveAndProbe,
                )}
              </Button>
            ) : null}
          </div>
        }
        onClose={onClose}
        size={isRuntime ? "lg" : "md"}
        headerActions={
          hasSecrets ? (
            <Hint
              focusable
              align="end"
              placement="bottom"
              className="text-muted-foreground/70"
              text={t(computersMessages.acpEnableHint)}
            >
              <Icon icon={InformationCircleIcon} size={15} />
            </Hint>
          ) : null
        }
        title={
          <span className="flex min-w-0 items-center gap-2">
            {isRuntime ? (
              <PluginLogo active={ready} iconSvg={pluginIconSvg} size={16} />
            ) : null}
            <span className="truncate">
              {setup
                ? t(
                    plugin.installed && !install
                      ? computersMessages.signInToApp
                      : computersMessages.setUpApp,
                    { app: pluginName },
                  )
                : t(computersMessages.acpDialogTitle, { plugin: pluginName })}
            </span>
          </span>
        }
      >
        <form
          className="space-y-4 px-5 py-4"
          id={formId}
          onSubmit={(event) => {
            event.preventDefault();
            void save({ enabled: true, ...(changed ? { env } : {}) });
          }}
        >
          {isRuntime ? (
            <RuntimeSetupSteps
              icon={
                <PluginLogo active={ready} iconSvg={pluginIconSvg} size={14} />
              }
              name={pluginName}
              installed={plugin.installed && !install}
              installing={installing}
              ready={ready && !signingIn}
              installCommand={
                plugin.installed || install ? undefined : pluginInstallHint
              }
            />
          ) : pluginDescription ? (
            <p className="text-sm text-muted-foreground">{pluginDescription}</p>
          ) : null}
          {plugin.installed &&
          plugin.status === "authentication_required" &&
          allowedEnv.length === 0 &&
          pluginInstallHint ? (
            <CommandLine command={pluginInstallHint} />
          ) : null}

          {install ? (
            <div className="space-y-3">
              {installing ? (
                <SetupProgress
                  label={t(computersMessages.autoInstalling, {
                    app: pluginName,
                    computer: computerDisplayName,
                  })}
                  message={t(computersMessages.autoInstallHint)}
                  progress={install.progress}
                />
              ) : null}
              <p
                className={cn(
                  "text-xs [overflow-wrap:anywhere]",
                  install.state === "failed"
                    ? "text-app-danger"
                    : "text-muted-foreground",
                )}
                role="status"
              >
                {install.state === "failed"
                  ? t(computersMessages.acpInstallFailed)
                  : t(
                      installing
                        ? computersMessages.acpInstallContinues
                        : computersMessages.acpInstallPackages,
                      {
                        computer: computerDisplayName,
                        packages: install.packages.join(", "),
                      },
                    )}
              </p>
              {install.message ? (
                <p className="max-h-32 overflow-y-auto font-mono text-xs text-muted-foreground [overflow-wrap:anywhere]">
                  {install.message}
                </p>
              ) : null}
              {installing ? null : (
                <Button
                  disabled={saving || locked || installBlocked}
                  loading={busy === "setup"}
                  onClick={() => void runSetup({ install: true })}
                  tone="primary"
                  type="button"
                >
                  {t(computersMessages.acpInstall)}
                </Button>
              )}
              {installBlocked ? (
                <p className="text-xs text-app-danger" role="alert">
                  {t(computersMessages.acpExecutionBlocked)}
                </p>
              ) : null}
            </div>
          ) : !plugin.installed && pluginInstallHint ? (
            <div className="space-y-1.5 rounded-xl border border-border/70 bg-muted/25 p-3.5">
              <p className="text-sm font-medium text-foreground">
                {t(computersMessages.acpInstallTitle, {
                  computer: computerDisplayName,
                })}
              </p>
              <p className="text-xs text-muted-foreground">
                {t(computersMessages.acpInstallHint, {
                  computer: computerDisplayName,
                })}
              </p>
              <CommandLine command={pluginInstallHint} />
            </div>
          ) : null}

          {browserSignIn ? (
            <div className="space-y-2 rounded-xl bg-muted p-4">
              <div className="flex flex-wrap items-center gap-3">
                <Button
                  disabled={saving || locked || signInBlocked}
                  loading={signingIn || busy === "setup"}
                  onClick={signIn}
                  tone={
                    browserSignIn === "available" || browserSignIn === "failed"
                      ? "primary"
                      : "secondary"
                  }
                  type="button"
                >
                  {t(signInLabels[browserSignIn])}
                </Button>
                {signingIn ? (
                  <Button
                    disabled={saving || locked}
                    onClick={() => void runSetup({ sign_in: false })}
                    type="button"
                  >
                    {t(computersMessages.acpCancelSignIn)}
                  </Button>
                ) : null}
                {planLink}
              </div>
              {signInBlocked ? (
                <p className="text-xs text-app-danger" role="alert">
                  {t(computersMessages.acpExecutionBlocked)}
                </p>
              ) : null}
              <p
                className={cn(
                  "text-xs",
                  browserSignIn === "failed"
                    ? "text-app-danger"
                    : "text-muted-foreground",
                )}
                role="status"
              >
                {t(signInHints[browserSignIn], {
                  computer: computerDisplayName,
                  plugin: pluginName,
                })}
              </p>
            </div>
          ) : null}

          {configurable && primarySpecs.length > 0 ? (
            <div className="space-y-3.5">
              {browserSignIn && primarySpecs.some((spec) => spec.secret) ? (
                <p className="text-xs text-muted-foreground">
                  {t(computersMessages.acpOrApiKey)}
                </p>
              ) : null}
              {primarySpecs.map(renderEnvSpec)}
            </div>
          ) : null}

          {configurable && advancedOpen && advancedSpecs.length > 0 ? (
            <div className="space-y-3.5">
              {advancedSpecs.map(renderEnvSpec)}
            </div>
          ) : null}

          {replaced ||
          (blocked && !install && !browserSignIn) ||
          errorMessage ? (
            <p
              className="rounded-xl border border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)] px-3.5 py-2.5 text-xs text-app-danger"
              role="alert"
            >
              {replaced
                ? t(computersMessages.acpPackageChanged)
                : (errorMessage ?? t(computersMessages.acpExecutionBlocked))}
            </p>
          ) : plugin.status === "error" && pluginMessage ? (
            <p
              className="rounded-xl border border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] px-3.5 py-2.5 font-mono text-xs text-muted-foreground"
              role="status"
            >
              {pluginMessage}
            </p>
          ) : null}
        </form>
      </ModalDialog>
      {removing ? (
        <ModalDialog
          size="sm"
          title={t(computersMessages.acpConfirmRemoval, {
            label: removing.label,
          })}
          onClose={() => setRemoving(null)}
          footer={
            <>
              <Button data-autofocus onClick={() => setRemoving(null)}>
                {t(commonMessages.cancel)}
              </Button>
              <Button
                tone="danger"
                data-voice-risk="never"
                disabled={saving || locked}
                onClick={() =>
                  void save({
                    enabled: plugin.enabled && !clearingRequired,
                    clear_env_keys: [removing.key],
                  })
                }
              >
                {t(
                  clearingRequired
                    ? computersMessages.acpClearAndDisable
                    : commonMessages.remove,
                )}
              </Button>
            </>
          }
        >
          <p className="px-5 py-3 text-sm text-muted-foreground">
            {t(
              clearingRequired
                ? computersMessages.acpDisableOnRemoval
                : computersMessages.acpRemovalNotice,
              { plugin: pluginName },
            )}
          </p>
        </ModalDialog>
      ) : null}
    </>
  );
}
