import {
  ArrowRight01Icon,
  Cancel01Icon,
  CubeIcon,
} from "@hugeicons/core-free-icons";
import {
  Component,
  Suspense,
  useEffect,
  useRef,
  useState,
  type ErrorInfo,
  type ReactNode,
} from "react";
import { Link } from "react-router";

import { Icon } from "@/components/ui/icon";
import {
  family as albumFamily,
  players,
} from "@/features/agent-tower-lingerx/pocket/album/album.messages";
import PocketMini from "@/features/agent-tower-lingerx/pocket/album/mini";
import type { StudioHistoryState } from "@/features/live-studio/studio-hash";
import { useT } from "@/i18n/use-translation";

import type { CanvasAgentFigureInfo } from "./canvas-figure-sync";
import { opsCanvasMessages as m } from "./ops-canvas.messages";

export const CANVAS_TURNTABLE_STAGE_STYLE = {
  height: "clamp(104px, 16.5vh, 152px)",
  minHeight: 104,
} as const;

export const CANVAS_TURNTABLE_POPOVER_STYLE = {
  gap: 10,
  maxHeight: "calc(100% - 8.25rem)",
  padding: 12,
  width: "min(352px, calc(100vw - 2rem))",
} as const;

export interface CanvasTurntablePreviewBoxProps {
  readonly figureInfo?: CanvasAgentFigureInfo;
  readonly label: string;
  readonly testId: string;
}

export function CanvasTurntablePreviewBox({
  figureInfo,
  label,
  testId,
}: CanvasTurntablePreviewBoxProps) {
  return (
    <div
      className="flex shrink-0 flex-col items-center justify-center gap-2 rounded-xl border border-border bg-app-surface-soft"
      data-testid={testId}
      style={CANVAS_TURNTABLE_STAGE_STYLE}
    >
      {figureInfo ? (
        <PocketMini
          color={figureInfo.color}
          figure={figureInfo.figure}
          size={72}
        />
      ) : (
        <span className="inline-flex size-10 items-center justify-center rounded-xl border border-border bg-app-surface text-app-muted">
          <Icon icon={CubeIcon} size={20} />
        </span>
      )}
      <span className="text-2xs font-medium text-app-muted">{label}</span>
    </div>
  );
}

interface ErrorBoundaryProps {
  readonly resetKey: string;
  readonly fallback: ReactNode;
  readonly children: ReactNode;
}

interface ErrorBoundaryState {
  readonly hasError: boolean;
  readonly capturedResetKey: string;
}

/**
 * Local resettable ErrorBoundary isolating lazy 3D Turntable chunk or runtime
 * errors so `OpsCanvasView` never crashes or unmounts.
 */
export class CanvasTurntableErrorBoundary extends Component<
  ErrorBoundaryProps,
  ErrorBoundaryState
> {
  override state: ErrorBoundaryState = {
    capturedResetKey: this.props.resetKey,
    hasError: false,
  };

  static getDerivedStateFromError(): Partial<ErrorBoundaryState> {
    return { hasError: true };
  }

  static getDerivedStateFromProps(
    props: ErrorBoundaryProps,
    state: ErrorBoundaryState,
  ): ErrorBoundaryState | null {
    if (state.hasError && props.resetKey !== state.capturedResetKey) {
      return {
        capturedResetKey: props.resetKey,
        hasError: false,
      };
    }
    if (props.resetKey !== state.capturedResetKey) {
      return {
        capturedResetKey: props.resetKey,
        hasError: state.hasError,
      };
    }
    return null;
  }

  override componentDidCatch(_error: Error, _info: ErrorInfo): void {
    // Handled locally via the 2D PocketMini fallback UI.
  }

  override render() {
    if (this.state.hasError) {
      return this.props.fallback;
    }
    return this.props.children;
  }
}

export interface CanvasTurntablePopoverShellProps {
  readonly actorId: string;
  readonly agentTitle: string;
  readonly figureInfo?: CanvasAgentFigureInfo;
  readonly mode: "loading" | "fallback";
  readonly nodeId: string;
  readonly roomHref?: string | null;
  readonly towerHref: string;
  readonly towerState?: StudioHistoryState;
  readonly onBeforeOpenTower: () => void;
  readonly onClose: () => void;
}

/**
 * Lightweight zero-WebGL popover shell shared by the outer `<Suspense>` loading
 * fallback and the local ErrorBoundary fallback so first click renders instantly
 * and chunk errors degrade cleanly to a closeable 2D PocketMini card.
 */
