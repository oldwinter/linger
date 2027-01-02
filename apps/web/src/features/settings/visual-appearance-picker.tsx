import "@/app/library-surface.css";
import { type KeyboardEvent, useId, useRef } from "react";

import { useTheme, type ThemePreference } from "@/app/theme";
import { themeMessages } from "@/app/theme.messages";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";

import { settingsIaMessages as ia } from "./settings-ia-lingerx.messages";
import { SettingRow } from "./settings-ui";

interface ThemeCardOption {
  readonly hint: Message<string>;
  readonly label: Message<string>;
  readonly value: ThemePreference;
}

const THEME_CARD_OPTIONS: readonly ThemeCardOption[] = [
  {
    hint: ia.appearanceThemeLightHint,
    label: themeMessages.light,
    value: "light",
  },
  {
    hint: ia.appearanceThemeDarkHint,
    label: themeMessages.dark,
    value: "dark",
  },
  {
    hint: ia.appearanceThemeBlackHint,
    label: themeMessages.black,
    value: "black",
  },
  {
    hint: ia.appearanceThemeSystemHint,
    label: themeMessages.system,
    value: "system",
  },
];

function MiniRoomThumbnail({ mode }: { readonly mode: ThemePreference }) {
  if (mode === "system") {
    return (
      <span
        aria-hidden="true"
        className="settings-appearance-thumb"
        data-preview-mode="system"
      >
        <span className="settings-appearance-thumb-half" data-half="light">
          <span
            className="settings-appearance-thumb-line w-3/4"
            data-emphasis="ink"
          />
          <span className="settings-appearance-thumb-bubble" />
          <span className="settings-appearance-thumb-composer" />
        </span>
        <span className="settings-appearance-thumb-half" data-half="dark">
          <span
            className="settings-appearance-thumb-line w-3/4"
            data-emphasis="ink"
          />
          <span className="settings-appearance-thumb-bubble" />
          <span className="settings-appearance-thumb-composer" />
        </span>
      </span>
    );
  }

  return (
    <span
      aria-hidden="true"
      className="settings-appearance-thumb"
      data-preview-mode={mode}
    >
      <span className="settings-appearance-thumb-rail">
        <span
          className="settings-appearance-thumb-line w-4/5"
          data-emphasis="ink"
        />
        <span className="settings-appearance-thumb-line w-3/5" />
        <span className="settings-appearance-thumb-line w-2/3" />
      </span>
      <span className="settings-appearance-thumb-stage">
        <span className="flex flex-col gap-1">
          <span
            className="settings-appearance-thumb-line w-1/2"
            data-emphasis="ink"
          />
          <span className="settings-appearance-thumb-line w-3/4" />
        </span>
        <span className="settings-appearance-thumb-bubble" />
        <span className="settings-appearance-thumb-composer" />
      </span>
    </span>
  );
}

/**
 * R17 Revolut-inspired visual appearance picker: 4 CSS-drawn miniature Room
 * thumbnail cards (Light, Dark, Pure Black OLED, System) with zero bitmap
 * images and a crisp `1.5px` `--app-ink` active ring.
 */
export function VisualAppearancePicker() {
  const t = useT();
  const labelId = useId();
  const { preference, setPreference } = useTheme();
  const themeRadioRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const hasSelectedTheme = THEME_CARD_OPTIONS.some(
    (option) => option.value === preference,
  );

  function handleThemeKeyDown(
    event: KeyboardEvent<HTMLButtonElement>,
    index: number,
  ) {
    let nextIndex: number | undefined;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      nextIndex = (index + 1) % THEME_CARD_OPTIONS.length;
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      nextIndex =
        (index - 1 + THEME_CARD_OPTIONS.length) % THEME_CARD_OPTIONS.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = THEME_CARD_OPTIONS.length - 1;
    }
    if (nextIndex === undefined) return;
    event.preventDefault();
    const next = THEME_CARD_OPTIONS[nextIndex];
    if (!next) return;
    setPreference(next.value);
    themeRadioRefs.current[nextIndex]?.focus();
  }

  return (
    <SettingRow
      controlLayout="stacked"
      data-testid="visual-appearance-picker"
      description={t(themeMessages.appearanceHint)}
      footer={
        <div
          aria-labelledby={labelId}
          className="settings-appearance-grid mt-3.5"
          data-testid="appearance-theme-cards"
          role="radiogroup"
        >
          {THEME_CARD_OPTIONS.map((option, index) => {
            const active = preference === option.value;
            const focusable = active || (!hasSelectedTheme && index === 0);
            return (
              <button
                aria-checked={active}
                aria-label={t(option.label)}
                className="settings-appearance-card focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                data-theme-card={option.value}
                key={option.value}
                onClick={() => setPreference(option.value)}
                onKeyDown={(event) => handleThemeKeyDown(event, index)}
                ref={(node) => {
                  themeRadioRefs.current[index] = node;
                }}
                role="radio"
                tabIndex={focusable ? 0 : -1}
                type="button"
              >
                <MiniRoomThumbnail mode={option.value} />
                <span className="flex flex-col px-0.5">
                  <span className="text-xs font-medium text-foreground">
                    {t(option.label)}
                  </span>
                  <span className="text-[11px] text-muted-foreground">
                    {t(option.hint)}
                  </span>
                </span>
              </button>
            );
          })}
        </div>
      }
      label={<span id={labelId}>{t(themeMessages.appearance)}</span>}
    />
  );
}
