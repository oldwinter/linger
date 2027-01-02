import {
  ArrowRight01Icon,
  BookOpen01Icon,
  Globe02Icon,
  Plug01Icon,
  PlugSocketIcon,
} from "@hugeicons/core-free-icons";
import { Link } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon, type IconSvgElement } from "@/components/ui/icon";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";

import { settingsIaMessages as ia } from "../settings-ia-lingerx.messages";

export type ExtensionsDiscoverTargetTab =
  | "mcp"
  | "skills"
  | "plugins"
  | "tools"
  | "connected-apps";

interface DiscoverCategoryCard {
  readonly actionLabel: Message<string>;
  readonly body: Message<string>;
  readonly icon: IconSvgElement;
  readonly id: string;
  readonly routeTo?: string;
  readonly targetTab: ExtensionsDiscoverTargetTab;
  readonly tintVar: string;
  readonly title: Message<string>;
}

const DISCOVER_CATEGORIES: readonly DiscoverCategoryCard[] = [
  {
    actionLabel: ia.extensionsDiscoverCardKnowledgeCta,
    body: ia.extensionsDiscoverCardKnowledgeBody,
    icon: BookOpen01Icon,
    id: "knowledge",
    routeTo: "../tools/knowledge-vaults",
    targetTab: "tools",
    tintVar: "var(--color-lake-500)",
    title: ia.extensionsDiscoverCardKnowledgeTitle,
  },
  {
    actionLabel: ia.extensionsDiscoverCardDeveloperCta,
    body: ia.extensionsDiscoverCardDeveloperBody,
    icon: PlugSocketIcon,
    id: "developer",
    targetTab: "mcp",
    tintVar: "var(--color-bluebell-500)",
    title: ia.extensionsDiscoverCardDeveloperTitle,
  },
  {
    actionLabel: ia.extensionsDiscoverCardAppsCta,
    body: ia.extensionsDiscoverCardAppsBody,
    icon: Globe02Icon,
    id: "apps",
    targetTab: "connected-apps",
    tintVar: "var(--color-sun-500)",
    title: ia.extensionsDiscoverCardAppsTitle,
  },
  {
    actionLabel: ia.extensionsDiscoverCardSkillsCta,
    body: ia.extensionsDiscoverCardSkillsBody,
    icon: Plug01Icon,
    id: "skills",
    targetTab: "skills",
    tintVar: "var(--color-grass-500)",
    title: ia.extensionsDiscoverCardSkillsTitle,
  },
];

/**
 * Lazy-loaded Discover view for Settings > Extensions Hub (R09 Front benchmark).
 * Uses calm Town paper cards with subtle Botanical icon tiles and zero
 * decorative gradients.
 */
export function ExtensionsHubDiscoverTab({
  externalConnectorsEnabled = true,
  onSelectTab,
}: {
  readonly externalConnectorsEnabled?: boolean;
  readonly onSelectTab: (tab: ExtensionsDiscoverTargetTab) => void;
}) {
  const t = useT();
  const visibleCategories = externalConnectorsEnabled
    ? DISCOVER_CATEGORIES
    : DISCOVER_CATEGORIES.filter(
        (category) => category.targetTab !== "connected-apps",
      );

  return (
    <section
      aria-label={t(ia.extensionsDiscoverHeading)}
      className="space-y-4"
      data-testid="extensions-hub-discover"
    >
      <div>
        <h2 className="text-sm font-medium text-foreground">
          {t(ia.extensionsDiscoverHeading)}
        </h2>
        <p className="mt-0.5 text-xs text-muted-foreground">
          {t(ia.extensionsDiscoverSubheading)}
        </p>
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        {visibleCategories.map((category) => (
          <div
            className="flex flex-col justify-between gap-4 rounded-xl bg-card p-4 shadow-outline"
            data-discover-category={category.id}
            key={category.id}
          >
            <div className="flex items-start gap-3">
              <span
                aria-hidden="true"
                className="flex size-9 shrink-0 items-center justify-center rounded-lg text-foreground"
                style={{
                  backgroundColor: `color-mix(in srgb, ${category.tintVar} 12%, transparent)`,
                  color: category.tintVar,
                }}
              >
                <Icon icon={category.icon} size={18} />
              </span>
              <div className="min-w-0 flex-1">
                <h3 className="text-sm font-medium text-foreground">
                  {t(category.title)}
                </h3>
                <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                  {t(category.body)}
                </p>
              </div>
            </div>
            <div className="flex justify-end">
              {category.routeTo ? (
                <Link
                  className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-muted/40 px-3 text-xs font-medium text-foreground transition-colors duration-150 hover:border-border-hover hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
                  to={category.routeTo}
                >
                  <span>{t(category.actionLabel)}</span>
                  <Icon icon={ArrowRight01Icon} size={13} />
                </Link>
              ) : (
                <Button
                  onClick={() => onSelectTab(category.targetTab)}
                  size="compact"
                  tone="secondary"
                  type="button"
                >
                  <span>{t(category.actionLabel)}</span>
                  <Icon icon={ArrowRight01Icon} size={13} />
                </Button>
              )}
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}
