import type { Translate } from "@/i18n/language";

import { modelArenaForgeStrings as m } from "./model-arena-forge.messages";
import type { IdleGateCheckView } from "./types";

type ThermalStateKey = "nominal" | "fair" | "serious" | "critical";

const LOCAL_INFERENCE_UNREACHABLE_PATTERN =
  /^(?:fetch failed|failed to fetch|load failed|networkerror\b.*fetch)|econnrefused|err_connection_refused|unable to connect|connection refused/iu;

const POWER_BATTERY_PERCENT_PATTERN =
  /^Running on battery \((\d+(?:\.\d+)?)%\)$/u;
const SLOTS_IDLE_PATTERN = /^All local inference slots(?: are)? idle$/u;
const SLOTS_ACTIVE_PATTERN =
  /^(\d+) interactive inference slot\(s\) currently active$/u;
const USER_IDLE_PATTERN = /^Host idle for (\d+(?:\.\d+)?)s$/u;
const USER_ACTIVE_PATTERN =
  /^User active \(idle (\d+(?:\.\d+)?)s < required (\d+(?:\.\d+)?)s\)$/u;
const THERMAL_WITH_TEMP_PATTERN =
  /^Thermal (nominal|fair|serious|critical) \((\d+(?:\.\d+)?) C\)$/u;
const THERMAL_STATE_PATTERN =
  /^Thermal state (nominal|fair|serious|critical)$/u;
const THERMAL_EXCEEDED_PATTERN =
  /^Thermal state "(nominal|fair|serious|critical)" exceeds threshold "(nominal|fair|serious|critical)"$/u;
const THERMAL_GPU_EXCEEDED_PATTERN =
  /^GPU temperature (\d+(?:\.\d+)?) C exceeds ceiling (\d+(?:\.\d+)?) C$/u;
const MEMORY_OK_PATTERN = /^(\d+(?:\.\d+)?) GiB free memory headroom$/u;
const MEMORY_LOW_PATTERN =
  /^Free memory (\d+(?:\.\d+)?) GiB below required (\d+(?:\.\d+)?) GiB$/u;

function formatThermalState(state: ThermalStateKey, t: Translate): string {
  switch (state) {
    case "nominal":
      return t(m.forgeThermalNominal);
    case "fair":
      return t(m.forgeThermalFair);
    case "serious":
      return t(m.forgeThermalSerious);
    case "critical":
      return t(m.forgeThermalCritical);
  }
}

/**
 * Formats an error thrown by local arena or LoRA forge requests, replacing raw
 * transport failures with an actionable localized local-model setup hint.
 */
export function formatArenaForgeError(
  error: unknown,
  fallbackMessage: string,
  t: Translate,
): string {
  const rawMessage = error instanceof Error ? error.message.trim() : "";
  if (rawMessage.length === 0) {
    return fallbackMessage;
  }
  if (LOCAL_INFERENCE_UNREACHABLE_PATTERN.test(rawMessage)) {
    return t(m.localInferenceUnavailable);
  }
  return rawMessage;
}

/**
 * Maps backend English Idle-Gate check details into localized copy while
 * preserving the wire contract and falling back gracefully for unknown formats.
 */
export function formatIdleGateCheckDetail(
  check: IdleGateCheckView,
  t: Translate,
): string {
  const rawDetail = typeof check.detail === "string" ? check.detail : "";
  const detail = rawDetail.trim();

  switch (check.id) {
    case "power": {
      if (detail === "Plugged into AC power") {
        return t(m.forgeDetailPowerAc);
      }
      if (detail === "Running on battery") {
        return t(m.forgeDetailPowerBattery);
      }
      const batteryMatch = POWER_BATTERY_PERCENT_PATTERN.exec(detail);
      if (batteryMatch?.[1]) {
        return t(m.forgeDetailPowerBatteryPercent, {
          percent: batteryMatch[1],
        });
      }
      if (detail === "Power source unknown; AC power required") {
        return t(m.forgeDetailPowerUnknown);
      }
      return check.detail;
    }

    case "idle_slots": {
      if (SLOTS_IDLE_PATTERN.test(detail)) {
        return t(m.forgeDetailSlotsIdle);
      }
      const activeMatch = SLOTS_ACTIVE_PATTERN.exec(detail);
      if (activeMatch?.[1]) {
        return t(m.forgeDetailSlotsActive, { count: activeMatch[1] });
      }
      return check.detail;
    }

    case "user_idle": {
      const idleMatch = USER_IDLE_PATTERN.exec(detail);
      if (idleMatch?.[1]) {
        return t(m.forgeDetailUserIdle, { seconds: idleMatch[1] });
      }
      const activeMatch = USER_ACTIVE_PATTERN.exec(detail);
      if (activeMatch?.[1] && activeMatch[2]) {
        return t(m.forgeDetailUserActive, {
          idle: activeMatch[1],
          required: activeMatch[2],
        });
      }
      return check.detail;
    }

    case "thermal": {
      const withTempMatch = THERMAL_WITH_TEMP_PATTERN.exec(detail);
      if (withTempMatch?.[1] && withTempMatch[2]) {
        return t(m.forgeDetailThermalWithTemp, {
          state: formatThermalState(withTempMatch[1] as ThermalStateKey, t),
          temp: withTempMatch[2],
        });
      }
      const stateMatch = THERMAL_STATE_PATTERN.exec(detail);
      if (stateMatch?.[1]) {
        return t(m.forgeDetailThermalState, {
          state: formatThermalState(stateMatch[1] as ThermalStateKey, t),
        });
      }
      const exceededMatch = THERMAL_EXCEEDED_PATTERN.exec(detail);
      if (exceededMatch?.[1] && exceededMatch[2]) {
        return t(m.forgeDetailThermalExceeded, {
          state: formatThermalState(exceededMatch[1] as ThermalStateKey, t),
          threshold: formatThermalState(exceededMatch[2] as ThermalStateKey, t),
        });
      }
      const gpuMatch = THERMAL_GPU_EXCEEDED_PATTERN.exec(detail);
      if (gpuMatch?.[1] && gpuMatch[2]) {
        return t(m.forgeDetailThermalGpuExceeded, {
          temp: gpuMatch[1],
          ceiling: gpuMatch[2],
        });
      }
      return check.detail;
    }

    case "memory": {
      const okMatch = MEMORY_OK_PATTERN.exec(detail);
      if (okMatch?.[1]) {
        return t(m.forgeDetailMemoryOk, { free: okMatch[1] });
      }
      const lowMatch = MEMORY_LOW_PATTERN.exec(detail);
      if (lowMatch?.[1] && lowMatch[2]) {
        return t(m.forgeDetailMemoryLow, {
          free: lowMatch[1],
          required: lowMatch[2],
        });
      }
      return rawDetail;
    }

    default:
      return rawDetail;
  }
}
