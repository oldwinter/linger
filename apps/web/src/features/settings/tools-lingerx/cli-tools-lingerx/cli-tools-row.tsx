import {
  BookOpen01Icon,
  CloudIcon,
  CodeIcon,
  ComputerTerminal01Icon,
  Delete02Icon,
  InformationCircleIcon,
  Layers01Icon,
  RefreshIcon,
  SparklesIcon,
} from "@hugeicons/core-free-icons";
import { useRef, useState } from "react";

import { ActionMenu, type ActionMenuItem } from "@/components/ui/action-menu";
import { Button } from "@/components/ui/button";
import { Icon, type IconSvgElement } from "@/components/ui/icon";
import { Select, SelectItem } from "@/components/ui/select";
import { CopyValueButton } from "@/features/local-computer/computer-setup-instructions";
import {
  SettingRow,
  SettingsStatusBadge,
} from "@/features/settings/settings-ui";
import type { Translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";

import { cliToolsMessages as m } from "../cli-tools-lingerx.messages";
import {
  COMPANION_ALL_CLI_ID,
  formatCliToolContextSummary,
  isToolReadyForAgents,
  resolveAllowlistedLoginCommand,
  type CliToolCategory,
  type CliToolEntry,
  type CliToolInstallerPreference,
  type CliToolJobAction,
} from "./cli-tools-queries";

const CLI_TOOL_MUTATION_VOICE_RISK = "never" as const;

const TOOL_DESCRIPTION_MESSAGES: Readonly<Record<string, Message<string>>> = {
  gh: m.toolDescGh,
  linear: m.toolDescLinear,
  glab: m.toolDescGlab,
  obsidian: m.toolDescObsidian,
  opencli: m.toolDescOpencli,
  rg: m.toolDescRg,
  fd: m.toolDescFd,
  yq: m.toolDescYq,
  uv: m.toolDescUv,
  just: m.toolDescJust,
  rclone: m.toolDescRclone,
  vercel: m.toolDescVercel,
  wrangler: m.toolDescWrangler,
  railway: m.toolDescRailway,
  netlify: m.toolDescNetlify,
  aws: m.toolDescAws,
  docker: m.toolDescDocker,
  kubectl: m.toolDescKubectl,
  [COMPANION_ALL_CLI_ID]: m.toolDescAllCli,
};

function toolCategoryIcon(
  toolId: string,
  category: CliToolCategory,
): IconSvgElement {
  if (toolId === COMPANION_ALL_CLI_ID) return SparklesIcon;
  switch (category) {
    case "code":
      return CodeIcon;
    case "knowledge":
      return BookOpen01Icon;
    case "cloud":
      return CloudIcon;
    case "infra":
      return Layers01Icon;
  }
}

function getBlockedReasonText(
  tool: CliToolEntry,
  airgapEnabled: boolean,
  t: Translate,
): string | undefined {
  if (airgapEnabled || tool.install_blocked_reason === "airgap") {
    return t(m.blockedAirgapReason);
  }
  if (tool.install_blocked_reason === "unsupported_os") {
    return t(m.blockedUnsupportedOsReason);
  }
  if (
    tool.install_blocked_reason === "missing_installer" ||
    !tool.can_install
  ) {
    return t(m.blockedMissingInstallerReason);
  }
  return undefined;
}

function getStatusBadge(
  tool: CliToolEntry,
  isActiveJob: boolean,
  t: Translate,
): {
  readonly label: string;
  readonly tone: "neutral" | "warning" | "danger";
} {
  if (isActiveJob) {
    return { label: t(m.statusRunning), tone: "neutral" };
  }
  if (!tool.installed) {
    return { label: t(m.statusNotInstalled), tone: "neutral" };
  }
  if (tool.sandbox_reachability === "host_only_keychain") {
    return { label: t(m.statusKeychainOnly), tone: "warning" };
  }
  if (tool.sandbox_reachability === "host_only_sandbox_denied") {
    return { label: t(m.statusHostOnly), tone: "neutral" };
  }
  if (tool.auth_state === "airgap_skipped") {
    return { label: t(m.statusAirgapLocal), tone: "neutral" };
  }
  if (tool.auth_state === "logged_out") {
    return { label: t(m.statusSignInNeeded), tone: "warning" };
  }
  if (isToolReadyForAgents(tool)) {
    return { label: t(m.statusReady), tone: "neutral" };
  }
  return { label: t(m.statusUnknown), tone: "neutral" };
}

export interface CliToolsRowProps {
  readonly tool: CliToolEntry;
  readonly isEngineeringMode: boolean;
  readonly airgapEnabled: boolean;
  readonly herdrOnline: boolean;
  readonly isActiveJob: boolean;
  readonly startingAction: CliToolJobAction | null;
  readonly launchingTerminal: boolean;
  readonly selectedInstaller: CliToolInstallerPreference;
  readonly onSelectInstaller: (
    toolId: string,
    installer: CliToolInstallerPreference,
  ) => void;
  readonly onStartJob: (
    tool: CliToolEntry,
    action: CliToolJobAction,
    installer?: CliToolInstallerPreference,
  ) => void;
  readonly onViewLog: (tool: CliToolEntry) => void;
  readonly onCancelJob: (tool: CliToolEntry) => void;
  readonly onRequestUninstall: (tool: CliToolEntry) => void;
  readonly onRecheck: () => void;
  readonly onSignInInTerminal: (tool: CliToolEntry, command: string) => void;
}

export function CliToolsRow({
  tool,
  isEngineeringMode,
  airgapEnabled,
  herdrOnline,
  isActiveJob,
  startingAction,
  launchingTerminal,
  selectedInstaller,
  onSelectInstaller,
  onStartJob,
  onViewLog,
  onCancelJob,
  onRequestUninstall,
  onRecheck,
  onSignInInTerminal,
}: CliToolsRowProps) {
  const t = useT();
  const commandRef = useRef<HTMLElement>(null);
  const [keychainWhyOpen, setKeychainWhyOpen] = useState(false);

  const badge = getStatusBadge(tool, isActiveJob, t);
  const blockedReason = getBlockedReasonText(tool, airgapEnabled, t);
  const mutationBlocked = Boolean(blockedReason);
  const contextSummary = formatCliToolContextSummary(tool.current_context);
  const descriptionMsg = TOOL_DESCRIPTION_MESSAGES[tool.id];
  const descriptionText = descriptionMsg ? t(descriptionMsg) : tool.binary;

  const isKeychainOnly =
    tool.installed && tool.sandbox_reachability === "host_only_keychain";
  const isHostOnly =
    tool.installed && tool.sandbox_reachability === "host_only_sandbox_denied";
  const isLoggedOut =
    tool.installed && tool.auth_state === "logged_out" && !isKeychainOnly;
  const isAirgapSkipped =
    tool.installed && tool.auth_state === "airgap_skipped";

  const copyableLoginCommand = isKeychainOnly
    ? resolveAllowlistedLoginCommand(tool, { preferSandbox: true })
    : isLoggedOut
      ? resolveAllowlistedLoginCommand(tool, { preferSandbox: false })
      : null;

  const showInstallerPicker =
    isEngineeringMode &&
    !tool.installed &&
    !isActiveJob &&
    tool.supported_installers.length > 1;

  const overflowItems: ActionMenuItem[] = tool.installed
    ? [
        {
          id: "upgrade",
          label: t(m.upgradeAction),
          disabled: mutationBlocked || isActiveJob || startingAction !== null,
          title: blockedReason,
          voiceRisk: "never",
          onSelect: () => onStartJob(tool, "upgrade", selectedInstaller),
        },
        {
          id: "recheck",
          label: t(m.recheckAction),
          icon: <Icon icon={RefreshIcon} size={14} />,
          disabled: isActiveJob,
          onSelect: () => onRecheck(),
        },
        {
          id: "uninstall",
          label: t(m.uninstallAction),
          icon: <Icon icon={Delete02Icon} size={14} />,
          danger: true,
          separatorBefore: true,
          disabled: airgapEnabled || isActiveJob || startingAction !== null,
          title: airgapEnabled ? t(m.blockedAirgapReason) : undefined,
          voiceRisk: CLI_TOOL_MUTATION_VOICE_RISK,
          onSelect: () => onRequestUninstall(tool),
        },
      ]
    : [];

  const footer = (() => {
    if (isKeychainOnly) {
      return (
        <div
          className="mt-2.5 space-y-2 rounded-xl border border-border/70 bg-muted/50 px-3 py-2.5 text-xs"
          data-testid={`cli-tool-keychain-note-${tool.id}`}
        >
          <div className="flex flex-wrap items-start justify-between gap-2">
            <p className="min-w-0 flex-1 text-muted-foreground [overflow-wrap:anywhere]">
              {t(m.keychainExplainSummary)}
            </p>
            <button
              aria-expanded={keychainWhyOpen}
              className="inline-flex shrink-0 items-center gap-1 text-xs font-medium text-foreground/80 transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => setKeychainWhyOpen((open) => !open)}
              type="button"
            >
              <Icon icon={InformationCircleIcon} size={13} />
              <span>
                {t(
                  keychainWhyOpen
                    ? m.keychainExplainToggleCollapse
                    : m.keychainExplainToggleShow,
                )}
              </span>
            </button>
          </div>
          {copyableLoginCommand ? (
            <div className="space-y-1">
              {keychainWhyOpen ? (
                <p className="text-muted-foreground">
                  {t(m.keychainExplainActionHint)}
                </p>
              ) : null}
              <div className="flex items-center justify-between gap-2 rounded-lg border border-border bg-background px-2.5 py-1.5">
                <code
                  className="min-w-0 flex-1 font-mono text-xs text-foreground [overflow-wrap:anywhere]"
                  data-testid={`cli-tool-sandbox-login-cmd-${tool.id}`}
                  ref={commandRef}
                >
                  {copyableLoginCommand}
                </code>
                <CopyValueButton
                  selectionTargetRef={commandRef}
                  value={copyableLoginCommand}
                />
              </div>
            </div>
          ) : null}
        </div>
      );
    }

    if (isHostOnly) {
      return (
        <div
          className="mt-2.5 space-y-2 rounded-xl border border-border/70 bg-muted/50 px-3 py-2 text-xs"
          data-testid={`cli-tool-host-only-note-${tool.id}`}
        >
          <p className="text-muted-foreground [overflow-wrap:anywhere]">
            {t(m.hostOnlyExplain)}
          </p>
          {isLoggedOut && copyableLoginCommand ? (
            <div className="space-y-1">
              <p className="text-muted-foreground">{t(m.signInCommandHint)}</p>
              <div className="flex items-center justify-between gap-2 rounded-lg border border-border bg-background px-2.5 py-1.5">
                <code
                  className="min-w-0 flex-1 font-mono text-xs text-foreground [overflow-wrap:anywhere]"
                  data-testid={`cli-tool-login-cmd-${tool.id}`}
                  ref={commandRef}
                >
                  {copyableLoginCommand}
                </code>
                <CopyValueButton
                  selectionTargetRef={commandRef}
                  value={copyableLoginCommand}
                />
              </div>
            </div>
          ) : null}
        </div>
      );
    }

    if (isLoggedOut && copyableLoginCommand) {
      return (
        <div
          className="mt-2.5 space-y-1 rounded-xl border border-border/70 bg-muted/50 px-3 py-2 text-xs"
          data-testid={`cli-tool-login-note-${tool.id}`}
        >
          <p className="text-muted-foreground">{t(m.signInCommandHint)}</p>
          <div className="flex items-center justify-between gap-2 rounded-lg border border-border bg-background px-2.5 py-1.5">
            <code
              className="min-w-0 flex-1 font-mono text-xs text-foreground [overflow-wrap:anywhere]"
              data-testid={`cli-tool-login-cmd-${tool.id}`}
              ref={commandRef}
            >
              {copyableLoginCommand}
            </code>
            <CopyValueButton
              selectionTargetRef={commandRef}
              value={copyableLoginCommand}
            />
          </div>
        </div>
      );
    }

    if (isAirgapSkipped) {
      return (
        <p
          className="mt-2 text-xs text-muted-foreground [overflow-wrap:anywhere]"
          data-testid={`cli-tool-airgap-note-${tool.id}`}
        >
          {t(m.airgapSkippedExplain)}
        </p>
      );
    }

    if (tool.id === "obsidian" && !tool.installed) {
      return (
        <p className="mt-2 text-xs text-muted-foreground [overflow-wrap:anywhere]">
          {t(m.obsidianRegisterHint)}
        </p>
      );
    }

    return undefined;
  })();

  return (
    <SettingRow
      data-testid={`cli-tool-row-${tool.id}`}
      description={
        <span className="flex flex-col gap-1">
          <span>{descriptionText}</span>
          {tool.installed && contextSummary ? (
            <span
              className="inline-flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground"
              data-testid={`cli-tool-context-${tool.id}`}
            >
              <span className="font-mono">{contextSummary}</span>
              {tool.context_source === "all_cli" ? (
                <span
                  className="inline-flex items-center rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground"
                  data-testid={`cli-tool-context-source-all-cli-${tool.id}`}
                >
                  {t(m.contextEnrichedTag)}
                </span>
              ) : null}
            </span>
          ) : null}
          {isEngineeringMode && tool.installed && tool.binary_path ? (
            <span className="font-mono text-xs text-muted-foreground/80 [overflow-wrap:anywhere]">
              {tool.binary_path}
            </span>
          ) : null}
        </span>
      }
      footer={footer}
      label={
        <span className="flex flex-wrap items-center gap-2">
          <span>{tool.display_name}</span>
          {tool.installed && tool.version ? (
            <span className="font-mono text-xs font-normal text-muted-foreground tabular-nums">
              {tool.version}
            </span>
          ) : null}
          <SettingsStatusBadge
            data-testid={`cli-tool-status-${tool.id}`}
            tone={badge.tone}
          >
            {badge.label}
          </SettingsStatusBadge>
        </span>
      }
      leading={
        <span className="flex size-8 items-center justify-center rounded-lg bg-muted/65 text-foreground/80">
          <Icon icon={toolCategoryIcon(tool.id, tool.category)} size={16} />
        </span>
      }
    >
      <div className="flex flex-wrap items-center gap-2">
        {isActiveJob ? (
          <>
            <Button
              data-testid={`cli-tool-view-log-${tool.id}`}
              onClick={() => onViewLog(tool)}
              size="compact"
              tone="secondary"
              type="button"
            >
              {t(m.viewLogAction)}
            </Button>
            <Button
              data-testid={`cli-tool-cancel-${tool.id}`}
              data-voice-risk="never"
              onClick={() => onCancelJob(tool)}
              size="compact"
              tone="danger"
              type="button"
            >
              {t(m.cancelJobAction)}
            </Button>
          </>
        ) : !tool.installed ? (
          <>
            {showInstallerPicker ? (
              <div data-testid={`cli-tool-installer-${tool.id}`}>
                <Select
                  aria-label={`${tool.display_name} ${t(m.installerLabel)}`}
                  disabled={mutationBlocked || startingAction !== null}
                  onValueChange={(value) =>
                    onSelectInstaller(
                      tool.id,
                      value as CliToolInstallerPreference,
                    )
                  }
                  value={selectedInstaller}
                  variant="pill"
                >
                  <SelectItem value="auto">{t(m.installerAuto)}</SelectItem>
                  {tool.supported_installers.includes("brew") ? (
                    <SelectItem value="brew">{t(m.installerBrew)}</SelectItem>
                  ) : null}
                  {tool.supported_installers.includes("npm") ? (
                    <SelectItem value="npm">{t(m.installerNpm)}</SelectItem>
                  ) : null}
                </Select>
              </div>
            ) : null}
            <Button
              data-testid={`cli-tool-install-${tool.id}`}
              data-voice-risk="never"
              disabled={mutationBlocked || startingAction !== null}
              loading={startingAction === "install"}
              onClick={() =>
                onStartJob(
                  tool,
                  "install",
                  showInstallerPicker ? selectedInstaller : "auto",
                )
              }
              size="compact"
              title={blockedReason}
              tone="secondary"
              type="button"
            >
              {t(m.installAction)}
            </Button>
          </>
        ) : (
          <>
            {herdrOnline && copyableLoginCommand ? (
              <Button
                data-testid={`cli-tool-terminal-login-${tool.id}`}
                data-voice-risk="never"
                disabled={launchingTerminal}
                loading={launchingTerminal}
                onClick={() => onSignInInTerminal(tool, copyableLoginCommand)}
                size="compact"
                tone="secondary"
                type="button"
              >
                <Icon icon={ComputerTerminal01Icon} size={14} />
                <span>
                  {t(
                    launchingTerminal
                      ? m.launchingTerminalAction
                      : m.signInTerminalAction,
                  )}
                </span>
              </Button>
            ) : null}
            {isEngineeringMode && overflowItems.length > 0 ? (
              <ActionMenu
                items={overflowItems}
                label={t(m.moreActionsAria, { name: tool.display_name })}
                triggerTestId={`cli-tool-more-${tool.id}`}
              />
            ) : null}
          </>
        )}
      </div>
    </SettingRow>
  );
}
