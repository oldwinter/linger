import { ArrowUpRight01Icon, LayoutLeftIcon } from "@hugeicons/core-free-icons";

import { useCoreModuleEnabled } from "@/features/core-modules";
import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";

import type { TeamHubActorRef } from "@/features/teamhub/teamhub-types";

import {
  isRightPanelTabAllowed,
  resolveLayoutPolicyFromContext,
} from "../interface-mode/layout-policy";
import { useInterfaceMode } from "../interface-mode/workspace-context";
import type { PanelCreateChoice } from "./panel-create-items";
import { resolvePanelCreateIcon } from "./panel-tab-icons";
import { routinesMessages } from "./routines.messages";
import { sidePanelMessages as m } from "./side-panel.messages";

export function PanelEmptyState({
  agent,
  documentCount,
  isDirectRoom = Boolean(agent),
  onCreate,
  onOpenAgentInfo,
}: {
  agent?: TeamHubActorRef;
  documentCount: number;
  isDirectRoom?: boolean;
  onCreate: (choice: PanelCreateChoice) => void;
  onOpenAgentInfo: () => void;
}) {
  const t = useT();
  const layoutPolicy = resolveLayoutPolicyFromContext(useInterfaceMode());
  const routinesEnabled = useCoreModuleEnabled("routines-proactive");
  const terminalWorkspaceEnabled = useCoreModuleEnabled("terminal-workspace");
  const terminalEnabled =
    terminalWorkspaceEnabled &&
    isRightPanelTabAllowed(layoutPolicy, "terminals");
  const collaborationAllowed = isRightPanelTabAllowed(
    layoutPolicy,
    "collaboration",
  );
  const rowClassName =
    "flex w-full items-center gap-3 rounded-xl bg-app-surface p-3 text-left shadow-outline transition-colors duration-150 hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

  const files = (
    <button
      aria-label={t(m.filesTab)}
      className={rowClassName}
      onClick={() => onCreate("file")}
      type="button"
    >
      <span
        aria-hidden="true"
        className="grid size-8 shrink-0 place-items-center rounded-lg bg-bluebell-500 text-white"
      >
        <Icon icon={resolvePanelCreateIcon("file")} size={16} />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-semibold text-app-ink">
          {t(m.filesTab)}
        </span>
        <span className="mt-0.5 block text-xs text-app-muted">
          {documentCount > 0
            ? t(m.sharedDocumentCount, { count: documentCount })
            : t(m.browseSharedFiles)}
        </span>
      </span>
      <Icon
        className="shrink-0 text-app-muted"
        icon={ArrowUpRight01Icon}
        size={14}
      />
    </button>
  );
  return (
    <div
      className="workspace-scrollbar min-h-0 flex-1 overflow-y-auto bg-app-surface px-5 py-10"
      data-testid="panel-launcher"
    >
      <div className="mx-auto max-w-sm">
        <div className="mb-6">
          <span
            className="mb-4 grid size-11 place-items-center rounded-xl bg-app-hover text-app-muted"
            aria-hidden="true"
          >
            <Icon icon={LayoutLeftIcon} size={20} />
          </span>
          <h2 className="text-base font-semibold text-app-ink">
            {t(m.launcherTitle)}
          </h2>
        </div>
        <div className="space-y-2">
          {agent ? (
            <button
              aria-label={t(m.agentInfo)}
              className={rowClassName}
              onClick={onOpenAgentInfo}
              type="button"
            >
              <span
                aria-hidden="true"
                className="grid size-8 shrink-0 place-items-center rounded-lg bg-app-hover text-app-ink"
              >
                <Icon icon={resolvePanelCreateIcon("agentInfo")} size={16} />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-semibold text-app-ink">
                  {t(m.agentInfo)}
                </span>
                <span className="mt-0.5 block truncate text-xs text-app-muted">
                  {t(m.agentInfoHint, { name: agent.display_name })}
                </span>
              </span>
              <Icon
                className="shrink-0 text-app-muted"
                icon={ArrowUpRight01Icon}
                size={14}
              />
            </button>
          ) : null}
          <button
            aria-label={t(m.tasksTab)}
            className={rowClassName}
            onClick={() => onCreate("agentTasks")}
            type="button"
          >
            <span
              aria-hidden="true"
              className="grid size-8 shrink-0 place-items-center rounded-lg bg-acorn-500 text-white"
            >
              <Icon icon={resolvePanelCreateIcon("agentTasks")} size={16} />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block text-sm font-semibold text-app-ink">
                {t(m.tasksTab)}
              </span>
              <span className="mt-0.5 block text-xs text-app-muted">
                {t(m.agentTasksHint)}
              </span>
            </span>
            <Icon
              className="shrink-0 text-app-muted"
              icon={ArrowUpRight01Icon}
              size={14}
            />
          </button>
          {files}
          <details
            onKeyDownCapture={(event) => {
              const section = event.currentTarget;
              if (event.key !== "Escape" || !section.open) return;
              event.preventDefault();
              event.stopPropagation();
              section.open = false;
              section.querySelector("summary")?.focus();
            }}
          >
            <summary className="cursor-pointer rounded-lg px-3 py-2 text-sm font-medium text-app-muted hover:bg-app-hover focus-visible:ring-2 focus-visible:ring-ring">
              {t(m.moreViews)}
            </summary>
            <div className="mt-2 space-y-2">
              {routinesEnabled && (
                <button
                  aria-label={t(routinesMessages.routines)}
                  className={rowClassName}
                  onClick={() => onCreate("routines")}
                  type="button"
                >
                  <span
                    aria-hidden="true"
                    className="grid size-8 shrink-0 place-items-center rounded-lg bg-acorn-500 text-white"
                  >
                    <Icon icon={resolvePanelCreateIcon("routines")} size={16} />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block text-sm font-semibold text-app-ink">
                      {t(routinesMessages.routines)}
                    </span>
                    <span className="mt-0.5 block text-xs text-app-muted">
                      {t(m.routinesHint)}
                    </span>
                  </span>
                  <Icon
                    className="shrink-0 text-app-muted"
                    icon={ArrowUpRight01Icon}
                    size={14}
                  />
                </button>
              )}
              <button
                aria-label={t(m.livePanelsTab)}
                className={rowClassName}
                onClick={() => onCreate("livePanels")}
                type="button"
              >
                <span
                  aria-hidden="true"
                  className="grid size-8 shrink-0 place-items-center rounded-lg bg-primary text-primary-foreground"
                >
                  <Icon icon={resolvePanelCreateIcon("livePanels")} size={16} />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-sm font-semibold text-app-ink">
                    {t(m.livePanelsTab)}
                  </span>
                  <span className="mt-0.5 block text-xs text-app-muted">
                    {t(m.livePanelsHint)}
                  </span>
                </span>
                <Icon
                  className="shrink-0 text-app-muted"
                  icon={ArrowUpRight01Icon}
                  size={14}
                />
              </button>
              {!isDirectRoom && collaborationAllowed ? (
                <button
                  aria-label={t(m.collaboration)}
                  className={rowClassName}
                  onClick={() => onCreate("collaboration")}
                  type="button"
                >
                  <span
                    aria-hidden
                    className="grid size-8 shrink-0 place-items-center rounded-lg bg-lavender-500 text-white"
                  >
                    <Icon
                      icon={resolvePanelCreateIcon("collaboration")}
                      size={16}
                    />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block text-sm font-semibold text-app-ink">
                      {t(m.collaboration)}
                    </span>
                    <span className="mt-0.5 block text-xs text-app-muted">
                      {t(m.collaborationHint)}
                    </span>
                  </span>
                  <Icon
                    className="shrink-0 text-app-muted"
                    icon={ArrowUpRight01Icon}
                    size={14}
                  />
                </button>
              ) : null}
              {terminalEnabled && (
                <button
                  aria-label={t(m.terminals)}
                  className={rowClassName}
                  onClick={() => onCreate("terminals")}
                  type="button"
                >
                  <span
                    aria-hidden
                    className="grid size-8 shrink-0 place-items-center rounded-lg bg-foreground text-background"
                  >
                    <Icon
                      icon={resolvePanelCreateIcon("terminals")}
                      size={16}
                    />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block text-sm font-semibold text-app-ink">
                      {t(m.terminals)}
                    </span>
                    <span className="mt-0.5 block text-xs text-app-muted">
                      {t(m.terminalsHint)}
                    </span>
                  </span>
                  <Icon
                    className="shrink-0 text-app-muted"
                    icon={ArrowUpRight01Icon}
                    size={14}
                  />
                </button>
              )}
            </div>
          </details>
        </div>
      </div>
    </div>
  );
}
