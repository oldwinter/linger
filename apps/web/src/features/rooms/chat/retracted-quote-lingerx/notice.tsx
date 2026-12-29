import { useTranslation } from "@/i18n/use-translation";
import { ChatComposerNotice } from "../chat-notice-bar";

const copy: Record<string, string> = {
  en: "The quoted message was withdrawn or is unavailable. Your text is unchanged.",
  "zh-CN":
    "\u5f15\u7528\u7684\u6d88\u606f\u5df2\u64a4\u56de\u6216\u4e0d\u53ef\u7528\uff0c\u4f60\u8f93\u5165\u7684\u5185\u5bb9\u5df2\u4fdd\u7559\u3002",
};

export function QuoteExpiredNotice({ onDismiss }: { onDismiss: () => void }) {
  const { language } = useTranslation();
  return (
    <ChatComposerNotice tone="warning" onDismiss={onDismiss}>
      {Object.hasOwn(copy, language) ? copy[language] : copy.en}
    </ChatComposerNotice>
  );
}
