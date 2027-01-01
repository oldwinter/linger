// Lazy-injected Raycast x Orca styles for the on-demand onboarding modal,
// starter cards, and getting-started checklist drawer. Keeps initial CSS and
// globals.css untouched while avoiding standalone feature .css files.

const STYLE_ELEMENT_ID = "lingerx-onboarding-lx-styles";

const ONBOARDING_LX_CSS = `
.app-dialog.olx-modal-dialog {
  margin: auto;
  padding: 0;
  border: 0;
  background: transparent;
  box-shadow: none;
  max-width: none;
  max-height: none;
  overflow: visible;
}

.app-dialog.olx-modal-dialog::backdrop {
  background: hsl(var(--town-foreground) / 0.34);
  -webkit-backdrop-filter: blur(4px);
  backdrop-filter: blur(4px);
  animation: olxFadeIn 180ms cubic-bezier(0.22, 1, 0.36, 1);
}

:root[data-theme="dark"] .app-dialog.olx-modal-dialog::backdrop {
  background: hsl(var(--town-background) / 0.74);
}

:root[data-theme="dark"][data-theme-variant="black"]
  .app-dialog.olx-modal-dialog::backdrop {
  background: hsl(0 0% 0% / 0.82);
}

.olx-backdrop {
  position: fixed;
  inset: 0;
  z-index: 90;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 1rem;
  background: hsl(var(--town-foreground) / 0.34);
  animation: olxFadeIn 180ms cubic-bezier(0.22, 1, 0.36, 1);
}

:root[data-theme="dark"] .olx-backdrop {
  background: hsl(var(--town-background) / 0.74);
}

:root[data-theme="dark"][data-theme-variant="black"] .olx-backdrop {
  background: hsl(0 0% 0% / 0.82);
}

.olx-modal,
.olx-drawer-root,
.olx-starters-scope {
  --olx-surface: var(--app-surface);
  --olx-surface-soft: var(--app-surface-soft);
  --olx-card-bg: var(--app-surface);
  --olx-card-hover: var(--app-hover);
  --olx-border: var(--app-border);
  --olx-border-strong: var(--app-border-strong);
  --olx-inner-stroke: hsl(0 0% 100% / 0.88);
  --olx-text: var(--app-ink);
  --olx-muted: var(--app-muted);
  --olx-accent: var(--app-action);
  --olx-accent-fg: var(--app-action-foreground);
  --olx-accent-text: var(--app-ink);
  --olx-accent-soft: hsl(var(--town-foreground) / 0.06);
  --olx-accent-border: var(--app-border-strong);
  --olx-status-success: hsl(var(--town-success));
  --olx-status-success-text: var(--app-status-success-text);
  --olx-status-success-soft: var(--app-status-success-surface);
  --olx-status-success-border: var(--app-status-success-border);
  --olx-warn-soft: var(--app-status-warning-surface);
  --olx-warn-border: var(--app-status-warning-border);
  --olx-warn-text: var(--app-status-warning-text);
  --olx-warn-dot: hsl(var(--town-warning));
  --olx-keycap-bg: linear-gradient(
    180deg,
    hsl(var(--town-card)) 0%,
    hsl(var(--town-muted)) 100%
  );
  --olx-keycap-border: var(--app-border-strong);
  --olx-keycap-text: var(--app-ink);
  --olx-keycap-shadow:
    0 2px 0 hsl(var(--town-foreground) / 0.1),
    inset 0 1px 0 var(--olx-inner-stroke);
  --olx-mini-bg: var(--app-surface);
  --olx-switch-off: hsl(var(--town-foreground) / 0.18);
  --olx-switch-thumb-off: hsl(var(--town-card));
  --olx-seg-off: hsl(var(--town-foreground) / 0.14);
}

:root[data-theme="dark"] .olx-modal,
:root[data-theme="dark"] .olx-drawer-root,
:root[data-theme="dark"] .olx-starters-scope {
  --olx-surface: var(--app-surface);
  --olx-surface-soft: hsl(var(--town-popover));
  --olx-card-bg: var(--app-surface);
  --olx-card-hover: var(--app-selected);
  --olx-border: var(--app-border);
  --olx-border-strong: var(--app-border-strong);
  --olx-inner-stroke: hsl(0 0% 100% / 0.04);
  --olx-text: var(--app-ink);
  --olx-muted: var(--app-muted);
  --olx-accent: var(--app-action);
  --olx-accent-fg: var(--app-action-foreground);
  --olx-accent-text: var(--app-ink);
  --olx-accent-soft: hsl(var(--town-foreground) / 0.09);
  --olx-accent-border: var(--app-border-strong);
  --olx-keycap-bg: linear-gradient(
    180deg,
    hsl(var(--town-secondary)) 0%,
    hsl(var(--town-popover)) 100%
  );
  --olx-keycap-border: var(--app-border-strong);
  --olx-keycap-text: var(--app-ink);
  --olx-keycap-shadow:
    0 2px 0 hsl(0 0% 0% / 0.55), inset 0 1px 0 var(--olx-inner-stroke);
  --olx-mini-bg: hsl(var(--town-card));
  --olx-switch-off: hsl(var(--town-foreground) / 0.2);
  --olx-switch-thumb-off: hsl(var(--town-foreground));
  --olx-seg-off: hsl(var(--town-foreground) / 0.16);
}

:root[data-theme="dark"][data-theme-variant="black"] .olx-modal,
:root[data-theme="dark"][data-theme-variant="black"] .olx-drawer-root,
:root[data-theme="dark"][data-theme-variant="black"] .olx-starters-scope {
  --olx-surface: var(--app-surface);
  --olx-surface-soft: hsl(var(--town-popover));
  --olx-card-bg: hsl(var(--town-sidebar));
  --olx-card-hover: hsl(var(--town-accent));
  --olx-border: var(--app-border);
  --olx-border-strong: var(--app-border-strong);
  --olx-inner-stroke: hsl(0 0% 100% / 0.06);
  --olx-text: var(--app-ink);
  --olx-muted: var(--app-muted);
  --olx-keycap-bg: linear-gradient(
    180deg,
    hsl(var(--town-secondary)) 0%,
    hsl(var(--town-card)) 100%
  );
  --olx-keycap-border: var(--app-border-strong);
  --olx-keycap-text: var(--app-ink);
  --olx-keycap-shadow:
    0 2px 0 hsl(0 0% 0% / 0.7), inset 0 1px 0 var(--olx-inner-stroke);
  --olx-mini-bg: hsl(var(--town-card));
  --olx-switch-off: hsl(var(--town-foreground) / 0.22);
  --olx-switch-thumb-off: hsl(var(--town-foreground));
  --olx-seg-off: hsl(var(--town-foreground) / 0.18);
}

.olx-modal {
  position: relative;
  display: flex;
  flex-direction: column;
  width: min(47rem, calc(100vw - 1.5rem));
  max-height: min(41rem, calc(100dvh - 2rem));
  overflow: hidden;
  border-radius: 1.25rem;
  border: 1px solid var(--olx-border);
  background: var(--olx-surface);
  color: var(--olx-text);
  box-shadow:
    var(--town-shadow-xl),
    inset 0 1px 0 var(--olx-inner-stroke);
  animation: olxModalPop 240ms cubic-bezier(0.22, 1, 0.36, 1);
}

.olx-section-panel {
  border-radius: 1rem;
  border: 1px solid var(--olx-border);
  background: var(--olx-surface-soft);
}

.olx-card-box {
  border-radius: 0.875rem;
  border: 1px solid var(--olx-border);
  background: var(--olx-card-bg);
}

.olx-emerald-pill {
  border: 1px solid var(--olx-status-success-border);
  background: var(--olx-status-success-soft);
  color: var(--olx-status-success-text);
}

.olx-accent-text {
  color: var(--olx-accent-text);
}

.olx-accent-fill {
  background: var(--olx-accent);
}

.olx-dot-emerald {
  width: 0.375rem;
  height: 0.375rem;
  border-radius: 9999px;
  background: var(--olx-status-success);
  flex-shrink: 0;
}

.olx-dot-amber {
  width: 0.375rem;
  height: 0.375rem;
  border-radius: 9999px;
  background: var(--olx-warn-dot);
  flex-shrink: 0;
}

.olx-preset-btn {
  border-radius: 0.4375rem;
  border: 1px solid var(--olx-border);
  background: var(--olx-card-bg);
  color: var(--olx-muted);
  padding: 0.1875rem 0.5625rem;
  font-size: 11px;
  font-weight: 500;
  transition:
    color 140ms ease,
    border-color 140ms ease,
    background-color 140ms ease;
}

.olx-preset-btn:hover {
  color: var(--olx-text);
  background: var(--olx-card-hover);
}

.olx-preset-btn--active {
  border-color: var(--olx-accent-border);
  background: var(--olx-accent-soft);
  color: var(--olx-accent-text);
}

.olx-warn-banner {
  border-radius: 0.5rem;
  border: 1px solid var(--olx-warn-border);
  background: var(--olx-warn-soft);
  color: var(--olx-warn-text);
}

.olx-step-seg {
  height: 0.375rem;
  border-radius: 9999px;
  background: var(--olx-seg-off);
  transition: background-color 200ms ease;
}

.olx-step-seg--active {
  background: var(--olx-accent);
}

.olx-switch {
  position: relative;
  display: inline-flex;
  align-items: center;
  width: 2.25rem;
  height: 1.25rem;
  flex-shrink: 0;
  border-radius: 9999px;
  border: 1px solid var(--olx-border);
  background: var(--olx-switch-off);
  transition:
    background-color 160ms ease,
    border-color 160ms ease;
}

.olx-switch--on {
  border-color: var(--olx-accent);
  background: var(--olx-accent);
}

.olx-switch-thumb {
  pointer-events: none;
  display: block;
  width: 0.875rem;
  height: 0.875rem;
  border-radius: 9999px;
  background: var(--olx-switch-thumb-off);
  box-shadow: 0 1px 2px hsl(0 0% 0% / 0.28);
  transform: translateX(2px);
  transition:
    transform 160ms cubic-bezier(0.34, 1.56, 0.64, 1),
    background-color 160ms ease;
}

.olx-switch--on .olx-switch-thumb {
  background: var(--olx-accent-fg);
  transform: translateX(18px);
}

.olx-starter-card {
  border-radius: 0.875rem;
  border: 1px solid var(--olx-border);
  background: var(--olx-card-bg);
  transition:
    border-color 160ms ease,
    background-color 160ms ease,
    box-shadow 160ms ease;
}

.olx-starter-card:hover {
  border-color: var(--olx-accent-border);
  background: var(--olx-card-hover);
}

.olx-starter-card--active {
  border-color: var(--olx-accent-border);
  background: var(--olx-accent-soft);
  box-shadow: inset 0 0 0 1px var(--olx-accent-border);
}

.olx-keycap {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 2.25rem;
  height: 2.25rem;
  padding: 0 0.6875rem;
  border-radius: 0.5rem;
  border: 1px solid var(--olx-keycap-border);
  background: var(--olx-keycap-bg);
  box-shadow: var(--olx-keycap-shadow);
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 0.875rem;
  font-weight: 600;
  letter-spacing: 0.01em;
  color: var(--olx-keycap-text);
  transition:
    transform 160ms cubic-bezier(0.34, 1.56, 0.64, 1),
    border-color 160ms ease,
    box-shadow 160ms ease;
}

.olx-keycap--active {
  transform: translateY(1px) scale(0.98);
  border-color: var(--olx-accent-border);
  box-shadow:
    0 0 0 3px var(--olx-accent-soft),
    inset 0 1px 0 var(--olx-inner-stroke);
}

.olx-mini-panel {
  border-radius: 0.875rem;
  border: 1px solid var(--olx-border-strong);
  background: var(--olx-mini-bg);
  box-shadow:
    var(--town-shadow-md),
    inset 0 1px 0 var(--olx-inner-stroke);
  animation: olxSpringPop 320ms cubic-bezier(0.34, 1.56, 0.64, 1);
}

.olx-mini-panel .bg-muted {
  box-shadow: inset 0 0 0 1px var(--olx-border);
}

.olx-island-pill {
  display: inline-flex;
  align-items: center;
  gap: 0.5rem;
  padding: 0.375rem 0.875rem;
  border-radius: 9999px;
  background: hsl(var(--town-primary));
  color: hsl(var(--town-primary-foreground));
  border: 1px solid var(--olx-border-strong);
  box-shadow:
    var(--town-shadow-lg),
    inset 0 1px 0 var(--olx-inner-stroke);
  animation: olxSpringPop 280ms cubic-bezier(0.34, 1.56, 0.64, 1);
}

:root[data-theme="dark"] .olx-island-pill {
  background: hsl(var(--town-background));
  color: hsl(var(--town-foreground));
}

.olx-drawer-backdrop {
  position: fixed;
  inset: 0;
  z-index: 80;
  display: flex;
  align-items: flex-start;
  justify-content: flex-end;
  padding: calc(max(var(--app-header-height, 3.5rem), var(--olx-settings-bar-bottom, 0px)) + 0.75rem) 0.75rem 0.75rem;
}

.olx-drawer {
  position: relative;
  z-index: 10;
  display: flex;
  flex-direction: column;
  width: min(24rem, calc(100vw - 1.5rem));
  max-height: 100%;
  overflow: hidden;
  border-radius: 1rem;
  border: 1px solid var(--olx-border);
  background: var(--olx-surface);
  color: var(--olx-text);
  box-shadow:
    var(--town-shadow-xl),
    inset 0 1px 0 var(--olx-inner-stroke);
  animation: olxDrawerSlide 200ms cubic-bezier(0.22, 1, 0.36, 1);
}

.olx-milestone-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 1.25rem;
  height: 1.25rem;
  flex-shrink: 0;
  border-radius: 9999px;
  border: 1px solid var(--olx-border);
  background: var(--olx-surface-soft);
  color: var(--olx-muted);
}

.olx-milestone-badge--done {
  border-color: var(--olx-status-success-border);
  background: var(--olx-status-success-soft);
  color: var(--olx-status-success-text);
}

.olx-pair-modal {
  width: min(30rem, calc(100vw - 1.5rem));
}

.olx-qr-frame {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0.75rem;
  border-radius: 1rem;
  background: hsl(0 0% 100%);
  border: 1px solid var(--olx-border);
  box-shadow: var(--town-shadow-lg);
}

.olx-protocol-bar {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 0.375rem;
  padding: 0.25rem;
  border-radius: 0.75rem;
  border: 1px solid var(--olx-border);
  background: var(--olx-surface-soft);
}

.olx-protocol-pill {
  display: inline-flex;
  align-items: center;
  gap: 0.375rem;
  border-radius: 0.5rem;
  border: 1px solid transparent;
  padding: 0.3125rem 0.625rem;
  font-size: 12px;
  font-weight: 500;
  color: var(--olx-muted);
  background: transparent;
  transition:
    color 140ms ease,
    border-color 140ms ease,
    background-color 140ms ease;
}

.olx-protocol-pill:hover:not(:disabled) {
  color: var(--olx-text);
  background: var(--olx-card-hover);
}

.olx-protocol-pill--active {
  color: var(--olx-text);
  border-color: var(--olx-border);
  background: var(--olx-card-bg);
  box-shadow: var(--town-shadow-sm);
}

.olx-protocol-pill:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.olx-pin-digits {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 2rem;
  font-weight: 700;
  letter-spacing: 0.22em;
  font-variant-numeric: tabular-nums;
  color: var(--olx-text);
}

@keyframes olxFadeIn {
  from {
    opacity: 0;
  }
  to {
    opacity: 1;
  }
}

@keyframes olxModalPop {
  from {
    opacity: 0;
    transform: translateY(8px) scale(0.98);
  }
  to {
    opacity: 1;
    transform: translateY(0) scale(1);
  }
}

@keyframes olxSpringPop {
  0% {
    opacity: 0;
    transform: translateY(-6px) scale(0.94);
  }
  100% {
    opacity: 1;
    transform: translateY(0) scale(1);
  }
}

@keyframes olxDrawerSlide {
  from {
    opacity: 0;
    transform: translateY(-6px) scale(0.98);
  }
  to {
    opacity: 1;
    transform: translateY(0) scale(1);
  }
}

@media (prefers-reduced-motion: reduce) {
  .olx-backdrop,
  .olx-modal,
  .olx-mini-panel,
  .olx-island-pill,
  .olx-drawer {
    animation: none;
  }
}
`;

export function ensureOnboardingLxStyles(): void {
  if (typeof document === "undefined") return;
  if (document.getElementById(STYLE_ELEMENT_ID)) return;
  const style = document.createElement("style");
  style.id = STYLE_ELEMENT_ID;
  style.textContent = ONBOARDING_LX_CSS;
  document.head.appendChild(style);
}
