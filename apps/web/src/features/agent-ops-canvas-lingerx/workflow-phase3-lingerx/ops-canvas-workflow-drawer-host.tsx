import { Alert02Icon, Cancel01Icon } from "@hugeicons/core-free-icons";
import {
  Component,
  Suspense,
  lazy,
  useId,
  useState,
  type ErrorInfo,
  type ReactNode,
} from "react";

import { withLocalPreloadRetry } from "@/app/vite-preload-recovery";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";

import { opsCanvasPhase3Messages as p3 } from "./ops-canvas-phase3.messages";
import type { OpsCanvasWorkflowDrawerProps } from "./ops-canvas-workflow-drawer-state";

const LazyOpsCanvasWorkflowDrawer = lazy(() =>
  withLocalPreloadRetry(() => import("./ops-canvas-workflow-drawer")),
);

interface WorkflowDrawerBoundaryProps {
  readonly resetKey: string;
  readonly onClose: () => void;
  readonly onRetry: () => void;
  readonly children: ReactNode;
}

interface WorkflowDrawerBoundaryState {
  readonly hasError: boolean;
  readonly capturedResetKey: string;
}

function WorkflowDrawerErrorFallback({
  onClose,
  onRetry,
}: {
  readonly onClose: () => void;
  readonly onRetry: () => void;
}) {
  const t = useT();
  const titleId = useId();
  return (
    <dialog
      aria-labelledby={titleId}
      aria-modal="false"
      className="pointer-events-auto absolute right-4 top-16 z-40 m-0 flex max-w-[calc(100%-2rem)] flex-col gap-3 rounded-2xl border border-(--app-status-danger-border) bg-app-surface/95 p-4 text-app-ink shadow-xl backdrop-blur-md"
      data-testid="ops-canvas-workflow-drawer-error"
      data-voice-closable="true"
      open
      style={{ left: "auto", width: "24rem" }}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2 text-(--app-status-danger-text)">
          <Icon className="shrink-0" icon={Alert02Icon} size={15} />
          <h2 className="text-sm font-semibold" id={titleId}>
            {t(p3.drawerLoadErrorTitle)}
          </h2>
        </div>
        <button
          aria-label={t(p3.drawerCloseAria)}
          className="inline-flex size-7 shrink-0 items-center justify-center rounded-lg text-app-muted hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          data-voice-close=""
          onClick={onClose}
          type="button"
        >
          <Icon icon={Cancel01Icon} size={14} />
        </button>
      </div>
      <p className="text-xs leading-5 text-app-muted">
        {t(p3.drawerLoadErrorBody)}
      </p>
      <div className="flex items-center justify-end gap-2">
        <Button
          data-testid="ops-canvas-workflow-drawer-retry"
          data-voice-readonly=""
          onClick={onRetry}
          size="compact"
          tone="secondary"
        >
          {t(p3.drawerLoadErrorRetry)}
        </Button>
      </div>
    </dialog>
  );
}

/**
 * Resettable ErrorBoundary isolating lazy workflow drawer chunk or render
 * errors so `OpsCanvasView` stays live and recoverable.
 */
export class WorkflowDrawerErrorBoundary extends Component<
  WorkflowDrawerBoundaryProps,
  WorkflowDrawerBoundaryState
> {
  override state: WorkflowDrawerBoundaryState = {
    capturedResetKey: this.props.resetKey,
    hasError: false,
  };

  static getDerivedStateFromError(): Partial<WorkflowDrawerBoundaryState> {
    return { hasError: true };
  }

  static getDerivedStateFromProps(
    props: WorkflowDrawerBoundaryProps,
    state: WorkflowDrawerBoundaryState,
  ): WorkflowDrawerBoundaryState | null {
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
    // Handled locally via WorkflowDrawerErrorFallback.
  }

  override render(): ReactNode {
    if (this.state.hasError) {
      return (
        <WorkflowDrawerErrorFallback
          onClose={this.props.onClose}
          onRetry={this.props.onRetry}
        />
      );
    }
    return this.props.children;
  }
}

export function OpsCanvasWorkflowDrawerHost(
  props: OpsCanvasWorkflowDrawerProps,
) {
  const [retryCount, setRetryCount] = useState(0);
  const resetKey = `${props.tenantId}:${retryCount}`;
  return (
    <WorkflowDrawerErrorBoundary
      onClose={props.onClose}
      onRetry={() => setRetryCount((count) => count + 1)}
      resetKey={resetKey}
    >
      <Suspense fallback={null}>
        <LazyOpsCanvasWorkflowDrawer key={resetKey} {...props} />
      </Suspense>
    </WorkflowDrawerErrorBoundary>
  );
}