export function CanvasTurntablePopoverShell({
  actorId,
  agentTitle,
  figureInfo,
  mode,
  nodeId,
  onBeforeOpenTower,
  onClose,
  roomHref,
  towerHref,
  towerState,
}: CanvasTurntablePopoverShellProps) {
  const t = useT();
  const dialogRef = useRef<HTMLElement | null>(null);
  const figureLabel = figureInfo ? t(players[figureInfo.figure]) : null;
  const familyLabel = figureInfo ? t(albumFamily(figureInfo.figure)) : null;

  useEffect(() => {
    if (mode === "fallback") {
      dialogRef.current?.focus({ preventScroll: true });
    }
  }, [mode]);

  const previewLabel =
    mode === "loading"
      ? t(m.turntableLoading)
      : figureInfo
        ? t(m.turntableStillPreview)
        : t(m.turntablePickPrompt);

  return (
    <aside
      aria-label={t(m.turntableTitle)}
      className="absolute right-4 top-16 z-40 flex flex-col gap-3 overflow-hidden rounded-2xl border border-border bg-app-surface/95 p-3.5 text-app-ink shadow-lg backdrop-blur-md focus-visible:outline-none"
      data-agent-id={actorId}
      data-figure-id={figureInfo?.figure ?? ""}
      data-node-id={nodeId}
      data-testid={
        mode === "loading"
          ? "ops-canvas-turntable-loading-shell"
          : "ops-canvas-turntable-error-fallback"
      }
      ref={dialogRef}
      role="dialog"
      style={CANVAS_TURNTABLE_POPOVER_STYLE}
      tabIndex={-1}
    >
      <header className="flex shrink-0 items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <h2 className="truncate text-sm font-semibold text-app-ink">
              {agentTitle}
            </h2>
            {figureInfo ? (
              <span
                className="shrink-0 rounded-md border border-border bg-app-surface-soft px-1.5 py-0.5 text-2xs font-medium tabular-nums text-app-muted"
                data-testid="ops-canvas-turntable-number"
              >
                #{figureInfo.number}
              </span>
            ) : null}
          </div>
          <p className="mt-0.5 truncate text-xs text-app-muted">
            {figureLabel && familyLabel
              ? `${figureLabel} · ${familyLabel}`
              : t(m.turntableTitle)}
          </p>
        </div>
        <button
          aria-label={t(m.turntableCloseAria)}
          className="inline-flex size-7 shrink-0 items-center justify-center rounded-lg border border-border bg-app-surface-soft text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          data-testid="ops-canvas-turntable-close"
          data-voice-close=""
          onClick={onClose}
          type="button"
        >
          <Icon icon={Cancel01Icon} size={14} />
        </button>
      </header>

      <CanvasTurntablePreviewBox
        figureInfo={figureInfo}
        label={previewLabel}
        testId={
          mode === "loading"
            ? "ops-canvas-turntable-suspense"
            : "ops-canvas-turntable-fallback"
        }
      />

      <footer className="flex shrink-0 flex-wrap items-center gap-2 border-t border-border pt-2.5">
        <Link
          className="inline-flex h-8 flex-1 items-center justify-center gap-1.5 rounded-full bg-app-ink px-3 text-xs font-medium text-app-surface transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          data-testid="ops-canvas-view-in-tower"
          onClick={onBeforeOpenTower}
          state={towerState}
          to={towerHref}
        >
          <Icon icon={CubeIcon} size={14} />
          <span>{t(m.turntableViewInTower)}</span>
        </Link>
        {roomHref ? (
          <Link
            className="inline-flex h-8 items-center gap-0.5 rounded-full border border-border bg-app-surface px-3 text-xs font-medium text-app-ink transition-colors hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-testid="ops-canvas-turntable-open-room"
            to={roomHref}
          >
            <span>{t(m.openRoom)}</span>
            <Icon icon={ArrowRight01Icon} size={12} />
          </Link>
        ) : null}
      </footer>
    </aside>
  );
}

export interface CanvasTurntableBoundaryProps {
  readonly actorId: string;
  readonly agentTitle: string;
  readonly figureInfo?: CanvasAgentFigureInfo;
  readonly nodeId: string;
  readonly roomHref?: string | null;
  readonly towerHref: string;
  readonly towerState?: StudioHistoryState;
  readonly onBeforeOpenTower: () => void;
  readonly onClose: () => void;
  readonly children: ReactNode;
}

/**
 * Owns focus restoration across `<Suspense>` loading shell swaps, local chunk
 * error isolation, and instant zero-WebGL loading feedback for the Turntable popover.
 */
export function CanvasTurntableBoundary({
  actorId,
  agentTitle,
  children,
  figureInfo,
  nodeId,
  onBeforeOpenTower,
  onClose,
  roomHref,
  towerHref,
  towerState,
}: CanvasTurntableBoundaryProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  // Capture the triggering element during initial render (before child effects
  // move focus into the dialog) so focus restoration works both when the lazy
  // chunk suspends and when it resolves from module cache.
  const [previousFocus] = useState<HTMLElement | null>(() =>
    typeof document !== "undefined" &&
    document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null,
  );

  useEffect(() => {
    const hostEl = hostRef.current;
    return () => {
      if (!previousFocus?.isConnected || typeof document === "undefined") {
        return;
      }
      const current = document.activeElement;
      if (!current || current === document.body || hostEl?.contains(current)) {
        previousFocus.focus({ preventScroll: true });
      }
    };
  }, [previousFocus]);

  const sharedShellProps = {
    actorId,
    agentTitle,
    figureInfo,
    nodeId,
    onBeforeOpenTower,
    onClose,
    roomHref,
    towerHref,
    towerState,
  };

  return (
    <div ref={hostRef}>
      <CanvasTurntableErrorBoundary
        fallback={
          <CanvasTurntablePopoverShell {...sharedShellProps} mode="fallback" />
        }
        resetKey={`${actorId}:${nodeId}`}
      >
        <Suspense
          fallback={
            <CanvasTurntablePopoverShell {...sharedShellProps} mode="loading" />
          }
        >
          {children}
        </Suspense>
      </CanvasTurntableErrorBoundary>
    </div>
  );
}
