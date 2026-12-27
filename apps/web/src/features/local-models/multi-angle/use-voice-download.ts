import {
  useIsMutating,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useMemo } from "react";

import { useAirgap } from "@/features/airgap/airgap-context";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubLocalSpeechModel,
  TeamHubLocalSpeechView,
  TeamHubLocalTtsView,
} from "@/features/teamhub/teamhub-types";
import {
  localSpeechQueryKey,
  localTtsQueryKey,
  refreshLocalComputerSpeech,
} from "@/features/voice-settings/voice-settings-queries";
import { refreshLocalComputerTts } from "@/features/voice-settings/voice-tts-queries";
import { useT } from "@/i18n/use-translation";

import {
  actOnLocalComputerMultimodal,
  localMultimodalActionMutationKey,
  localMultimodalStatusQueryOptions,
  normalizeMultimodalStatus,
  refreshLocalComputerModels,
} from "../local-models-queries";
import { localModelsVoiceEnginesMessages as m } from "./voice-engines.messages";
import {
  appleSiliconSupport,
  getPhase3VoiceModelMeta,
  isHostAppleSilicon,
} from "./voice-models-enhanced";

type VoiceModel = Pick<
  TeamHubLocalSpeechModel,
  "id" | "state" | "disk_size_bytes" | "error"
>;

export interface VoiceDownloadHint {
  blocked: boolean;
  message: string;
  onRepair?: () => void;
  onRecheck?: () => void;
}

function isNonNullObject<T extends object>(
  value: T | null | undefined,
): value is T {
  return (
    value !== null &&
    value !== undefined &&
    typeof value === "object" &&
    !Array.isArray(value)
  );
}

function needsDownload(model: VoiceModel) {
  return model.state === "absent" || model.state === "failed";
}

// The downloader checks the resolved files on the destination volume.
// This estimate includes its DISK_HEADROOM_BYTES (models.py).
const reserveBytes = 512 * 1024 ** 2;

