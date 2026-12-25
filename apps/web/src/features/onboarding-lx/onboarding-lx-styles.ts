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
  background: rgba(10, 12, 18, 0.42);
  -webkit-backdrop-filter: blur(4px);
  backdrop-filter: blur(4px);
  animation: olxFadeIn 180ms cubic-bezier(0.22, 1, 0.36, 1);
}

:root[data-theme="dark"] .app-dialog.olx-modal-dialog::backdrop {
  background: rgba(5, 6, 10, 0.74);
}

:root[data-theme="dark"][data-theme-variant="black"]
  .app-dialog.olx-modal-dialog::backdrop {
  background: rgba(0, 0, 0, 0.82);
}

.olx-backdrop {
  position: fixed;
  inset: 0;
  z-index: 90;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 1rem;
  background: rgba(10, 12, 18, 0.42);
  animation: olxFadeIn 180ms cubic-bezier(0.22, 1, 0.36, 1);
}

:root[data-theme="dark"] .olx-backdrop {
  background: rgba(5, 6, 10, 0.74);
}

:root[data-theme="dark"][data-theme-variant="black"] .olx-backdrop {
  background: rgba(0, 0, 0, 0.82);
}

.olx-modal,
.olx-drawer-root,
.olx-starters-scope {
  --olx-surface: #ffffff;
  --olx-surface-soft: #f6f7f9;
  --olx-card-bg: #ffffff;
  --olx-card-hover: #f3f5f8;
  --olx-border: rgba(15, 23, 42, 0.11);
  --olx-inner-stroke: rgba(255, 255, 255, 0.92);
  --olx-text: #111827;
  --olx-muted: #525866;
  --olx-accent: #059669;
  --olx-accent-text: #047857;
  --olx-accent-soft: rgba(16, 185, 129, 0.11);
  --olx-accent-border: rgba(16, 185, 129, 0.36);
  --olx-warn-soft: rgba(245, 158, 11, 0.12);
  --olx-warn-border: rgba(245, 158, 11, 0.38);
  --olx-warn-text: #b45309;
  --olx-keycap-bg: linear-gradient(180deg, #ffffff 0%, #f1f3f6 100%);
  --olx-keycap-border: rgba(15, 23, 42, 0.16);
  --olx-keycap-text: #111827;
  --olx-keycap-shadow:
    0 2px 0 rgba(15, 23, 42, 0.12), inset 0 1px 0 rgba(255, 255, 255, 0.96);
  --olx-mini-bg: #f0fdf8;
  --olx-switch-off: rgba(15, 23, 42, 0.18);
  --olx-seg-off: rgba(15, 23, 42, 0.14);
}

:root[data-theme="dark"] .olx-modal,
:root[data-theme="dark"] .olx-drawer-root,
:root[data-theme="dark"] .olx-starters-scope {
  --olx-surface: #14161b;
  --olx-surface-soft: #1b1e26;
  --olx-card-bg: #191c23;
  --olx-card-hover: #21252f;
  --olx-border: rgba(255, 255, 255, 0.1);
  --olx-inner-stroke: rgba(255, 255, 255, 0.08);
  --olx-text: #f3f5f8;
  --olx-muted: #98a0b2;
  --olx-accent: #10b981;
  --olx-accent-text: #34d399;
  --olx-accent-soft: rgba(16, 185, 129, 0.14);
  --olx-accent-border: rgba(16, 185, 129, 0.4);
  --olx-warn-soft: rgba(245, 158, 11, 0.14);
  --olx-warn-border: rgba(245, 158, 11, 0.4);
  --olx-warn-text: #fbbf24;
  --olx-keycap-bg: linear-gradient(180deg, #272b36 0%, #1d2028 100%);
  --olx-keycap-border: rgba(255, 255, 255, 0.16);
  --olx-keycap-text: #f5f7fa;
  --olx-keycap-shadow:
    0 2px 0 rgba(0, 0, 0, 0.55), inset 0 1px 0 rgba(255, 255, 255, 0.14);
  --olx-mini-bg: #13211e;
  --olx-switch-off: rgba(255, 255, 255, 0.18);
  --olx-seg-off: rgba(255, 255, 255, 0.16);
}

:root[data-theme="dark"][data-theme-variant="black"] .olx-modal,
:root[data-theme="dark"][data-theme-variant="black"] .olx-drawer-root,
:root[data-theme="dark"][data-theme-variant="black"] .olx-starters-scope {
  --olx-surface: var(--app-surface, #111111);
  --olx-surface-soft: var(--app-surface-soft, #212121);
  --olx-card-bg: #0c0c0c;
  --olx-card-hover: #1a1a1a;
  --olx-border: rgba(255, 255, 255, 0.12);
  --olx-inner-stroke: rgba(255, 255, 255, 0.08);
  --olx-text: var(--app-ink, #f0f0f0);
  --olx-muted: var(--app-muted, #adadad);
  --olx-keycap-bg: linear-gradient(180deg, #1f1f1f 0%, #141414 100%);
  --olx-keycap-border: rgba(255, 255, 255, 0.16);
  --olx-keycap-text: #f0f0f0;
  --olx-keycap-shadow:
    0 2px 0 rgba(0, 0, 0, 0.7), inset 0 1px 0 rgba(255, 255, 255, 0.12);
  --olx-mini-bg: #0b1613;
  --olx-switch-off: rgba(255, 255, 255, 0.2);
  --olx-seg-off: rgba(255, 255, 255, 0.16);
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
    0 28px 72px -18px rgba(15, 23, 42, 0.22),
    0 0 0 1px rgba(15, 23, 42, 0.04),
    inset 0 1px 0 var(--olx-inner-stroke);
  animation: olxModalPop 240ms cubic-bezier(0.22, 1, 0.36, 1);
}

:root[data-theme="dark"] .olx-modal {
  box-shadow:
    0 32px 84px -18px rgba(0, 0, 0, 0.72),
    0 0 0 1px rgba(255, 255, 255, 0.05),
    inset 0 1px 0 var(--olx-inner-stroke);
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
  border: 1px solid var(--olx-accent-border);
  background: var(--olx-accent-soft);
  color: var(--olx-accent-text);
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
  background: var(--olx-accent);
  flex-shrink: 0;
}

.olx-dot-amber {
  width: 0.375rem;
  height: 0.375rem;
  border-radius: 9999px;
  background: #f59e0b;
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
  background: #ffffff;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.28);
  transform: translateX(2px);
  transition: transform 160ms cubic-bezier(0.34, 1.56, 0.64, 1);
}

.olx-switch--on .olx-switch-thumb {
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
    inset 0 1px 0 rgba(255, 255, 255, 0.16);
}

.olx-mini-panel {
  border-radius: 0.875rem;
  border: 1px solid var(--olx-accent-border);
  background: var(--olx-mini-bg);
  box-shadow:
    0 14px 36px -12px rgba(0, 0, 0, 0.35),
    inset 0 1px 0 var(--olx-inner-stroke);
  animation: olxSpringPop 320ms cubic-bezier(0.34, 1.56, 0.64, 1);
}

.olx-island-pill {
  display: inline-flex;
  align-items: center;
  gap: 0.5rem;
  padding: 0.375rem 0.875rem;
  border-radius: 9999px;
  background: #0b0d12;
  color: #f4f6fa;
  border: 1px solid rgba(255, 255, 255, 0.16);
  box-shadow:
    0 10px 26px -8px rgba(0, 0, 0, 0.55),
    inset 0 1px 0 rgba(255, 255, 255, 0.12);
  animation: olxSpringPop 280ms cubic-bezier(0.34, 1.56, 0.64, 1);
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
    0 24px 64px -16px rgba(0, 0, 0, 0.55),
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
  border-color: var(--olx-accent-border);
  background: var(--olx-accent-soft);
  color: var(--olx-accent-text);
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
  background: #ffffff;
  border: 1px solid rgba(15, 23, 42, 0.1);
  box-shadow: 0 10px 28px -12px rgba(15, 23, 42, 0.28);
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
  box-shadow: 0 1px 2px rgba(15, 23, 42, 0.08);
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
