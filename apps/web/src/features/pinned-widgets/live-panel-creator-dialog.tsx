import {
  ChartBarLineIcon,
  CheckListIcon,
  FlashIcon,
  SparklesIcon,
  Target01Icon,
} from "@hugeicons/core-free-icons";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";

import { desktopPinnedCards } from "@/app/desktop-shell";
import { Button } from "@/components/ui/button";
import { Icon, type IconSvgElement } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Select, SelectItem } from "@/components/ui/select";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubRoutine } from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import { isPlainRecord, nonEmptyString } from "@/lib/payload-records";

import { openFloatingLivePanel } from "./live-panel-floating-store";
import {
  LIVE_PANEL_DANGER_ALERT_CLASS,
  LIVE_PANEL_DIALOG_INPUT_CLASS,
  LIVE_PANEL_TEMPLATE_CARD_CLASS,
} from "./live-panel-styles";
import {
  generateLivePanel,
  livePanelRoutinesQueryOptions,
  type LivePanelTemplateKind,
} from "./live-panels-api";
import { livePanelsMessages as m } from "./live-panels.messages";
import {
  describePinnedWidgetError,
  upsertPinnedWidgetInCache,
  type PinnedWidget,
} from "./pinned-widgets-api";
import { pinnedWidgetsMessages as pm } from "./pinned-widgets.messages";

interface TemplateOption {
  readonly kind: LivePanelTemplateKind;
  readonly icon: IconSvgElement;
  readonly title: Message<string>;
  readonly description: Message<string>;
}

const TEMPLATE_OPTIONS: readonly TemplateOption[] = [
  {
    kind: "daily_todo",
    icon: CheckListIcon,
    title: m.templateDailyTodo,
    description: m.templateDailyTodoDesc,
  },
  {
    kind: "habit_tracker",
    icon: Target01Icon,
    title: m.templateHabitTracker,
    description: m.templateHabitTrackerDesc,
  },
  {
    kind: "briefing_dashboard",
    icon: ChartBarLineIcon,
    title: m.templateBriefingDashboard,
    description: m.templateBriefingDashboardDesc,
  },
  {
    kind: "quick_actions",
    icon: FlashIcon,
    title: m.templateQuickActions,
    description: m.templateQuickActionsDesc,
  },
  {
    kind: "custom",
    icon: SparklesIcon,
    title: m.templateCustom,
    description: m.templateCustomDesc,
  },
];

export interface LivePanelCreatorDialogProps {
  readonly defaultDockHome?: boolean;
  readonly defaultDockSidebar?: boolean;
  readonly defaultTemplate?: LivePanelTemplateKind;
  readonly onClose: () => void;
  readonly onCreated?: (widget: PinnedWidget) => void;
  readonly open: boolean;
  readonly tenantId: string;
}

