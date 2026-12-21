import {
  CheckListIcon,
  Copy01Icon,
  FlashIcon,
  Note01Icon,
  Search01Icon,
  Shield01Icon,
  SourceCodeIcon,
  SparklesIcon,
  TranslateIcon,
  Wrench01Icon,
} from "@hugeicons/core-free-icons";
import type { IconSvgElement } from "@/components/ui/icon";

import type {
  DesktopPointChatQuickAction,
  DesktopPointChatQuickActionIcon,
} from "@/app/desktop-shell";
import type { useT } from "@/i18n/use-translation";

import { pointChatSettingsMessages as m } from "./point-chat-settings.messages";

export const QUICK_ACTION_ICON_MAP: Readonly<
  Record<DesktopPointChatQuickActionIcon, IconSvgElement>
> = {
  sparkles: SparklesIcon,
  list: CheckListIcon,
  translate: TranslateIcon,
  wrench: Wrench01Icon,
  copy: Copy01Icon,
  note: Note01Icon,
  code: SourceCodeIcon,
  search: Search01Icon,
  shield: Shield01Icon,
  bolt: FlashIcon,
};

export function resolveQuickActionLabel(
  action: DesktopPointChatQuickAction,
  t: ReturnType<typeof useT>,
): string {
  const custom = action.label.trim();
  if (custom) return custom;
  switch (action.id) {
    case "explain":
      return t(m.builtInExplainLabel);
    case "summarize":
      return t(m.builtInSummarizeLabel);
    case "translate":
      return t(m.builtInTranslateLabel);
    case "fix":
      return t(m.builtInFixLabel);
    case "copy_capture":
      return t(m.builtInCopyCaptureLabel);
    case "save_note":
      return t(m.builtInSaveNoteLabel);
    default:
      return action.id;
  }
}

export function resolveQuickActionPrompt(
  action: DesktopPointChatQuickAction,
  t: ReturnType<typeof useT>,
): string {
  const custom = (action.prompt ?? "").trim();
  if (custom) return custom;
  switch (action.id) {
    case "explain":
      return t(m.builtInExplainPrompt);
    case "summarize":
      return t(m.builtInSummarizePrompt);
    case "translate":
      return t(m.builtInTranslatePrompt);
    case "fix":
      return t(m.builtInFixPrompt);
    default:
      return "";
  }
}
