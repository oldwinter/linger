import {
  ArrowExpand01Icon,
  ArrowTurnBackwardIcon,
  Attachment01Icon,
  Cancel01Icon,
  File01Icon,
  FileEditIcon,
  LaptopIcon,
  PlusSignIcon,
  Shield01Icon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  SparklesIcon,
  Tick02Icon,
  UserGroupIcon,
} from "@hugeicons/core-free-icons";

import {
  ActionMenu,
  type ActionMenuItem,
  type MenuSection,
} from "@/components/ui/action-menu";
import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { composerArbiterMessages as m } from "./composer-arbiter-lingerx/composer-arbiter-lingerx.messages";

export interface ComposerPlusMenuComputerOption {
  readonly id: string;
  readonly label: string;
  readonly shortId: string;
  readonly online: boolean;
  readonly selected: boolean;
  readonly onSelect: () => void;
}

export interface ComposerPlusMenuComputerConfig {
  readonly automaticLabel: string;
  readonly offlineLabel: string;
  readonly onlineLabel: string;
  readonly selectedId?: string;
  readonly selectedLabel?: string;
  readonly items: readonly ComposerPlusMenuComputerOption[];
  readonly onSelectAutomatic: () => void;
}

export interface ComposerPlusMenuPrivacyConfig {
  readonly available: boolean;
  readonly attention: boolean;
  readonly isDirect: boolean;
  readonly isPaused: boolean;
  readonly isStrict: boolean;
  readonly onOpen: () => void;
}

export interface ComposerPlusMenuPromptOptimizeConfig {
  readonly available: boolean;
  readonly canUndo: boolean;
  readonly disabled: boolean;
  readonly hasDraft: boolean;
  readonly optimizing: boolean;
  readonly onOptimize: () => void;
  readonly onUndo: () => void;
}

export interface ComposerPlusMenuLingerxProps {
  readonly computer?: ComposerPlusMenuComputerConfig;
  readonly disabled?: boolean;
  readonly expandWritingDisabled?: boolean;
  readonly extraSection?: MenuSection;
  readonly onAttachFiles?: () => void;
  readonly onExpandWriting?: () => void;
  readonly onOpenJury?: () => void;
  readonly onOpenTemplates?: () => void;
  readonly onReferenceDocument?: () => void;
  readonly privacy?: ComposerPlusMenuPrivacyConfig;
  readonly promptOptimize?: ComposerPlusMenuPromptOptimizeConfig;
}

/**
 * Unified `+` composer menu consolidating secondary attachments, document
 * references, templates, target computer selection, privacy shield / jury,
 * fullscreen expand writing, and prompt optimization into one calm entry point.
 */
