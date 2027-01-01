import { RotateLeft01Icon } from "@hugeicons/core-free-icons";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useRef } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { showToast } from "@/components/ui/toast-store";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { useT } from "@/i18n/use-translation";

import { invalidateLocalHealthQueries } from "../health-checkup/checkup-queries";
import { localModelsQueryKey } from "../local-models-queries";
import { localModelsUxMessages as ux } from "./local-models-ux.messages";

export interface DesktopResetDefaultsResponse {
  readonly ok: boolean;
  readonly data?: {
    readonly restoredKeys: readonly string[];
    readonly restartedOmlx: boolean;
    readonly reloadedModelId?: string;
    readonly noop?: boolean;
    readonly summary: string;
  };
  readonly code?: string;
  readonly message?: string;
}

export interface DesktopLocalModelsUxBridge {
  readonly getEngineLogs?: (request?: {
    readonly source?: "llama-server" | "omlx" | "polystrata" | "local-daemon";
    readonly lines?: number;
  }) => Promise<{
    readonly available: boolean;
    readonly source: "llama-server" | "omlx" | "polystrata" | "local-daemon";
    readonly sources: readonly {
      readonly id: "llama-server" | "omlx" | "polystrata" | "local-daemon";
      readonly label: string;
      readonly available: boolean;
      readonly sizeBytes?: number;
    }[];
    readonly lines: readonly string[];
    readonly truncated: boolean;
    readonly redacted: true;
    readonly updatedAt: string;
    readonly error?: string;
  }>;
  readonly resetDefaults?: (request?: {
    readonly modelId?: string;
  }) => Promise<DesktopResetDefaultsResponse>;
}

export function getDesktopLocalModelsUxBridge():
  | DesktopLocalModelsUxBridge
  | undefined {
  if (typeof window === "undefined") return undefined;
  return (
    window as {
      lingerDesktop?: { localModelsUx?: DesktopLocalModelsUxBridge };
    }
  ).lingerDesktop?.localModelsUx;
}

export function ResetDefaultsActionButton({
  className,
  client: _client,
  computerId,
  disabled = false,
  isLocalDesktop = false,
  modelId,
  onResetComplete,
  onRetryModel: _onRetryModel,
  tenantId,
  tone = "secondary",
}: {
  readonly className?: string;
  readonly client: TeamHubClient;
  readonly computerId: string;
  readonly disabled?: boolean;
  readonly isLocalDesktop?: boolean;
  readonly modelId?: string;
  readonly onResetComplete?: () => void;
  readonly onRetryModel?: () => void;
  readonly tenantId: string;
  readonly tone?: "danger" | "ghost" | "primary" | "secondary" | "subtle";
}) {
  const t = useT();
  const queryClient = useQueryClient();
  const resetInFlightRef = useRef(false);

  const mutation = useMutation({
    mutationFn: async () => {
      const bridge = isLocalDesktop
        ? getDesktopLocalModelsUxBridge()
        : undefined;
      if (!bridge?.resetDefaults) {
        return {
          desktopOnly: true as const,
          noop: false,
          restarted: false,
          restoredCount: 0,
        };
      }
      const result = await bridge.resetDefaults(
        modelId ? { modelId } : undefined,
      );
      if (!result.ok) {
        throw new Error(result.message || "Reset defaults failed");
      }
      const restoredCount = result.data?.restoredKeys.length ?? 0;
      const restarted = Boolean(result.data?.restartedOmlx);
      const reloaded = Boolean(result.data?.reloadedModelId);
      const noop =
        result.data?.noop === true ||
        (restoredCount === 0 && !restarted && !reloaded);
      return {
        desktopOnly: false as const,
        noop,
        restarted,
        restoredCount,
      };
    },
    onError: (error) => {
      const reason =
        error instanceof Error && error.message
          ? error.message
          : "Unknown error";
      showToast({
        message: t(ux.resetDefaultsFailedToast, { reason }),
        tone: "danger",
      });
    },
    onSuccess: (result) => {
      if (result.desktopOnly) {
        showToast({
          message: t(ux.resetDefaultsDesktopOnlyToast),
          tone: "neutral",
        });
        return;
      }
      if (result.noop) {
        showToast({
          message: t(ux.resetDefaultsNoopToast),
          tone: "neutral",
        });
        return;
      }
      showToast({
        message: result.restarted
          ? t(ux.resetDefaultsSuccessRestartedToast, {
              count: result.restoredCount,
            })
          : result.restoredCount > 0
            ? t(ux.resetDefaultsSuccessHotRestoredToast, {
                count: result.restoredCount,
              })
            : t(ux.resetDefaultsSuccessToast),
        tone: "success",
      });
      void queryClient.invalidateQueries({
        queryKey: localModelsQueryKey(tenantId, computerId),
      });
      void invalidateLocalHealthQueries(queryClient, tenantId, computerId, {
        includeLocalModels: true,
      });
      onResetComplete?.();
    },
    onSettled: () => {
      resetInFlightRef.current = false;
    },
  });

  function handleResetDefaults() {
    if (disabled || mutation.isPending || resetInFlightRef.current) {
      return;
    }
    resetInFlightRef.current = true;
    try {
      mutation.mutate();
    } catch (err) {
      resetInFlightRef.current = false;
      throw err;
    }
  }

  const canUseDesktopBridge = Boolean(
    isLocalDesktop && getDesktopLocalModelsUxBridge()?.resetDefaults,
  );

  return (
    <Button
      className={className}
      data-reset-defaults-button=""
      data-voice-risk="confirm"
      disabled={disabled || mutation.isPending}
      loading={mutation.isPending}
      onClick={handleResetDefaults}
      size="compact"
      title={
        canUseDesktopBridge ? undefined : t(ux.resetDefaultsDesktopOnlyToast)
      }
      tone={tone}
    >
      {mutation.isPending ? null : <Icon icon={RotateLeft01Icon} size={13} />}
      <span>
        {mutation.isPending
          ? t(ux.resetDefaultsRunning)
          : t(ux.resetDefaultsButton)}
      </span>
    </Button>
  );
}
