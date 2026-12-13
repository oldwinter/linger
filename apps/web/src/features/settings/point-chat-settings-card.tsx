import {
  RefreshIcon,
  Shield01Icon,
  SparklesIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { useCallback, useEffect, useState } from "react";
import { useInRouterContext, useParams } from "react-router";

import {
  desktopPlatform,
  desktopPointChat,
  isDesktopShell,
  type DesktopPointChatSettingsPatch,
  type DesktopPointChatSettingsState,
} from "@/app/desktop-shell";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Select, SelectItem } from "@/components/ui/select";
import {
  desktopPermissions,
  type DesktopPermissionOverview,
  type DesktopPermissionOverviewEntry,
} from "@/features/local-computer/desktop-computer";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import {
  useOptionalTeamHubRuntime,
  type TeamHubRuntime,
} from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { pointChatSettingsMessages as m } from "./point-chat-settings.messages";

export const DEFAULT_POINT_CHAT_ACCELERATOR =
  "CommandOrControl+Alt+Shift+Space";
const DEFAULT_AGENT_VALUE = "another-me";

export interface PointChatAgentOption {
  readonly actorId: string;
  readonly displayName: string;
  readonly isAnotherMe?: boolean;
}

const BARE_MODIFIER_KEYS = new Set([
  "Alt",
  "AltGraph",
  "CapsLock",
  "Control",
  "Meta",
  "OS",
  "Shift",
]);

const NAMED_CODE_KEYS: Readonly<Record<string, string>> = {
  ArrowDown: "Down",
  ArrowLeft: "Left",
  ArrowRight: "Right",
  ArrowUp: "Up",
  Backquote: "`",
  Backslash: "\\",
  Backspace: "Backspace",
  BracketLeft: "[",
  BracketRight: "]",
  Comma: ",",
  Delete: "Delete",
  End: "End",
  Enter: "Return",
  Equal: "=",
  Home: "Home",
  Insert: "Insert",
  Minus: "-",
  PageDown: "PageDown",
  PageUp: "PageUp",
  Period: ".",
  Quote: "'",
  Semicolon: ";",
  Slash: "/",
  Space: "Space",
};

function formatPointChatAccelerator(accelerator: string): string {
  const isMac = desktopPlatform() === "darwin";
  const parts = accelerator
    .split("+")
    .map((part) => part.trim())
    .filter(Boolean);
  const tokens: string[] = [];
  for (const part of parts) {
    const lower = part.toLowerCase();
    if (lower === "commandorcontrol" || lower === "cmdorctrl") {
      tokens.push(isMac ? "⌘" : "Ctrl");
    } else if (lower === "command" || lower === "cmd" || lower === "super") {
      tokens.push(isMac ? "⌘" : "Super");
    } else if (lower === "control" || lower === "ctrl") {
      tokens.push(isMac ? "⌃" : "Ctrl");
    } else if (lower === "alt" || lower === "option") {
      tokens.push(isMac ? "⌥" : "Alt");
    } else if (lower === "shift") {
      tokens.push(isMac ? "⇧" : "Shift");
    } else {
      tokens.push(part.length === 1 ? part.toUpperCase() : part);
    }
  }
  return isMac ? tokens.join("") : tokens.join(" ");
}