export function ComposerPlusMenuLingerx({
  computer,
  disabled = false,
  expandWritingDisabled = false,
  extraSection,
  onAttachFiles,
  onExpandWriting,
  onOpenJury,
  onOpenTemplates,
  onReferenceDocument,
  privacy,
  promptOptimize,
}: ComposerPlusMenuLingerxProps) {
  const t = useT();
  const checkIcon = <Icon icon={Tick02Icon} size={14} />;

  const insertItems: ActionMenuItem[] = [
    ...(onAttachFiles
      ? [
          {
            disabled,
            icon: <Icon icon={Attachment01Icon} size={14} />,
            id: "composer-plus-upload",
            label: t(m.plusMenuUploadFiles),
            onSelect: onAttachFiles,
          },
        ]
      : []),
    ...(onReferenceDocument
      ? [
          {
            disabled,
            icon: <Icon icon={File01Icon} size={14} />,
            id: "composer-plus-reference-doc",
            label: t(m.plusMenuReferenceDoc),
            onSelect: onReferenceDocument,
            shortcut: "@",
          },
        ]
      : []),
    ...(onOpenTemplates
      ? [
          {
            disabled,
            icon: <Icon icon={FileEditIcon} size={14} />,
            id: "composer-plus-templates",
            label: t(m.plusMenuTemplates),
            onSelect: onOpenTemplates,
            shortcut: "/",
          },
        ]
      : []),
  ];

  const computerChildren: ActionMenuItem[] =
    computer && (computer.selectedId || computer.items.length > 0)
      ? [
          {
            checked: !computer.selectedId,
            id: "composer-plus-computer-auto",
            label: computer.automaticLabel,
            onSelect: computer.onSelectAutomatic,
            trailing: !computer.selectedId ? checkIcon : undefined,
          },
          ...computer.items.map((item) => ({
            ariaLabel: [item.label, item.shortId].filter(Boolean).join(" · "),
            checked: item.selected,
            dataAttributes: { "data-computer-option": item.id },
            description: [
              item.shortId,
              item.online ? computer.onlineLabel : computer.offlineLabel,
            ]
              .filter(Boolean)
              .join(" · "),
            descriptionTone: item.online ? ("success" as const) : undefined,
            icon: <Icon icon={LaptopIcon} size={14} />,
            id: `composer-plus-computer-${item.id}`,
            label: item.label,
            onSelect: item.onSelect,
            title: item.id,
            trailing: item.selected ? checkIcon : undefined,
          })),
        ]
      : [];

  const privacyHint = privacy?.attention
    ? t(m.plusMenuPrivacyAttentionHint)
    : privacy?.isPaused
      ? t(m.plusMenuPrivacyPausedHint)
      : privacy?.isStrict
        ? t(m.plusMenuPrivacyActiveHint)
        : undefined;

  const controlsItems: ActionMenuItem[] = [
    ...(computerChildren.length > 0
      ? [
          {
            children: computerChildren,
            description: computer?.selectedLabel,
            icon: <Icon icon={LaptopIcon} size={14} />,
            id: "composer-plus-target-computer",
            label: t(m.plusMenuTargetComputer),
          },
        ]
      : []),
    ...(privacy?.available
      ? [
          {
            description: privacyHint,
            icon: (
              <Icon
                icon={
                  privacy.attention
                    ? ShieldAlertIcon
                    : privacy.isStrict
                      ? ShieldCheckIcon
                      : Shield01Icon
                }
                size={14}
              />
            ),
            id: "composer-plus-privacy-shield",
            label: t(m.plusMenuPrivacyShield),
            onSelect: privacy.onOpen,
          },
        ]
      : []),
    ...(onOpenJury
      ? [
          {
            disabled,
            icon: <Icon icon={UserGroupIcon} size={14} />,
            id: "composer-plus-local-jury",
            label: t(m.plusMenuLocalJury),
            onSelect: onOpenJury,
          },
        ]
      : []),
    ...(onExpandWriting
      ? [
          {
            disabled: disabled || expandWritingDisabled,
            icon: <Icon icon={ArrowExpand01Icon} size={14} />,
            id: "composer-plus-expand-writing",
            label: t(m.plusMenuExpandWriting),
            onSelect: onExpandWriting,
          },
        ]
      : []),
    ...(promptOptimize?.available
      ? [
          {
            disabled:
              !promptOptimize.optimizing &&
              (disabled || promptOptimize.disabled || !promptOptimize.hasDraft),
            icon: <Icon icon={SparklesIcon} size={14} />,
            id: "composer-plus-optimize-prompt",
            label: t(m.plusMenuOptimizePrompt),
            onSelect: promptOptimize.onOptimize,
          },
          ...(promptOptimize.canUndo && !promptOptimize.optimizing
            ? [
                {
                  disabled: disabled || promptOptimize.disabled,
                  icon: <Icon icon={ArrowTurnBackwardIcon} size={14} />,
                  id: "composer-plus-undo-optimize",
                  label: t(m.plusMenuUndoOptimize),
                  onSelect: promptOptimize.onUndo,
                },
              ]
            : []),
        ]
      : []),
  ];

  const sections: MenuSection[] = [
    ...(insertItems.length > 0
      ? [{ items: insertItems, label: t(m.plusMenuInsertSection) }]
      : []),
    ...(controlsItems.length > 0
      ? [{ items: controlsItems, label: t(m.plusMenuControlsSection) }]
      : []),
    ...(extraSection && extraSection.items.length > 0 ? [extraSection] : []),
  ];

  if (disabled) {
    return (
      <button
        aria-label={t(m.plusMenuAria)}
        className="composer-attach-button relative inline-flex size-8 shrink-0 items-center justify-center rounded-full text-app-muted opacity-50"
        data-testid="composer-plus-menu-trigger"
        disabled
        title={t(m.plusMenuAria)}
        type="button"
      >
        <Icon icon={PlusSignIcon} size={16} />
      </button>
    );
  }

  return (
    <ActionMenu
      buttonClassName="composer-attach-button relative inline-flex size-8 shrink-0 items-center justify-center rounded-full text-app-muted transition-colors duration-150 hover:bg-[var(--composer-action-hover)] hover:text-app-ink aria-expanded:bg-[var(--composer-action-hover)] aria-expanded:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus motion-reduce:transition-none"
      label={t(m.plusMenuAria)}
      menuClassName="app-popover-card fixed z-[100] w-[264px] p-1"
      placement="top-start"
      sections={sections}
      trigger={<Icon icon={PlusSignIcon} size={16} />}
      triggerTestId="composer-plus-menu-trigger"
    />
  );
}

