import {
  CheckmarkCircle02Icon,
  Copy01Icon,
  CopyPlusIcon,
  Note01Icon,
} from "@hugeicons/core-free-icons";

import { ActionMenu } from "@/components/ui/action-menu";
import { Icon } from "@/components/ui/icon";
import type { TeamHubWorkItem } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";

import { WorkItemCopyStatus } from "./work-item-copy-status";
import { isResolvableWorkItem } from "./work-item-transitions";
import { useWorkItemCopy } from "./use-work-item-copy";
import { workItemsMessages as m } from "./work-items.messages";
import { workItemsViewMessages as vm } from "./work-items-view.messages";

/** The board card's actions, kept out of the card link so a click here never opens the Item. */
export function WorkItemCardMenu({
  item,
  onDuplicate,
  onResolve,
  tenantId,
}: {
  item: TeamHubWorkItem;
  onDuplicate: (item: TeamHubWorkItem) => void;
  onResolve?: (item: TeamHubWorkItem) => void;
  tenantId: string;
}) {
  const t = useT();
  const { copiedLabel, copyLink, copyMarkdown, state } = useWorkItemCopy(
    tenantId,
    item,
  );
  const canResolve = Boolean(onResolve) && isResolvableWorkItem(item);

  return (
    <span className="relative inline-flex">
      <ActionMenu
        buttonClassName="flex size-8 items-center justify-center rounded-md text-app-muted hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
        items={[
          ...(canResolve && onResolve
            ? [
                {
                  icon: <Icon icon={CheckmarkCircle02Icon} size={14} />,
                  label: t(vm.markComplete),
                  onSelect: () => onResolve(item),
                },
              ]
            : []),
          {
            icon: <Icon icon={Copy01Icon} size={14} />,
            label: t(m.copyLink),
            onSelect: copyLink,
          },
          {
            icon: <Icon icon={Note01Icon} size={14} />,
            label: t(m.copyAsMarkdown),
            onSelect: copyMarkdown,
          },
          {
            icon: <Icon icon={CopyPlusIcon} size={14} />,
            label: t(m.duplicate),
            onSelect: () => onDuplicate(item),
          },
        ]}
        label={t(m.actionsFor, { title: item.title })}
        menuClassName="app-popover-card fixed z-[100] w-44 p-1"
      />
      <WorkItemCopyStatus copiedLabel={copiedLabel} state={state} />
    </span>
  );
}
