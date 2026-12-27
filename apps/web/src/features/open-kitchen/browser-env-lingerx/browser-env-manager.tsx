// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone, ref b2511c5411ecae7a0f8262b4f86868805a6c8c7c).

import { Tick02Icon } from "@hugeicons/core-free-icons";
import { type FormEvent, type KeyboardEvent, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import type {
  BrowserEnvironment,
  BrowserEnvironmentColor,
} from "../open-kitchen-types";
import {
  BROWSER_ENV_COLOR_ORDER,
  getBrowserEnvColorStyle,
} from "./browser-env-colors";
import { resolveBrowserEnvErrorMessage } from "./browser-env-errors";
import { browserEnvMessages as bm } from "./browser-env-lingerx.messages";

function colorLabelMessage(color: BrowserEnvironmentColor) {
  switch (color) {
    case "blue":
      return bm.colorBlue;
    case "green":
      return bm.colorGreen;
    case "orange":
      return bm.colorOrange;
    case "red":
      return bm.colorRed;
    case "purple":
      return bm.colorPurple;
    case "pink":
      return bm.colorPink;
    case "teal":
      return bm.colorTeal;
    case "yellow":
      return bm.colorYellow;
  }
}

export interface BrowserEnvEditModalProps {
  readonly editing?: BrowserEnvironment | null;
  readonly onClose: () => void;
  readonly onSubmit: (input: {
    readonly name: string;
    readonly color: BrowserEnvironmentColor;
  }) => Promise<{
    readonly ok: boolean;
    readonly code?: string;
    readonly error?: string;
  }>;
}

/**
 * Dialog for creating or editing a color-tagged isolated browser environment.
 */
export function BrowserEnvEditModal({
  editing,
  onClose,
  onSubmit,
}: BrowserEnvEditModalProps) {
  const t = useT();
  const initialColor: BrowserEnvironmentColor =
    editing && editing.color !== "neutral" ? editing.color : "blue";
  const [name, setName] = useState(editing?.name ?? "");
  const [color, setColor] = useState<BrowserEnvironmentColor>(initialColor);
  const [saving, setSaving] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const swatchRefs = useRef<Array<HTMLButtonElement | null>>([]);

  function handleSwatchKeyDown(
    event: KeyboardEvent<HTMLButtonElement>,
    idx: number,
  ) {
    let nextIdx: number | null = null;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      nextIdx = (idx + 1) % BROWSER_ENV_COLOR_ORDER.length;
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      nextIdx =
        (idx - 1 + BROWSER_ENV_COLOR_ORDER.length) %
        BROWSER_ENV_COLOR_ORDER.length;
    } else if (event.key === "Home") {
      nextIdx = 0;
    } else if (event.key === "End") {
      nextIdx = BROWSER_ENV_COLOR_ORDER.length - 1;
    }
    if (nextIdx === null) return;
    event.preventDefault();
    const nextColor = BROWSER_ENV_COLOR_ORDER[nextIdx];
    if (nextColor) {
      setColor(nextColor);
      swatchRefs.current[nextIdx]?.focus();
    }
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) {
      setErrorText(t(bm.errorNameRequired));
      return;
    }
    if (saving) return;
    setSaving(true);
    setErrorText(null);
    try {
      const res = await onSubmit({ name: trimmed, color });
      if (!res.ok) {
        setErrorText(resolveBrowserEnvErrorMessage(t, res.code));
        return;
      }
      onClose();
    } finally {
      setSaving(false);
    }
  }

  return (
    <ModalDialog
      closeOnBackdrop
      description={
        editing ? t(bm.editModalDescription) : t(bm.createModalDescription)
      }
      onClose={onClose}
      size="sm"
      title={editing ? t(bm.editModalTitle) : t(bm.createModalTitle)}
    >
      <form
        className="space-y-4 px-5 pb-5"
        data-testid="browser-env-edit-form"
        onSubmit={(event) => void handleSubmit(event)}
      >
        <div>
          <label
            className="mb-1.5 block text-xs font-medium text-foreground"
            htmlFor="browser-env-name-input"
          >
            {t(bm.nameLabel)}
          </label>
          <input
            className="h-9 w-full rounded-lg border border-input bg-background px-3 text-sm text-foreground outline-none transition-colors focus:border-app-focus focus:ring-2 focus:ring-app-focus/20"
            data-testid="browser-env-name-input"
            id="browser-env-name-input"
            maxLength={40}
            onChange={(event) => {
              setName(event.target.value);
              if (errorText) setErrorText(null);
            }}
            placeholder={t(bm.namePlaceholder)}
            type="text"
            value={name}
          />
        </div>

        <div>
          <span className="mb-2 block text-xs font-medium text-foreground">
            {t(bm.colorLabel)}
          </span>
          <div
            aria-label={t(bm.colorLabel)}
            className="flex flex-wrap items-center gap-2"
            data-testid="browser-env-color-picker"
            role="radiogroup"
          >
            {BROWSER_ENV_COLOR_ORDER.map((option, idx) => {
              const style = getBrowserEnvColorStyle(option);
              const selected = color === option;
              return (
                <button
                  aria-checked={selected}
                  aria-label={t(colorLabelMessage(option))}
                  className={cn(
                    "flex size-9 min-h-9 min-w-9 items-center justify-center rounded-full border transition-transform focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-app-focus",
                    selected
                      ? "scale-105 border-foreground"
                      : "border-transparent hover:scale-105",
                  )}
                  data-color={option}
                  data-testid={`browser-env-color-${option}`}
                  key={option}
                  onClick={() => setColor(option)}
                  onKeyDown={(event) => handleSwatchKeyDown(event, idx)}
                  ref={(node) => {
                    swatchRefs.current[idx] = node;
                  }}
                  role="radio"
                  style={selected ? style.ringStyle : undefined}
                  tabIndex={selected ? 0 : -1}
                  type="button"
                >
                  <span
                    className="flex size-6 items-center justify-center rounded-full text-white shadow-xs"
                    style={style.dotStyle}
                  >
                    {selected ? <Icon icon={Tick02Icon} size={13} /> : null}
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        {errorText ? (
          <p
            className="text-xs text-app-danger"
            data-testid="browser-env-form-error"
            role="alert"
          >
            {errorText}
          </p>
        ) : null}

        <div className="flex items-center justify-end gap-2 pt-1">
          <Button
            data-voice-close=""
            disabled={saving}
            onClick={onClose}
            size="compact"
            tone="ghost"
            type="button"
          >
            {t(bm.cancel)}
          </Button>
          <Button
            data-testid="browser-env-save-button"
            disabled={saving}
            size="compact"
            tone="primary"
            type="submit"
          >
            {saving
              ? t(bm.saving)
              : editing
                ? t(bm.saveEdit)
                : t(bm.saveCreate)}
          </Button>
        </div>
      </form>
    </ModalDialog>
  );
}

export interface BrowserEnvDeleteDialogProps {
  readonly environment: BrowserEnvironment;
  readonly onClose: () => void;
  readonly onConfirm: (envId: string) => Promise<{
    readonly ok: boolean;
    readonly code?: string;
    readonly error?: string;
  }>;
}

/**
 * Second-step destructive confirmation dialog shown before deleting a custom
 * browser environment and wiping all saved website sign-ins inside it.
 */
export function BrowserEnvDeleteDialog({
  environment,
  onClose,
  onConfirm,
}: BrowserEnvDeleteDialogProps) {
  const t = useT();
  const [deleting, setDeleting] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  async function handleDelete() {
    if (deleting) return;
    setDeleting(true);
    setErrorText(null);
    try {
      const res = await onConfirm(environment.id);
      if (!res.ok) {
        setErrorText(resolveBrowserEnvErrorMessage(t, res.code));
        return;
      }
      onClose();
    } finally {
      setDeleting(false);
    }
  }

  return (
    <ModalDialog
      closeOnBackdrop
      onClose={onClose}
      size="sm"
      title={t(bm.deleteDialogTitle, { name: environment.name })}
    >
      <div
        className="space-y-4 px-5 pb-5"
        data-testid="browser-env-delete-dialog"
      >
        <p className="text-xs leading-5 text-app-muted">
          {t(bm.deleteDialogBody, { name: environment.name })}
        </p>
        {errorText ? (
          <p className="text-xs text-app-danger" role="alert">
            {errorText}
          </p>
        ) : null}
        <div className="flex items-center justify-end gap-2">
          <Button
            data-voice-close=""
            disabled={deleting}
            onClick={onClose}
            size="compact"
            tone="ghost"
            type="button"
          >
            {t(bm.cancel)}
          </Button>
          <Button
            data-testid="browser-env-delete-confirm"
            data-voice-risk="never"
            disabled={deleting}
            onClick={() => void handleDelete()}
            size="compact"
            tone="danger"
            type="button"
          >
            {deleting ? t(bm.deleting) : t(bm.deleteConfirm)}
          </Button>
        </div>
      </div>
    </ModalDialog>
  );
}