export function LivePanelCreatorDialog({
  defaultDockHome = true,
  defaultDockSidebar = true,
  defaultTemplate = "daily_todo",
  onClose,
  onCreated,
  open,
  tenantId,
}: LivePanelCreatorDialogProps) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();

  const [templateKind, setTemplateKind] =
    useState<LivePanelTemplateKind>(defaultTemplate);
  const [title, setTitle] = useState("");
  const [prompt, setPrompt] = useState("");
  const [dockHome, setDockHome] = useState(defaultDockHome);
  const [dockSidebar, setDockSidebar] = useState(defaultDockSidebar);
  const [floatWindow, setFloatWindow] = useState(false);
  const [boundRoutineId, setBoundRoutineId] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const submittingRef = useRef(false);

  const routinesQuery = useQuery({
    ...livePanelRoutinesQueryOptions(client, tenantId),
    enabled: open && Boolean(tenantId),
    retry: false,
  });
  const routines = (routinesQuery.data?.items ?? []).filter(
    (routine): routine is TeamHubRoutine =>
      isPlainRecord(routine) && Boolean(nonEmptyString(routine.id)),
  );

  async function handleCreate() {
    if (submittingRef.current || submitting) return;
    submittingRef.current = true;
    setSubmitting(true);
    setErrorText(null);
    try {
      const created = await generateLivePanel(client, tenantId, {
        template_kind: templateKind,
        title: title.trim() || undefined,
        prompt: prompt.trim() || undefined,
        dock_home: dockHome,
        dock_sidebar: dockSidebar,
        desktop_pinned: floatWindow,
        bound_routine_id: boundRoutineId || undefined,
        size_preset: templateKind === "briefing_dashboard" ? "wide" : "medium",
      });
      upsertPinnedWidgetInCache(queryClient, tenantId, created);

      if (floatWindow) {
        const desktopApi = desktopPinnedCards();
        if (desktopApi) {
          await desktopApi
            .open({
              widgetId: created.id,
              sourceRoomId: created.source_room_id,
              sourceMessageId: created.source_message_id,
              title: created.title,
              htmlFragment: created.html_fragment,
              sizePreset: created.size_preset,
              alwaysOnTop: true,
            })
            .catch(() => null);
        } else {
          openFloatingLivePanel(tenantId, created.id);
        }
      }

      onCreated?.(created);
      onClose();
    } catch (error) {
      const key = describePinnedWidgetError(error);
      if (key === "widgetLimit") {
        setErrorText(t(pm.errorWidgetLimit));
      } else if (key === "desktopLimit") {
        setErrorText(t(pm.errorDesktopLimit));
      } else {
        setErrorText(t(m.creatorErrorGeneric));
      }
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  }

  return (
    <ModalDialog
      description={t(m.creatorDescription)}
      footer={
        <>
          <Button
            disabled={submitting}
            onClick={onClose}
            size="compact"
            tone="ghost"
            type="button"
          >
            {t(commonMessages.cancel)}
          </Button>
          <Button
            data-testid="live-panel-creator-submit"
            disabled={
              submitting || (templateKind === "custom" && !prompt.trim())
            }
            onClick={() => void handleCreate()}
            size="compact"
            tone="primary"
            type="button"
          >
            {submitting ? t(m.creatorSubmitting) : t(m.creatorSubmit)}
          </Button>
        </>
      }
      onClose={onClose}
      open={open}
      size="lg"
      title={t(m.creatorTitle)}
    >
      <div className="space-y-4 px-5 py-4 text-xs">
        <fieldset className="space-y-2">
          <legend className="text-xs font-semibold text-foreground">
            {t(m.creatorTemplateLabel)}
          </legend>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            {TEMPLATE_OPTIONS.map((option) => {
              const selected = templateKind === option.kind;
              return (
                <button
                  aria-pressed={selected}
                  className={cn(
                    LIVE_PANEL_TEMPLATE_CARD_CLASS,
                    selected
                      ? "border-primary bg-primary/10"
                      : "border-border bg-card hover:bg-app-hover",
                  )}
                  data-testid={`live-panel-template-${option.kind}`}
                  key={option.kind}
                  onClick={() => setTemplateKind(option.kind)}
                  type="button"
                >
                  <span
                    className={cn(
                      "grid size-8 shrink-0 place-items-center rounded-lg",
                      selected
                        ? "bg-primary text-primary-foreground"
                        : "bg-muted text-muted-foreground",
                    )}
                  >
                    <Icon icon={option.icon} size={16} />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block font-semibold text-foreground">
                      {t(option.title)}
                    </span>
                    <span className="mt-0.5 block leading-relaxed text-muted-foreground">
                      {t(option.description)}
                    </span>
                  </span>
                </button>
              );
            })}
          </div>
        </fieldset>

        <div className="space-y-3">
          <label className="block space-y-1">
            <span className="font-medium text-foreground">
              {t(m.creatorPromptLabel)}
            </span>
            <textarea
              className="min-h-20 w-full resize-y rounded-lg border border-border bg-background px-3 py-2 text-xs text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              data-autofocus=""
              data-testid="live-panel-creator-prompt"
              maxLength={600}
              onChange={(event) => setPrompt(event.target.value)}
              placeholder={t(m.creatorPromptPlaceholder)}
              rows={2}
              value={prompt}
            />
          </label>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="block space-y-1">
              <span className="font-medium text-foreground">
                {t(m.creatorTitleLabel)}
              </span>
              <input
                className={LIVE_PANEL_DIALOG_INPUT_CLASS}
                maxLength={120}
                onChange={(event) => setTitle(event.target.value)}
                placeholder={t(m.creatorTitlePlaceholder)}
                type="text"
                value={title}
              />
            </label>

            <div className="space-y-1">
              <span className="font-medium text-foreground">
                {t(m.creatorAutomationLabel)}
              </span>
              <Select
                aria-label={t(m.creatorAutomationLabel)}
                className="h-9 w-full text-xs"
                onValueChange={setBoundRoutineId}
                value={boundRoutineId}
              >
                <SelectItem value="">{t(m.creatorAutomationNone)}</SelectItem>
                {routines.map((routine) => (
                  <SelectItem key={routine.id} value={routine.id}>
                    {nonEmptyString(routine.name) ?? routine.id}
                  </SelectItem>
                ))}
              </Select>
            </div>
          </div>
        </div>

        <fieldset className="space-y-2">
          <legend className="font-medium text-foreground">
            {t(m.creatorPlacementLabel)}
          </legend>
          <div className="flex flex-wrap gap-3">
            <label className="flex cursor-pointer items-center gap-1.5 text-foreground">
              <input
                checked={dockHome}
                className="size-4 accent-primary"
                onChange={(event) => setDockHome(event.target.checked)}
                type="checkbox"
              />
              <span>{t(m.creatorDockHome)}</span>
            </label>
            <label className="flex cursor-pointer items-center gap-1.5 text-foreground">
              <input
                checked={dockSidebar}
                className="size-4 accent-primary"
                onChange={(event) => setDockSidebar(event.target.checked)}
                type="checkbox"
              />
              <span>{t(m.creatorDockSidebar)}</span>
            </label>
            <label className="flex cursor-pointer items-center gap-1.5 text-foreground">
              <input
                checked={floatWindow}
                className="size-4 accent-primary"
                onChange={(event) => setFloatWindow(event.target.checked)}
                type="checkbox"
              />
              <span>{t(m.creatorDockDesktop)}</span>
            </label>
          </div>
        </fieldset>

        {errorText ? (
          <p className={LIVE_PANEL_DANGER_ALERT_CLASS} role="alert">
            {errorText}
          </p>
        ) : null}
      </div>
    </ModalDialog>
  );
}
