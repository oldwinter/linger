import { Select, SelectItem } from "@/components/ui/select";
import { SettingRow } from "@/features/settings/settings-ui";
import { useT } from "@/i18n/use-translation";

import { replyTelemetryMessages as m } from "./reply-telemetry.messages";
import {
  isReplyTelemetryVisibility,
  useReplyTelemetryVisibility,
  writeReplyTelemetryVisibility,
} from "./reply-telemetry-preference";

/**
 * Compact preference row inside Settings › General › Preferences allowing users
 * to control when per-reply inference statistics are displayed in chat.
 */
export function ReplyTelemetrySettingsRow() {
  const t = useT();
  const visibility = useReplyTelemetryVisibility();

  return (
    <div data-testid="reply-telemetry-setting-row">
      <SettingRow
        description={t(m.settingDescription)}
        label={t(m.settingLabel)}
      >
        <div className="min-w-0 sm:max-w-64">
          <Select
            align="right"
            aria-label={t(m.settingLabel)}
            onValueChange={(value) => {
              if (isReplyTelemetryVisibility(value)) {
                writeReplyTelemetryVisibility(value);
              }
            }}
            value={visibility}
            variant="pill"
          >
            <SelectItem value="always">{t(m.visibilityAlways)}</SelectItem>
            <SelectItem value="local_only">
              {t(m.visibilityLocalOnly)}
            </SelectItem>
            <SelectItem value="hover">{t(m.visibilityHover)}</SelectItem>
            <SelectItem value="hidden">{t(m.visibilityHidden)}</SelectItem>
          </Select>
        </div>
      </SettingRow>
    </div>
  );
}
