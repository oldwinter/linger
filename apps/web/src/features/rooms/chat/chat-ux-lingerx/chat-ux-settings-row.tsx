import { Select, SelectItem } from "@/components/ui/select";
import { SettingRow } from "@/features/settings/settings-ui";
import { useT } from "@/i18n/use-translation";

import { SendShortcutSettingsRow } from "../composer-writing-ux-lingerx/send-shortcut-selector";
import { chatUxMessages as m } from "./chat-ux-lingerx.messages";
import {
  isStreamingScrollMode,
  useStreamingScrollMode,
  writeStreamingScrollMode,
} from "./chat-ux-preferences";

/**
 * Compact preference row inside Settings › General › Preferences controlling
 * how the chat timeline scrolls when streaming replies expand.
 */
export function ChatUxSettingsRow() {
  const t = useT();
  const scrollMode = useStreamingScrollMode();

  return (
    <>
      <div data-testid="streaming-scroll-setting-row">
        <SettingRow
          description={t(m.streamingScrollSettingDescription)}
          label={t(m.streamingScrollSettingLabel)}
        >
          <div className="min-w-0 sm:max-w-64">
            <Select
              align="right"
              aria-label={t(m.streamingScrollSettingLabel)}
              onValueChange={(value) => {
                if (isStreamingScrollMode(value)) {
                  writeStreamingScrollMode(value);
                }
              }}
              value={scrollMode}
              variant="pill"
            >
              <SelectItem value="follow_bottom">
                {t(m.streamingScrollFollowBottom)}
              </SelectItem>
              <SelectItem value="stay_at_prompt">
                {t(m.streamingScrollStayAtPrompt)}
              </SelectItem>
            </Select>
          </div>
        </SettingRow>
      </div>
      <SendShortcutSettingsRow />
    </>
  );
}
