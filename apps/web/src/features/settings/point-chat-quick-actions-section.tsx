import {
  Add01Icon,
  ArrowDown01Icon,
  ArrowUp01Icon,
  Delete02Icon,
  Edit02Icon,
  RefreshIcon,
  SparklesIcon,
} from "@hugeicons/core-free-icons";
import { useState } from "react";

import type {
  DesktopPointChatQuickAction,
  DesktopPointChatQuickActionIcon,
  DesktopPointChatQuickActionSubmitMode,
  DesktopPointChatReasoningEffort,
} from "@/app/desktop-shell";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Select, SelectItem } from "@/components/ui/select";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";
import { uxA11yW1Messages as a11y } from "@/i18n/ux-a11y-w1.messages";
import { cn } from "@/lib/cn";

import {
  QUICK_ACTION_ICON_MAP,
  resolveQuickActionLabel,
  resolveQuickActionPrompt,
} from "./point-chat-icons";
import { pointChatSettingsMessages as m } from "./point-chat-settings.messages";
import {
  createSafeItemId,
  DEFAULT_POINT_CHAT_QUICK_ACTIONS,
  POINT_CHAT_MAX_ACTION_LABEL_CHARS,
  POINT_CHAT_MAX_ACTION_PROMPT_CHARS,
  POINT_CHAT_MAX_QUICK_ACTIONS,
  POINT_CHAT_QUICK_ACTION_ICONS,
  resolveStrictPointChatAgent,
  type PointChatAgentOption,
} from "./point-chat-settings-model";
import { SettingRow, SettingsCard, SettingsSection } from "./settings-ui";

const FOLLOW_DEFAULT_SENTINEL = "__follow_default__";

const QUICK_ACTION_ICON_LABELS: Readonly<
  Record<DesktopPointChatQuickActionIcon, Message<string>>
> = {
  sparkles: a11y.pointChatIconSparkles,
  list: a11y.pointChatIconList,
  translate: a11y.pointChatIconTranslate,
  wrench: a11y.pointChatIconWrench,
  copy: a11y.pointChatIconCopy,
  note: a11y.pointChatIconNote,
  code: a11y.pointChatIconCode,
  search: a11y.pointChatIconSearch,
  shield: a11y.pointChatIconShield,
  bolt: a11y.pointChatIconBolt,
};

interface EditorDraft {
  readonly mode: "new" | "edit";
  readonly actionId?: string;
  readonly builtIn: boolean;
  readonly kind: DesktopPointChatQuickAction["kind"];
  readonly label: string;
  readonly icon: DesktopPointChatQuickActionIcon;
  readonly prompt: string;
  readonly submitMode: DesktopPointChatQuickActionSubmitMode;
  readonly targetAgentActorId: string;
  readonly reasoningEffort: string;
}

export interface PointChatQuickActionsSectionProps {
  readonly actions: readonly DesktopPointChatQuickAction[];
  readonly smartOrdering: boolean;
  readonly agents: readonly PointChatAgentOption[];
  readonly agentsLoaded?: boolean;
  readonly saving: boolean;
  readonly onUpdateActions: (
    next: readonly DesktopPointChatQuickAction[],
  ) => Promise<boolean> | boolean | void;
  readonly onToggleSmartOrdering: (next: boolean) => void;
}

