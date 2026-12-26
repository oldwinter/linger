import { ArrowExpand01Icon } from "@hugeicons/core-free-icons";

import { Icon } from "@/components/ui/icon";
import { Select, SelectItem } from "@/components/ui/select";
import { SettingRow } from "@/features/settings/settings-ui";
import { useT } from "@/i18n/use-translation";
import { isMacComposerPlatform } from "../use-composer-queue-modifier";
import { composerWritingUxMessages as m } from "./composer-writing-ux.messages";
import {
  formatExpandWritingShortcut,
  formatModEnterLabel,
  formatSendShortcutCompactKey,
  formatSendShortcutKey,
  isSendShortcutMode,
  toggleSendShortcutMode,
  useSendShortcutMode,
  writeSendShortcutMode,
} from "./send-shortcut-preference";

/**
 * Preference row inside Settings › General › Preferences controlling whether
 * Enter or Cmd/Ctrl+Enter sends composer messages.
 */
export function SendShortcutSettingsRow() {
  const t = useT();
  const mode = useSendShortcutMode();
  const modEnter = formatModEnterLabel(isMacComposerPlatform());

  return (
    <div data-testid="send-shortcut-setting-row">
      <SettingRow
        description={t(m.sendShortcutSettingDescription)}
        label={t(m.sendShortcutSettingLabel)}
      >
        <div className="min-w-0 sm:max-w-64">
          <Select
            align="right"
            aria-label={t(m.sendShortcutSettingLabel)}
            onValueChange={(value) => {
              if (isSendShortcutMode(value)) {
                writeSendShortcutMode(value);
              }
            }}
            value={mode}
            variant="pill"
          >
            <SelectItem value="enter">
              {t(m.sendShortcutOptionEnter)}
            </SelectItem>
            <SelectItem value="mod-enter">
              {t(m.sendShortcutOptionModEnter, { modEnter })}
            </SelectItem>
          </Select>
        </div>
      </SettingRow>
    </div>
  );
}

/**
 * Compact toolbar toggle switching between Enter and Cmd/Ctrl+Enter without
 * stealing composer focus.
 */
export function SendShortcutToolbarToggle({
  disabled = false,
  testId = "composer-send-shortcut-toggle",
}: {
  disabled?: boolean;
  testId?: string;
}) {
  const t = useT();
  const mode = useSendShortcutMode();
  const isMac = isMacComposerPlatform();
  const current = formatSendShortcutKey(mode, isMac);
  const next = formatSendShortcutKey(
    mode === "enter" ? "mod-enter" : "enter",
    isMac,
  );
  const compactLabel = formatSendShortcutCompactKey(mode, isMac);

  return (
    <button
      aria-label={t(m.sendShortcutToggleAria, { current, next })}
      aria-pressed={mode === "mod-enter"}
      className="inline-flex h-7 shrink-0 items-center justify-center rounded-lg border border-app-border/80 bg-app-surface-soft/75 px-1.5 font-mono text-[11px] font-medium leading-none text-app-muted transition-colors duration-150 motion-reduce:transition-none hover:border-app-border-strong hover:bg-app-surface hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
      data-send-shortcut={mode}
      data-testid={testId}
      disabled={disabled}
      onClick={() => toggleSendShortcutMode()}
      onMouseDown={(event) => event.preventDefault()}
      title={t(m.sendShortcutToggleTitle, { current, next })}
      type="button"
    >
      <span className="whitespace-nowrap">{compactLabel}</span>
    </button>
  );
}

/**
 * Compact restrained trigger in the composer toolbar that opens the lazy-loaded
 * Focus Writing Sheet.
 */
export function ComposerExpandWritingButton({
  disabled = false,
  onExpand,
}: {
  disabled?: boolean;
  onExpand: () => void;
}) {
  const t = useT();
  const shortcut = formatExpandWritingShortcut(isMacComposerPlatform());

  return (
    <button
      aria-label={t(m.expandWritingLabel)}
      className="inline-flex size-7 shrink-0 items-center justify-center rounded-lg text-app-muted transition-colors duration-150 motion-reduce:transition-none hover:bg-app-surface-soft hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
      data-testid="composer-expand-writing-button"
      disabled={disabled}
      onClick={onExpand}
      title={t(m.expandWritingTitle, { shortcut })}
      type="button"
    >
      <Icon icon={ArrowExpand01Icon} size={15} />
    </button>
  );
}
