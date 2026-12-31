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
import { localComputersQueryKey } from "./local-computer-queries";
import { configureLocalComputerPlugin } from "./local-plugin-api";
import {
  pluginRuntimeStatus,
  hasAcpRuntimeCapability,
  isStandaloneRuntime,
  needsRuntimeSetup,
  runtimeBlockedByPolicy,
} from "./local-plugin";

type LocalComputer = TeamHubLocalComputerPage["items"][number];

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
          return await configureLocalComputerPlugin(
            client,
            tenantId,
            computer.computer_id,
            plugin.id,
            body,
          );
        } finally {
          // Refresh even if the reply was lost after the Computer saved the change.
          await queryClient.invalidateQueries({
            queryKey: localComputersQueryKey(tenantId),
          });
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
  const normalizedPlugin: TeamHubLocalComputerPlugin = {
    ...plugin,
    allowed_env: allowedEnv,
    capabilities: normalizeCapabilities(plugin.capabilities),
    channels: normalizeChannels(plugin.channels),
    configured_env_keys: configuredEnvKeys,
    description: pluginDescription,
    icon_svg: pluginIconSvg,
    install_hint: pluginInstallHint,
    message: pluginMessage,
    name: pluginName,
  };
  const setup = needsRuntimeSetup(normalizedPlugin);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [removing, setRemoving] = useState<TeamHubPluginEnvKeySpec | null>(
    null,
  );
  const [visibleKeys, setVisibleKeys] = useState<Record<string, boolean>>({});
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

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
  const clearingRequired =
    plugin.enabled &&
    removing?.required &&
    isStandaloneRuntime(normalizedPlugin);
  const blocked = runtimeBlockedByPolicy(computer, normalizedPlugin);
  // The owner consents to the contents this dialog opened with.
  const [reviewed] = useState(plugin.fingerprint);
  const replaced = plugin.fingerprint !== reviewed;
  const locked = computer.status !== "online" || replaced;

  async function save(request: TeamHubPluginConfigureRequest) {
    if (savingRef.current || saving || locked || (blocked && request.enabled))
      return;
    savingRef.current = true;
    setErrorMessage(null);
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
    setSaving(true);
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
        setErrorMessage(authError);
        return;
      }
      onClose();
    } catch (error) {
      setErrorMessage(localPluginErrorText(error, t, authError));
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  const linkField = primarySpecs.find((spec) => spec.secret) ?? primarySpecs[0];
  const links =
    safeDocsUrl || safeSubscriptionUrl || isRuntime ? (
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
        {safeSubscriptionUrl ? (
          <a
            className="hover:text-foreground"
            href={safeSubscriptionUrl}
            rel="noopener noreferrer"
            target="_blank"
          >
            {t(computersMessages.acpSubscriptionLink)}
          </a>
        ) : isRuntime ? (
          <button className="opacity-50" disabled type="button">
            {t(computersMessages.acpSubscriptionLink)}
          </button>
        ) : null}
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
          setErrorMessage(null);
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
            {advancedSpecs.length > 0 ? (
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
            {!checkOnly ? (
              <Button data-voice-close disabled={saving} onClick={onClose}>
                {t(commonMessages.cancel)}
              </Button>
            ) : null}
            <Button
              disabled={saving || locked || blocked}
              form={formId}
              loading={saving}
              tone={checkOnly ? "secondary" : "primary"}
              type="submit"
            >
              {t(
                saving
                  ? computersMessages.acpSaving
                  : checkOnly
                    ? computersMessages.checkAgain
                    : setup || !plugin.enabled
                      ? computersMessages.acpSaveAndEnable
                      : computersMessages.acpSaveAndProbe,
              )}
            </Button>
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
                    plugin.installed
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
              installed={plugin.installed}
              ready={ready}
              installCommand={plugin.installed ? undefined : pluginInstallHint}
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

          {!plugin.installed && pluginInstallHint ? (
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

          {primarySpecs.length > 0 ? (
            <div className="space-y-3.5">{primarySpecs.map(renderEnvSpec)}</div>
          ) : null}

          {advancedOpen && advancedSpecs.length > 0 ? (
            <div className="space-y-3.5">
              {advancedSpecs.map(renderEnvSpec)}
            </div>
          ) : null}

          {replaced || blocked || errorMessage ? (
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
