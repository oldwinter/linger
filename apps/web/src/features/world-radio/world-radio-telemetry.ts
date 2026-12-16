import type { Translate } from "@/i18n/language";

import type { WorldRadioState } from "./types";
import { worldRadioMessages as m } from "./world-radio.messages";

export function radioTelemetry(radio: WorldRadioState, t: Translate): string {
  if (radio.sourceMode !== "world-radio") return t(m.telemetryLocal);
  if (
    !radio.currentStation ||
    (radio.playbackStatus !== "playing" && radio.playbackStatus !== "buffering")
  )
    return t(m.telemetryIdle);
  return t(m.telemetryStream, {
    kbps: radio.streamBitrateKbps ?? radio.currentStation.bitrate,
  });
}
