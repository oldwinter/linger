import {
  FavouriteIcon,
  GridViewIcon,
  Sun03Icon,
  UserGroupIcon,
} from "@hugeicons/core-free-icons";

import { Icon, type IconSvgElement } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  CREW_TEMPLATE_KINDS,
  type CrewEffectiveTemplateKind,
  type CrewTemplateKind,
} from "./crew-model";
import {
  CREW_JADE_ACTIVE_TAB_STYLE,
  CREW_JADE_BADGE_STYLE,
  CREW_JADE_DOT_STYLE,
} from "./crew-styles";
import { crewMessages as m } from "./crew.messages";

const TEMPLATE_META: Record<
  CrewTemplateKind,
  {
    readonly icon: IconSvgElement;
    readonly label:
      | typeof m.templateByPurpose
      | typeof m.templateExpertPanel
      | typeof m.templateLifeAssistant
      | typeof m.templateLifeWheel;
    readonly description:
      | typeof m.templateByPurposeDesc
      | typeof m.templateExpertPanelDesc
      | typeof m.templateLifeAssistantDesc
      | typeof m.templateLifeWheelDesc;
  }
> = {
  by_purpose: {
    icon: GridViewIcon,
    label: m.templateByPurpose,
    description: m.templateByPurposeDesc,
  },
  expert_panel: {
    icon: UserGroupIcon,
    label: m.templateExpertPanel,
    description: m.templateExpertPanelDesc,
  },
  life_assistant: {
    icon: FavouriteIcon,
    label: m.templateLifeAssistant,
    description: m.templateLifeAssistantDesc,
  },
  life_wheel: {
    icon: Sun03Icon,
    label: m.templateLifeWheel,
    description: m.templateLifeWheelDesc,
  },
};

export function CrewTemplateBar({
  activeTemplateKind,
  caption,
  disabled = false,
  onSelectTemplate,
  recommendedTemplate,
  showMixedBadge = false,
}: {
  readonly activeTemplateKind: CrewTemplateKind;
  readonly caption?: string;
  readonly disabled?: boolean;
  readonly onSelectTemplate: (templateKind: CrewTemplateKind) => void;
  readonly recommendedTemplate?: CrewEffectiveTemplateKind;
  readonly showMixedBadge?: boolean;
}) {
  const t = useT();
  const activeMeta = TEMPLATE_META[activeTemplateKind];

  return (
    <div className="space-y-2">
      <nav
        aria-label={t(m.templatesNavLabel)}
        className="flex flex-wrap items-center gap-1.5"
        data-testid="crew-template-bar"
      >
        <span className="mr-1 hidden text-xs text-muted-foreground sm:inline">
          {t(m.templatesPrompt)}
        </span>
        {CREW_TEMPLATE_KINDS.map((templateKind) => {
          const meta = TEMPLATE_META[templateKind];
          const active = templateKind === activeTemplateKind;
          const recommended = templateKind === recommendedTemplate;
          return (
            <button
              aria-pressed={active}
              className={cn(
                "inline-flex min-h-8 items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 motion-reduce:transition-none",
                active
                  ? "font-semibold"
                  : "text-muted-foreground hover:bg-muted hover:text-foreground",
              )}
              data-crew-template={templateKind}
              disabled={disabled}
              key={templateKind}
              onClick={() => onSelectTemplate(templateKind)}
              style={active ? CREW_JADE_ACTIVE_TAB_STYLE : undefined}
              type="button"
            >
              <Icon className="shrink-0" icon={meta.icon} size={14} />
              <span>{t(meta.label)}</span>
              {recommended ? (
                <span
                  className="size-1.5 shrink-0 rounded-full"
                  style={CREW_JADE_DOT_STYLE}
                  title={t(m.templateRecommendedBadge)}
                />
              ) : null}
            </button>
          );
        })}
        {showMixedBadge || recommendedTemplate === "mixed" ? (
          <span
            className="rounded-full px-2 py-0.5 text-xs font-medium"
            style={CREW_JADE_BADGE_STYLE}
          >
            {t(m.templateMixed)}
          </span>
        ) : null}
      </nav>
      <p className="text-xs leading-relaxed text-muted-foreground">
        {caption?.trim() || t(activeMeta.description)}{" "}
        <span className="text-app-subtle">{t(m.templateMixedHint)}</span>
      </p>
    </div>
  );
}
