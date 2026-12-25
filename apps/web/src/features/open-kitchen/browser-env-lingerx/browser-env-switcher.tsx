// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone, ref b2511c5411ecae7a0f8262b4f86868805a6c8c7c).

import {
  Add01Icon,
  ArrowDown01Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  createBrowserEnvironment,
  getOpenKitchenBridge,
  listBrowserEnvironments,
} from "../open-kitchen-store";
import type {
  BrowserEnvironment,
  BrowserEnvironmentColor,
} from "../open-kitchen-types";
import { getBrowserEnvColorStyle } from "./browser-env-colors";
import { browserEnvMessages as bm } from "./browser-env-lingerx.messages";
import { BrowserEnvEditModal } from "./browser-env-manager";

export interface BrowserEnvSwitcherProps {
  readonly envId: string;
  readonly onChange: (envId: string) => void;
}

/**
 * Compact color-tagged environment switcher mounted in the desktop URL preview
 * toolbar so users can switch isolated sign-in containers with one click.
 * Renders its menu as a body portal so parent overflow clipping never cuts it
 * off and UrlPreviewPanel automatically hides the native WebContentsView while
 * the menu is open.
 */
export function BrowserEnvSwitcher({
  envId,
  onChange,
}: BrowserEnvSwitcherProps) {
  const t = useT();
  const [environments, setEnvironments] = useState<
    readonly BrowserEnvironment[]
  >(() => [
    { id: "default", name: "Default", color: "neutral", isDefault: true },
  ]);
  const [open, setOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [menuPos, setMenuPos] = useState<{
    readonly left: number;
    readonly top: number;
  } | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const supportsEnvs = Boolean(getOpenKitchenBridge()?.listEnvironments);

  const loadEnvs = useCallback(async () => {
    if (!getOpenKitchenBridge()?.listEnvironments) return;
    const snap = await listBrowserEnvironments();
    setEnvironments(snap.environments);
  }, []);

  useEffect(() => {
    if (!supportsEnvs) return;
    void loadEnvs();
  }, [supportsEnvs, loadEnvs]);

  const updateMenuPosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const menuWidth = 224;
    const maxLeft = Math.max(8, window.innerWidth - menuWidth - 8);
    setMenuPos({
      left: Math.min(Math.max(8, rect.left), maxLeft),
      top: rect.bottom + 6,
    });
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    updateMenuPosition();
    window.addEventListener("resize", updateMenuPosition);
    window.addEventListener("scroll", updateMenuPosition, true);
    return () => {
      window.removeEventListener("resize", updateMenuPosition);
      window.removeEventListener("scroll", updateMenuPosition, true);
    };
  }, [open, updateMenuPosition]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (
        rootRef.current?.contains(target) ||
        menuRef.current?.contains(target)
      ) {
        return;
      }
      setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  if (!supportsEnvs) return null;

  const activeEnv = environments.find((env) => env.id === envId) ??
    environments[0] ?? {
      id: "default",
      name: "Default",
      color: "neutral" as const,
      isDefault: true,
    };
  const activeLabel = activeEnv.isDefault
    ? t(bm.defaultEnvName)
    : activeEnv.name;
  const activeStyle = getBrowserEnvColorStyle(
    activeEnv.isDefault ? "neutral" : activeEnv.color,
  );

  async function handleCreate(input: {
    readonly name: string;
    readonly color: BrowserEnvironmentColor;
  }) {
    const res = await createBrowserEnvironment(input);
    if (res.ok && res.snapshot) {
      setEnvironments(res.snapshot.environments);
      if (res.environment) {
        onChange(res.environment.id);
      }
    }
    return { ok: res.ok, error: res.error };
  }

  return (
    <>
      <div className="relative shrink-0" ref={rootRef}>
        <button
          aria-expanded={open}
          aria-haspopup="menu"
          aria-label={t(bm.switcherButtonAria, { name: activeLabel })}
          className="inline-flex h-7 max-w-32 items-center gap-1.5 rounded-lg border border-border bg-app-surface-soft px-2 text-[11px] font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-app-focus"
          data-browser-env-id={activeEnv.id}
          data-testid="url-preview-env-switcher"
          onClick={() => {
            if (!open) void loadEnvs();
            setOpen((prev) => !prev);
          }}
          ref={triggerRef}
          style={activeStyle.badgeStyle}
          type="button"
        >
          <span
            aria-hidden="true"
            className="size-2 shrink-0 rounded-full"
            style={activeStyle.dotStyle}
          />
          <span className="truncate">{activeLabel}</span>
          <Icon
            className="shrink-0 opacity-70"
            icon={ArrowDown01Icon}
            size={11}
          />
        </button>

        {open && typeof document !== "undefined"
          ? createPortal(
              <div
                aria-label={t(bm.switcherMenuTitle)}
                className="fixed z-50 w-56 rounded-xl border border-border bg-card p-1.5 shadow-lg"
                data-testid="url-preview-env-menu"
                ref={menuRef}
                role="menu"
                style={
                  menuPos
                    ? { left: menuPos.left, top: menuPos.top }
                    : { left: 8, top: 48 }
                }
              >
                <div className="px-2 py-1">
                  <p className="text-2xs font-semibold text-foreground">
                    {t(bm.switcherMenuTitle)}
                  </p>
                  <p className="text-[11px] text-app-muted">
                    {t(bm.switcherHint)}
                  </p>
                </div>
                <div className="my-1 border-t border-border" />
                <div className="max-h-56 space-y-0.5 overflow-y-auto">
                  {environments.map((env) => {
                    const label = env.isDefault
                      ? t(bm.defaultEnvName)
                      : env.name;
                    const style = getBrowserEnvColorStyle(
                      env.isDefault ? "neutral" : env.color,
                    );
                    const selected = env.id === activeEnv.id;
                    return (
                      <button
                        aria-checked={selected}
                        className={cn(
                          "flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-xs transition-colors",
                          selected
                            ? "bg-accent font-medium text-foreground"
                            : "text-foreground hover:bg-accent/60",
                        )}
                        data-testid={`url-preview-env-option-${env.id}`}
                        key={env.id}
                        onClick={() => {
                          setOpen(false);
                          if (env.id !== envId) {
                            onChange(env.id);
                          }
                        }}
                        role="menuitemradio"
                        type="button"
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <span
                            aria-hidden="true"
                            className="size-2 shrink-0 rounded-full"
                            style={style.dotStyle}
                          />
                          <span className="truncate">{label}</span>
                        </span>
                        {selected ? (
                          <Icon
                            className="shrink-0 text-foreground"
                            icon={Tick02Icon}
                            size={13}
                          />
                        ) : null}
                      </button>
                    );
                  })}
                </div>
                <div className="my-1 border-t border-border" />
                <button
                  className="flex w-full items-center gap-1.5 rounded-lg px-2 py-1.5 text-left text-xs font-medium text-foreground transition-colors hover:bg-accent"
                  data-testid="url-preview-env-new"
                  onClick={() => {
                    setOpen(false);
                    setCreating(true);
                  }}
                  role="menuitem"
                  type="button"
                >
                  <Icon icon={Add01Icon} size={13} />
                  <span>{t(bm.newEnvironment)}</span>
                </button>
              </div>,
              document.body,
            )
          : null}
      </div>

      {creating ? (
        <BrowserEnvEditModal
          onClose={() => setCreating(false)}
          onSubmit={handleCreate}
        />
      ) : null}
    </>
  );
}
