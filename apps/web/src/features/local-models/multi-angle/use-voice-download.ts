import { useQuery } from "@tanstack/react-query";

import { useAirgap } from "@/features/airgap/airgap-context";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubLocalSpeechModel,
  TeamHubLocalSpeechView,
  TeamHubLocalTtsView,
} from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";

import { localMultimodalStatusQueryOptions } from "../local-models-queries";
import { localModelsVoiceEnginesMessages as m } from "./voice-engines.messages";
import {
  getPhase3VoiceModelMeta,
  isHostAppleSilicon,
} from "./voice-models-enhanced";

type VoiceModel = Pick<
  TeamHubLocalSpeechModel,
  "id" | "state" | "disk_size_bytes"
>;

export interface VoiceDownloadHint {
  blocked: boolean;
  message: string;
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
  const computer = view?.computer;
  const host = computer?.host;
  const offline = computerOffline || computer?.status === "offline";
  const matches = !!computerId && computer?.computer_id === computerId;
  const capabilities = useQuery({
    ...localMultimodalStatusQueryOptions(client, tenantId, computerId ?? ""),
    enabled:
      matches &&
      !offline &&
      !airgap.enabled &&
      view?.viewer_is_owner === true &&
      view.available &&
      isHostAppleSilicon(host) &&
      Array.isArray(view.models) &&
      view.models.some(
        (model) =>
          model &&
          needsDownload(model) &&
          getPhase3VoiceModelMeta(model.id)?.appleSiliconOnly,
      ),
  });

  return (model: VoiceModel): VoiceDownloadHint | undefined => {
    if (!needsDownload(model)) return;
    const block = (message: string) => ({ blocked: true, message });
    if (airgap.enabled) return block(t(m.downloadAirgap));
    if (offline) return block(t(m.downloadOffline));
    const meta = getPhase3VoiceModelMeta(model.id);
    if (!meta?.appleSiliconOnly) return;
    if (!matches || !view?.available) return block(t(m.downloadUnknown));
    if (!view.viewer_is_owner) return block(t(m.downloadOwner));
    // Host restrictions and their guidance also apply to installed models.
    if (!host || !isHostAppleSilicon(host)) return;
    if (capabilities.isLoading) return block(t(m.downloadChecking));
    const status = capabilities.data;
    if (capabilities.isError || !status || status.computer_id !== computerId) {
      return block(t(m.downloadUnknown));
    }
    if (!status.online) return block(t(m.downloadOffline));
    if (!status.available) return block(t(m.downloadUnknown));
    const engine = status.engines?.find((item) => item.id === meta.engineKind);
    const catalogModel = status.models?.find(
      (item) => item.id === model.id && item.engine === meta.engineKind,
    );
    if (
      status.management_available === false ||
      status.platform_supported === false ||
      engine?.supported === false
    ) {
      return block(t(m.voiceUnavailable));
    }
    if (
      !engine ||
      (!engine.installed &&
        !engine.can_install &&
        engine.state !== "installing")
    ) {
      return block(t(m.engineUnavailable));
    }
    if (!catalogModel) return block(t(m.downloadUnknown));
    if (
      engine.state === "uninstalling" ||
      !catalogModel.can_download ||
      catalogModel.supported === false
    )
      return block(t(m.downloadUnavailable));
    const size = catalogModel.estimated_disk_bytes || model.disk_size_bytes;
    if (
      !Number.isSafeInteger(host.disk_free_bytes) ||
      host.disk_free_bytes < 0 ||
      !Number.isSafeInteger(size) ||
      size <= 0
    )
      return block(t(m.spaceUnknown));
    const required = size + reserveBytes;
    if (host.disk_free_bytes < required) {
      return block(
        t(m.spaceLow, { size: Math.ceil((required / 1024 ** 3) * 10) / 10 }),
      );
    }
    // AudioProvider starts an installable engine with the single download action.
    if (!engine.installed)
      return { blocked: false, message: t(m.engineIncluded) };
  };
}
