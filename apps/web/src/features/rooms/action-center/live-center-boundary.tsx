import { Component, type ErrorInfo, type ReactNode } from "react";

import { commonMessages } from "@/i18n/common.messages";
import { translate } from "@/i18n/language";

import { actionCenterMessages as m } from "./action-center.messages";

export const LIVE_CENTER_SIDEBAR_SHELL_CLASS =
  "app-secondary-navigation relative flex h-full w-full max-w-full min-w-0 flex-col bg-card md:w-[var(--sidebar-width)]";

export const LIVE_CENTER_DESKTOP_HEADER_CLASS =
  "app-secondary-navigation-header room-secondary-navigation-header relative z-40 flex h-(--app-header-height) shrink-0 items-center gap-1 pl-px pr-3";

export function LiveCenterSidebarFallback({
  desktopHeader = false,
}: {
  desktopHeader?: boolean;
}) {
  return (
    <section
      aria-busy="true"
      aria-label={translate(m.title)}
      className={LIVE_CENTER_SIDEBAR_SHELL_CLASS}
      data-testid="live-center-loading-fallback"
      data-voice-area="sidebar"
    >
      {desktopHeader ? (
        <header
          aria-hidden="true"
          className={LIVE_CENTER_DESKTOP_HEADER_CLASS}
        />
      ) : null}
      <div className="live-center-sidebar-surface flex min-h-0 flex-1 flex-col gap-3 px-3 py-3">
        <div className="h-5 w-24 rounded-md bg-muted/60 motion-safe:animate-pulse" />
        <div className="h-8 w-full rounded-lg bg-muted/50 motion-safe:animate-pulse" />
        <div className="h-8 w-full rounded-lg bg-muted/45 motion-safe:animate-pulse" />
        <div className="space-y-2 pt-1">
          <div className="h-12 rounded-xl bg-muted/45 motion-safe:animate-pulse" />
          <div className="h-12 rounded-xl bg-muted/40 motion-safe:animate-pulse" />
        </div>
      </div>
    </section>
  );
}

interface LiveCenterErrorBoundaryProps {
  children: ReactNode;
  desktopHeader?: boolean;
  mode?: "sidebar" | "overlay";
  resetKey: string;
}

interface LiveCenterErrorBoundaryState {
  failedKey: string | null;
}

export class LiveCenterErrorBoundary extends Component<
  LiveCenterErrorBoundaryProps,
  LiveCenterErrorBoundaryState
> {
  override state: LiveCenterErrorBoundaryState = { failedKey: null };

  static getDerivedStateFromError(): LiveCenterErrorBoundaryState {
    return { failedKey: "__pending__" };
  }

  override componentDidCatch(_error: Error, _info: ErrorInfo): void {
    this.setState({ failedKey: this.props.resetKey });
  }

  override render(): ReactNode {
    const failed =
      this.state.failedKey !== null &&
      (this.state.failedKey === "__pending__" ||
        this.state.failedKey === this.props.resetKey);
    if (!failed) {
      return this.props.children;
    }

    const content = (
      <div
        className="live-center-sidebar-surface flex min-h-0 flex-1 flex-col items-center justify-center gap-2.5 px-4 py-8 text-center"
        data-testid="live-center-error-fallback"
        role="alert"
      >
        <p className="text-xs font-medium text-foreground">
          {translate(m.loadFailedTitle)}
        </p>
        <p className="max-w-56 text-xs leading-5 text-muted-foreground">
          {translate(m.loadFailedDescription)}
        </p>
        <button
          className="rounded-lg border border-border bg-card px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-accent"
          onClick={() => this.setState({ failedKey: null })}
          type="button"
        >
          {translate(commonMessages.retry)}
        </button>
      </div>
    );

    if (this.props.mode === "overlay") {
      return (
        <div className="relative flex h-full min-h-0 flex-col bg-card">
          {content}
        </div>
      );
    }

    return (
      <section
        aria-label={translate(m.title)}
        className={LIVE_CENTER_SIDEBAR_SHELL_CLASS}
        data-voice-area="sidebar"
      >
        {this.props.desktopHeader ? (
          <header
            aria-hidden="true"
            className={LIVE_CENTER_DESKTOP_HEADER_CLASS}
          />
        ) : null}
        {content}
      </section>
    );
  }
}