function captureAcceleratorFromEvent(event: KeyboardEvent): string | null {
  if (BARE_MODIFIER_KEYS.has(event.key)) return null;
  if (event.key === "Escape" || event.key === "Tab") return null;

  let keyToken: string | null = null;
  if (event.code) {
    if (/^Key[A-Z]$/u.test(event.code)) keyToken = event.code.slice(3);
    else if (/^Digit[0-9]$/u.test(event.code)) keyToken = event.code.slice(5);
    else if (/^F(?:[1-9]|1[0-9]|2[0-4])$/u.test(event.code))
      keyToken = event.code;
    else if (NAMED_CODE_KEYS[event.code])
      keyToken = NAMED_CODE_KEYS[event.code]!;
  }
  if (!keyToken) {
    if (event.key === " ") keyToken = "Space";
    else if (
      event.key.length === 1 &&
      /^[a-z0-9.,/\-=[\]`\\;']$/iu.test(event.key)
    ) {
      keyToken = event.key.toUpperCase();
    }
  }
  if (!keyToken) return null;

  const modifiers: string[] = [];
  if (event.metaKey) {
    modifiers.push("CommandOrControl");
    if (event.ctrlKey) modifiers.push("Control");
  } else if (event.ctrlKey) {
    modifiers.push(
      desktopPlatform() === "darwin" ? "Control" : "CommandOrControl",
    );
  }
  if (event.altKey) modifiers.push("Alt");
  if (event.shiftKey) modifiers.push("Shift");
  const hasPrimary = modifiers.some(
    (mod) => mod === "CommandOrControl" || mod === "Control" || mod === "Alt",
  );
  if (!hasPrimary) return null;
  return [...modifiers, keyToken].join("+");
}

function TenantAgentsLoader({
  onLoaded,
  runtime,
}: {
  onLoaded: (agents: readonly PointChatAgentOption[]) => void;
  runtime: TeamHubRuntime;
}) {
  const { tenantId } = useParams();
  useEffect(() => {
    if (!tenantId) return;
    let active = true;
    void teamHubData(
      runtime.client.api.GET("/v0/tenants/{tenantId}/agents", {
        params: {
          path: { tenantId },
          query: { status: "active", limit: 100 },
        },
      }),
    )
      .then((page) => {
        if (!active) return;
        const items = Array.isArray(page.items) ? page.items : [];
        const mapped: PointChatAgentOption[] = items
          .map((item) => ({
            actorId: item.actor.id,
            displayName: item.actor.display_name,
            isAnotherMe: item.agent_type === "anotherme",
          }))
          .sort((a, b) => {
            if (a.isAnotherMe && !b.isAnotherMe) return -1;
            if (!a.isAnotherMe && b.isAnotherMe) return 1;
            return a.displayName.localeCompare(b.displayName);
          });
        onLoaded(mapped);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [onLoaded, runtime, tenantId]);
  return null;
}

function SwitchToggle({
  ariaLabel,
  checked,
  disabled,
  onToggle,
}: {
  ariaLabel: string;
  checked: boolean;
  disabled: boolean;
  onToggle: () => void;
}) {
  return (
    <button
      aria-checked={checked}
      aria-label={ariaLabel}
      className={cn(
        "relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition-colors",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50",
        checked ? "border-primary bg-primary" : "border-border bg-muted",
      )}
      disabled={disabled}
      onClick={onToggle}
      role="switch"
      type="button"
    >
      <span
        aria-hidden="true"
        className={cn(
          "pointer-events-none block size-3.5 rounded-full bg-background shadow-xs transition-transform",
          checked ? "translate-x-4" : "translate-x-0.5",
        )}
      />
    </button>
  );
}

export interface PointChatSettingsCardProps {
  readonly agents?: readonly PointChatAgentOption[];
}

export function PointChatSettingsCard({
  agents: agentsProp,
}: PointChatSettingsCardProps = {}) {
  const t = useT();
  const inDesktop = isDesktopShell();
  const bridge = desktopPointChat();
  const permissionsBridge = desktopPermissions();
  const runtime = useOptionalTeamHubRuntime();
  const inRouter = useInRouterContext();

  const [settingsState, setSettingsState] =
    useState<DesktopPointChatSettingsState | null>(null);
  const [loadedAgents, setLoadedAgents] = useState<
    readonly PointChatAgentOption[]
  >([]);
  const [recording, setRecording] = useState(false);
  const [saving, setSaving] = useState(false);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [permOverview, setPermOverview] =
    useState<DesktopPermissionOverview | null>(null);
  const [permBusy, setPermBusy] = useState(false);

  const agents = agentsProp ?? loadedAgents;

  useEffect(() => {
    if (!inDesktop || !bridge) return;
    let active = true;
    void bridge
      .getSettings()
      .then((next) => {
        if (active) setSettingsState(next);
      })
      .catch(() => undefined);
    const unsubscribe = bridge.onSettingsChanged?.((next) => {
      if (active) setSettingsState(next);
    });
    return () => {
      active = false;
      unsubscribe?.();
    };
  }, [bridge, inDesktop]);

  const refreshPermissions = useCallback(async () => {
    if (!permissionsBridge?.getOverview) return;
    setPermBusy(true);
    try {
      const overview = await permissionsBridge.getOverview();
      setPermOverview(overview);
    } catch {
      // Leave previous permission state intact on transient read error.
    } finally {
      setPermBusy(false);
    }
  }, [permissionsBridge]);

  useEffect(() => {
    if (!inDesktop || !bridge || !permissionsBridge?.getOverview) return;
    void refreshPermissions();
  }, [bridge, inDesktop, permissionsBridge, refreshPermissions]);

  const applyPatch = useCallback(
    async (patch: DesktopPointChatSettingsPatch) => {
      if (!bridge) return;
      setSaving(true);
      setError(null);
      try {
        const next = await bridge.updateSettings(patch);
        setSettingsState(next);
      } catch {
        setError(t(m.saveFailed));
      } finally {
        setSaving(false);
      }
    },
    [bridge, t],
  );

  useEffect(() => {
    if (!recording || !bridge) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.repeat || event.isComposing || event.keyCode === 229) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setError(null);
        setRecording(false);
        return;
      }
      if (BARE_MODIFIER_KEYS.has(event.key)) return;
      event.preventDefault();
      event.stopPropagation();
      const accelerator = captureAcceleratorFromEvent(event);
      if (!accelerator) {
        setError(t(m.shortcutRequiresModifier));
        return;
      }
      setRecording(false);
      void applyPatch({ shortcut: accelerator, enabled: true });
    }
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [applyPatch, bridge, recording, t]);

  if (!inDesktop || !bridge || !settingsState) {
    return null;
  }

  const { settings, shortcutRegistered, shortcutError, coreModuleSuspended } =
    settingsState;
  const defaultAccel = DEFAULT_POINT_CHAT_ACCELERATOR;
  const activeAccel = settings.shortcut || defaultAccel;
  const formattedAccel = formatPointChatAccelerator(activeAccel);
  const isCustomAccel = !settings.enabled || activeAccel !== defaultAccel;
  const hasShortcutConflict =
    settings.enabled &&
    !coreModuleSuspended &&
    (!shortcutRegistered || Boolean(shortcutError));

  const permissionEntries = Array.isArray(permOverview?.permissions)
    ? permOverview.permissions
    : [];
  const accessibilityPerm = permissionEntries.find(
    (entry) => entry.id === "accessibility",
  );
  const screenRecPerm = permissionEntries.find(
    (entry) => entry.id === "screen_recording",
  );

  const anotherMeAgent = agents.find((agent) => agent.isAnotherMe);
  const otherAgents = agents.filter((agent) => !agent.isAnotherMe);
  const selectedAgentValue =
    !settings.defaultAgentActorId ||
    settings.defaultAgentActorId === DEFAULT_AGENT_VALUE ||
    (anotherMeAgent && settings.defaultAgentActorId === anotherMeAgent.actorId)
      ? DEFAULT_AGENT_VALUE
      : settings.defaultAgentActorId;

  async function handlePermissionAction(entry: DesktopPermissionOverviewEntry) {
    if (!permissionsBridge) return;
    setPermBusy(true);
    setError(null);
    try {
      if (entry.relaunch_required) {
        await permissionsBridge.act({ action: "relaunch", subject: "linger" });
      } else if (
        entry.prompt === "available" &&
        (entry.id === "accessibility" || entry.id === "screen_recording")
      ) {
        await permissionsBridge.act({
          action: "prompt",
          subject: "linger",
          permission: entry.id,
        });
      } else {
        await permissionsBridge.act({
          action: "open_settings",
          subject: "linger",
          permission: entry.id,
        });
      }
    } catch {
      setError(t(m.permissionActionFailed));
    } finally {
      try {
        await refreshPermissions();
      } finally {
        setPermBusy(false);
      }
    }
  }

  async function handleTryNow() {
    if (!bridge?.startSession) return;
    setStarting(true);
    setError(null);
    try {
      const result = await bridge.startSession();
      if (result && typeof result === "object" && result.ok === false) {
        setError(result.error || t(m.startFailed));
      }
    } catch {
      setError(t(m.startFailed));
    } finally {
      setStarting(false);
    }
  }

  const renderPermissionRow = (
    entry: DesktopPermissionOverviewEntry | undefined,
    title: string,
    hint: string,
    permissionId: "accessibility" | "screen_recording",
  ) => {
    const resolved: DesktopPermissionOverviewEntry = entry ?? {
      id: permissionId,
      state: "not_determined",
      prompt: "settings_only",
      relaunch_required: false,
    };
    const isGranted =
      resolved.state === "granted" && !resolved.relaunch_required;
    return (
      <div
        className="flex flex-wrap items-center justify-between gap-3 py-2.5"
        key={permissionId}
      >
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="text-sm font-medium text-foreground">{title}</span>
            {isGranted ? (
              <span className="inline-flex items-center gap-1 rounded-full bg-(--app-status-success-surface) px-2 py-0.5 text-[11px] font-medium text-app-success">
                <Icon icon={Tick02Icon} size={11} />
                {t(m.permissionGranted)}
              </span>
            ) : resolved.relaunch_required ? (
              <span className="inline-flex items-center rounded-full border border-(--app-status-warning-border) bg-(--app-status-warning-surface) px-2 py-0.5 text-[11px] font-medium text-foreground">
                {t(m.permissionRelaunchNeeded)}
              </span>
            ) : (
              <span className="inline-flex items-center rounded-full border border-border bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
                {t(m.permissionNotGranted)}
              </span>
            )}
          </div>
          <p className="mt-0.5 text-xs text-muted-foreground">{hint}</p>
        </div>

        {!isGranted ? (
          <Button
            data-voice-risk="confirm"
            disabled={permBusy}
            onClick={() => void handlePermissionAction(resolved)}
            size="compact"
            tone="secondary"
          >
            {resolved.relaunch_required
              ? t(m.permissionRelaunch)
              : resolved.prompt === "available"
                ? t(m.permissionGrant)
                : t(m.permissionOpenSettings)}
          </Button>
        ) : null}
      </div>
    );
  };

  return (
    <section
      aria-labelledby="point-chat-settings-heading"
      className="rounded-2xl border border-border bg-background p-6"
      data-testid="point-chat-settings-card"
    >
      {!agentsProp && inRouter && runtime ? (
        <TenantAgentsLoader onLoaded={setLoadedAgents} runtime={runtime} />
      ) : null}

      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <Icon
              className="shrink-0 text-foreground"
              icon={SparklesIcon}
              size={16}
            />
            <h2
              className="text-sm font-medium text-foreground"
              id="point-chat-settings-heading"
            >
              {t(m.title)}
            </h2>
          </div>
          <p className="mt-1 text-sm text-muted-foreground">
            {t(m.description)}
          </p>
        </div>

        {typeof bridge.startSession === "function" ? (
          <Button
            disabled={
              !settings.enabled || coreModuleSuspended || starting || saving
            }
            onClick={() => void handleTryNow()}
            size="compact"
            tone="secondary"
          >
            {starting ? t(m.startingSession) : t(m.tryNow)}
          </Button>
        ) : null}
      </div>

      <div className="mt-4 divide-y divide-border border-t border-border">
        {/* Enable Point & Chat */}
        <div className="flex flex-wrap items-center justify-between gap-3 py-4">
          <div className="min-w-0 flex-1">
            <p className="text-sm text-foreground">{t(m.enableLabel)}</p>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {t(m.enableDescription)}
            </p>
          </div>
          <SwitchToggle
            ariaLabel={t(m.enableLabel)}
            checked={settings.enabled}
            disabled={saving}
            onToggle={() => {
              setRecording(false);
              void applyPatch({ enabled: !settings.enabled });
            }}
          />
        </div>

        {/* Interactive Hotkey Recorder */}
        <div className="py-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <span className="text-sm text-foreground">
              {t(m.shortcutLabel)}
            </span>
            <div className="flex flex-wrap items-center gap-2">
              {settings.enabled ? (
                <kbd className="inline-flex items-center rounded-md border border-border bg-muted px-2 py-0.5 font-mono text-xs text-foreground">
                  {formattedAccel}
                </kbd>
              ) : (
                <span className="text-xs text-muted-foreground">
                  {t(m.shortcutDisabled)}
                </span>
              )}
              <Button
                disabled={saving}
                onClick={() => {
                  setError(null);
                  setRecording((prev) => !prev);
                }}
                size="compact"
                tone="secondary"
              >
                {recording ? t(m.shortcutCancel) : t(m.shortcutChange)}
              </Button>
              {isCustomAccel ? (
                <Button
                  data-voice-risk="confirm"
                  disabled={saving}
                  onClick={() => {
                    setRecording(false);
                    void applyPatch({ shortcut: defaultAccel, enabled: true });
                  }}
                  size="compact"
                  tone="ghost"
                >
                  {t(m.shortcutReset)}
                </Button>
              ) : null}
            </div>
          </div>

          {recording ? (
            <p className="mt-2.5 text-xs text-muted-foreground" role="status">
              {t(m.shortcutRecordPrompt)}
            </p>
          ) : null}

          {hasShortcutConflict ? (
            <p
              className="mt-2.5 rounded-lg border border-(--app-status-warning-border) bg-(--app-status-warning-surface) px-3 py-2 text-xs text-foreground"
              role="alert"
            >
              {shortcutError || t(m.shortcutConflict)}
            </p>
          ) : null}
        </div>

        {/* Include cropped screenshot */}
        <div className="flex flex-wrap items-center justify-between gap-3 py-4">
          <div className="min-w-0 flex-1">
            <p className="text-sm text-foreground">
              {t(m.includeScreenshotLabel)}
            </p>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {t(m.includeScreenshotDescription)}
            </p>
          </div>
          <SwitchToggle
            ariaLabel={t(m.includeScreenshotLabel)}
            checked={settings.includeScreenshot}
            disabled={saving}
            onToggle={() =>
              void applyPatch({
                includeScreenshot: !settings.includeScreenshot,
              })
            }
          />
        </div>

        {/* Include surrounding app context */}
        <div className="flex flex-wrap items-center justify-between gap-3 py-4">
          <div className="min-w-0 flex-1">
            <p className="text-sm text-foreground">
              {t(m.includeSurroundingLabel)}
            </p>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {t(m.includeSurroundingDescription)}
            </p>
          </div>
          <SwitchToggle
            ariaLabel={t(m.includeSurroundingLabel)}
            checked={settings.includeSurroundingContext}
            disabled={saving}
            onToggle={() =>
              void applyPatch({
                includeSurroundingContext: !settings.includeSurroundingContext,
              })
            }
          />
        </div>

        {/* Default target Agent */}
        <div className="flex flex-wrap items-center justify-between gap-3 py-4">
          <div className="min-w-0 flex-1">
            <label
              className="text-sm text-foreground"
              htmlFor="point-chat-default-agent"
            >
              {t(m.defaultAgentLabel)}
            </label>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {t(m.defaultAgentDescription)}
            </p>
          </div>
          <Select
            aria-label={t(m.defaultAgentLabel)}
            className="h-9 shrink-0 rounded-lg border border-input bg-background px-2.5 text-sm hover:border-border-hover hover:bg-accent focus-visible:border-foreground/70 aria-expanded:border-foreground/70 aria-expanded:bg-accent sm:min-w-44"
            disabled={saving}
            id="point-chat-default-agent"
            onValueChange={(next) => {
              setRecording(false);
              void applyPatch({
                defaultAgentActorId: next,
              });
            }}
            value={selectedAgentValue}
            variant="field"
          >
            <SelectItem value={DEFAULT_AGENT_VALUE}>
              {t(m.defaultAgentAnotherMe)}
            </SelectItem>
            {otherAgents.map((agent) => (
              <SelectItem key={agent.actorId} value={agent.actorId}>
                {agent.displayName}
              </SelectItem>
            ))}
          </Select>
        </div>

        {/* Live macOS Permissions Strip */}
        {permissionsBridge?.getOverview ? (
          <div className="pt-4" data-testid="point-chat-permissions-strip">
            <div className="flex items-center justify-between gap-2">
              <h3 className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                <Icon icon={Shield01Icon} size={14} />
                <span>{t(m.permissionsHeading)}</span>
              </h3>
              <Button
                disabled={permBusy}
                onClick={() => void refreshPermissions()}
                size="compact"
                tone="ghost"
              >
                <Icon icon={RefreshIcon} size={12} />
                <span>{t(m.permissionsRefresh)}</span>
              </Button>
            </div>

            <div className="mt-1 divide-y divide-border">
              {renderPermissionRow(
                accessibilityPerm,
                t(m.permissionAccessibility),
                t(m.permissionAccessibilityHint),
                "accessibility",
              )}
              {renderPermissionRow(
                screenRecPerm,
                t(m.permissionScreenRecording),
                t(m.permissionScreenRecordingHint),
                "screen_recording",
              )}
            </div>
          </div>
        ) : null}
      </div>

      {error ? (
        <p
          className="mt-3 break-words text-xs text-(--app-status-danger-text)"
          role="alert"
        >
          {error}
        </p>
      ) : null}
    </section>
  );
}