export interface ComposerActiveSelectionChipsProps {
  readonly privacyChip?: {
    readonly label: string;
    readonly tone: "default" | "warning" | "danger" | "success";
    readonly onOpen: () => void;
  };
  readonly promptOptimizeUndo?: {
    readonly disabled?: boolean;
    readonly onUndo: () => void;
  };
  readonly targetComputer?: {
    readonly blocked?: boolean;
    readonly id: string;
    readonly label: string;
    readonly shortId?: string;
    readonly onClear: () => void;
    readonly onOpen?: () => void;
  };
}

/**
 * Compact removable chips rendered along the top strip inside the composer
 * whenever a non-default target computer, privacy override, or undoable polish
 * is active, keeping the 36px bottom bar strictly calm at rest.
 */
export function ComposerActiveSelectionChips({
  privacyChip,
  promptOptimizeUndo,
  targetComputer,
}: ComposerActiveSelectionChipsProps) {
  const t = useT();
  if (!targetComputer && !privacyChip && !promptOptimizeUndo) {
    return null;
  }

  return (
    <div
      aria-label={t(m.activeSelectionsRegion)}
      className="mb-1.5 flex flex-wrap items-center gap-1.5 px-1"
      data-testid="composer-active-selection-chips"
    >
      {targetComputer ? (
        <span
          className={cn(
            "inline-flex h-6 max-w-full items-center gap-1 rounded-full border px-2 text-[11px] font-medium leading-none",
            targetComputer.blocked
              ? "border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] text-[var(--app-status-warning-text)]"
              : "border-app-border/80 bg-app-surface-soft text-app-ink",
          )}
          data-testid="composer-active-computer-chip"
          title={targetComputer.id}
        >
          <Icon className="shrink-0" icon={LaptopIcon} size={12} />
          <span className="max-w-36 truncate">{targetComputer.label}</span>
          {targetComputer.shortId ? (
            <span className="shrink-0 text-app-muted tabular-nums">
              {targetComputer.shortId}
            </span>
          ) : null}
          <button
            aria-label={t(m.clearTargetComputer)}
            className="inline-flex size-4 shrink-0 items-center justify-center rounded-full text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
            data-testid="composer-active-computer-chip-clear"
            onClick={targetComputer.onClear}
            type="button"
          >
            <Icon icon={Cancel01Icon} size={10} />
          </button>
        </span>
      ) : null}

      {privacyChip ? (
        <button
          aria-label={t(m.openPrivacyShieldChip)}
          className={cn(
            "inline-flex h-6 max-w-full items-center gap-1 rounded-full border px-2 text-[11px] font-medium leading-none transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus",
            privacyChip.tone === "danger"
              ? "border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)] text-[var(--app-status-danger-text)]"
              : privacyChip.tone === "warning"
                ? "border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] text-[var(--app-status-warning-text)]"
                : privacyChip.tone === "success"
                  ? "border-[var(--app-status-success-border)] bg-[var(--app-status-success-surface)] text-[var(--app-status-success-text)]"
                  : "border-app-border/80 bg-app-surface-soft text-app-ink hover:bg-app-hover",
          )}
          data-testid="composer-active-privacy-chip"
          onClick={privacyChip.onOpen}
          type="button"
        >
          <Icon
            className="shrink-0"
            icon={
              privacyChip.tone === "danger" || privacyChip.tone === "warning"
                ? ShieldAlertIcon
                : ShieldCheckIcon
            }
            size={12}
          />
          <span className="truncate">{privacyChip.label}</span>
        </button>
      ) : null}

      {promptOptimizeUndo ? (
        <button
          aria-label={t(m.plusMenuUndoOptimize)}
          className="inline-flex h-6 shrink-0 items-center gap-1 rounded-full border border-app-border/80 bg-app-surface-soft px-2 text-[11px] font-medium leading-none text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus disabled:pointer-events-none disabled:opacity-50"
          data-testid="composer-active-undo-optimize-chip"
          disabled={promptOptimizeUndo.disabled}
          onClick={promptOptimizeUndo.onUndo}
          onMouseDown={(event) => event.preventDefault()}
          type="button"
        >
          <Icon className="shrink-0" icon={ArrowTurnBackwardIcon} size={11} />
          <span>{t(m.plusMenuUndoOptimize)}</span>
        </button>
      ) : null}
    </div>
  );
}