export function PointChatQuickActionsSection({
  actions,
  smartOrdering,
  agents,
  agentsLoaded = false,
  saving,
  onUpdateActions,
  onToggleSmartOrdering,
}: PointChatQuickActionsSectionProps) {
  const t = useT();
  const [editor, setEditor] = useState<EditorDraft | null>(null);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [confirmingReset, setConfirmingReset] = useState(false);
  const [dragIndex, setDragIndex] = useState<number | null>(null);

  const atLimit = actions.length >= POINT_CHAT_MAX_QUICK_ACTIONS;

  function openNewEditor() {
    setValidationError(null);
    setConfirmingReset(false);
    setEditor({
      mode: "new",
      builtIn: false,
      kind: "prompt",
      label: "",
      icon: "sparkles",
      prompt: "",
      submitMode: "send",
      targetAgentActorId: FOLLOW_DEFAULT_SENTINEL,
      reasoningEffort: FOLLOW_DEFAULT_SENTINEL,
    });
  }

  function openEditEditor(action: DesktopPointChatQuickAction) {
    setValidationError(null);
    setConfirmingReset(false);
    setEditor({
      mode: "edit",
      actionId: action.id,
      builtIn: Boolean(action.builtIn),
      kind: action.kind,
      label: resolveQuickActionLabel(action, t),
      icon: action.icon,
      prompt:
        action.kind === "prompt" ? resolveQuickActionPrompt(action, t) : "",
      submitMode: action.submitMode ?? "send",
      targetAgentActorId: action.targetAgentActorId || FOLLOW_DEFAULT_SENTINEL,
      reasoningEffort: action.reasoningEffort || FOLLOW_DEFAULT_SENTINEL,
    });
  }

  async function handleSaveEditor() {
    if (!editor) return;
    const trimmedLabel = editor.label
      .trim()
      .slice(0, POINT_CHAT_MAX_ACTION_LABEL_CHARS);
    const trimmedPrompt = editor.prompt
      .trim()
      .slice(0, POINT_CHAT_MAX_ACTION_PROMPT_CHARS);

    if (!editor.builtIn && !trimmedLabel) {
      setValidationError(t(m.actionValidationNameRequired));
      return;
    }
    if (!editor.builtIn && editor.kind === "prompt" && !trimmedPrompt) {
      setValidationError(t(m.actionValidationPromptRequired));
      return;
    }

    const targetAgentActorId =
      editor.targetAgentActorId === FOLLOW_DEFAULT_SENTINEL
        ? undefined
        : editor.targetAgentActorId;
    const reasoningEffort =
      editor.reasoningEffort === FOLLOW_DEFAULT_SENTINEL
        ? undefined
        : (editor.reasoningEffort as DesktopPointChatReasoningEffort);

    if (editor.mode === "new") {
      if (atLimit) {
        setValidationError(
          t(m.actionLimitReached, { max: POINT_CHAT_MAX_QUICK_ACTIONS }),
        );
        return;
      }
      const created: DesktopPointChatQuickAction = {
        id: createSafeItemId("custom"),
        kind: "prompt",
        label: trimmedLabel,
        icon: editor.icon,
        enabled: true,
        prompt: trimmedPrompt,
        submitMode: editor.submitMode,
        ...(targetAgentActorId ? { targetAgentActorId } : {}),
        ...(reasoningEffort ? { reasoningEffort } : {}),
      };
      const saved = await onUpdateActions([...actions, created]);
      if (saved === false) {
        setValidationError(t(m.saveFailed));
        return;
      }
      setEditor(null);
      setValidationError(null);
      return;
    }

    const next = actions.map((item) => {
      if (item.id !== editor.actionId) return item;
      const defaultLabel = item.builtIn
        ? resolveQuickActionLabel({ ...item, label: "" }, t)
        : "";
      const defaultPrompt =
        item.builtIn && item.kind === "prompt"
          ? resolveQuickActionPrompt({ ...item, prompt: "" }, t)
          : "";
      const storedLabel =
        item.builtIn && (!trimmedLabel || trimmedLabel === defaultLabel)
          ? ""
          : trimmedLabel;
      const storedPrompt =
        item.kind !== "prompt"
          ? undefined
          : item.builtIn && (!trimmedPrompt || trimmedPrompt === defaultPrompt)
            ? ""
            : trimmedPrompt;
      return {
        ...item,
        label: storedLabel,
        icon: editor.icon,
        ...(item.kind === "prompt"
          ? {
              prompt: storedPrompt ?? "",
              submitMode: editor.submitMode,
            }
          : {}),
        ...(targetAgentActorId
          ? { targetAgentActorId }
          : { targetAgentActorId: undefined }),
        ...(reasoningEffort
          ? { reasoningEffort }
          : { reasoningEffort: undefined }),
      };
    });
    const cleaned = next.map((item) => {
      const out: Record<string, unknown> = {
        id: item.id,
        kind: item.kind,
        label: item.label,
        icon: item.icon,
        enabled: item.enabled,
      };
      if (item.builtIn) out.builtIn = true;
      if (item.kind === "prompt") {
        out.prompt = item.prompt ?? "";
        out.submitMode = item.submitMode ?? "send";
      }
      if (item.targetAgentActorId) {
        out.targetAgentActorId = item.targetAgentActorId;
      }
      if (item.reasoningEffort) {
        out.reasoningEffort = item.reasoningEffort;
      }
      return out as unknown as DesktopPointChatQuickAction;
    });
    const saved = await onUpdateActions(cleaned);
    if (saved === false) {
      setValidationError(t(m.saveFailed));
      return;
    }
    setEditor(null);
    setValidationError(null);
  }

  function moveAction(fromIndex: number, toIndex: number) {
    if (
      fromIndex < 0 ||
      toIndex < 0 ||
      fromIndex >= actions.length ||
      toIndex >= actions.length ||
      fromIndex === toIndex
    ) {
      return;
    }
    const copy = [...actions];
    const [moved] = copy.splice(fromIndex, 1);
    if (!moved) return;
    copy.splice(toIndex, 0, moved);
    void onUpdateActions(copy);
  }

  function toggleAction(id: string) {
    void onUpdateActions(
      actions.map((item) =>
        item.id === id ? { ...item, enabled: !item.enabled } : item,
      ),
    );
  }

  async function deleteAction(id: string) {
    const ok = await onUpdateActions(actions.filter((item) => item.id !== id));
    if (ok === false) return;
    if (editor?.actionId === id) setEditor(null);
  }

  async function handleResetDefaults() {
    const ok = await onUpdateActions(
      DEFAULT_POINT_CHAT_QUICK_ACTIONS.map((item) => ({ ...item })),
    );
    if (ok === false) return;
    setConfirmingReset(false);
    setEditor(null);
    setValidationError(null);
  }

  return (
    <SettingsSection
      actions={
        <div className="flex flex-wrap items-center gap-1.5">
          {confirmingReset ? (
            <>
              <Button
                data-testid="point-chat-reset-actions-confirm"
                data-voice-risk="confirm"
                disabled={saving}
                onClick={() => void handleResetDefaults()}
                size="compact"
                tone="danger"
              >
                {t(m.resetActionsConfirm)}
              </Button>
              <Button
                disabled={saving}
                onClick={() => setConfirmingReset(false)}
                size="compact"
                tone="ghost"
              >
                {t(m.resetActionsCancel)}
              </Button>
            </>
          ) : (
            <Button
              data-testid="point-chat-reset-actions"
              data-voice-risk="confirm"
              disabled={saving}
              onClick={() => setConfirmingReset(true)}
              size="compact"
              tone="ghost"
            >
              <Icon icon={RefreshIcon} size={13} />
              <span>{t(m.resetActions)}</span>
            </Button>
          )}
          <Button
            data-testid="point-chat-add-action"
            disabled={saving || atLimit}
            onClick={openNewEditor}
            size="compact"
            tone="secondary"
          >
            <Icon icon={Add01Icon} size={13} />
            <span>{t(m.addCustomAction)}</span>
          </Button>
        </div>
      }
      data-testid="point-chat-quick-actions-section"
      hint={t(m.quickActionsSectionHint)}
      title={t(m.quickActionsSectionTitle)}
    >
      <SettingsCard>
        <SettingRow
          description={t(m.smartOrderingDescription)}
          label={t(m.smartOrderingLabel)}
        >
          <button
            aria-checked={smartOrdering}
            aria-label={t(m.smartOrderingLabel)}
            className={cn(
              "relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition-colors",
              "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50",
              smartOrdering
                ? "border-primary bg-primary"
                : "border-border bg-muted",
            )}
            data-testid="point-chat-smart-ordering-toggle"
            disabled={saving}
            onClick={() => onToggleSmartOrdering(!smartOrdering)}
            role="switch"
            type="button"
          >
            <span
              aria-hidden="true"
              className={cn(
                "pointer-events-none block size-3.5 rounded-full bg-background shadow-xs transition-transform",
                smartOrdering ? "translate-x-4" : "translate-x-0.5",
              )}
            />
          </button>
        </SettingRow>

        {actions.map((action, index) => {
          const iconData = QUICK_ACTION_ICON_MAP[action.icon] ?? SparklesIcon;
          const label = resolveQuickActionLabel(action, t);
          const isLocalTool =
            action.kind === "local_copy" || action.kind === "local_note";
          const boundAgent = action.targetAgentActorId
            ? resolveStrictPointChatAgent(agents, action.targetAgentActorId)
            : undefined;
          const boundAgentUnavailable = Boolean(
            action.targetAgentActorId && !boundAgent && agentsLoaded,
          );
          const kindBadge =
            action.kind === "local_copy"
              ? t(m.actionKindLocalZeroToken)
              : action.kind === "local_note"
                ? t(m.actionKindWorkspaceNote)
                : action.submitMode === "fill"
                  ? t(m.actionKindPromptFill)
                  : t(m.actionKindPromptSend);

          return (
            <div
              className={cn(
                "flex flex-wrap items-center justify-between gap-3 px-4 py-3 transition-colors",
                dragIndex === index && "bg-muted/50",
              )}
              data-testid={`point-chat-action-row-${action.id}`}
              draggable={!saving}
              key={action.id}
              onDragOver={(ev) => ev.preventDefault()}
              onDragStart={() => setDragIndex(index)}
              onDrop={() => {
                if (dragIndex !== null && dragIndex !== index) {
                  moveAction(dragIndex, index);
                }
                setDragIndex(null);
              }}
            >
              <div className="flex min-w-0 flex-1 items-center gap-3">
                <span
                  className={cn(
                    "flex size-8 shrink-0 items-center justify-center rounded-lg border",
                    isLocalTool
                      ? "border-(--app-status-success-border) bg-(--app-status-success-surface) text-app-success"
                      : "border-border bg-muted/60 text-foreground/80",
                  )}
                >
                  <Icon icon={iconData} size={15} />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="truncate text-sm font-medium text-foreground">
                      {label}
                    </span>
                    <span
                      className={cn(
                        "inline-flex items-center rounded-full px-2 py-0.5 text-[10.5px] font-medium",
                        isLocalTool
                          ? "bg-(--app-status-success-surface) text-app-success"
                          : "bg-muted text-muted-foreground",
                      )}
                    >
                      {kindBadge}
                    </span>
                    {boundAgent ? (
                      <span className="inline-flex items-center rounded-full border border-border bg-background px-2 py-0.5 text-[10.5px] text-muted-foreground">
                        {boundAgent.displayName}
                      </span>
                    ) : boundAgentUnavailable ? (
                      <span className="inline-flex items-center rounded-full bg-(--app-status-danger-surface) px-2 py-0.5 text-[10.5px] font-medium text-app-danger">
                        {t(m.agentBadgeUnavailable)}
                      </span>
                    ) : null}
                  </div>
                  {action.kind === "prompt" ? (
                    <p className="mt-0.5 truncate text-xs text-muted-foreground">
                      {resolveQuickActionPrompt(action, t)}
                    </p>
                  ) : null}
                </div>
              </div>

              <div className="flex shrink-0 items-center gap-1">
                <button
                  aria-label={t(a11y.pointChatActionMoveUp, { name: label })}
                  className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-35"
                  disabled={saving || index === 0}
                  onClick={() => moveAction(index, index - 1)}
                  title={t(a11y.pointChatActionMoveUp, { name: label })}
                  type="button"
                >
                  <Icon icon={ArrowUp01Icon} size={13} />
                </button>
                <button
                  aria-label={t(a11y.pointChatActionMoveDown, { name: label })}
                  className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-35"
                  disabled={saving || index === actions.length - 1}
                  onClick={() => moveAction(index, index + 1)}
                  title={t(a11y.pointChatActionMoveDown, { name: label })}
                  type="button"
                >
                  <Icon icon={ArrowDown01Icon} size={13} />
                </button>
                <button
                  aria-label={t(a11y.pointChatActionEdit, { name: label })}
                  className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-35"
                  disabled={saving}
                  onClick={() => openEditEditor(action)}
                  title={t(a11y.pointChatActionEdit, { name: label })}
                  type="button"
                >
                  <Icon icon={Edit02Icon} size={13} />
                </button>
                {!action.builtIn ? (
                  <button
                    aria-label={t(a11y.pointChatActionDelete, { name: label })}
                    className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-(--app-status-danger-surface) hover:text-app-danger focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-35"
                    data-voice-risk="never"
                    disabled={saving}
                    onClick={() => void deleteAction(action.id)}
                    title={t(a11y.pointChatActionDelete, { name: label })}
                    type="button"
                  >
                    <Icon icon={Delete02Icon} size={13} />
                  </button>
                ) : null}
                <button
                  aria-checked={action.enabled}
                  aria-label={t(m.actionEnableAria, { name: label })}
                  className={cn(
                    "relative ml-1 inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition-colors",
                    "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50",
                    action.enabled
                      ? "border-primary bg-primary"
                      : "border-border bg-muted",
                  )}
                  disabled={saving}
                  onClick={() => toggleAction(action.id)}
                  role="switch"
                  type="button"
                >
                  <span
                    aria-hidden="true"
                    className={cn(
                      "pointer-events-none block size-3.5 rounded-full bg-background shadow-xs transition-transform",
                      action.enabled ? "translate-x-4" : "translate-x-0.5",
                    )}
                  />
                </button>
              </div>
            </div>
          );
        })}

        {editor ? (
          <div
            className="space-y-4 bg-muted/30 p-4"
            data-testid="point-chat-action-editor"
          >
            <p className="text-sm font-medium text-foreground">
              {editor.mode === "new"
                ? t(m.actionEditorTitleNew)
                : t(m.actionEditorTitleEdit)}
            </p>

            <div className="grid gap-3 sm:grid-cols-2">
              <label className="space-y-1">
                <span className="text-xs font-medium text-muted-foreground">
                  {t(m.actionFieldName)}
                </span>
                <input
                  className="h-9 w-full rounded-lg border border-input bg-background px-3 text-sm text-foreground outline-none focus-visible:border-foreground/70"
                  data-testid="point-chat-action-name-input"
                  maxLength={POINT_CHAT_MAX_ACTION_LABEL_CHARS}
                  onChange={(ev) =>
                    setEditor({ ...editor, label: ev.target.value })
                  }
                  placeholder={t(m.actionFieldNamePlaceholder)}
                  type="text"
                  value={editor.label}
                />
              </label>

              <div className="space-y-1">
                <span className="text-xs font-medium text-muted-foreground">
                  {t(m.actionFieldIcon)}
                </span>
                <div
                  aria-label={t(a11y.pointChatIconGroupAria)}
                  className="flex flex-wrap items-center gap-1"
                  role="group"
                >
                  {POINT_CHAT_QUICK_ACTION_ICONS.map((iconKey) => {
                    const iconLabel = t(QUICK_ACTION_ICON_LABELS[iconKey]);
                    return (
                      <button
                        aria-label={iconLabel}
                        aria-pressed={editor.icon === iconKey}
                        className={cn(
                          "inline-flex size-8 items-center justify-center rounded-lg border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                          editor.icon === iconKey
                            ? "border-primary bg-primary/10 text-primary"
                            : "border-border bg-background text-muted-foreground hover:text-foreground",
                        )}
                        key={iconKey}
                        onClick={() => setEditor({ ...editor, icon: iconKey })}
                        title={iconLabel}
                        type="button"
                      >
                        <Icon icon={QUICK_ACTION_ICON_MAP[iconKey]} size={14} />
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>

            {editor.kind === "prompt" ? (
              <>
                <label className="block space-y-1">
                  <span className="text-xs font-medium text-muted-foreground">
                    {t(m.actionFieldPrompt)}
                  </span>
                  <textarea
                    className="min-h-20 w-full rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground outline-none focus-visible:border-foreground/70"
                    data-testid="point-chat-action-prompt-input"
                    maxLength={POINT_CHAT_MAX_ACTION_PROMPT_CHARS}
                    onChange={(ev) =>
                      setEditor({ ...editor, prompt: ev.target.value })
                    }
                    placeholder={t(m.actionFieldPromptPlaceholder)}
                    rows={3}
                    value={editor.prompt}
                  />
                </label>

                <div className="grid gap-3 sm:grid-cols-3">
                  <div className="space-y-1">
                    <span className="text-xs font-medium text-muted-foreground">
                      {t(m.actionFieldSubmitMode)}
                    </span>
                    <Select
                      aria-label={t(m.actionFieldSubmitMode)}
                      className="h-9 w-full rounded-lg border border-input bg-background px-2.5 text-sm"
                      onValueChange={(val) =>
                        setEditor({
                          ...editor,
                          submitMode:
                            val as DesktopPointChatQuickActionSubmitMode,
                        })
                      }
                      value={editor.submitMode}
                      variant="field"
                    >
                      <SelectItem data-voice-risk="never" value="send">
                        {t(m.actionFieldSubmitSend)}
                      </SelectItem>
                      <SelectItem value="fill">
                        {t(m.actionFieldSubmitFill)}
                      </SelectItem>
                    </Select>
                  </div>

                  <div className="space-y-1">
                    <span className="text-xs font-medium text-muted-foreground">
                      {t(m.actionFieldTargetAgent)}
                    </span>
                    <Select
                      aria-label={t(m.actionFieldTargetAgent)}
                      className="h-9 w-full rounded-lg border border-input bg-background px-2.5 text-sm"
                      onValueChange={(val) =>
                        setEditor({ ...editor, targetAgentActorId: val })
                      }
                      value={editor.targetAgentActorId}
                      variant="field"
                    >
                      <SelectItem value={FOLLOW_DEFAULT_SENTINEL}>
                        {t(m.actionFieldTargetAgentDefault)}
                      </SelectItem>
                      {editor.targetAgentActorId !== FOLLOW_DEFAULT_SENTINEL &&
                      !resolveStrictPointChatAgent(
                        agents,
                        editor.targetAgentActorId,
                      ) ? (
                        <SelectItem value={editor.targetAgentActorId}>
                          {t(m.agentBadgeUnavailable)}
                        </SelectItem>
                      ) : null}
                      {agents.map((agent) => (
                        <SelectItem key={agent.actorId} value={agent.actorId}>
                          {agent.displayName}
                        </SelectItem>
                      ))}
                    </Select>
                  </div>

                  <div className="space-y-1">
                    <span className="text-xs font-medium text-muted-foreground">
                      {t(m.actionFieldEffort)}
                    </span>
                    <Select
                      aria-label={t(m.actionFieldEffort)}
                      className="h-9 w-full rounded-lg border border-input bg-background px-2.5 text-sm"
                      onValueChange={(val) =>
                        setEditor({ ...editor, reasoningEffort: val })
                      }
                      value={editor.reasoningEffort}
                      variant="field"
                    >
                      <SelectItem value={FOLLOW_DEFAULT_SENTINEL}>
                        {t(m.actionFieldEffortFollow)}
                      </SelectItem>
                      <SelectItem value="default">
                        {t(m.effortDefault)}
                      </SelectItem>
                      <SelectItem value="low">{t(m.effortLow)}</SelectItem>
                      <SelectItem value="medium">
                        {t(m.effortMedium)}
                      </SelectItem>
                      <SelectItem value="high">{t(m.effortHigh)}</SelectItem>
                    </Select>
                  </div>
                </div>
              </>
            ) : null}

            {validationError ? (
              <p
                className="text-xs text-(--app-status-danger-text)"
                role="alert"
              >
                {validationError}
              </p>
            ) : null}

            <div className="flex items-center justify-end gap-2">
              <Button
                disabled={saving}
                onClick={() => {
                  setEditor(null);
                  setValidationError(null);
                }}
                size="compact"
                tone="ghost"
              >
                {t(m.actionCancel)}
              </Button>
              <Button
                data-testid="point-chat-action-save"
                disabled={saving}
                onClick={() => void handleSaveEditor()}
                size="compact"
                tone="primary"
              >
                {t(m.actionSave)}
              </Button>
            </div>
          </div>
        ) : null}
      </SettingsCard>
    </SettingsSection>
  );
}