export function useVoiceDownload(
  tenantId: string,
  computerId: string | undefined,
  computerOffline: boolean,
  view: TeamHubLocalSpeechView | TeamHubLocalTtsView | undefined,
) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const airgap = useAirgap();
  const safeView = isNonNullObject(view) ? view : undefined;
  const computer = isNonNullObject(safeView?.computer)
    ? safeView.computer
    : undefined;
  const host = isNonNullObject(computer?.host) ? computer.host : undefined;
  const offline = computerOffline || computer?.status === "offline";
  const matches =
    !!tenantId.trim() &&
    !!computerId?.trim() &&
    computer?.computer_id === computerId;
  const queryClient = useQueryClient();
  const target = computerId ?? "";
  const options = localMultimodalStatusQueryOptions(client, tenantId, target);
  const capabilities = useQuery({
    ...options,
    // Share the Models page's probe. Voice settings need no background poll.
    refetchInterval: false,
    refetchOnMount: true,
    staleTime: 30_000,
    enabled: (query) =>
      query.state.status !== "error" &&
      matches &&
      !offline &&
      !airgap.enabled &&
      safeView?.viewer_is_owner === true &&
      safeView.available === true &&
      isHostAppleSilicon(host) &&
      Array.isArray(safeView.models) &&
      safeView.models.some(
        (model) =>
          isNonNullObject(model) &&
          typeof model.id === "string" &&
          model.id.length > 0 &&
          needsDownload(model) &&
          getPhase3VoiceModelMeta(model.id)?.appleSiliconOnly === true,
      ),
  });
  const normalizedCapabilities = useMemo(
    () =>
      isNonNullObject(capabilities.data)
        ? normalizeMultimodalStatus(capabilities.data)
        : undefined,
    [capabilities.data],
  );
  const mutationKey = localMultimodalActionMutationKey(tenantId, target);
  const pending = useIsMutating({ mutationKey }) > 0;
  const repair = useMutation({
    mutationKey,
    mutationFn: async (action: "install" | "asr" | "tts" | "host") => {
      if (action === "install") {
        const result = await actOnLocalComputerMultimodal(
          client,
          tenantId,
          target,
          { target_type: "engine", target_id: "mlx-audio", action: "install" },
        );
        if (
          !isNonNullObject(result) ||
          result.accepted !== true ||
          !isNonNullObject(result.status) ||
          result.status.computer_id !== target
        )
          throw new Error("Voice installation not confirmed");
        queryClient.setQueryData(
          options.queryKey,
          normalizeMultimodalStatus(result.status),
        );
      } else if (action === "host") {
        // Trigger a fresh host snapshot from the selected computer, then re-read
        // speech/TTS views even if the host snapshot was already saved.
        await refreshLocalComputerModels(client, tenantId, target).catch(
          () => undefined,
        );
      } else {
        const refresh =
          action === "asr"
            ? refreshLocalComputerSpeech
            : refreshLocalComputerTts;
        await refresh(client, tenantId, target);
      }
      // Both views share the engine. Only refetch mounted views of this target.
      await Promise.all(
        [localSpeechQueryKey, localTtsQueryKey].map((key) =>
          queryClient.invalidateQueries({ queryKey: key(tenantId, target) }),
        ),
      );
    },
  });

  return (model: VoiceModel): VoiceDownloadHint | undefined => {
    if (!isNonNullObject(model) || !needsDownload(model)) return;
    const block = (message: string) => ({ blocked: true, message });
    if (!matches) return block(t(m.downloadUnknown));
    if (airgap.enabled) return block(t(m.downloadAirgap));
    if (offline) return block(t(m.downloadOffline));
    const meta = getPhase3VoiceModelMeta(model.id);
    if (!meta?.appleSiliconOnly) return;
    if (safeView?.available !== true) return block(t(m.downloadUnknown));
    if (safeView.viewer_is_owner !== true) return block(t(m.downloadOwner));
    // Host restrictions and their guidance also apply to installed models.
    const hostSupport = appleSiliconSupport(host);
    if (hostSupport === false) return;
    if (!host || hostSupport === undefined) {
      if (pending) return block(t(m.downloadChecking));
      return {
        ...block(t(m.platformUnknown)),
        onRecheck: () => {
          if (!queryClient.isMutating({ mutationKey })) {
            repair.mutate("host");
          }
        },
      };
    }
    const recheck = (message: string, refreshVoice = false) => {
      if (capabilities.isFetching) return block(t(m.downloadChecking));
      return {
        ...block(message),
        onRecheck: () => {
          void capabilities.refetch({ cancelRefetch: false });
          if (refreshVoice && !queryClient.isMutating({ mutationKey }))
            repair.mutate(meta.role);
        },
      };
    };
    if (capabilities.isLoading || pending) return block(t(m.downloadChecking));
    const status = normalizedCapabilities;
    if (capabilities.isError || !status || status.computer_id !== computerId) {
      return recheck(t(m.downloadUnknown));
    }
    if (status.online !== true) return recheck(t(m.downloadOffline));
    if (status.available !== true) return recheck(t(m.downloadUnknown));
    const engine = (status.engines ?? []).find(
      (item) => item.id === meta.engineKind,
    );
    const catalogModel = (status.models ?? []).find(
      (item) => item.id === model.id && item.engine === meta.engineKind,
    );
    if (
      (status.management_available !== undefined &&
        status.management_available !== true) ||
      (status.platform_supported !== undefined &&
        status.platform_supported !== true) ||
      (engine?.supported !== undefined && engine.supported !== true)
    ) {
      return recheck(t(m.voiceUnavailable));
    }
    if (!engine) return recheck(t(m.engineUnavailable));
    if (!catalogModel) return recheck(t(m.downloadUnknown));
    const modelJobRunning =
      isNonNullObject(catalogModel.job) &&
      catalogModel.job.status === "running";
    if (
      (catalogModel.supported !== undefined &&
        catalogModel.supported !== true) ||
      catalogModel.state === "removing" ||
      catalogModel.state === "downloading" ||
      modelJobRunning
    )
      return recheck(t(m.downloadUnavailable));
    const installed =
      catalogModel.installed === true && catalogModel.state === "installed";
    const engineInstalled =
      engine.installed === true && engine.state === "installed";
    const engineJobRunning =
      isNonNullObject(engine.job) && engine.job.status === "running";
    if (
      engine.state === "installing" ||
      engine.state === "uninstalling" ||
      engineJobRunning
    )
      return recheck(t(m.engineBusy), installed);
    if (!engineInstalled && engine.can_install !== true)
      return recheck(t(m.engineUnavailable));
    // Installed weights intentionally have can_download=false. Do not submit a
    // second model transfer when only the shared engine needs to be installed.
    if (installed && model.state === "failed") {
      if (
        engine.installed === false &&
        engine.can_install === true &&
        !isNonNullObject(catalogModel.error) &&
        (engine.state === "absent" || engine.state === "failed")
      ) {
        return {
          blocked: false,
          message: t(repair.isError ? m.repairFailed : m.repairEngine),
          onRepair: () => {
            if (!queryClient.isMutating({ mutationKey }))
              repair.mutate("install");
          },
        };
      }
      return recheck(
        t(repair.isError ? m.downloadUnknown : m.recheckInstalled),
        true,
      );
    }
    if (catalogModel.installed === true || catalogModel.can_download !== true)
      return recheck(t(m.downloadUnavailable));
    const hint = (message: string) => ({ blocked: false, message });
    const modelErrorCode = isNonNullObject(model.error)
      ? model.error.code
      : undefined;
    const catalogErrorCode = isNonNullObject(catalogModel.error)
      ? catalogModel.error.code
      : undefined;
    if (
      modelErrorCode === "DISK_INSUFFICIENT" ||
      catalogErrorCode === "DISK_INSUFFICIENT"
    )
      return hint(t(m.spaceRefused));
    const size =
      typeof catalogModel.estimated_disk_bytes === "number" &&
      Number.isSafeInteger(catalogModel.estimated_disk_bytes) &&
      catalogModel.estimated_disk_bytes > 0
        ? catalogModel.estimated_disk_bytes
        : model.disk_size_bytes;
    if (
      !Number.isSafeInteger(host.disk_free_bytes) ||
      host.disk_free_bytes < 0 ||
      !Number.isSafeInteger(size) ||
      size <= 0
    )
      return hint(t(m.spaceUnknown));
    // The cached host snapshot can predate cleanup or describe another volume.
    const shortfall = (size + reserveBytes - host.disk_free_bytes) / 1024 ** 3;
    if (shortfall > 0) {
      return hint(
        shortfall < 0.1
          ? t(m.spaceClose)
          : t(m.spaceLow, { size: Math.ceil(shortfall * 10) / 10 }),
      );
    }
    // AudioProvider starts an installable engine with the single download action.
    if (!engineInstalled) return hint(t(m.engineIncluded));
  };
}
