import { ArrowDown01Icon, ArrowRight01Icon } from "@hugeicons/core-free-icons";
import { useLayoutEffect, useRef, useState } from "react";

import { Icon } from "@/components/ui/icon";
import {
  SettingsGroup,
  SettingsGroupAction,
} from "@/components/ui/settings-group";
import { commonMessages } from "@/i18n/common.messages";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";

import { agentInfoMessages } from "./agent-info.messages";
import {
  builtInAgentInstructionsKey,
  displayAgentInstructions,
  type BuiltInAgentInstructionsKey,
} from "./agent-instruction-text";

const COLLAPSED_LINES = "line-clamp-4";

const BUILT_IN_SUMMARY_MESSAGES: Record<
  BuiltInAgentInstructionsKey,
  Message<string>
> = {
  anotherMe: agentInfoMessages.builtInSummaryAnotherMe,
  research: agentInfoMessages.builtInSummaryResearch,
  review: agentInfoMessages.builtInSummaryReview,
};

export function AgentInstructions({
  instructions,
  onEdit,
}: {
  instructions: string;
  onEdit?: () => void;
}) {
  const t = useT();
  const builtInKey = builtInAgentInstructionsKey(instructions);
  const presented = displayAgentInstructions(instructions, t);
  const text = useRef<HTMLParagraphElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [clipped, setClipped] = useState(false);
  const [openBuiltInInstructions, setOpenBuiltInInstructions] = useState<
    string | null
  >(null);
  const systemOpen =
    builtInKey !== null && openBuiltInInstructions === instructions;

  useLayoutEffect(() => {
    const node = text.current;
    if (builtInKey || !node || expanded) return;
    const measure = () => setClipped(node.scrollHeight > node.clientHeight + 1);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [builtInKey, expanded, presented]);

  return (
    <SettingsGroup
      action={
        onEdit ? (
          <SettingsGroupAction
            aria-label={t(agentInfoMessages.editInstructions)}
            onClick={onEdit}
          >
            {t(commonMessages.edit)}
          </SettingsGroupAction>
        ) : null
      }
      ariaLabel={t(agentInfoMessages.agentInstructions)}
      label={t(agentInfoMessages.instructions)}
    >
      <div className="px-3.5 py-3">
        {builtInKey ? (
          <>
            <p className="text-[14px] leading-5 text-app-body">
              {t(BUILT_IN_SUMMARY_MESSAGES[builtInKey])}
            </p>
            <button
              aria-expanded={systemOpen}
              className="-mx-1 mt-2 inline-flex items-center gap-1 rounded-md px-1 py-0.5 text-xs font-medium text-muted-foreground transition-colors duration-150 motion-reduce:transition-none hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              data-voice-close={systemOpen ? "" : undefined}
              onClick={() =>
                setOpenBuiltInInstructions((current) =>
                  current === instructions ? null : instructions,
                )
              }
              type="button"
            >
              <Icon
                className="shrink-0"
                icon={systemOpen ? ArrowDown01Icon : ArrowRight01Icon}
                size={12}
              />
              <span>
                {t(
                  systemOpen
                    ? agentInfoMessages.hideSystemInstructions
                    : agentInfoMessages.viewSystemInstructions,
                )}
              </span>
            </button>
            {systemOpen ? (
              <p
                aria-label={t(agentInfoMessages.instructionsContent)}
                className="mt-2 rounded-lg border border-border/70 bg-muted/40 px-3 py-2.5 text-xs leading-5 text-muted-foreground whitespace-pre-wrap break-words [overflow-wrap:anywhere]"
              >
                {presented}
              </p>
            ) : null}
          </>
        ) : (
          <>
            {presented ? (
              <p
                aria-label={t(agentInfoMessages.instructionsContent)}
                className={`whitespace-pre-wrap break-words text-[14px] leading-5 text-app-body [overflow-wrap:anywhere] ${
                  expanded ? "" : COLLAPSED_LINES
                }`}
                ref={text}
              >
                {presented}
              </p>
            ) : (
              <p className="text-[14px] leading-5 text-muted-foreground">
                {t(agentInfoMessages.instructionsUnset)}
              </p>
            )}
            {clipped || expanded ? (
              <button
                aria-expanded={expanded}
                className="-mx-1 mt-1.5 rounded-md px-1 text-xs font-medium text-muted-foreground transition-colors duration-150 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() => setExpanded((value) => !value)}
                type="button"
              >
                {t(
                  expanded
                    ? agentInfoMessages.showLess
                    : agentInfoMessages.showMore,
                )}
              </button>
            ) : null}
          </>
        )}
      </div>
    </SettingsGroup>
  );
}
