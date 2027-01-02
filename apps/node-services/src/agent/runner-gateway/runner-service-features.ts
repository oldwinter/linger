import type { RunnerWelcome } from "@linger/wire-contracts/runner-gateway/types";

export type WelcomeServiceFeature = NonNullable<
  RunnerWelcome["service_features"]
>[number];

export interface WelcomeFeatureGate {
  readonly feature: WelcomeServiceFeature;
  readonly minVersion: string;
  readonly enabled?: boolean;
}

// A Computer ignores a feature it does not know, so these need no release gate.
export const UNGATED_WELCOME_SERVICE_FEATURES: readonly WelcomeServiceFeature[] =
  [
    "runtime_health",
    "runtime_commands",
    "local_model_unavailable",
    "model_gateway_unavailable",
    "byok_authentication_failed",
    "local_models_external_holders",
    "local_models_storage",
    "runtime_failure_detail",
    "operation_background_wait",
    "dynamic_reasoning_efforts",
    "herdr_core_v1",
    "herdr_core_stream",
    "runtime_available_version",
    "antigravity_history",
    "antigravity_usage_provider",
    "herdr_core_status_kind",
    "herdr_core_phone_alert_gate",
    "herdr_core_viewer_v1",
    "pi_usage_provider",
    "byor_usage_provider",
    "model_invoke_usage_details",
    "session_compact_usage",
    "local_models_admission_v2",
    "local_model_loading_status",
    "prestart_runtime_stages",
    "browser_pairing",
    "direct_pi_model_source",
    "local_models_catalog_v2",
    "local_models_best_for_tier",
    "local_models_download_source",
    "quota_limit_metadata",
    "local_models_forward_compat",
    "local_speech_forward_compat",
    "remote_audio_metadata",
    "windows_git_bash",
    "local_models_kit_update",
    "local_models_kit_current_engines",
    "local_models_kit_auto_update",
    "local_models_engine_upgrade",
    "local_models_inactive",
    "byok_concurrency",
    "byok_display_name",
    "local_gateway_v1",
    "model_invoke_delta",
    "antigravity_model_source",
    "activity_progress",
    "runner_draining",
    "model_invoke_failure_code",
    "local_health_tuning",
    "host_memory_pressure",
    "runtime_identity_diagnostics",
    "host_memory_pressure_policy",
    "compaction_token_details",
    "dsh_runtime",
    "model_response_telemetry",
    "cli_tools",
    "dsh_extensions",
    "model_response_truncation",
    "model_response_prompt_cache",
    "system_telemetry_pinned_source",
    "runtime_catalog_diagnostic_codes",
    "runtime_diagnostics_pending",
    "local_plugins",
    "local_plugin_setup",
    "local_plugin_media",
    "mcp_diagnosis",
    "mcp_tools_baseline",
  ];

export function buildWelcomeServiceFeatures(
  daemonVersion: string,
  minServiceFeaturesVersion: string,
  isAtLeast: (version: string, min: string) => boolean,
  gates: readonly WelcomeFeatureGate[],
): WelcomeServiceFeature[] | undefined {
  if (!isAtLeast(daemonVersion, minServiceFeaturesVersion)) {
    return undefined;
  }
  const features: WelcomeServiceFeature[] = ["local_models"];
  for (const gate of gates) {
    if ((gate.enabled ?? true) && isAtLeast(daemonVersion, gate.minVersion)) {
      features.push(gate.feature);
    }
  }
  features.push(...UNGATED_WELCOME_SERVICE_FEATURES);
  return features;
}
