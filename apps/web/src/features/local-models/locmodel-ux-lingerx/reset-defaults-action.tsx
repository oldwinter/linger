import { RotateLeft01Icon } from "@hugeicons/core-free-icons";
import { useMutation, useQueryClient } from "@tanstack/react-query";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { showToast } from "@/components/ui/toast-store";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { useT } from "@/i18n/use-translation";

import {
  createLocalHealthIdempotencyKey,
  invalidateLocalHealthQueries,
  localHealthOverviewQueryOptions,
  rollbackLocalHealthTuning,
} from "../health-checkup/checkup-queries";
import { findRollbackableSnapshot } from "../health-checkup/checkup-rules";
import {
  localModelsQueryKey,
  refreshLocalComputerModels,
} from "../local-models-queries";
import { localModelsUxMessages as ux } from "./local-models-ux.messages";

export interface DesktopResetDefaultsResponse {
  readonly ok: boolean;
  readonly data?: {
    readonly restoredKeys: readonly string[];
    readonly restartedOmlx: boolean;
    readonly reloadedModelId?: string;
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
  client,
  computerId,
  disabled = false,
  isLocalDesktop = false,
  modelId,
  onResetComplete,
  onRetryModel,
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

  const mutation = useMutation({
    mutationFn: async () => {
      const bridge = isLocalDesktop
        ? getDesktopLocalModelsUxBridge()
        : undefined;
      if (bridge?.resetDefaults) {
        const result = await bridge.resetDefaults(
          modelId ? { modelId } : undefined,
        );
        if (!result.ok) {
          throw new Error(result.message || "Reset defaults failed");
        }
        return {
          restarted: Boolean(result.data?.restartedOmlx),
          restoredCount: result.data?.restoredKeys.length ?? 0,
          usedDesktopBridge: true,
        };
      }

      // Remote browser / fallback path: roll back latest active localhealth
      // tuning snapshot if one exists, then refresh local models and retry load.
      let restoredCount = 0;
      const overview = await queryClient
        .fetchQuery(
          localHealthOverviewQueryOptions(client, tenantId, computerId),
        )
        .catch(() => null);
      const snapshot = overview
        ? findRollbackableSnapshot(
            overview.snapshots,
            overview.active_verification?.snapshot_id,
          )
        : null;
      if (snapshot) {
        const rb = await rollbackLocalHealthTuning(
          client,
          tenantId,
          computerId,
          {
            force: true,
            idempotency_key:
              createLocalHealthIdempotencyKey("ux-reset-defaults"),
            snapshot_id: snapshot.snapshot_id,
          },
        );
        restoredCount = rb.restored_keys.length;
      }
      await refreshLocalComputerModels(client, tenantId, computerId).catch(
        () => undefined,
      );
      return {
        restarted: false,
        restoredCount,
        usedDesktopBridge: false,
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
      showToast({
        message:
          result.restarted || result.restoredCount > 0
            ? t(ux.resetDefaultsSuccessRestartedToast, {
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
      if (!result.usedDesktopBridge) {
        onRetryModel?.();
      }
      onResetComplete?.();
    },
  });

  return (
    <Button
      className={className}
      data-reset-defaults-button=""
      data-voice-risk="never"
      disabled={disabled || mutation.isPending}
      loading={mutation.isPending}
      onClick={() => mutation.mutate()}
      size="compact"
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
