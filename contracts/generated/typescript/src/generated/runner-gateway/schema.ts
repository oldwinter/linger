/** Generated Runner Gateway JSON Schema. Do not edit. */
export const runnerGatewayEnvelopeSchema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "https://simplexai.com/contracts/runner-gateway/v2/envelope.schema.json",
  title: "RunnerGatewayEnvelope",
  type: "object",
  oneOf: [
    {
      $ref: "#/$defs/AgentToDaemonEnvelope",
    },
    {
      $ref: "#/$defs/DaemonToAgentEnvelope",
    },
  ],
  $defs: {
    AgentToDaemonEnvelope: {
      oneOf: [
        {
          $ref: "#/$defs/RunnerWelcome",
        },
        {
          $ref: "#/$defs/RunnerReconciled",
        },
        {
          $ref: "#/$defs/RuntimeRegistrationSnapshot",
        },
        {
          $ref: "#/$defs/AgentRunnerEnsure",
        },
        {
          $ref: "#/$defs/AgentRunnerRemove",
        },
        {
          $ref: "#/$defs/AgentCliCredentialPut",
        },
        {
          $ref: "#/$defs/DebugInspect",
        },
        {
          $ref: "#/$defs/CapabilitySkillsScan",
        },
        {
          $ref: "#/$defs/CapabilitySkillsPackage",
        },
        {
          $ref: "#/$defs/CapabilityBrowserConnect",
        },
        {
          $ref: "#/$defs/CapabilityComputerPermission",
        },
        {
          $ref: "#/$defs/CapabilityLocalModelsExecute",
        },
        {
          $ref: "#/$defs/CapabilityLocalModelsKitExecute",
        },
        {
          $ref: "#/$defs/CapabilityLocalSpeechActionExecute",
        },
        {
          $ref: "#/$defs/CapabilityLocalAsrTranscribeExecute",
        },
        {
          $ref: "#/$defs/CapabilityLocalTtsActionExecute",
        },
        {
          $ref: "#/$defs/CapabilityLocalTtsSynthesizeExecute",
        },
        {
          $ref: "#/$defs/CapabilityLocalTtsStreamExecute",
        },
        {
          $ref: "#/$defs/CapabilityModelSource",
        },
        {
          $ref: "#/$defs/CapabilityDownloadSource",
        },
        {
          $ref: "#/$defs/CapabilitySystemTelemetry",
        },
        {
          $ref: "#/$defs/CapabilityLocalAiControl",
        },
        {
          $ref: "#/$defs/CapabilityAntigravityVault",
        },
        {
          $ref: "#/$defs/CapabilityGoogleDirect",
        },
        {
          $ref: "#/$defs/CapabilityLocalModelsStaticMetrics",
        },
        {
          $ref: "#/$defs/CapabilityRuntimeSetup",
        },
        {
          $ref: "#/$defs/CapabilityRoutinePrecheck",
        },
        {
          $ref: "#/$defs/CapabilityLookAroundProbe",
        },
        {
          $ref: "#/$defs/OperationPrepare",
        },
        {
          $ref: "#/$defs/ProviderPrepare",
        },
        {
          $ref: "#/$defs/SessionCompact",
        },
        {
          $ref: "#/$defs/ModelInvoke",
        },
        {
          $ref: "#/$defs/OperationStart",
        },
        {
          $ref: "#/$defs/OperationInput",
        },
        {
          $ref: "#/$defs/OperationCancel",
        },
        {
          $ref: "#/$defs/ModelInvokeCancel",
        },
        {
          $ref: "#/$defs/LocalTtsStreamCancel",
        },
        {
          $ref: "#/$defs/OperationAck",
        },
        {
          $ref: "#/$defs/ComputerToolCall",
        },
        {
          $ref: "#/$defs/CapabilityPlugin",
        },
      ],
    },
    DaemonToAgentEnvelope: {
      oneOf: [
        {
          $ref: "#/$defs/RunnerHello",
        },
        {
          $ref: "#/$defs/RunnerHeartbeat",
        },
        {
          $ref: "#/$defs/RunnerRuntimeDiagnostics",
        },
        {
          $ref: "#/$defs/RunnerHerdrEvent",
        },
        {
          $ref: "#/$defs/RunnerHerdrCoreEvent",
        },
        {
          $ref: "#/$defs/RunnerLocalModels",
        },
        {
          $ref: "#/$defs/RunnerLocalModelsKit",
        },
        {
          $ref: "#/$defs/RunnerLocalSpeech",
        },
        {
          $ref: "#/$defs/RunnerLocalTts",
        },
        {
          $ref: "#/$defs/RuntimeRegistrationObserved",
        },
        {
          $ref: "#/$defs/AgentRunnerReady",
        },
        {
          $ref: "#/$defs/AgentRunnerRemoved",
        },
        {
          $ref: "#/$defs/AgentRunnerFailed",
        },
        {
          $ref: "#/$defs/AgentCliCredentialStored",
        },
        {
          $ref: "#/$defs/AgentCliCredentialFailed",
        },
        {
          $ref: "#/$defs/DebugInspected",
        },
        {
          $ref: "#/$defs/CapabilitySkillsScanned",
        },
        {
          $ref: "#/$defs/CapabilitySkillsFailed",
        },
        {
          $ref: "#/$defs/CapabilitySkillsPackaged",
        },
        {
          $ref: "#/$defs/CapabilitySkillsPackageFailed",
        },
        {
          $ref: "#/$defs/CapabilityBrowserConnected",
        },
        {
          $ref: "#/$defs/CapabilityBrowserFailed",
        },
        {
          $ref: "#/$defs/CapabilityComputerPermissionSucceeded",
        },
        {
          $ref: "#/$defs/CapabilityComputerPermissionFailed",
        },
        {
          $ref: "#/$defs/CapabilityLocalModelsAccepted",
        },
        {
          $ref: "#/$defs/CapabilityLocalModelsRefused",
        },
        {
          $ref: "#/$defs/CapabilityLocalModelsKitAccepted",
        },
        {
          $ref: "#/$defs/CapabilityLocalModelsKitRefused",
        },
        {
          $ref: "#/$defs/CapabilityLocalSpeechActionAccepted",
        },
        {
          $ref: "#/$defs/CapabilityLocalSpeechActionRefused",
        },
        {
          $ref: "#/$defs/CapabilityLocalAsrTranscribeSucceeded",
        },
        {
          $ref: "#/$defs/CapabilityLocalAsrTranscribeFailed",
        },
        {
          $ref: "#/$defs/CapabilityLocalTtsActionAccepted",
        },
        {
          $ref: "#/$defs/CapabilityLocalTtsActionRefused",
        },
        {
          $ref: "#/$defs/CapabilityLocalTtsSynthesizeSucceeded",
        },
        {
          $ref: "#/$defs/CapabilityLocalTtsSynthesizeFailed",
        },
        {
          $ref: "#/$defs/CapabilityLocalTtsStreamChunk",
        },
        {
          $ref: "#/$defs/CapabilityLocalTtsStreamSucceeded",
        },
        {
          $ref: "#/$defs/CapabilityLocalTtsStreamFailed",
        },
        {
          $ref: "#/$defs/CapabilityModelSourceSucceeded",
        },
        {
          $ref: "#/$defs/CapabilityModelSourceFailed",
        },
        {
          $ref: "#/$defs/CapabilityDownloadSourceSucceeded",
        },
        {
          $ref: "#/$defs/CapabilityDownloadSourceFailed",
        },
        {
          $ref: "#/$defs/CapabilitySystemTelemetrySucceeded",
        },
        {
          $ref: "#/$defs/CapabilitySystemTelemetryFailed",
        },
        {
          $ref: "#/$defs/CapabilityLocalAiControlSucceeded",
        },
        {
          $ref: "#/$defs/CapabilityLocalAiControlFailed",
        },
        {
          $ref: "#/$defs/CapabilityAntigravityVaultSucceeded",
        },
        {
          $ref: "#/$defs/CapabilityAntigravityVaultFailed",
        },
        {
          $ref: "#/$defs/CapabilityGoogleDirectSucceeded",
        },
        {
          $ref: "#/$defs/CapabilityGoogleDirectFailed",
        },
        {
          $ref: "#/$defs/CapabilityLocalModelsStaticMetricsSucceeded",
        },
        {
          $ref: "#/$defs/CapabilityLocalModelsStaticMetricsFailed",
        },
        {
          $ref: "#/$defs/CapabilityRuntimeSetupSucceeded",
        },
        {
          $ref: "#/$defs/CapabilityRuntimeSetupFailed",
        },
        {
          $ref: "#/$defs/CapabilityRoutinePrecheckSucceeded",
        },
        {
          $ref: "#/$defs/CapabilityRoutinePrecheckFailed",
        },
        {
          $ref: "#/$defs/CapabilityLookAroundProbeSucceeded",
        },
        {
          $ref: "#/$defs/CapabilityLookAroundProbeFailed",
        },
        {
          $ref: "#/$defs/OperationPrepared",
        },
        {
          $ref: "#/$defs/ProviderPrepared",
        },
        {
          $ref: "#/$defs/SessionCompacted",
        },
        {
          $ref: "#/$defs/ModelInvokeDelta",
        },
        {
          $ref: "#/$defs/ModelInvoked",
        },
        {
          $ref: "#/$defs/OperationAccepted",
        },
        {
          $ref: "#/$defs/OperationEvent",
        },
        {
          $ref: "#/$defs/OperationInputAck",
        },
        {
          $ref: "#/$defs/OperationInputRejected",
        },
        {
          $ref: "#/$defs/OperationInputClosed",
        },
        {
          $ref: "#/$defs/OperationCompleted",
        },
        {
          $ref: "#/$defs/OperationFailed",
        },
        {
          $ref: "#/$defs/OperationCancelled",
        },
        {
          $ref: "#/$defs/ComputerToolResult",
        },
        {
          $ref: "#/$defs/CapabilityPluginSucceeded",
        },
        {
          $ref: "#/$defs/CapabilityPluginFailed",
        },
      ],
    },
    Id: {
      type: "string",
      pattern: "^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$",
    },
    ProtocolVersion: {
      const: "2",
    },
    RunnerCapability: {
      description:
        "A host feature the Computer has. Every other v2 behavior is part of protocol 2 itself.",
      enum: ["browser_connection", "computer_permissions"],
    },
    ServiceFeature: {
      description:
        "An optional Runner behavior the Agent Service accepts. An older service rejects its frames as a protocol violation.",
      enum: [
        "local_models",
        "byok_endpoint",
        "local_models_diagnostics",
        "model_invoke_outcomes",
        "local_models_engine",
        "local_models_concurrency_probe",
        "local_model_unavailable",
        "model_gateway_unavailable",
        "byok_authentication_failed",
        "local_models_external_holders",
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
        "local_voice_asr",
        "local_voice_tts",
        "local_models_storage",
        "local_models_admission_v2",
        "local_model_loading_status",
        "prestart_runtime_stages",
        "browser_pairing",
        "direct_pi_model_source",
        "local_ai_control",
        "local_models_catalog_v2",
        "local_models_best_for_tier",
        "local_models_download_source",
        "quota_limit_metadata",
        "antigravity_vault",
        "google_direct",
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
        "routine_precheck",
        "look_around_probe",
        "agent_task_worktree",
        "model_invoke_failure_code",
        "local_health_tuning",
        "host_memory_pressure",
        "runtime_identity_diagnostics",
        "runtime_health",
        "runtime_commands",
        "sandbox_passport",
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
        "self_hosted_models",
        "local_plugins",
        "local_plugin_setup",
        "local_plugin_media",
        "mcp_diagnosis",
        "mcp_tools_baseline",
      ],
    },
    McpFailureReason: {
      type: "string",
      enum: [
        "start_failed",
        "timeout",
        "credentials_missing",
        "policy_blocked",
        "tools_changed",
      ],
    },
    McpServerDiagnosis: {
      type: "object",
      additionalProperties: false,
      required: ["server_id", "display_name", "reason", "retryable"],
      properties: {
        server_id: {
          type: "string",
          minLength: 1,
          maxLength: 128,
        },
        display_name: {
          type: "string",
          minLength: 1,
          maxLength: 120,
        },
        reason: {
          $ref: "#/$defs/McpFailureReason",
        },
        detail: {
          type: "string",
          maxLength: 240,
        },
        retryable: {
          type: "boolean",
        },
      },
    },
    McpDiagnosisSummary: {
      type: "object",
      additionalProperties: false,
      required: ["status", "retryable"],
      properties: {
        status: {
          enum: ["degraded", "healthy"],
        },
        servers: {
          type: "array",
          maxItems: 20,
          items: {
            $ref: "#/$defs/McpServerDiagnosis",
          },
        },
        retryable: {
          type: "boolean",
        },
        settings_route: {
          type: "string",
          maxLength: 200,
        },
        agent_actor_id: {
          type: "string",
          maxLength: 128,
        },
      },
    },
    ReasoningEffort: {
      type: "string",
      minLength: 1,
      maxLength: 20,
      pattern: "^[A-Za-z0-9][A-Za-z0-9_-]*$",
    },
    Timestamp: {
      type: "string",
      format: "date-time",
      minLength: 20,
      maxLength: 64,
    },
    PositiveInteger: {
      type: "integer",
      minimum: 1,
      maximum: 9007199254740991,
    },
    NonNegativeInteger: {
      type: "integer",
      minimum: 0,
      maximum: 9007199254740991,
    },
    RuntimeDiagnostic: {
      type: "object",
      additionalProperties: false,
      required: ["type", "status", "protocol", "checked_at", "models"],
      properties: {
        type: {
          enum: [
            "codex",
            "claude",
            "pi",
            "antigravity",
            "gemini",
            "cursor",
            "opencode",
            "hermes",
            "dsh",
            "acp",
          ],
        },
        status: {
          enum: [
            "not_installed",
            "authentication_required",
            "ready",
            "incompatible",
            "error",
          ],
        },
        protocol: {
          enum: ["app-server", "stream-json", "rpc", "acp"],
        },
        checked_at: {
          $ref: "#/$defs/Timestamp",
        },
        version: {
          type: "string",
          minLength: 1,
          maxLength: 120,
        },
        available_version: {
          type: "string",
          minLength: 1,
          maxLength: 120,
        },
        account_email: {
          type: "string",
          minLength: 1,
          maxLength: 254,
        },
        executable_override: {
          type: "string",
          minLength: 1,
          maxLength: 240,
        },
        executable_override_source: {
          enum: ["env", "config"],
        },
        models: {
          type: "array",
          maxItems: 100,
          items: {
            $ref: "#/$defs/RuntimeModel",
          },
        },
        model_catalog_error: {
          type: "string",
          minLength: 1,
          maxLength: 240,
        },
        preferred: {
          type: "boolean",
          description:
            "Marks the Runtime the person chose when this Computer was installed; at most one diagnostic carries it. TeamHub places new template Agents on it while it is ready.",
        },
        error: {
          type: "object",
          additionalProperties: false,
          required: ["code", "message"],
          properties: {
            code: {
              enum: [
                "RUNTIME_NOT_INSTALLED",
                "RUNTIME_AUTHENTICATION_REQUIRED",
                "RUNTIME_INCOMPATIBLE",
                "RUNTIME_DIAGNOSTIC_FAILED",
                "RUNTIME_PROXY_UNREACHABLE",
                "RUNTIME_CATALOG_UPSTREAM_FAILED",
                "RUNTIME_CATALOG_TIMEOUT",
                "RUNTIME_CATALOG_EMPTY",
                "RUNTIME_CATALOG_STALE",
              ],
            },
            message: {
              type: "string",
              minLength: 1,
              maxLength: 240,
            },
          },
        },
        managed_services: {
          $ref: "#/$defs/ManagedServices",
        },
        health: {
          $ref: "#/$defs/RuntimeHealth",
        },
        available_commands: {
          type: "array",
          maxItems: 128,
          items: {
            $ref: "#/$defs/RuntimeCommand",
          },
        },
      },
    },
    RuntimeCommandInput: {
      type: "object",
      additionalProperties: false,
      properties: {
        hint: {
          type: "string",
          minLength: 1,
          maxLength: 160,
        },
      },
    },
    RuntimeCommand: {
      type: "object",
      additionalProperties: false,
      required: ["name"],
      properties: {
        name: {
          type: "string",
          minLength: 1,
          maxLength: 64,
          pattern: "^[a-z0-9][a-z0-9_-]*$",
        },
        description: {
          type: "string",
          minLength: 1,
          maxLength: 240,
        },
        input: {
          $ref: "#/$defs/RuntimeCommandInput",
        },
      },
    },
    RuntimeDirectives: {
      type: "object",
      additionalProperties: false,
      required: ["commands"],
      properties: {
        runtime: {
          type: "string",
          minLength: 1,
          maxLength: 64,
        },
        commands: {
          type: "array",
          minItems: 1,
          maxItems: 8,
          items: {
            type: "string",
            minLength: 1,
            maxLength: 64,
            pattern: "^[a-z0-9][a-z0-9_-]*$",
          },
        },
        prompt_body: {
          type: "string",
          maxLength: 50000,
        },
      },
    },
    RuntimeHealth: {
      type: "object",
      additionalProperties: false,
      required: [
        "overall_state",
        "trigger",
        "model",
        "communication",
        "execution",
        "files",
        "permissions",
      ],
      properties: {
        overall_state: {
          enum: ["healthy", "failed", "unknown"],
        },
        trigger: {
          enum: [
            "startup",
            "install",
            "upgrade",
            "runtime_switch",
            "manual",
            "automatic",
          ],
        },
        model: {
          $ref: "#/$defs/RuntimeHealthObservation",
        },
        communication: {
          $ref: "#/$defs/RuntimeHealthObservation",
        },
        execution: {
          $ref: "#/$defs/RuntimeHealthObservation",
        },
        files: {
          $ref: "#/$defs/RuntimeHealthObservation",
        },
        permissions: {
          $ref: "#/$defs/RuntimeHealthObservation",
        },
        sandbox_passport: {
          description:
            "Read-only sandbox summary sent only after runner.welcome advertises both runtime_health and sandbox_passport.",
          $ref: "#/$defs/SandboxPassport",
        },
      },
    },
    SandboxPassport: {
      type: "object",
      additionalProperties: false,
      required: [
        "backend",
        "enforced",
        "read_only_sweep",
        "network_mode",
        "writable_scope_labels",
        "denied_categories",
        "git_gateway_repos",
      ],
      properties: {
        backend: {
          enum: [
            "none",
            "seatbelt",
            "landlock",
            "bubblewrap",
            "windows-dacl-job",
          ],
        },
        enforced: {
          description:
            "Backend availability alone does not establish enforcement.",
          type: "boolean",
        },
        read_only_sweep: {
          type: "boolean",
        },
        network_mode: {
          enum: ["outbound_allowed", "loopback_only", "airgap_blocked"],
        },
        writable_scope_labels: {
          type: "array",
          maxItems: 16,
          uniqueItems: true,
          items: {
            $ref: "#/$defs/SandboxPassportSymbol",
          },
        },
        denied_categories: {
          type: "array",
          maxItems: 32,
          uniqueItems: true,
          items: {
            $ref: "#/$defs/SandboxPassportSymbol",
          },
        },
        git_gateway_repos: {
          description:
            "Effective host policy allowlist. Inclusion does not imply an active operation lease.",
          type: "array",
          maxItems: 32,
          uniqueItems: true,
          items: {
            type: "string",
            maxLength: 128,
            pattern:
              "^(?!\\.{1,2}/)[A-Za-z0-9_.-]{1,64}/(?!\\.{1,2}$)[A-Za-z0-9_.-]{1,64}$",
          },
        },
        degraded_reason: {
          enum: [
            "enforcement_unverified",
            "sandbox_unavailable",
            "nested_sandbox",
            "helper_missing",
            "unsupported_kernel",
            "unsupported_os",
          ],
        },
      },
      if: {
        properties: {
          backend: {
            const: "none",
          },
        },
      },
      then: {
        properties: {
          enforced: {
            const: false,
          },
        },
      },
    },
    SandboxPassportSymbol: {
      type: "string",
      pattern: "^[a-z][a-z0-9_]{0,47}$",
    },
    RuntimeHealthObservation: {
      type: "object",
      additionalProperties: false,
      required: ["state", "evidence", "failure_reason", "next"],
      properties: {
        state: {
          enum: ["healthy", "failed", "unknown"],
        },
        evidence: {
          enum: [
            "catalog_available",
            "catalog_missing",
            "isolated_channel_only",
            "capability_not_default",
            "default_execution_marker",
            "insufficient_terminal_evidence",
            "ambiguous_operation_evidence",
            "scratch_unavailable",
            "scratch_write_failed",
            "scratch_read_failed",
            "scratch_round_trip",
            "no_scratch_result",
            "isolation_unverified",
            "read_only_denial_missing",
            "read_only_denial",
            "status_unreported",
            "runtime_error",
            "authentication_required",
            "not_installed",
            "incompatible",
            "no_isolation_result",
            "terminal_evidence",
          ],
        },
        failure_reason: {
          enum: [
            "none",
            "unknown",
            "runtime_unavailable",
            "runtime_authentication_required",
            "model_unavailable",
            "filesystem_unavailable",
            "permission_isolation_unverified",
            "exit_nonzero",
            "expected_marker_missing",
            "permission_denied",
            "channel_unready",
          ],
        },
        next: {
          enum: [
            "none",
            "check_runtime_setup",
            "sign_in_to_runtime",
            "refresh_runtime_model_catalog",
            "verify_teamhub_channel_readiness",
            "verify_default_execution_capability",
            "retry_isolated_default_execution_probe",
            "inspect_runtime_setup_and_retry",
            "check_local_storage",
            "use_a_runtime_with_hard_isolation",
            "check_runtime_policy",
            "retry_file_boundary_probe",
            "verify_permission_isolation",
            "refresh_runtime_diagnostics",
          ],
        },
      },
    },
    RuntimeModel: {
      type: "object",
      additionalProperties: false,
      required: ["id", "label", "allowed_reasoning_effort"],
      properties: {
        id: {
          type: "string",
          minLength: 1,
          maxLength: 160,
        },
        label: {
          type: "string",
          minLength: 1,
          maxLength: 160,
        },
        allowed_reasoning_effort: {
          type: "array",
          maxItems: 32,
          uniqueItems: true,
          items: {
            $ref: "#/$defs/ReasoningEffort",
          },
        },
        default_reasoning_effort: {
          $ref: "#/$defs/ReasoningEffort",
        },
        context_window: {
          description:
            "Context length in tokens, from the gateway on the Runtime's API link, the window declared to Claude on its API link, or the Runtime's own catalog; absent when unknown.",
          type: "integer",
          minimum: 1,
          maximum: 100000000,
        },
        link: {
          description:
            "How the Runtime reaches the model: api through a gateway and key configured in the Runtime, subscription through the vendor account it signed in to; absent when the Computer does not report it.",
          enum: ["api", "subscription"],
        },
        is_default: {
          description:
            "True for the model the Runtime runs when none is selected.",
          type: "boolean",
        },
        concurrency: {
          description:
            "Explicitly configured or statically probed maximum concurrent model requests (for example from BYOK settings or private llama.cpp /props); sent only after the Agent Service declares byok_concurrency.",
          type: "integer",
          minimum: 1,
          maximum: 32,
        },
      },
    },
    RuntimeDiagnostics: {
      type: "array",
      minItems: 1,
      maxItems: 10,
      items: {
        $ref: "#/$defs/RuntimeDiagnostic",
      },
    },
    ManagedService: {
      type: "object",
      additionalProperties: false,
      required: [
        "name",
        "command",
        "cwd",
        "log_path",
        "pid",
        "state",
        "observed_at",
      ],
      properties: {
        name: {
          type: "string",
          minLength: 1,
          maxLength: 64,
        },
        command: {
          type: "string",
          minLength: 1,
          maxLength: 4096,
        },
        cwd: {
          type: "string",
          minLength: 1,
          maxLength: 4096,
        },
        log_path: {
          type: "string",
          minLength: 1,
          maxLength: 4096,
        },
        pid: {
          type: "integer",
          minimum: 1,
        },
        state: {
          enum: ["running", "lost", "stopped"],
        },
        observed_at: {
          $ref: "#/$defs/Timestamp",
        },
        lost_at: {
          $ref: "#/$defs/Timestamp",
        },
        stopped_at: {
          $ref: "#/$defs/Timestamp",
        },
        url: {
          type: "string",
          maxLength: 2048,
        },
        port: {
          type: "integer",
          minimum: 1,
          maximum: 65535,
        },
        health: {
          type: "object",
          additionalProperties: false,
          required: ["status", "checked_at"],
          properties: {
            status: {
              enum: ["healthy", "unhealthy", "unreachable"],
            },
            http_status: {
              type: "integer",
              minimum: 100,
              maximum: 599,
            },
            checked_at: {
              $ref: "#/$defs/Timestamp",
            },
          },
        },
      },
    },
    ManagedServices: {
      type: "array",
      maxItems: 100,
      items: {
        $ref: "#/$defs/ManagedService",
      },
    },
    HostMemoryPressurePolicy: {
      type: "object",
      additionalProperties: false,
      required: ["stagger_enabled"],
      properties: {
        stagger_enabled: {
          description:
            "Whether host memory and swap pressure staggering is enabled for this Computer.",
          type: "boolean",
        },
        swap_warning_bytes: {
          description:
            "Swap usage threshold in bytes to enter warning pressure.",
          type: "integer",
          minimum: 0,
          maximum: 9007199254740991,
        },
        swap_warning_exit_bytes: {
          description:
            "Swap usage threshold in bytes below which warning pressure can relax to normal.",
          type: "integer",
          minimum: 0,
          maximum: 9007199254740991,
        },
        swap_critical_bytes: {
          description:
            "Swap usage threshold in bytes to enter critical pressure.",
          type: "integer",
          minimum: 0,
          maximum: 9007199254740991,
        },
        swap_critical_exit_bytes: {
          description:
            "Swap usage threshold in bytes below which critical pressure can relax to warning.",
          type: "integer",
          minimum: 0,
          maximum: 9007199254740991,
        },
        ram_warning_avail_pct: {
          description:
            "Available host RAM percentage below which warning pressure enters.",
          type: "number",
          minimum: 1,
          maximum: 99,
        },
        ram_warning_exit_avail_pct: {
          description:
            "Available host RAM percentage at or above which warning pressure can relax to normal.",
          type: "number",
          minimum: 1,
          maximum: 99,
        },
        ram_critical_avail_pct: {
          description:
            "Available host RAM percentage below which critical pressure enters.",
          type: "number",
          minimum: 1,
          maximum: 99,
        },
        ram_critical_exit_avail_pct: {
          description:
            "Available host RAM percentage at or above which critical pressure can relax to warning.",
          type: "number",
          minimum: 1,
          maximum: 99,
        },
      },
    },
    RuntimeRegistrationObservation: {
      type: "object",
      additionalProperties: false,
      required: [
        "tenant_id",
        "owner_actor_id",
        "provider_type",
        "status",
        "revision",
        "capabilities",
        "runtime_diagnostics",
      ],
      properties: {
        tenant_id: {
          $ref: "#/$defs/Id",
        },
        owner_actor_id: {
          $ref: "#/$defs/Id",
        },
        provider_type: {
          enum: [
            "codex",
            "claude",
            "pi",
            "antigravity",
            "gemini",
            "cursor",
            "opencode",
            "hermes",
            "dsh",
            "acp",
          ],
        },
        status: {
          enum: ["online", "offline", "unavailable"],
        },
        revision: {
          $ref: "#/$defs/PositiveInteger",
        },
        capabilities: {
          type: "array",
          uniqueItems: true,
          items: {
            $ref: "#/$defs/Id",
          },
        },
        runtime_diagnostics: {
          type: "object",
          additionalProperties: {
            $ref: "#/$defs/JsonValue",
          },
        },
      },
    },
    RuntimeRegistration: {
      type: "object",
      additionalProperties: false,
      required: ["registration_id", "observation"],
      properties: {
        registration_id: {
          $ref: "#/$defs/Id",
        },
        observation: {
          $ref: "#/$defs/RuntimeRegistrationObservation",
        },
      },
    },
    JsonValue: {
      oneOf: [
        {
          type: "null",
        },
        {
          type: "boolean",
        },
        {
          type: "number",
          minimum: -9007199254740991,
          maximum: 9007199254740991,
        },
        {
          type: "string",
          maxLength: 262144,
        },
        {
          type: "array",
          maxItems: 1024,
          items: {
            $ref: "#/$defs/JsonValue",
          },
        },
        {
          type: "object",
          maxProperties: 256,
          additionalProperties: {
            $ref: "#/$defs/JsonValue",
          },
        },
      ],
    },
    OpaqueObject: {
      type: "object",
      maxProperties: 256,
      additionalProperties: {
        $ref: "#/$defs/JsonValue",
      },
    },
    Sha256: {
      type: "string",
      pattern: "^[a-f0-9]{64}$",
    },
    RelativeWorkspacePath: {
      type: "string",
      minLength: 1,
      maxLength: 1024,
      pattern:
        "^(?!/)(?!.*(?:^|/)\\.\\.?(?:/|$))(?!.*\\\\)(?!.*[\\u0000-\\u001f\\u007f])[^/]+(?:/[^/]+)*$",
    },
    ExecutionContextKey: {
      type: "string",
      minLength: 1,
      maxLength: 512,
      pattern: "^(?!/)(?!.*\\\\)(?!.*[\\u0000-\\u001f\\u007f]).+$",
    },
    ContextViewFileInput: {
      type: "object",
      additionalProperties: false,
      required: ["relative_path", "media_type", "size_bytes", "sha256"],
      properties: {
        relative_path: {
          $ref: "#/$defs/RelativeWorkspacePath",
        },
        media_type: {
          type: "string",
          minLength: 1,
          maxLength: 255,
        },
        size_bytes: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        sha256: {
          $ref: "#/$defs/Sha256",
        },
        executable: {
          type: "boolean",
        },
      },
    },
    ContextViewMapping: {
      type: "object",
      additionalProperties: false,
      required: ["kind", "target_path", "access", "files"],
      properties: {
        kind: {
          enum: ["inbox_view", "memory", "llm_wiki", "playground"],
        },
        target_path: {
          $ref: "#/$defs/RelativeWorkspacePath",
        },
        access: {
          enum: ["read_only", "read_write"],
        },
        files: {
          type: "array",
          items: {
            $ref: "#/$defs/ContextViewFileInput",
          },
        },
      },
    },
    ContextViewSkill: {
      description:
        "One Skill package the receiver fetches from TeamHub with the Agent credential and projects read-only under .agents/skills/<package_name>.",
      type: "object",
      additionalProperties: false,
      required: ["package_name", "manifest_id", "package_sha256"],
      properties: {
        package_name: {
          type: "string",
          pattern: "^[a-z0-9]+(?:-[a-z0-9]+)*$",
          maxLength: 64,
        },
        manifest_id: {
          type: "string",
          pattern: "^[A-Za-z0-9][A-Za-z0-9_-]*$",
          minLength: 1,
          maxLength: 128,
        },
        package_sha256: {
          $ref: "#/$defs/Sha256",
        },
      },
    },
    ContextViewManifest: {
      description:
        "Content of one Context View. The Agent Service serves these exact bytes; their SHA-256 is the view_digest every ContextViewRef names.",
      type: "object",
      additionalProperties: false,
      required: [
        "version",
        "execution_context_key",
        "runtime_instance_id",
        "mappings",
        "skills",
      ],
      properties: {
        version: {
          const: 1,
        },
        execution_context_key: {
          $ref: "#/$defs/ExecutionContextKey",
        },
        runtime_instance_id: {
          $ref: "#/$defs/ExecutionContextKey",
        },
        shared_task_scope: {
          $ref: "#/$defs/SharedTaskScope",
        },
        mappings: {
          type: "array",
          maxItems: 64,
          items: {
            $ref: "#/$defs/ContextViewMapping",
          },
        },
        skills: {
          type: "array",
          maxItems: 256,
          items: {
            $ref: "#/$defs/ContextViewSkill",
          },
        },
      },
    },
    LocalMcpRelayDescriptor: {
      type: "object",
      additionalProperties: false,
      required: [
        "name",
        "relay_url",
        "relay_token",
        "tool_names",
        "expires_at",
      ],
      properties: {
        name: {
          $ref: "#/$defs/Id",
        },
        server_id: {
          type: "string",
          minLength: 1,
          maxLength: 128,
        },
        transport: {
          type: "string",
          enum: ["streamable_http", "sse", "stdio", "relay"],
        },
        endpoint_fingerprint: {
          type: "string",
          pattern: "^sha256:[0-9a-f]{64}$",
        },
        relay_url: {
          type: "string",
          minLength: 1,
          maxLength: 2048,
          pattern: "^https?://",
        },
        relay_token: {
          type: "string",
          minLength: 32,
          maxLength: 4096,
        },
        tool_names: {
          type: "array",
          maxItems: 1024,
          uniqueItems: true,
          items: {
            type: "string",
            minLength: 1,
            maxLength: 200,
          },
        },
        expires_at: {
          $ref: "#/$defs/Timestamp",
        },
      },
    },
    LocalRunResources: {
      type: "object",
      additionalProperties: false,
      required: ["mcp_servers"],
      properties: {
        mcp_servers: {
          type: "array",
          maxItems: 128,
          items: {
            $ref: "#/$defs/LocalMcpRelayDescriptor",
          },
        },
        local_vault_ids: {
          type: "array",
          maxItems: 32,
          uniqueItems: true,
          items: {
            type: "string",
            pattern: "^lvlt_[A-Za-z0-9_-]{8,64}$",
          },
        },
      },
    },
    WorkspaceGrant: {
      type: "object",
      additionalProperties: false,
      required: ["grant_id", "tenant_id", "mode"],
      properties: {
        grant_id: {
          $ref: "#/$defs/Id",
        },
        tenant_id: {
          $ref: "#/$defs/Id",
        },
        label: {
          type: "string",
          minLength: 1,
          maxLength: 120,
        },
        mode: {
          enum: ["read-only", "workspace-write"],
        },
        scope: {
          enum: ["owner", "bindings"],
        },
      },
    },
    OperationScope: {
      type: "object",
      required: [
        "protocol_version",
        "host_access",
        "execution_context_key",
        "runtime_instance_id",
        "context_view_ref",
      ],
      properties: {
        protocol_version: {
          $ref: "#/$defs/ProtocolVersion",
        },
        host_access: {
          const: "trusted",
        },
        execution_context_key: {
          $ref: "#/$defs/ExecutionContextKey",
        },
        runtime_instance_id: {
          $ref: "#/$defs/ExecutionContextKey",
        },
        context_view_ref: {
          $ref: "#/$defs/ContextViewRef",
        },
      },
    },
    ActiveOperation: {
      type: "object",
      additionalProperties: false,
      allOf: [
        {
          $ref: "#/$defs/OperationScope",
        },
      ],
      required: [
        "tenant_id",
        "registration_id",
        "assignment_revision",
        "runner_id",
        "agent_id",
        "operation_id",
        "connection_epoch",
        "runner_revision",
        "generation",
        "execution_lease_id",
        "workspace_grant_id",
        "runtime_type",
        "kind",
        "last_emitted_seq",
        "last_acked_seq",
      ],
      properties: {
        protocol_version: {
          $ref: "#/$defs/ProtocolVersion",
        },
        host_access: {
          const: "trusted",
        },
        tenant_id: {
          $ref: "#/$defs/Id",
        },
        registration_id: {
          $ref: "#/$defs/Id",
        },
        assignment_revision: {
          $ref: "#/$defs/PositiveInteger",
        },
        runner_id: {
          $ref: "#/$defs/Id",
        },
        execution_context_key: {
          $ref: "#/$defs/ExecutionContextKey",
        },
        runtime_instance_id: {
          $ref: "#/$defs/ExecutionContextKey",
        },
        context_view_ref: {
          $ref: "#/$defs/ContextViewRef",
        },
        agent_id: {
          $ref: "#/$defs/Id",
        },
        operation_id: {
          $ref: "#/$defs/Id",
        },
        connection_epoch: {
          $ref: "#/$defs/PositiveInteger",
        },
        runner_revision: {
          $ref: "#/$defs/PositiveInteger",
        },
        generation: {
          $ref: "#/$defs/PositiveInteger",
        },
        execution_lease_id: {
          $ref: "#/$defs/Id",
        },
        workspace_grant_id: {
          $ref: "#/$defs/Id",
        },
        runtime_type: {
          enum: [
            "codex",
            "claude",
            "pi",
            "antigravity",
            "gemini",
            "cursor",
            "opencode",
            "hermes",
            "dsh",
            "acp",
          ],
        },
        kind: {
          const: "run.start",
        },
        last_emitted_seq: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        last_acked_seq: {
          $ref: "#/$defs/NonNegativeInteger",
        },
      },
    },
    ContextViewRef: {
      description:
        "Names a Context View by the SHA-256 digest of its content manifest. A receiver that lacks this View fetches the manifest and the files it does not hold from the context_content_url of the current connection's runner.welcome.",
      type: "object",
      additionalProperties: false,
      required: ["view_digest"],
      properties: {
        view_digest: {
          $ref: "#/$defs/Sha256",
        },
      },
    },
    SharedTaskScopeId: {
      description:
        "TeamHub identifier used as a single directory segment on every platform.",
      type: "string",
      pattern: "^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$",
    },
    SharedTaskScope: {
      description:
        "TeamHub-trusted shared Task directory identity. The receiver resolves it under its own configured shared root; no host path crosses the protocol. A meta scope has no task_id; an alter_ego scope requires one.",
      type: "object",
      additionalProperties: false,
      required: ["version", "tenant_id", "agent_id", "origin_room_id", "role"],
      properties: {
        version: {
          const: 1,
        },
        tenant_id: {
          $ref: "#/$defs/SharedTaskScopeId",
        },
        agent_id: {
          $ref: "#/$defs/SharedTaskScopeId",
        },
        origin_room_id: {
          $ref: "#/$defs/SharedTaskScopeId",
        },
        role: {
          enum: ["meta", "alter_ego"],
        },
        task_id: {
          $ref: "#/$defs/SharedTaskScopeId",
        },
      },
      if: {
        properties: {
          role: {
            const: "alter_ego",
          },
        },
      },
      then: {
        properties: {
          task_id: {
            $ref: "#/$defs/SharedTaskScopeId",
          },
        },
        required: ["task_id"],
      },
      else: {
        properties: {
          task_id: false,
        },
      },
    },
    DebugInspectionStatus: {
      enum: ["available", "unsupported", "unavailable"],
    },
    DebugHistoryInspectionRequest: {
      type: "object",
      additionalProperties: false,
      required: ["runtime", "session"],
      properties: {
        runtime: {
          $ref: "#/$defs/RuntimeConfig",
        },
        session: {
          $ref: "#/$defs/OpaqueObject",
        },
        cursor: {
          type: "string",
          minLength: 1,
          maxLength: 4096,
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 500,
        },
      },
    },
    DebugInspect: {
      type: "object",
      if: {
        type: "object",
        properties: {
          detached_history: {},
        },
        required: ["detached_history"],
      },
      then: {
        dependentRequired: {
          registration_id: ["runner_revision"],
          assignment_revision: ["runner_revision"],
        },
      },
      else: {
        properties: {
          runner_revision: {},
          view_digest: {},
          registration_id: {},
          assignment_revision: {},
        },
        required: [
          "registration_id",
          "assignment_revision",
          "runner_revision",
          "view_digest",
        ],
      },
      additionalProperties: false,
      required: [
        "kind",
        "protocol_version",
        "command_id",
        "tenant_id",
        "runner_id",
        "agent_id",
        "connection_epoch",
        "workspace_grant_id",
        "execution_context_key",
        "runtime_instance_id",
        "type",
        "request",
      ],
      properties: {
        protocol_version: {
          $ref: "#/$defs/ProtocolVersion",
        },
        command_id: {
          $ref: "#/$defs/Id",
        },
        tenant_id: {
          $ref: "#/$defs/Id",
        },
        registration_id: {
          $ref: "#/$defs/Id",
        },
        assignment_revision: {
          $ref: "#/$defs/PositiveInteger",
        },
        runner_id: {
          $ref: "#/$defs/Id",
        },
        agent_id: {
          $ref: "#/$defs/Id",
        },
        connection_epoch: {
          $ref: "#/$defs/PositiveInteger",
        },
        runner_revision: {
          $ref: "#/$defs/PositiveInteger",
        },
        workspace_grant_id: {
          $ref: "#/$defs/Id",
        },
        execution_context_key: {
          $ref: "#/$defs/ExecutionContextKey",
        },
        runtime_instance_id: {
          $ref: "#/$defs/ExecutionContextKey",
        },
        view_digest: {
          $ref: "#/$defs/Sha256",
        },
        type: {
          const: "execute",
        },
        request: {
          $ref: "#/$defs/DebugHistoryInspectionRequest",
        },
        detached_history: {
          const: true,
        },
        kind: {
          const: "debug_history",
        },
      },
    },
    DebugHistorySnapshot: {
      type: "object",
      additionalProperties: false,
      required: [
        "id",
        "thread_id",
        "captured_at",
        "record_count",
        "tail_state",
      ],
      properties: {
        id: {
          type: "string",
          minLength: 1,
          maxLength: 256,
        },
        thread_id: {
          type: "string",
          minLength: 1,
          maxLength: 256,
        },
        captured_at: {
          $ref: "#/$defs/Timestamp",
        },
        record_count: {
          type: "integer",
          minimum: 0,
          maximum: 1000000,
        },
        tail_state: {
          enum: ["clean", "incomplete", "corrupt"],
        },
      },
    },
    DebugHistoryInstructionBlock: {
      type: "object",
      additionalProperties: false,
      required: ["record_ordinal", "record_type", "field", "text"],
      properties: {
        record_ordinal: {
          type: "integer",
          minimum: 0,
          maximum: 1000000,
        },
        record_type: {
          type: "string",
          minLength: 1,
          maxLength: 256,
        },
        field: {
          type: "string",
          minLength: 1,
          maxLength: 256,
        },
        content_ordinal: {
          type: "integer",
          minimum: 0,
          maximum: 1000000,
        },
        timestamp: {
          $ref: "#/$defs/Timestamp",
        },
        text: {
          type: "string",
          maxLength: 524288,
        },
      },
    },
    DebugHistoryInstructions: {
      type: "object",
      additionalProperties: false,
      required: ["status", "source", "blocks"],
      properties: {
        status: {
          enum: ["available", "unavailable"],
        },
        source: {
          enum: [
            "codex_rollout",
            "claude_transcript",
            "pi_session",
            "antigravity_transcript",
          ],
        },
        reason: {
          type: "string",
          minLength: 1,
          maxLength: 500,
        },
        blocks: {
          type: "array",
          maxItems: 512,
          items: {
            $ref: "#/$defs/DebugHistoryInstructionBlock",
          },
        },
      },
    },
    DebugHistoryRedactedField: {
      type: "object",
      additionalProperties: false,
      required: ["path", "reason"],
      properties: {
        path: {
          type: "string",
          maxLength: 4096,
        },
        reason: {
          enum: [
            "secret",
            "encrypted_content",
            "reasoning_content",
            "physical_path",
            "omitted_too_large",
          ],
        },
        byte_count: {
          type: "integer",
          minimum: 0,
          maximum: 67108864,
        },
      },
    },
    DebugHistoryRecord: {
      type: "object",
      additionalProperties: false,
      required: [
        "ordinal",
        "category",
        "native_type",
        "native_record",
        "redacted_fields",
      ],
      properties: {
        ordinal: {
          type: "integer",
          minimum: 0,
          maximum: 1000000,
        },
        timestamp: {
          $ref: "#/$defs/Timestamp",
        },
        turn_id: {
          type: "string",
          minLength: 1,
          maxLength: 256,
        },
        category: {
          enum: [
            "message",
            "tool_call",
            "tool_result",
            "lifecycle",
            "reasoning",
            "usage",
            "provider_event",
            "compaction",
          ],
        },
        native_type: {
          type: "string",
          minLength: 1,
          maxLength: 256,
        },
        tool_call_id: {
          type: "string",
          minLength: 1,
          maxLength: 256,
        },
        tool_name: {
          type: "string",
          minLength: 1,
          maxLength: 256,
        },
        role: {
          type: "string",
          minLength: 1,
          maxLength: 64,
        },
        phase: {
          type: "string",
          minLength: 1,
          maxLength: 64,
        },
        native_record: {
          $ref: "#/$defs/OpaqueObject",
        },
        redacted_fields: {
          type: "array",
          maxItems: 1024,
          items: {
            $ref: "#/$defs/DebugHistoryRedactedField",
          },
        },
      },
    },
    DebugHistoryInspectionResult: {
      type: "object",
      additionalProperties: false,
      required: ["status", "provider_kind", "instructions", "records"],
      properties: {
        status: {
          $ref: "#/$defs/DebugInspectionStatus",
        },
        provider_kind: {
          type: "string",
          minLength: 1,
          maxLength: 64,
        },
        reason: {
          type: "string",
          minLength: 1,
          maxLength: 500,
        },
        source: {
          enum: [
            "codex_rollout",
            "claude_transcript",
            "pi_session",
            "antigravity_transcript",
          ],
        },
        snapshot: {
          $ref: "#/$defs/DebugHistorySnapshot",
        },
        instructions: {
          $ref: "#/$defs/DebugHistoryInstructions",
        },
        records: {
          type: "array",
          maxItems: 500,
          items: {
            $ref: "#/$defs/DebugHistoryRecord",
          },
        },
        previous_cursor: {
          type: "string",
          minLength: 1,
          maxLength: 4096,
        },
      },
    },
    DebugInspected: {
      type: "object",
      if: {
        type: "object",
        properties: {
          detached_history: {},
        },
        required: ["detached_history"],
      },
      then: {
        dependentRequired: {
          registration_id: ["runner_revision"],
          assignment_revision: ["runner_revision"],
        },
      },
      else: {
        properties: {
          runner_revision: {},
          view_digest: {},
          registration_id: {},
          assignment_revision: {},
        },
        required: [
          "registration_id",
          "assignment_revision",
          "runner_revision",
          "view_digest",
        ],
      },
      additionalProperties: false,
      required: [
        "kind",
        "protocol_version",
        "command_id",
        "tenant_id",
        "runner_id",
        "agent_id",
        "connection_epoch",
        "workspace_grant_id",
        "execution_context_key",
        "runtime_instance_id",
        "type",
        "result",
      ],
      properties: {
        protocol_version: {
          $ref: "#/$defs/ProtocolVersion",
        },
        command_id: {
          $ref: "#/$defs/Id",
        },
        tenant_id: {
          $ref: "#/$defs/Id",
        },
        registration_id: {
          $ref: "#/$defs/Id",
        },
        assignment_revision: {
          $ref: "#/$defs/PositiveInteger",
        },
        runner_id: {
          $ref: "#/$defs/Id",
        },
        agent_id: {
          $ref: "#/$defs/Id",
        },
        connection_epoch: {
          $ref: "#/$defs/PositiveInteger",
        },
        runner_revision: {
          $ref: "#/$defs/PositiveInteger",
        },
        workspace_grant_id: {
          $ref: "#/$defs/Id",
        },
        execution_context_key: {
          $ref: "#/$defs/ExecutionContextKey",
        },
        runtime_instance_id: {
          $ref: "#/$defs/ExecutionContextKey",
        },
        view_digest: {
          $ref: "#/$defs/Sha256",
        },
        type: {
          const: "executed",
        },
        result: {
          $ref: "#/$defs/DebugHistoryInspectionResult",
        },
        detached_history: {
          const: true,
        },
        kind: {
          const: "debug_history",
        },
      },
    },
    LocalSkillCandidate: {
      type: "object",
      additionalProperties: false,
      required: [
        "candidate_ref",
        "name",
        "description",
        "package_sha256",
        "file_count",
        "size_bytes",
        "normalizations",
        "risk_flags",
        "importability",
      ],
      properties: {
        native_source: {
          type: "string",
          minLength: 1,
          maxLength: 120,
        },
        native_enabled: {
          type: "boolean",
        },
        candidate_ref: {
          $ref: "#/$defs/Id",
        },
        name: {
          type: "string",
          minLength: 1,
          maxLength: 64,
        },
        description: {
          type: "string",
          minLength: 1,
          maxLength: 1024,
        },
        package_sha256: {
          $ref: "#/$defs/Sha256",
        },
        file_count: {
          type: "integer",
          minimum: 1,
          maximum: 256,
        },
        size_bytes: {
          type: "integer",
          minimum: 1,
          maximum: 33554432,
        },
        normalizations: {
          type: "array",
          maxItems: 8,
          items: {
            type: "string",
            minLength: 1,
            maxLength: 120,
          },
        },
        risk_flags: {
          type: "array",
          maxItems: 16,
          items: {
            type: "string",
            minLength: 1,
            maxLength: 64,
          },
        },
        importability: {
          enum: ["ready", "unsupported"],
        },
        error_code: {
          type: "string",
          minLength: 1,
          maxLength: 64,
        },
        error_detail: {
          type: "string",
          minLength: 1,
          maxLength: 512,
        },
        manifest_excerpt: {
          type: "string",
          minLength: 1,
          maxLength: 4096,
        },
      },
    },
    LocalSkillCommandIdentity: {
      type: "object",
      required: [
        "protocol_version",
        "command_id",
        "runner_id",
        "tenant_id",
        "owner_actor_id",
        "connection_epoch",
        "expires_at",
      ],
      properties: {
        protocol_version: {
          $ref: "#/$defs/ProtocolVersion",
        },
        command_id: {
          $ref: "#/$defs/Id",
        },
        runner_id: {
          $ref: "#/$defs/Id",
        },
        tenant_id: {
          $ref: "#/$defs/Id",
        },
        owner_actor_id: {
          $ref: "#/$defs/Id",
        },
        connection_epoch: {
          $ref: "#/$defs/PositiveInteger",
        },
        expires_at: {
          $ref: "#/$defs/Timestamp",
        },
      },
    },
    CapabilitySkillsScan: {
      type: "object",
      unevaluatedProperties: false,
      allOf: [
        {
          $ref: "#/$defs/LocalSkillCommandIdentity",
        },
        {
          type: "object",
          required: ["type", "kind", "scan_id", "runtime_type"],
          properties: {
            type: {
              const: "execute",
            },
            scan_id: {
              $ref: "#/$defs/Id",
            },
            runtime_type: {
              enum: [
                "codex",
                "claude",
                "pi",
                "antigravity",
                "gemini",
                "cursor",
                "opencode",
                "hermes",
                "dsh",
              ],
            },
            kind: {
              const: "skills_scan",
            },
          },
        },
      ],
    },
    CapabilitySkillsScanned: {
      type: "object",
      unevaluatedProperties: false,
      allOf: [
        {
          $ref: "#/$defs/LocalSkillCommandIdentity",
        },
        {
          type: "object",
          required: [
            "type",
            "kind",
            "scan_id",
            "runtime_type",
            "items",
            "outcome",
          ],
          properties: {
            type: {
              const: "executed",
            },
            scan_id: {
              $ref: "#/$defs/Id",
            },
            runtime_type: {
              enum: [
                "codex",
                "claude",
                "pi",
                "antigravity",
                "gemini",
                "cursor",
                "opencode",
                "hermes",
                "dsh",
              ],
            },
            items: {
              type: "array",
              maxItems: 256,
              items: {
                $ref: "#/$defs/LocalSkillCandidate",
              },
            },
            kind: {
              const: "skills_scan",
            },
            outcome: {
              const: "succeeded",
            },
          },
        },
      ],
    },
    CapabilitySkillsPackage: {
      description:
        "Ask an owned Local Computer to validate and package one user-level Runtime Skill directory as a bounded ZIP archive for import into the TeamHub Skill Library. Sent only to Computer 0.85.0 and later.",
      type: "object",
      unevaluatedProperties: false,
      allOf: [
        {
          $ref: "#/$defs/LocalSkillCommandIdentity",
        },
        {
          type: "object",
          required: ["type", "kind", "runtime_type", "skill_name"],
          properties: {
            type: {
              const: "execute",
            },
            kind: {
              const: "skills_package",
            },
            runtime_type: {
              enum: [
                "codex",
                "claude",
                "pi",
                "antigravity",
                "gemini",
                "cursor",
                "opencode",
                "hermes",
                "dsh",
              ],
            },
            skill_name: {
              type: "string",
              minLength: 1,
              maxLength: 64,
              pattern: "^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$",
            },
            expected_package_sha256: {
              type: "string",
              pattern: "^[a-f0-9]{64}$",
            },
          },
        },
      ],
    },
    CapabilitySkillsPackaged: {
      description:
        "Validated ZIP package bytes and canonical metadata for one imported local Runtime Skill.",
      type: "object",
      unevaluatedProperties: false,
      allOf: [
        {
          $ref: "#/$defs/LocalSkillCommandIdentity",
        },
        {
          type: "object",
          required: [
            "type",
            "kind",
            "outcome",
            "runtime_type",
            "skill_name",
            "description",
            "package_sha256",
            "file_count",
            "size_bytes",
            "risk_flags",
            "archive_zip_base64",
          ],
          properties: {
            type: {
              const: "executed",
            },
            kind: {
              const: "skills_package",
            },
            outcome: {
              const: "succeeded",
            },
            runtime_type: {
              enum: [
                "codex",
                "claude",
                "pi",
                "antigravity",
                "gemini",
                "cursor",
                "opencode",
                "hermes",
                "dsh",
              ],
            },
            skill_name: {
              type: "string",
              minLength: 1,
              maxLength: 64,
              pattern: "^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$",
            },
            description: {
              type: "string",
              minLength: 1,
              maxLength: 1024,
            },
            package_sha256: {
              type: "string",
              pattern: "^[a-f0-9]{64}$",
            },
            file_count: {
              type: "integer",
              minimum: 1,
              maximum: 256,
            },
            size_bytes: {
              type: "integer",
              minimum: 1,
              maximum: 33554432,
            },
            risk_flags: {
              type: "array",
              maxItems: 16,
              items: {
                type: "string",
                minLength: 1,
                maxLength: 64,
              },
            },
            archive_zip_base64: {
              type: "string",
              minLength: 1,
              maxLength: 3600000,
            },
          },
        },
      ],
    },
    BrowserPairingState: {
      description:
        "Status of an in-flight asynchronous Chrome extension pairing request.",
      type: "object",
      additionalProperties: false,
      required: ["state"],
      properties: {
        state: {
          enum: ["pending", "verifying", "failed", "expired", "cancelled"],
        },
        request_id: {
          type: "string",
          minLength: 1,
          maxLength: 128,
        },
        code: {
          type: "string",
          pattern: "^[0-9]{4}$",
        },
        expires_at: {
          $ref: "#/$defs/Timestamp",
        },
        error_code: {
          type: "string",
          minLength: 1,
          maxLength: 64,
        },
        message: {
          type: "string",
          minLength: 1,
          maxLength: 500,
        },
      },
    },
    BrowserConnectionStatus: {
      description:
        "The browser that browser tools of this owner's Agents drive on this Computer. It never contains any extension credential.",
      type: "object",
      additionalProperties: false,
      required: ["mode", "state", "platform"],
      properties: {
        mode: {
          enum: ["isolated", "user_chrome"],
        },
        state: {
          enum: [
            "isolated",
            "not_connected",
            "connected",
            "token_invalid",
            "browser_unavailable",
            "extension_unavailable",
            "unsupported",
          ],
        },
        platform: {
          enum: ["darwin", "windows", "linux"],
        },
        browser: {
          enum: ["chrome"],
        },
        extension: {
          enum: ["playwright", "linger"],
        },
        profile: {
          $ref: "#/$defs/BrowserProfile",
        },
        configured_at: {
          $ref: "#/$defs/Timestamp",
        },
        verified_at: {
          $ref: "#/$defs/Timestamp",
        },
        message: {
          type: "string",
          minLength: 1,
          maxLength: 500,
        },
        pairing_supported: {
          type: "boolean",
        },
        extension_installed: {
          type: "boolean",
        },
        file_access_allowed: {
          type: "boolean",
        },
        pairing: {
          $ref: "#/$defs/BrowserPairingState",
        },
      },
    },
    BrowserProfile: {
      description:
        "A Chrome profile directory name inside the user's Chrome data directory.",
      type: "string",
      pattern: "^(Default|Profile [1-9][0-9]{0,3}|Guest Profile)$",
    },
    CapabilityBrowserConnect: {
      type: "object",
      unevaluatedProperties: false,
      allOf: [
        {
          $ref: "#/$defs/LocalSkillCommandIdentity",
        },
        {
          type: "object",
          required: ["type", "kind", "action"],
          properties: {
            type: {
              const: "execute",
            },
            action: {
              enum: [
                "status",
                "configure",
                "disconnect",
                "skip",
                "start_pairing",
                "cancel_pairing",
              ],
            },
            profile: {
              $ref: "#/$defs/BrowserProfile",
            },
            extension_token: {
              description:
                "Playwright Extension token, only with configure. The daemon stores it privately and never returns it.",
              type: "string",
              pattern: "^[A-Za-z0-9_-]{20,256}$",
            },
            kind: {
              const: "browser_connect",
            },
          },
        },
      ],
    },
    CapabilityBrowserConnected: {
      type: "object",
      unevaluatedProperties: false,
      allOf: [
        {
          $ref: "#/$defs/LocalSkillCommandIdentity",
        },
        {
          type: "object",
          required: ["type", "kind", "action", "status", "outcome"],
          properties: {
            type: {
              const: "executed",
            },
            action: {
              enum: [
                "status",
                "configure",
                "disconnect",
                "skip",
                "start_pairing",
                "cancel_pairing",
              ],
            },
            status: {
              $ref: "#/$defs/BrowserConnectionStatus",
            },
            kind: {
              const: "browser_connect",
            },
            outcome: {
              const: "succeeded",
            },
          },
        },
      ],
    },
    CapabilityBrowserFailed: {
      type: "object",
      unevaluatedProperties: false,
      allOf: [
        {
          $ref: "#/$defs/LocalSkillCommandIdentity",
        },
        {
          type: "object",
          required: ["type", "kind", "action", "error", "outcome"],
          properties: {
            type: {
              const: "executed",
            },
            action: {
              enum: [
                "status",
                "configure",
                "disconnect",
                "skip",
                "start_pairing",
                "cancel_pairing",
              ],
            },
            error: {
              $ref: "#/$defs/AgentRunnerError",
            },
            kind: {
              const: "browser_connect",
            },
            outcome: {
              const: "failed",
            },
          },
        },
      ],
    },
    ByokUrlPath: {
      description:
        "A path appended to a BYOK base URL: empty, or whole segments each led by one slash.",
      type: "string",
      maxLength: 256,
      pattern: "^(/[^/?#\\s\\\\]+)*$",
    },
    ByokProtocol: {
      enum: ["openai-chat", "openai-responses", "anthropic"],
    },
    ByokConfigInput: {
      description:
        "A BYOK endpoint: requests go to base_url + path + endpoint in protocol, and models are listed at base_url + path + /models. model_id is required except to list the endpoint's models.",
      type: "object",
      additionalProperties: false,
      required: ["base_url", "path", "endpoint", "protocol"],
      properties: {
        base_url: {
          type: "string",
          minLength: 1,
          maxLength: 2048,
        },
        path: {
          $ref: "#/$defs/ByokUrlPath",
        },
        endpoint: {
          $ref: "#/$defs/ByokUrlPath",
        },
        protocol: {
          $ref: "#/$defs/ByokProtocol",
        },
        api_key: {
          type: "string",
          maxLength: 4096,
        },
        model_id: {
          type: "string",
          minLength: 1,
          maxLength: 256,
        },
        display_name: {
          description:
            "Optional tri-state UI-only display alias: omitted preserves existing alias, empty string clears it, non-empty sets it. Upstream API requests always send model_id.",
          type: "string",
          minLength: 0,
          maxLength: 64,
        },
        context_window: {
          type: "integer",
          minimum: 1,
          maximum: 2147483647,
        },
        concurrency: {
          description:
            "Explicit maximum concurrent model requests; omitted uses automatic concurrency.",
          type: "integer",
          minimum: 1,
          maximum: 32,
        },
        reuse_saved_key: {
          type: "boolean",
        },
      },
    },
    ByokSummary: {
      description:
        "path and endpoint are sent only to an Agent Service that declares byok_endpoint, and are omitted when empty: a configured summary without them appends nothing there. concurrency is sent only to an Agent Service that declares byok_concurrency.",
      type: "object",
      additionalProperties: false,
      required: ["configured", "key_saved"],
      properties: {
        configured: {
          type: "boolean",
        },
        protocol: {
          $ref: "#/$defs/ByokProtocol",
        },
        base_url: {
          type: "string",
          maxLength: 2048,
        },
        path: {
          $ref: "#/$defs/ByokUrlPath",
        },
        endpoint: {
          $ref: "#/$defs/ByokUrlPath",
        },
        model_id: {
          type: "string",
          maxLength: 256,
        },
        display_name: {
          description:
            "Optional user-defined display alias for UI only; sent only to an Agent Service that declares byok_display_name.",
          type: "string",
          maxLength: 64,
        },
        context_window: {
          type: "integer",
          minimum: 1,
          maximum: 2147483647,
        },
        concurrency: {
          description:
            "Explicit maximum concurrent model requests; sent only to an Agent Service that declares byok_concurrency.",
          type: "integer",
          minimum: 1,
          maximum: 32,
        },
        key_saved: {
          type: "boolean",
        },
      },
    },
    ModelSourceStatus: {
      type: "object",
      additionalProperties: false,
      required: ["mode", "runtime", "runtime_model", "byok"],
      properties: {
        mode: {
          enum: ["local", "subscription", "byok"],
        },
        runtime: {
          description:
            'Active runtime for the model source; "antigravity" is sent only after a runner.welcome whose service_features names antigravity_model_source.',
          enum: [
            "claude",
            "codex",
            "pi",
            "antigravity",
            "gemini",
            "cursor",
            "opencode",
            "hermes",
            "dsh",
          ],
        },
        runtime_model: {
          description:
            "After apply, the model the Computer's Agents run: the target model when the active Runtime offers it, else that Runtime's default.",
          type: "string",
          maxLength: 256,
        },
        reasoning_effort: {
          description:
            "After apply, the reasoning effort runtime_model needs; absent when it offers none.",
          $ref: "#/$defs/ReasoningEffort",
        },
        gateway_url: {
          type: "string",
          maxLength: 2048,
        },
        direct_pi: {
          description:
            "True when the Computer connects BYOK and local models directly to built-in Pi without a separate gateway, keeping external subscription Runtimes isolated.",
          type: "boolean",
        },
        byok: {
          $ref: "#/$defs/ByokSummary",
        },
        self_hosted: {
          $ref: "#/$defs/SelfHostedStatus",
        },
      },
    },
    ByokDetectedBackend: {
      enum: ["ollama", "lmstudio", "llamacpp"],
    },
    ByokModelState: {
      enum: ["loaded", "not_loaded"],
    },
    ByokModel: {
      type: "object",
      additionalProperties: false,
      required: ["id"],
      properties: {
        id: {
          type: "string",
          minLength: 1,
          maxLength: 256,
        },
        name: {
          type: "string",
          maxLength: 256,
        },
        context_window: {
          type: "integer",
          minimum: 1,
          maximum: 2147483647,
        },
        detected_backend: {
          $ref: "#/$defs/ByokDetectedBackend",
        },
        state: {
          $ref: "#/$defs/ByokModelState",
        },
        loaded_context_window: {
          type: "integer",
          minimum: 1,
          maximum: 2147483647,
        },
        max_context_window: {
          type: "integer",
          minimum: 1,
          maximum: 2147483647,
        },
        size_bytes: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        vram_bytes: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        quantization: {
          type: "string",
          maxLength: 64,
        },
        architecture: {
          type: "string",
          maxLength: 64,
        },
        parameter_size: {
          type: "string",
          maxLength: 64,
        },
        publisher: {
          type: "string",
          maxLength: 128,
        },
        model_type: {
          type: "string",
          maxLength: 64,
        },
        capabilities: {
          type: "array",
          maxItems: 16,
          items: {
            type: "string",
            minLength: 1,
            maxLength: 64,
          },
        },
        expires_at: {
          type: "string",
          maxLength: 64,
        },
        build_info: {
          type: "string",
          maxLength: 200,
        },
        concurrency: {
          type: "integer",
          minimum: 1,
          maximum: 64,
        },
      },
    },
    ByokModelList: {
      type: "object",
      additionalProperties: false,
      required: ["url", "models"],
      properties: {
        url: {
          type: "string",
          minLength: 1,
          maxLength: 2048,
        },
        detected_backend: {
          $ref: "#/$defs/ByokDetectedBackend",
        },
        models: {
          type: "array",
          maxItems: 1000,
          items: {
            $ref: "#/$defs/ByokModel",
          },
        },
        audio: {
          type: "boolean",
        },
        kit: {
          type: "boolean",
        },
      },
    },
    ByokTestResult: {
      type: "object",
      additionalProperties: false,
      required: ["ok", "protocol", "url", "model_id", "context_window"],
      properties: {
        ok: {
          type: "boolean",
        },
        protocol: {
          $ref: "#/$defs/ByokProtocol",
        },
        url: {
          type: "string",
          minLength: 1,
          maxLength: 2048,
        },
        model_id: {
          type: "string",
          minLength: 1,
          maxLength: 256,
        },
        context_window: {
          type: "integer",
          minimum: 1,
          maximum: 2147483647,
        },
        detected_backend: {
          $ref: "#/$defs/ByokDetectedBackend",
        },
        model_info: {
          $ref: "#/$defs/ByokModel",
        },
      },
    },
    CapabilityModelSource: {
      type: "object",
      unevaluatedProperties: false,
      allOf: [
        {
          $ref: "#/$defs/LocalSkillCommandIdentity",
        },
        {
          type: "object",
          required: ["type", "kind", "action"],
          properties: {
            type: {
              const: "execute",
            },
            kind: {
              const: "model_source",
            },
            action: {
              enum: ["status", "test", "models", "apply"],
            },
            mode: {
              enum: ["local", "subscription", "byok"],
            },
            runtime: {
              enum: [
                "claude",
                "codex",
                "pi",
                "antigravity",
                "gemini",
                "cursor",
                "opencode",
                "hermes",
                "dsh",
              ],
            },
            local_model_id: {
              $ref: "#/$defs/LocalModelId",
            },
            byok: {
              $ref: "#/$defs/ByokConfigInput",
            },
            forget_self_hosted: {
              type: "boolean",
            },
            self_hosted: {
              $ref: "#/$defs/ByokConfigInput",
            },
            kit_audio: {
              type: "boolean",
            },
          },
        },
      ],
    },
    CapabilityModelSourceSucceeded: {
      type: "object",
      unevaluatedProperties: false,
      allOf: [
        {
          $ref: "#/$defs/LocalSkillCommandIdentity",
        },
        {
          type: "object",
          required: ["type", "kind", "action", "outcome"],
          properties: {
            type: {
              const: "executed",
            },
            kind: {
              const: "model_source",
            },
            action: {
              enum: ["status", "test", "models", "apply"],
            },
            outcome: {
              const: "succeeded",
            },
            status: {
              $ref: "#/$defs/ModelSourceStatus",
            },
            test_result: {
              $ref: "#/$defs/ByokTestResult",
            },
            model_list: {
              $ref: "#/$defs/ByokModelList",
            },
          },
        },
      ],
    },
    CapabilityModelSourceFailed: {
      type: "object",
      unevaluatedProperties: false,
      allOf: [
        {
          $ref: "#/$defs/LocalSkillCommandIdentity",
        },
        {
          type: "object",
          required: ["type", "kind", "action", "error", "outcome"],
          properties: {
            type: {
              const: "executed",
            },
            kind: {
              const: "model_source",
            },
            action: {
              enum: ["status", "test", "models", "apply"],
            },
            error: {
              $ref: "#/$defs/AgentRunnerError",
            },
            outcome: {
              const: "failed",
            },
          },
        },
      ],
    },
    SystemTelemetryCpuCluster: {
      type: "object",
      additionalProperties: false,
      required: ["id", "name", "kind", "cores"],
      properties: {
        id: {
          type: "string",
          minLength: 1,
          maxLength: 64,
        },
        name: {
          type: "string",
          minLength: 1,
          maxLength: 120,
        },
        kind: {
          enum: ["super", "performance", "efficiency", "generic"],
        },
        cores: {
          type: "integer",
          minimum: 1,
          maximum: 1024,
        },
        load_pct: {
          type: "number",
          minimum: 0,
          maximum: 100,
        },
        freq_ghz: {
          type: "number",
          minimum: 0,
        },
      },
    },
    SystemTelemetryMemory: {
      type: "object",
      additionalProperties: false,
      required: [
        "total_bytes",
        "used_bytes",
        "model_weights_bytes",
        "kv_cache_bytes",
        "compute_buffer_bytes",
        "active_apps_bytes",
        "free_headroom_bytes",
        "system_ram_total_bytes",
        "system_ram_used_bytes",
        "system_ram_available_bytes",
      ],
      properties: {
        total_bytes: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        used_bytes: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        recommended_working_set_bytes: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        model_weights_bytes: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        kv_cache_bytes: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        compute_buffer_bytes: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        pinned_retrieval_bytes: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        pinned_retrieval_source: {
          description:
            "Provenance of pinned_retrieval_bytes (measured, estimated, or unavailable). Sent only when runner.welcome service_features names system_telemetry_pinned_source.",
          type: "string",
          enum: ["measured", "estimated", "unavailable"],
        },
        multimodal_bytes: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        voice_bytes: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        os_wired_bytes: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        active_apps_bytes: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        compressed_bytes: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        free_headroom_bytes: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        vram_total_bytes: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        vram_used_bytes: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        vram_free_bytes: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        system_ram_total_bytes: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        system_ram_used_bytes: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        system_ram_available_bytes: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        memory_pressure: {
          enum: ["normal", "warning", "critical"],
        },
        swap_used_bytes: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        swap_total_bytes: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        swap_io_mb_s: {
          type: "number",
          minimum: 0,
        },
      },
    },
    SystemTelemetryBandwidth: {
      type: "object",
      additionalProperties: false,
      required: ["source"],
      properties: {
        effective_decode_gb_s: {
          type: "number",
          minimum: 0,
        },
        theoretical_gb_s: {
          type: "number",
          minimum: 0,
        },
        utilization_pct: {
          type: "number",
          minimum: 0,
        },
        source: {
          enum: ["estimated", "spec", "unavailable"],
        },
      },
    },
    SystemTelemetryDisk: {
      type: "object",
      additionalProperties: false,
      properties: {
        total_bytes: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        free_bytes: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        model_cache_bytes: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        read_mb_s: {
          type: "number",
          minimum: 0,
        },
        write_mb_s: {
          type: "number",
          minimum: 0,
        },
      },
    },
    SystemTelemetryCpu: {
      type: "object",
      additionalProperties: false,
      required: ["total_cores", "clusters"],
      properties: {
        total_cores: {
          type: "integer",
          minimum: 0,
          maximum: 4096,
        },
        logical_threads: {
          type: "integer",
          minimum: 0,
          maximum: 4096,
        },
        load_pct: {
          type: "number",
          minimum: 0,
          maximum: 100,
        },
        load_avg: {
          type: "array",
          minItems: 3,
          maxItems: 3,
          items: {
            type: "number",
            minimum: 0,
          },
        },
        clusters: {
          type: "array",
          maxItems: 32,
          items: {
            $ref: "#/$defs/SystemTelemetryCpuCluster",
          },
        },
      },
    },
    SystemTelemetryGpu: {
      type: "object",
      additionalProperties: false,
      properties: {
        util_pct: {
          type: "number",
          minimum: 0,
          maximum: 100,
        },
        renderer_pct: {
          type: "number",
          minimum: 0,
          maximum: 100,
        },
        tiler_pct: {
          type: "number",
          minimum: 0,
          maximum: 100,
        },
        alloc_system_bytes: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        in_use_system_bytes: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        freq_mhz: {
          type: "number",
          minimum: 0,
        },
        max_freq_mhz: {
          type: "number",
          minimum: 0,
        },
        ane_util_pct: {
          type: "number",
          minimum: 0,
          maximum: 100,
        },
      },
    },
    SystemTelemetryPower: {
      type: "object",
      additionalProperties: false,
      properties: {
        package_w: {
          type: "number",
          minimum: 0,
        },
        limit_w: {
          type: "number",
          minimum: 0,
        },
        cpu_w: {
          type: "number",
          minimum: 0,
        },
        gpu_w: {
          type: "number",
          minimum: 0,
        },
        ane_w: {
          type: "number",
          minimum: 0,
        },
      },
    },
    SystemTelemetryThermal: {
      type: "object",
      additionalProperties: false,
      required: ["throttling"],
      properties: {
        soc_temp_c: {
          type: "number",
        },
        gpu_temp_c: {
          type: "number",
        },
        throttle_temp_c: {
          type: "number",
        },
        state: {
          enum: ["nominal", "fair", "serious", "critical"],
        },
        throttling: {
          type: "boolean",
        },
        cpu_speed_limit_pct: {
          type: "number",
          minimum: 0,
          maximum: 100,
        },
        throttle_reason: {
          type: "string",
          maxLength: 200,
        },
        fan_rpm: {
          type: "number",
          minimum: 0,
        },
        fan_max_rpm: {
          type: "number",
          minimum: 0,
        },
        fan_pct: {
          type: "number",
          minimum: 0,
          maximum: 100,
        },
      },
    },
    SystemTelemetryHardware: {
      type: "object",
      additionalProperties: false,
      required: [
        "architecture",
        "platform",
        "arch",
        "hostname",
        "chip_name",
        "os_label",
        "memory",
        "bandwidth",
        "disk",
        "cpu",
        "gpu",
        "power",
        "thermal",
      ],
      properties: {
        architecture: {
          enum: ["uma", "discrete", "host"],
        },
        platform: {
          enum: ["darwin", "linux", "windows"],
        },
        arch: {
          enum: ["x86_64", "arm64"],
        },
        hostname: {
          type: "string",
          maxLength: 200,
        },
        chip_name: {
          type: "string",
          maxLength: 200,
        },
        os_label: {
          type: "string",
          maxLength: 200,
        },
        gpu_name: {
          type: "string",
          maxLength: 200,
        },
        gpu_core_count: {
          type: "integer",
          minimum: 0,
          maximum: 4096,
        },
        ane_cores: {
          type: "integer",
          minimum: 0,
          maximum: 256,
        },
        memory: {
          $ref: "#/$defs/SystemTelemetryMemory",
        },
        bandwidth: {
          $ref: "#/$defs/SystemTelemetryBandwidth",
        },
        disk: {
          $ref: "#/$defs/SystemTelemetryDisk",
        },
        cpu: {
          $ref: "#/$defs/SystemTelemetryCpu",
        },
        gpu: {
          $ref: "#/$defs/SystemTelemetryGpu",
        },
        power: {
          $ref: "#/$defs/SystemTelemetryPower",
        },
        thermal: {
          $ref: "#/$defs/SystemTelemetryThermal",
        },
      },
    },
    SystemTelemetryLoadedModel: {
      type: "object",
      additionalProperties: false,
      required: [
        "id",
        "name",
        "engine",
        "quant",
        "vram_bytes",
        "context_window",
        "slots",
        "active_slots",
        "status",
      ],
      properties: {
        id: {
          type: "string",
          minLength: 1,
          maxLength: 160,
        },
        name: {
          type: "string",
          minLength: 1,
          maxLength: 200,
        },
        engine: {
          enum: ["llama.cpp", "polystrata", "strata", "omlx", "mlx", "other"],
        },
        quant: {
          type: "string",
          maxLength: 64,
        },
        vram_bytes: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        kv_bytes: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        ram_bytes: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        context_window: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        slots: {
          type: "integer",
          minimum: 0,
          maximum: 256,
        },
        active_slots: {
          type: "integer",
          minimum: 0,
          maximum: 256,
        },
        keep_alive_remaining_sec: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        status: {
          enum: ["serving", "prefilling", "decoding", "idle"],
        },
        warm_decode_tok_s: {
          type: "number",
          minimum: 0,
        },
        warm_prefill_tok_s: {
          type: "number",
          minimum: 0,
        },
        trained_context_tokens: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        kv_cache_usage_ratio: {
          type: "number",
          minimum: 0,
          maximum: 1,
        },
        requests_deferred: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        hot_cache_used_bytes: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        hot_cache_max_bytes: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        paged_ssd_cache_used_bytes: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        paged_ssd_cache_max_bytes: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        cache_efficiency: {
          type: "number",
          minimum: 0,
          maximum: 1,
        },
        avg_prefill_tps: {
          type: "number",
          minimum: 0,
        },
        avg_generation_tps: {
          type: "number",
          minimum: 0,
        },
        ane_prefill_available: {
          type: "boolean",
        },
        native_kernel_active: {
          type: "boolean",
        },
        custom_kernels_available: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        custom_kernels_total: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        waiting_requests: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        prefilling_requests: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        generating_requests: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        preflight_rejections: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        oldest_active_seconds: {
          type: "number",
          minimum: 0,
        },
        stalled: {
          type: "boolean",
        },
        memory_guard_mode: {
          type: "string",
          maxLength: 32,
        },
        memory_guard_gb: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        memory_pressure_level: {
          type: "string",
          maxLength: 32,
        },
      },
    },
    SystemTelemetrySlot: {
      type: "object",
      additionalProperties: false,
      required: ["id", "model_id", "busy"],
      properties: {
        id: {
          type: "integer",
          minimum: 0,
          maximum: 256,
        },
        model_id: {
          type: "string",
          minLength: 1,
          maxLength: 160,
        },
        busy: {
          type: "boolean",
        },
        n_ctx: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        prompt_tokens: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        prompt_processed: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        cached_prompt_tokens: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        decoded_tokens: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        live_decode_tok_s: {
          type: "number",
          minimum: 0,
        },
        client: {
          type: "string",
          maxLength: 120,
        },
      },
    },
    SystemTelemetryRequest: {
      type: "object",
      additionalProperties: false,
      required: [
        "id",
        "client",
        "model_id",
        "model_name",
        "stage",
        "prompt_tokens",
        "prompt_processed",
        "cached_prompt_tokens",
        "decoded_tokens",
        "gateway_ms",
        "prefill_ms",
        "decode_ms",
        "started_at_ms",
      ],
      properties: {
        id: {
          type: "string",
          minLength: 1,
          maxLength: 128,
        },
        client: {
          type: "string",
          minLength: 1,
          maxLength: 120,
        },
        model_id: {
          type: "string",
          minLength: 1,
          maxLength: 160,
        },
        model_name: {
          type: "string",
          minLength: 1,
          maxLength: 200,
        },
        stage: {
          enum: ["queued", "prefilling", "decoding", "completed"],
        },
        slot_id: {
          type: "integer",
          minimum: 0,
          maximum: 256,
        },
        prompt_tokens: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        prompt_processed: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        cached_prompt_tokens: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        decoded_tokens: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        ttft_ms: {
          type: "number",
          minimum: 0,
        },
        gateway_ms: {
          type: "number",
          minimum: 0,
        },
        prefill_ms: {
          type: "number",
          minimum: 0,
        },
        decode_ms: {
          type: "number",
          minimum: 0,
        },
        live_decode_tok_s: {
          type: "number",
          minimum: 0,
        },
        context_used_pct: {
          type: "number",
          minimum: 0,
          maximum: 100,
        },
        started_at_ms: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        completed_at_ms: {
          $ref: "#/$defs/NonNegativeInteger",
        },
      },
    },
    SystemTelemetryBottleneck: {
      type: "object",
      additionalProperties: false,
      required: ["kind", "severity", "reason_code"],
      properties: {
        kind: {
          enum: [
            "idle",
            "healthy",
            "memory_bw_bound",
            "kv_cache_bound",
            "vram_pressure",
            "thermal_throttled",
            "prefill_compute_bound",
          ],
        },
        severity: {
          enum: ["healthy", "info", "warning", "critical"],
        },
        dominant_factor_pct: {
          type: "number",
          minimum: 0,
          maximum: 100,
        },
        reason_code: {
          type: "string",
          minLength: 1,
          maxLength: 64,
        },
      },
    },
    SystemTelemetryInference: {
      type: "object",
      additionalProperties: false,
      required: [
        "prefill_tok_s",
        "decode_tok_s",
        "active_requests_count",
        "queued_requests_count",
        "active_slots",
        "total_slots",
        "kv_cache_tokens_used",
        "kv_cache_tokens_capacity",
        "total_tokens_session",
        "loaded_models",
        "slots",
        "requests",
        "bottleneck",
      ],
      properties: {
        ttft_live_ms: {
          type: "number",
          minimum: 0,
        },
        ttft_p50_ms: {
          type: "number",
          minimum: 0,
        },
        ttft_p95_ms: {
          type: "number",
          minimum: 0,
        },
        prefill_tok_s: {
          type: "number",
          minimum: 0,
        },
        decode_tok_s: {
          type: "number",
          minimum: 0,
        },
        theoretical_decode_ceiling_tok_s: {
          type: "number",
          minimum: 0,
        },
        bandwidth_efficiency_pct: {
          type: "number",
          minimum: 0,
        },
        active_requests_count: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        queued_requests_count: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        requests_deferred: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        active_slots: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        total_slots: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        kv_cache_used_pct: {
          type: "number",
          minimum: 0,
          maximum: 100,
        },
        kv_cache_usage_ratio: {
          type: "number",
          minimum: 0,
          maximum: 1,
        },
        kv_cache_tokens_used: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        kv_cache_tokens_capacity: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        prefix_cache_hit_rate_pct: {
          type: "number",
          minimum: 0,
          maximum: 100,
        },
        total_tokens_session: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        loaded_models: {
          type: "array",
          maxItems: 32,
          items: {
            $ref: "#/$defs/SystemTelemetryLoadedModel",
          },
        },
        slots: {
          type: "array",
          maxItems: 64,
          items: {
            $ref: "#/$defs/SystemTelemetrySlot",
          },
        },
        requests: {
          type: "array",
          maxItems: 32,
          items: {
            $ref: "#/$defs/SystemTelemetryRequest",
          },
        },
        bottleneck: {
          $ref: "#/$defs/SystemTelemetryBottleneck",
        },
      },
    },
    SystemTelemetryHistorySample: {
      type: "object",
      additionalProperties: false,
      required: [
        "timestamp_ms",
        "decode_tok_s",
        "prefill_tok_s",
        "memory_used_pct",
        "active_slots",
      ],
      properties: {
        timestamp_ms: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        decode_tok_s: {
          type: "number",
          minimum: 0,
        },
        prefill_tok_s: {
          type: "number",
          minimum: 0,
        },
        ttft_ms: {
          type: "number",
          minimum: 0,
        },
        memory_used_pct: {
          type: "number",
          minimum: 0,
          maximum: 100,
        },
        swap_used_bytes: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        gpu_util_pct: {
          type: "number",
          minimum: 0,
          maximum: 100,
        },
        system_power_w: {
          type: "number",
          minimum: 0,
        },
        gpu_temp_c: {
          type: "number",
        },
        active_slots: {
          $ref: "#/$defs/NonNegativeInteger",
        },
      },
    },
    SystemTelemetryEventKind: {
      type: "string",
      enum: [
        "soft_yield",
        "exclusive_lease",
        "oom_stepdown",
        "forced_overcommit",
        "thermal_throttle",
        "omlx_stall",
        "device_fallback",
        "airlock_hot_skip",
      ],
    },
    SystemTelemetryEventSeverity: {
      type: "string",
      enum: ["info", "warn", "error"],
    },
    SystemTelemetryEvent: {
      type: "object",
      additionalProperties: false,
      required: [
        "id",
        "timestamp_ms",
        "kind",
        "severity",
        "subsystem",
        "summary",
      ],
      properties: {
        id: {
          type: "string",
          minLength: 1,
          maxLength: 128,
        },
        timestamp_ms: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        kind: {
          $ref: "#/$defs/SystemTelemetryEventKind",
        },
        severity: {
          $ref: "#/$defs/SystemTelemetryEventSeverity",
        },
        model_id: {
          type: "string",
          maxLength: 160,
        },
        subsystem: {
          type: "string",
          minLength: 1,
          maxLength: 64,
        },
        summary: {
          type: "string",
          minLength: 1,
          maxLength: 320,
        },
        detail: {
          type: "object",
          additionalProperties: true,
        },
      },
    },
    SystemTelemetrySnapshot: {
      type: "object",
      additionalProperties: false,
      required: ["observed_at", "hardware", "inference"],
      properties: {
        observed_at: {
          $ref: "#/$defs/Timestamp",
        },
        sample_interval_ms: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        hardware: {
          $ref: "#/$defs/SystemTelemetryHardware",
        },
        inference: {
          $ref: "#/$defs/SystemTelemetryInference",
        },
        history: {
          type: "array",
          maxItems: 150,
          items: {
            $ref: "#/$defs/SystemTelemetryHistorySample",
          },
        },
        history_delta: {
          type: "boolean",
        },
        events: {
          type: "array",
          maxItems: 64,
          items: {
            $ref: "#/$defs/SystemTelemetryEvent",
          },
        },
        events_delta: {
          type: "boolean",
        },
      },
    },
    CapabilitySystemTelemetry: {
      type: "object",
      unevaluatedProperties: false,
      allOf: [
        {
          $ref: "#/$defs/LocalSkillCommandIdentity",
        },
        {
          type: "object",
          required: ["type", "kind", "action"],
          properties: {
            type: {
              const: "execute",
            },
            kind: {
              const: "system_telemetry",
            },
            action: {
              enum: ["snapshot"],
            },
          },
        },
      ],
    },
    CapabilitySystemTelemetrySucceeded: {
      type: "object",
      unevaluatedProperties: false,
      allOf: [
        {
          $ref: "#/$defs/LocalSkillCommandIdentity",
        },
        {
          type: "object",
          required: ["type", "kind", "action", "outcome", "telemetry"],
          properties: {
            type: {
              const: "executed",
            },
            kind: {
              const: "system_telemetry",
            },
            action: {
              enum: ["snapshot"],
            },
            outcome: {
              const: "succeeded",
            },
            telemetry: {
              $ref: "#/$defs/SystemTelemetrySnapshot",
            },
          },
        },
      ],
    },
    CapabilitySystemTelemetryFailed: {
      type: "object",
      unevaluatedProperties: false,
      allOf: [
        {
          $ref: "#/$defs/LocalSkillCommandIdentity",
        },
        {
          type: "object",
          required: ["type", "kind", "action", "error", "outcome"],
          properties: {
            type: {
              const: "executed",
            },
            kind: {
              const: "system_telemetry",
            },
            action: {
              enum: ["snapshot"],
            },
            error: {
              $ref: "#/$defs/AgentRunnerError",
            },
            outcome: {
              const: "failed",
            },
          },
        },
      ],
    },
    LocalAiControlAction: {
      enum: [
        "mesh_status",
        "set_game_mode",
        "airlock_status",
        "update_policy",
        "update_glossary",
        "purge_vault",
        "submit_decision",
        "privacy_compare",
        "escalation_prepare",
        "escalation_resolve",
        "escalation_rehydrate",
        "local_gateway_status",
        "local_gateway_models",
        "local_gateway_takeover",
        "local_gateway_restore",
        "local_media_status",
        "local_media_models",
        "local_media_manage",
        "local_ocr",
        "local_custom_models_list",
        "local_custom_models_probe",
        "local_custom_models_install",
        "local_custom_models_remove",
        "hardware_accel_get",
        "hardware_accel_set",
        "dsh_settings_get",
        "dsh_settings_set",
        "cli_tools_status",
        "cli_tools_start_job",
        "cli_tools_get_job",
        "cli_tools_cancel_job",
        "dsh_extensions_list",
        "dsh_extensions_set_enabled",
        "dsh_extensions_install",
        "dsh_extensions_uninstall",
        "dsh_extensions_probe",
        "dsh_extensions_refresh_market",
        "cua_blocked_apps_get",
        "cua_blocked_apps_set",
        "cua_blocked_apps_list_running",
        "local_benchmark_start",
        "local_benchmark_status",
        "local_benchmark_cancel",
        "local_models_hub_search",
        "local_perf_rollup",
        "local_health_summary",
        "local_health_overview",
        "local_health_run_checkup",
        "local_health_prepare_apply",
        "local_health_apply_daemon",
        "pi_compaction_threshold",
        "local_health_finalize_snapshot",
        "local_health_rollback_daemon",
        "local_health_dismiss",
        "local_health_policy_update",
        "local_vault_list",
        "local_vault_status",
        "local_vault_reindex",
        "local_vault_search",
        "local_vault_update_access",
        "autoreview_status",
        "autoreview_update_config",
        "autoreview_upsert_rule",
        "autoreview_delete_rule",
        "autoreview_reset_breaker",
        "autoreview_record_approval",
        "autoreview_revoke_autonomy",
        "autoreview_evaluate",
        "update_org_policy",
        "org_policy_status",
        "flush_enterprise_audit",
        "mcp_tools_baseline_list",
        "mcp_tools_baseline_approve",
        "mcp_tools_baseline_reject",
      ],
    },
    CapabilityLocalAiControl: {
      type: "object",
      unevaluatedProperties: false,
      allOf: [
        {
          $ref: "#/$defs/LocalSkillCommandIdentity",
        },
        {
          type: "object",
          required: ["type", "kind", "action"],
          properties: {
            type: {
              const: "execute",
            },
            kind: {
              const: "local_ai_control",
            },
            action: {
              $ref: "#/$defs/LocalAiControlAction",
            },
            payload: {
              type: "object",
              additionalProperties: true,
            },
          },
        },
      ],
    },
    CapabilityLocalAiControlSucceeded: {
      type: "object",
      unevaluatedProperties: false,
      allOf: [
        {
          $ref: "#/$defs/LocalSkillCommandIdentity",
        },
        {
          type: "object",
          required: ["type", "kind", "action", "outcome", "result"],
          properties: {
            type: {
              const: "executed",
            },
            kind: {
              const: "local_ai_control",
            },
            action: {
              $ref: "#/$defs/LocalAiControlAction",
            },
            outcome: {
              const: "succeeded",
            },
            result: {
              type: "object",
              additionalProperties: true,
            },
          },
        },
      ],
    },
    CapabilityLocalAiControlFailed: {
      type: "object",
      unevaluatedProperties: false,
      allOf: [
        {
          $ref: "#/$defs/LocalSkillCommandIdentity",
        },
        {
          type: "object",
          required: ["type", "kind", "action", "error", "outcome"],
          properties: {
            type: {
              const: "executed",
            },
            kind: {
              const: "local_ai_control",
            },
            action: {
              $ref: "#/$defs/LocalAiControlAction",
            },
            error: {
              $ref: "#/$defs/AgentRunnerError",
            },
            outcome: {
              const: "failed",
            },
          },
        },
      ],
    },
    AntigravityAccountSource: {
      description:
        "Backing source providing read-only Antigravity account status on the host Computer.",
      type: "string",
      enum: ["orca", "native_single"],
    },
    AntigravityStorageMode: {
      description:
        "Antigravity credential backing store detected on the host Computer.",
      type: "string",
      enum: [
        "orca",
        "keychain",
        "secret_service",
        "file_store",
        "isolated_home",
      ],
    },
    AntigravityQuotaBucket: {
      description:
        "Read-only quota utilization and reset window for one Antigravity model bucket.",
      type: "object",
      additionalProperties: false,
      required: ["id", "bucket", "window", "used_percent"],
      properties: {
        id: {
          type: "string",
          minLength: 1,
          maxLength: 64,
        },
        bucket: {
          type: "string",
          enum: ["gemini", "3p", "all"],
        },
        window: {
          type: "string",
          enum: ["5h", "weekly", "other"],
        },
        used_percent: {
          type: "integer",
          minimum: 0,
          maximum: 100,
        },
        resets_at: {
          $ref: "#/$defs/Timestamp",
        },
      },
    },
    AntigravityVaultAction: {
      description:
        "Owner-authorized read-only Antigravity inspection command executed locally on the Computer.",
      type: "string",
      enum: ["list"],
    },
    AntigravityVaultCurrentAccount: {
      description:
        "Strictly secret-free metadata describing the currently active Antigravity login on the host Computer.",
      type: "object",
      additionalProperties: false,
      required: ["present", "storage_mode"],
      properties: {
        present: {
          type: "boolean",
        },
        account_id: {
          $ref: "#/$defs/Id",
        },
        email: {
          type: "string",
          maxLength: 320,
        },
        display_name: {
          type: "string",
          maxLength: 120,
        },
        subject: {
          type: "string",
          maxLength: 256,
        },
        auth_method: {
          type: "string",
          maxLength: 64,
        },
        storage_mode: {
          $ref: "#/$defs/AntigravityStorageMode",
        },
      },
    },
    AntigravityVaultAccount: {
      description:
        "Strictly secret-free read-only metadata for one Orca-managed Antigravity account on the host Computer.",
      type: "object",
      additionalProperties: false,
      required: ["id", "display_name", "is_active"],
      properties: {
        id: {
          $ref: "#/$defs/Id",
        },
        email: {
          type: "string",
          maxLength: 320,
        },
        display_name: {
          type: "string",
          minLength: 1,
          maxLength: 120,
        },
        subject: {
          type: "string",
          maxLength: 256,
        },
        auth_method: {
          type: "string",
          maxLength: 64,
        },
        is_active: {
          type: "boolean",
        },
        is_selected: {
          type: "boolean",
        },
        quota_buckets: {
          type: "array",
          maxItems: 8,
          items: {
            $ref: "#/$defs/AntigravityQuotaBucket",
          },
        },
        created_at: {
          $ref: "#/$defs/Timestamp",
        },
        updated_at: {
          $ref: "#/$defs/Timestamp",
        },
      },
    },
    AntigravityVaultSnapshot: {
      description:
        "Secret-free read-only snapshot of Antigravity accounts (via Orca when running, or native agy CLI single-account state otherwise).",
      type: "object",
      additionalProperties: false,
      required: [
        "source",
        "orca_installed",
        "storage_mode",
        "current_account",
        "accounts",
      ],
      properties: {
        source: {
          $ref: "#/$defs/AntigravityAccountSource",
        },
        orca_installed: {
          type: "boolean",
        },
        storage_mode: {
          $ref: "#/$defs/AntigravityStorageMode",
        },
        current_account: {
          $ref: "#/$defs/AntigravityVaultCurrentAccount",
        },
        accounts: {
          type: "array",
          maxItems: 64,
          items: {
            $ref: "#/$defs/AntigravityVaultAccount",
          },
        },
      },
    },
    CapabilityAntigravityVault: {
      description:
        "Runs a Computer-Owner-authorized read-only Antigravity status inspection on the host Computer without transmitting raw OAuth credentials.",
      type: "object",
      unevaluatedProperties: false,
      allOf: [
        {
          $ref: "#/$defs/LocalSkillCommandIdentity",
        },
        {
          type: "object",
          required: ["type", "kind", "action"],
          properties: {
            type: {
              const: "execute",
            },
            kind: {
              const: "antigravity_vault",
            },
            action: {
              $ref: "#/$defs/AntigravityVaultAction",
            },
          },
        },
      ],
    },
    CapabilityAntigravityVaultSucceeded: {
      description:
        "Returns the strictly secret-free read-only Antigravity status snapshot.",
      type: "object",
      unevaluatedProperties: false,
      allOf: [
        {
          $ref: "#/$defs/LocalSkillCommandIdentity",
        },
        {
          type: "object",
          required: ["type", "kind", "action", "outcome", "snapshot"],
          properties: {
            type: {
              const: "executed",
            },
            kind: {
              const: "antigravity_vault",
            },
            action: {
              $ref: "#/$defs/AntigravityVaultAction",
            },
            outcome: {
              const: "succeeded",
            },
            snapshot: {
              $ref: "#/$defs/AntigravityVaultSnapshot",
            },
          },
        },
      ],
    },
    CapabilityAntigravityVaultFailed: {
      description:
        "Reports why the Daemon could not inspect Antigravity account status.",
      type: "object",
      unevaluatedProperties: false,
      allOf: [
        {
          $ref: "#/$defs/LocalSkillCommandIdentity",
        },
        {
          type: "object",
          required: ["type", "kind", "action", "outcome", "error"],
          properties: {
            type: {
              const: "executed",
            },
            kind: {
              const: "antigravity_vault",
            },
            action: {
              $ref: "#/$defs/AntigravityVaultAction",
            },
            outcome: {
              const: "failed",
            },
            error: {
              $ref: "#/$defs/AgentRunnerError",
            },
          },
        },
      ],
    },
    GoogleDirectAction: {
      description:
        "Direct Google OAuth action executed locally by the Daemon on the owner's Computer.",
      enum: [
        "status",
        "gmail_profile",
        "gmail_list",
        "gmail_get",
        "gmail_get_draft",
        "gmail_create_draft",
        "gmail_update_draft",
        "gmail_send_draft",
        "gmail_send_email",
        "calendar_list_calendars",
        "calendar_list_events",
        "calendar_get_event",
        "calendar_create_event",
        "calendar_update_event",
        "calendar_delete_event",
        "drive_list_files",
        "drive_get_file",
      ],
    },
    GoogleDirectTokenHealth: {
      description:
        "Secret-free Direct Google OAuth token health and expiry snapshot observed on the owner's Local Computer.",
      type: "object",
      additionalProperties: false,
      required: [
        "configured",
        "connected",
        "token_healthy",
        "needs_reauth",
        "has_refresh_token",
        "observed_at",
      ],
      properties: {
        configured: {
          type: "boolean",
        },
        connected: {
          type: "boolean",
        },
        token_healthy: {
          type: "boolean",
        },
        needs_reauth: {
          type: "boolean",
        },
        has_refresh_token: {
          type: "boolean",
        },
        account_email: {
          type: "string",
          maxLength: 320,
        },
        scopes: {
          type: "array",
          maxItems: 32,
          items: {
            type: "string",
            minLength: 1,
            maxLength: 64,
          },
        },
        services: {
          type: "array",
          maxItems: 32,
          items: {
            type: "string",
            minLength: 1,
            maxLength: 64,
          },
        },
        token_expires_at: {
          $ref: "#/$defs/Timestamp",
        },
        observed_at: {
          $ref: "#/$defs/Timestamp",
        },
        last_error: {
          type: "string",
          maxLength: 500,
        },
      },
    },
    CapabilityGoogleDirect: {
      description:
        "Runs one authorized Direct Google OAuth read or post-confirmation write action on the owner's Local Computer using locally encrypted credentials.",
      type: "object",
      unevaluatedProperties: false,
      allOf: [
        {
          $ref: "#/$defs/LocalSkillCommandIdentity",
        },
        {
          type: "object",
          required: ["type", "kind", "action"],
          properties: {
            type: {
              const: "execute",
            },
            kind: {
              const: "google_direct",
            },
            action: {
              $ref: "#/$defs/GoogleDirectAction",
            },
            arguments: {
              type: "object",
              additionalProperties: true,
            },
          },
        },
      ],
    },
    CapabilityGoogleDirectSucceeded: {
      description:
        "Returns the secret-free Direct Google OAuth execution result and observed token health snapshot.",
      type: "object",
      unevaluatedProperties: false,
      allOf: [
        {
          $ref: "#/$defs/LocalSkillCommandIdentity",
        },
        {
          type: "object",
          required: [
            "type",
            "kind",
            "action",
            "outcome",
            "result",
            "token_health",
          ],
          properties: {
            type: {
              const: "executed",
            },
            kind: {
              const: "google_direct",
            },
            action: {
              $ref: "#/$defs/GoogleDirectAction",
            },
            outcome: {
              const: "succeeded",
            },
            result: {
              type: "object",
              additionalProperties: true,
            },
            token_health: {
              $ref: "#/$defs/GoogleDirectTokenHealth",
            },
          },
        },
      ],
    },
    CapabilityGoogleDirectFailed: {
      description:
        "Reports why the Daemon could not execute a Direct Google OAuth action, with optional secret-free token health telemetry.",
      type: "object",
      unevaluatedProperties: false,
      allOf: [
        {
          $ref: "#/$defs/LocalSkillCommandIdentity",
        },
        {
          type: "object",
          required: ["type", "kind", "action", "outcome", "error"],
          properties: {
            type: {
              const: "executed",
            },
            kind: {
              const: "google_direct",
            },
            action: {
              $ref: "#/$defs/GoogleDirectAction",
            },
            outcome: {
              const: "failed",
            },
            error: {
              $ref: "#/$defs/AgentRunnerError",
            },
            token_health: {
              $ref: "#/$defs/GoogleDirectTokenHealth",
            },
          },
        },
      ],
    },
    DownloadSourceState: {
      type: "object",
      additionalProperties: false,
      required: ["preference", "env_forced"],
      properties: {
        preference: {
          enum: ["auto", "cn", "global"],
        },
        effective_region: {
          enum: ["cn", "global"],
        },
        method: {
          enum: ["env", "user", "probe", "fallback"],
        },
        resolved_at: {
          $ref: "#/$defs/Timestamp",
        },
        env_forced: {
          type: "boolean",
        },
      },
    },
    CapabilityDownloadSource: {
      description:
        "Read or change the Computer's model download source. Sent only to Computer 0.75.0 and later.",
      type: "object",
      unevaluatedProperties: false,
      allOf: [
        {
          $ref: "#/$defs/LocalSkillCommandIdentity",
        },
        {
          type: "object",
          required: ["type", "kind", "action"],
          properties: {
            type: {
              const: "execute",
            },
            kind: {
              const: "download_source",
            },
            action: {
              enum: ["status", "set", "redetect"],
            },
            preference: {
              enum: ["auto", "cn", "global"],
            },
          },
        },
      ],
    },
    CapabilityDownloadSourceSucceeded: {
      type: "object",
      unevaluatedProperties: false,
      allOf: [
        {
          $ref: "#/$defs/LocalSkillCommandIdentity",
        },
        {
          type: "object",
          required: ["type", "kind", "action", "outcome", "download_source"],
          properties: {
            type: {
              const: "executed",
            },
            kind: {
              const: "download_source",
            },
            action: {
              enum: ["status", "set", "redetect"],
            },
            outcome: {
              const: "succeeded",
            },
            download_source: {
              $ref: "#/$defs/DownloadSourceState",
            },
          },
        },
      ],
    },
    CapabilityDownloadSourceFailed: {
      type: "object",
      unevaluatedProperties: false,
      allOf: [
        {
          $ref: "#/$defs/LocalSkillCommandIdentity",
        },
        {
          type: "object",
          required: ["type", "kind", "action", "error", "outcome"],
          properties: {
            type: {
              const: "executed",
            },
            kind: {
              const: "download_source",
            },
            action: {
              enum: ["status", "set", "redetect"],
            },
            error: {
              $ref: "#/$defs/AgentRunnerError",
            },
            outcome: {
              const: "failed",
            },
          },
        },
      ],
    },
    LocalModelStaticMetricsVramBudget: {
      description:
        "Static host VRAM capacity budget read from facts/local.json.",
      type: "object",
      additionalProperties: false,
      required: ["limit_bytes", "pool_kind", "total_ram_bytes"],
      properties: {
        limit_bytes: {
          type: "integer",
          minimum: 0,
        },
        pool_kind: {
          enum: ["gpu", "metal", "uma"],
        },
        total_ram_bytes: {
          type: "integer",
          minimum: 0,
        },
      },
    },
    LocalModelStaticMetricsLogRow: {
      description:
        "One filtered local inference engine log row carrying strictly numeric token and timing counters.",
      type: "object",
      additionalProperties: false,
      required: ["read_tokens", "gen_tokens", "gen_tok_per_sec"],
      properties: {
        prompt_tokens: {
          type: "integer",
          minimum: 0,
        },
        read_tokens: {
          type: "integer",
          minimum: 0,
        },
        gen_tokens: {
          type: "integer",
          minimum: 0,
        },
        gen_tok_per_sec: {
          type: "number",
          minimum: 0,
        },
        ttft_ms: {
          type: "integer",
          minimum: 0,
        },
        prefill_tok_per_sec: {
          type: "number",
          minimum: 0,
        },
      },
    },
    LocalModelStaticMetricsRaw: {
      description:
        "Static metadata and filtered recent log rows (up to 50) for one installed local model; Node Services computes averages from recent_rows.",
      type: "object",
      additionalProperties: false,
      required: [
        "id",
        "catalog_id",
        "display_name",
        "log_source",
        "recent_rows",
      ],
      properties: {
        id: {
          type: "string",
          minLength: 1,
          maxLength: 160,
        },
        catalog_id: {
          type: "string",
          maxLength: 160,
        },
        pi_model: {
          type: "string",
          maxLength: 240,
        },
        display_name: {
          type: "string",
          maxLength: 200,
        },
        context_window: {
          type: "integer",
          minimum: 0,
        },
        vram_bytes: {
          type: "integer",
          minimum: 0,
        },
        vram_limit_bytes: {
          type: "integer",
          minimum: 0,
        },
        vram_pool_kind: {
          enum: ["gpu", "metal", "uma"],
        },
        log_source: {
          enum: ["engine.log", "server.log", "library", "none"],
        },
        fallback_decode_tok_per_sec: {
          type: "number",
          minimum: 0,
        },
        fallback_prefill_tok_per_sec: {
          type: "number",
          minimum: 0,
        },
        recent_rows: {
          type: "array",
          maxItems: 50,
          items: {
            $ref: "#/$defs/LocalModelStaticMetricsLogRow",
          },
        },
      },
    },
    LocalModelsStaticMetricsSnapshot: {
      description:
        "On-demand, zero-polling static snapshot of installed local model performance logs and VRAM budget.",
      type: "object",
      additionalProperties: false,
      required: ["captured_at", "vram_budget", "models"],
      properties: {
        captured_at: {
          $ref: "#/$defs/Timestamp",
        },
        vram_budget: {
          $ref: "#/$defs/LocalModelStaticMetricsVramBudget",
        },
        models: {
          type: "array",
          maxItems: 64,
          items: {
            $ref: "#/$defs/LocalModelStaticMetricsRaw",
          },
        },
      },
    },
    CapabilityLocalModelsStaticMetrics: {
      description:
        "Read static on-demand local model engine log metrics and host VRAM budget. Sent only to Computer 0.87.0 and later.",
      type: "object",
      unevaluatedProperties: false,
      allOf: [
        {
          $ref: "#/$defs/LocalSkillCommandIdentity",
        },
        {
          type: "object",
          required: ["type", "kind"],
          properties: {
            type: {
              const: "execute",
            },
            kind: {
              const: "local_models_static_metrics",
            },
            confirmed_keys_by_model: {
              type: "object",
              maxProperties: 64,
              propertyNames: {
                minLength: 1,
                maxLength: 160,
              },
              additionalProperties: {
                type: "array",
                maxItems: 200,
                items: {
                  type: "string",
                  pattern: "^[0-9]+:[0-9]+(?::[0-9]+)?$",
                  maxLength: 64,
                },
              },
            },
          },
        },
      ],
    },
    CapabilityLocalModelsStaticMetricsSucceeded: {
      type: "object",
      unevaluatedProperties: false,
      allOf: [
        {
          $ref: "#/$defs/LocalSkillCommandIdentity",
        },
        {
          type: "object",
          required: ["type", "kind", "outcome", "metrics"],
          properties: {
            type: {
              const: "executed",
            },
            kind: {
              const: "local_models_static_metrics",
            },
            outcome: {
              const: "succeeded",
            },
            metrics: {
              $ref: "#/$defs/LocalModelsStaticMetricsSnapshot",
            },
          },
        },
      ],
    },
    CapabilityLocalModelsStaticMetricsFailed: {
      type: "object",
      unevaluatedProperties: false,
      allOf: [
        {
          $ref: "#/$defs/LocalSkillCommandIdentity",
        },
        {
          type: "object",
          required: ["type", "kind", "outcome", "error"],
          properties: {
            type: {
              const: "executed",
            },
            kind: {
              const: "local_models_static_metrics",
            },
            outcome: {
              const: "failed",
            },
            error: {
              $ref: "#/$defs/AgentRunnerError",
            },
          },
        },
      ],
    },
    RuntimeSetupProgress: {
      type: "object",
      additionalProperties: false,
      required: ["completed"],
      properties: {
        completed: {
          type: "integer",
          minimum: 0,
        },
        total: {
          type: "integer",
          minimum: 1,
        },
      },
    },
    RuntimeSetupStatus: {
      type: "object",
      additionalProperties: false,
      required: ["runtime", "phase"],
      properties: {
        runtime: {
          enum: ["codex", "claude", "antigravity"],
        },
        phase: {
          enum: [
            "idle",
            "installing",
            "installed",
            "awaiting_oauth",
            "completing",
            "ready",
            "failed",
          ],
        },
        auth_url: {
          type: "string",
          minLength: 1,
          maxLength: 2048,
          pattern: "^https://",
        },
        user_code: {
          type: "string",
          minLength: 1,
          maxLength: 64,
        },
        accepts_code: {
          type: "boolean",
        },
        progress: {
          $ref: "#/$defs/RuntimeSetupProgress",
        },
        error: {
          $ref: "#/$defs/AgentRunnerError",
        },
      },
    },
    CapabilityRuntimeSetup: {
      type: "object",
      unevaluatedProperties: false,
      allOf: [
        {
          $ref: "#/$defs/LocalSkillCommandIdentity",
        },
        {
          type: "object",
          required: ["type", "kind", "runtime", "action"],
          properties: {
            type: {
              const: "execute",
            },
            kind: {
              const: "runtime_setup",
            },
            runtime: {
              enum: ["codex", "claude", "antigravity"],
            },
            action: {
              enum: [
                "status",
                "install",
                "update",
                "login",
                "submit_code",
                "cancel",
              ],
            },
            method: {
              enum: ["browser", "device"],
            },
            code: {
              type: "string",
              minLength: 1,
              maxLength: 4096,
            },
          },
        },
      ],
    },
    CapabilityRuntimeSetupSucceeded: {
      type: "object",
      unevaluatedProperties: false,
      allOf: [
        {
          $ref: "#/$defs/LocalSkillCommandIdentity",
        },
        {
          type: "object",
          required: ["type", "kind", "runtime", "action", "status", "outcome"],
          properties: {
            type: {
              const: "executed",
            },
            kind: {
              const: "runtime_setup",
            },
            runtime: {
              enum: ["codex", "claude", "antigravity"],
            },
            action: {
              enum: [
                "status",
                "install",
                "update",
                "login",
                "submit_code",
                "cancel",
              ],
            },
            status: {
              $ref: "#/$defs/RuntimeSetupStatus",
            },
            outcome: {
              const: "succeeded",
            },
          },
        },
      ],
    },
    CapabilityRuntimeSetupFailed: {
      type: "object",
      unevaluatedProperties: false,
      allOf: [
        {
          $ref: "#/$defs/LocalSkillCommandIdentity",
        },
        {
          type: "object",
          required: ["type", "kind", "runtime", "action", "error", "outcome"],
          properties: {
            type: {
              const: "executed",
            },
            kind: {
              const: "runtime_setup",
            },
            runtime: {
              enum: ["codex", "claude", "antigravity"],
            },
            action: {
              enum: [
                "status",
                "install",
                "update",
                "login",
                "submit_code",
                "cancel",
              ],
            },
            error: {
              $ref: "#/$defs/AgentRunnerError",
            },
            outcome: {
              const: "failed",
            },
          },
        },
      ],
    },
    RoutinePrecheckResult: {
      description:
        "Outcome of executing a read-only Routine precheck command inside an authorized WorkspaceGrant on the Local Computer Daemon.",
      type: "object",
      additionalProperties: false,
      required: ["passed", "exit_code", "truncated", "duration_ms"],
      properties: {
        passed: {
          type: "boolean",
        },
        exit_code: {
          type: "integer",
          minimum: -1,
          maximum: 255,
        },
        output: {
          type: "string",
          maxLength: 16384,
        },
        truncated: {
          type: "boolean",
        },
        detail: {
          type: "string",
          maxLength: 1024,
        },
        rejected_by_policy: {
          type: "boolean",
        },
        timed_out: {
          type: "boolean",
        },
        duration_ms: {
          $ref: "#/$defs/NonNegativeInteger",
        },
      },
    },
    CapabilityRoutinePrecheck: {
      description:
        "Runs one lexically validated read-only Routine precheck command inside the specified authorized WorkspaceGrant on the Local Computer Daemon.",
      type: "object",
      unevaluatedProperties: false,
      allOf: [
        {
          $ref: "#/$defs/LocalSkillCommandIdentity",
        },
        {
          type: "object",
          required: ["type", "kind", "workspace_grant_id", "command"],
          properties: {
            type: {
              const: "execute",
            },
            kind: {
              const: "routine_precheck",
            },
            workspace_grant_id: {
              type: "string",
              minLength: 1,
              maxLength: 128,
            },
            command: {
              type: "string",
              minLength: 1,
              maxLength: 1000,
            },
            timeout_ms: {
              type: "integer",
              minimum: 500,
              maximum: 30000,
            },
          },
        },
      ],
    },
    CapabilityRoutinePrecheckSucceeded: {
      description:
        "Returns the bounded read-only Routine precheck execution result.",
      type: "object",
      unevaluatedProperties: false,
      allOf: [
        {
          $ref: "#/$defs/LocalSkillCommandIdentity",
        },
        {
          type: "object",
          required: ["type", "kind", "outcome", "result"],
          properties: {
            type: {
              const: "executed",
            },
            kind: {
              const: "routine_precheck",
            },
            outcome: {
              const: "succeeded",
            },
            result: {
              $ref: "#/$defs/RoutinePrecheckResult",
            },
          },
        },
      ],
    },
    CapabilityRoutinePrecheckFailed: {
      description:
        "Reports why the Daemon could not evaluate the Routine precheck command.",
      type: "object",
      unevaluatedProperties: false,
      allOf: [
        {
          $ref: "#/$defs/LocalSkillCommandIdentity",
        },
        {
          type: "object",
          required: ["type", "kind", "outcome", "error"],
          properties: {
            type: {
              const: "executed",
            },
            kind: {
              const: "routine_precheck",
            },
            outcome: {
              const: "failed",
            },
            error: {
              $ref: "#/$defs/AgentRunnerError",
            },
          },
        },
      ],
    },
    LookAroundProbeResult: {
      description:
        "Deterministic Stage-0 Look Around workspace fingerprint and host wake status computed without invoking any LLM.",
      type: "object",
      additionalProperties: false,
      required: ["awake", "workspace_fingerprint", "repo_count", "duration_ms"],
      properties: {
        awake: {
          type: "boolean",
        },
        wake_reason: {
          type: "string",
          maxLength: 128,
        },
        workspace_fingerprint: {
          type: "string",
          maxLength: 128,
        },
        repo_count: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        gh_digest_included: {
          type: "boolean",
        },
        detail: {
          type: "string",
          maxLength: 512,
        },
        duration_ms: {
          $ref: "#/$defs/NonNegativeInteger",
        },
      },
    },
    CapabilityLookAroundProbe: {
      description:
        "Runs one strictly read-only, shell-free Stage-0 Look Around workspace fingerprint and wake-state probe inside the specified authorized WorkspaceGrant on the Local Computer Daemon.",
      type: "object",
      unevaluatedProperties: false,
      allOf: [
        {
          $ref: "#/$defs/LocalSkillCommandIdentity",
        },
        {
          type: "object",
          required: ["type", "kind", "workspace_grant_id"],
          properties: {
            type: {
              const: "execute",
            },
            kind: {
              const: "look_around_probe",
            },
            workspace_grant_id: {
              type: "string",
              minLength: 1,
              maxLength: 128,
            },
            scope_repos: {
              type: "array",
              maxItems: 20,
              items: {
                type: "string",
                minLength: 1,
                maxLength: 200,
              },
            },
            check_wake: {
              type: "boolean",
            },
            include_gh: {
              type: "boolean",
            },
            timeout_ms: {
              type: "integer",
              minimum: 500,
              maximum: 15000,
            },
          },
        },
      ],
    },
    CapabilityLookAroundProbeSucceeded: {
      description:
        "Returns the deterministic Stage-0 Look Around workspace fingerprint and wake status.",
      type: "object",
      unevaluatedProperties: false,
      allOf: [
        {
          $ref: "#/$defs/LocalSkillCommandIdentity",
        },
        {
          type: "object",
          required: ["type", "kind", "outcome", "result"],
          properties: {
            type: {
              const: "executed",
            },
            kind: {
              const: "look_around_probe",
            },
            outcome: {
              const: "succeeded",
            },
            result: {
              $ref: "#/$defs/LookAroundProbeResult",
            },
          },
        },
      ],
    },
    CapabilityLookAroundProbeFailed: {
      description:
        "Reports why the Daemon could not compute the Stage-0 Look Around fingerprint probe.",
      type: "object",
      unevaluatedProperties: false,
      allOf: [
        {
          $ref: "#/$defs/LocalSkillCommandIdentity",
        },
        {
          type: "object",
          required: ["type", "kind", "outcome", "error"],
          properties: {
            type: {
              const: "executed",
            },
            kind: {
              const: "look_around_probe",
            },
            outcome: {
              const: "failed",
            },
            error: {
              $ref: "#/$defs/AgentRunnerError",
            },
          },
        },
      ],
    },
    ComputerPermissionStatus: {
      description:
        "The macOS privacy permissions of this Computer. Other platforms report no subjects.",
      type: "object",
      additionalProperties: false,
      required: ["platform", "host", "subjects"],
      properties: {
        platform: {
          enum: ["darwin", "windows", "linux"],
        },
        host: {
          enum: ["desktop", "standalone"],
        },
        subjects: {
          type: "array",
          maxItems: 2,
          items: {
            type: "object",
            additionalProperties: false,
            required: ["subject", "permissions"],
            properties: {
              subject: {
                enum: ["linger", "computer_use"],
              },
              permissions: {
                type: "array",
                maxItems: 2,
                items: {
                  type: "object",
                  additionalProperties: false,
                  required: ["id", "state", "prompt", "relaunch_required"],
                  properties: {
                    id: {
                      enum: ["screen_recording", "accessibility"],
                    },
                    state: {
                      enum: ["granted", "denied", "not_determined", "unknown"],
                    },
                    prompt: {
                      enum: ["available", "settings_only"],
                    },
                    relaunch_required: {
                      type: "boolean",
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
    CapabilityComputerPermission: {
      type: "object",
      unevaluatedProperties: false,
      allOf: [
        {
          $ref: "#/$defs/LocalSkillCommandIdentity",
        },
        {
          type: "object",
          required: ["type", "kind", "action"],
          properties: {
            type: {
              const: "execute",
            },
            action: {
              enum: ["status", "prompt", "open_settings", "relaunch"],
            },
            subject: {
              description: "Required for every action except status.",
              enum: ["linger", "computer_use"],
            },
            permission: {
              description: "Required for prompt and open_settings.",
              enum: ["screen_recording", "accessibility"],
            },
            kind: {
              const: "computer_permission",
            },
          },
        },
      ],
    },
    CapabilityComputerPermissionSucceeded: {
      type: "object",
      unevaluatedProperties: false,
      allOf: [
        {
          $ref: "#/$defs/LocalSkillCommandIdentity",
        },
        {
          type: "object",
          required: ["type", "kind", "action", "status", "outcome"],
          properties: {
            type: {
              const: "executed",
            },
            action: {
              enum: ["status", "prompt", "open_settings", "relaunch"],
            },
            status: {
              $ref: "#/$defs/ComputerPermissionStatus",
            },
            kind: {
              const: "computer_permission",
            },
            outcome: {
              const: "succeeded",
            },
          },
        },
      ],
    },
    CapabilityComputerPermissionFailed: {
      type: "object",
      unevaluatedProperties: false,
      allOf: [
        {
          $ref: "#/$defs/LocalSkillCommandIdentity",
        },
        {
          type: "object",
          required: ["type", "kind", "action", "error", "outcome"],
          properties: {
            type: {
              const: "executed",
            },
            action: {
              enum: ["status", "prompt", "open_settings", "relaunch"],
            },
            error: {
              $ref: "#/$defs/AgentRunnerError",
            },
            kind: {
              const: "computer_permission",
            },
            outcome: {
              const: "failed",
            },
          },
        },
      ],
    },
    CapabilitySkillsFailed: {
      type: "object",
      unevaluatedProperties: false,
      allOf: [
        {
          $ref: "#/$defs/LocalSkillCommandIdentity",
        },
        {
          type: "object",
          required: ["type", "kind", "stage", "error", "outcome"],
          properties: {
            type: {
              const: "executed",
            },
            stage: {
              enum: ["scan"],
            },
            scan_id: {
              $ref: "#/$defs/Id",
            },
            error: {
              $ref: "#/$defs/AgentRunnerError",
            },
            kind: {
              const: "skills_scan",
            },
            outcome: {
              const: "failed",
            },
          },
        },
      ],
    },
    CapabilitySkillsPackageFailed: {
      description:
        "Local Skill packaging failed safety, size, or availability checks on the Computer.",
      type: "object",
      unevaluatedProperties: false,
      allOf: [
        {
          $ref: "#/$defs/LocalSkillCommandIdentity",
        },
        {
          type: "object",
          required: ["type", "kind", "stage", "error", "outcome"],
          properties: {
            type: {
              const: "executed",
            },
            stage: {
              enum: ["package"],
            },
            skill_name: {
              type: "string",
              minLength: 1,
              maxLength: 64,
            },
            error: {
              $ref: "#/$defs/AgentRunnerError",
            },
            kind: {
              const: "skills_package",
            },
            outcome: {
              const: "failed",
            },
          },
        },
      ],
    },
    LocalModelId: {
      description:
        "Stable localmodels library id: catalog id and variant, such as qwen3-4b:Q4_K_M.",
      type: "string",
      pattern: "^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$",
    },
    LocalModelPoolId: {
      description:
        "A place a model can live: gpu:<index>, system (RAM beside GPUs) or unified (RAM of a GPU-less or Apple silicon host).",
      type: "string",
      pattern: "^(gpu:(0|[1-9][0-9]{0,2})|system|unified)$",
    },
    LocalModelErrorCode: {
      description:
        "Closed localmodels library error set. Extend it only together with the localmodels library contract; UNKNOWN_ERROR preserves forward compatibility with newer localmodels releases.",
      enum: [
        "MODEL_UNKNOWN",
        "INVALID_STATE",
        "JOB_RUNNING",
        "MEMORY_INSUFFICIENT",
        "DISK_INSUFFICIENT",
        "PLATFORM_UNSUPPORTED",
        "GPU_UNSUPPORTED",
        "DRIVER_UPDATE_REQUIRED",
        "RUNTIME_DEPENDENCY_MISSING",
        "LOAD_NO_ROOM",
        "DOWNLOAD_FAILED",
        "CHECKSUM_MISMATCH",
        "NETWORK_UNAVAILABLE",
        "ENGINE_START_FAILED",
        "HEALTH_CHECK_FAILED",
        "OUT_OF_MEMORY",
        "MODEL_FILES_MISSING",
        "GATEWAY_REGISTRATION_FAILED",
        "CANCELLED",
        "UNKNOWN_ERROR",
      ],
    },
    LocalModelsUnavailableCode: {
      description:
        "TOOL_NOT_INSTALLED means there is no Kit. TOOL_INACTIVE means an installed Kit is idle until requested. TOOL_FAILED means setup or library status failed.",
      enum: ["TOOL_NOT_INSTALLED", "TOOL_INACTIVE", "TOOL_FAILED"],
    },
    LocalModelActionRefusalCode: {
      description:
        "Why the Computer refused an action before it started: a localmodels library error or a reason the library is unavailable.",
      enum: [
        "MODEL_UNKNOWN",
        "INVALID_STATE",
        "JOB_RUNNING",
        "MEMORY_INSUFFICIENT",
        "DISK_INSUFFICIENT",
        "PLATFORM_UNSUPPORTED",
        "GPU_UNSUPPORTED",
        "DRIVER_UPDATE_REQUIRED",
        "RUNTIME_DEPENDENCY_MISSING",
        "LOAD_NO_ROOM",
        "DOWNLOAD_FAILED",
        "CHECKSUM_MISMATCH",
        "NETWORK_UNAVAILABLE",
        "ENGINE_START_FAILED",
        "HEALTH_CHECK_FAILED",
        "OUT_OF_MEMORY",
        "MODEL_FILES_MISSING",
        "GATEWAY_REGISTRATION_FAILED",
        "CANCELLED",
        "UNKNOWN_ERROR",
        "TOOL_NOT_INSTALLED",
        "TOOL_FAILED",
        "ENGINE_UPGRADE_UNSUPPORTED",
        "MODEL_BUSY",
      ],
    },
    LocalModelGpu: {
      type: "object",
      additionalProperties: false,
      required: ["index", "name", "total_bytes", "free_bytes"],
      properties: {
        index: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        uuid: {
          type: "string",
          minLength: 1,
          maxLength: 128,
        },
        name: {
          type: "string",
          minLength: 1,
          maxLength: 200,
        },
        total_bytes: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        free_bytes: {
          $ref: "#/$defs/NonNegativeInteger",
        },
      },
    },
    LocalModelHost: {
      type: "object",
      additionalProperties: false,
      required: [
        "platform",
        "arch",
        "os_label",
        "engine_label",
        "ram_total_bytes",
        "disk_free_bytes",
        "gpus",
      ],
      properties: {
        platform: {
          enum: ["linux", "darwin", "windows"],
        },
        arch: {
          enum: ["x86_64", "arm64"],
        },
        os_label: {
          description: "Display only.",
          type: "string",
          maxLength: 200,
        },
        engine_label: {
          description: "Display only.",
          type: "string",
          maxLength: 200,
        },
        ram_total_bytes: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        disk_free_bytes: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        models_dir: {
          description:
            "Absolute directory on the Computer where model weight files are stored (<base_dir>/models). Sent only when service_features declares local_models_storage.",
          type: "string",
          minLength: 1,
          maxLength: 4096,
        },
        models_dir_exists: {
          description:
            "Whether models_dir currently exists on disk on the Computer. Sent only when service_features declares local_models_storage.",
          type: "boolean",
        },
        gpus: {
          type: "array",
          maxItems: 64,
          items: {
            $ref: "#/$defs/LocalModelGpu",
          },
        },
      },
    },
    LocalModelPoolHolder: {
      description:
        "Something holding pool memory. A component is a foundation service (embedding, reranker, speech) that is never a model row.",
      type: "object",
      additionalProperties: false,
      required: ["kind", "id", "name", "bytes"],
      properties: {
        kind: {
          enum: ["model", "component"],
        },
        id: {
          type: "string",
          minLength: 1,
          maxLength: 160,
        },
        name: {
          type: "string",
          minLength: 1,
          maxLength: 200,
        },
        bytes: {
          $ref: "#/$defs/NonNegativeInteger",
        },
      },
    },
    LocalModelPoolExternalHolder: {
      description:
        "A desktop application outside localmodels holding pool memory, such as a browser, video player, or game, that the user could close.",
      type: "object",
      additionalProperties: false,
      required: ["name", "bytes"],
      properties: {
        name: {
          type: "string",
          minLength: 1,
          maxLength: 200,
        },
        bytes: {
          $ref: "#/$defs/NonNegativeInteger",
        },
      },
    },
    LocalModelPool: {
      description:
        "One place models load into. The system and unified budgets are 80% of RAM, as localmodels computes them.",
      type: "object",
      additionalProperties: false,
      required: ["id", "kind", "total_bytes", "used_bytes", "holders"],
      properties: {
        id: {
          $ref: "#/$defs/LocalModelPoolId",
        },
        kind: {
          enum: ["gpu", "system", "unified"],
        },
        gpu_index: {
          description:
            "Present only for kind gpu; matches LocalModelGpu.index.",
          $ref: "#/$defs/NonNegativeInteger",
        },
        total_bytes: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        used_bytes: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        holders: {
          type: "array",
          maxItems: 256,
          items: {
            $ref: "#/$defs/LocalModelPoolHolder",
          },
        },
        external_holders: {
          description:
            "Closeable desktop applications holding this pool's memory, as localmodels reports them. [] means localmodels looked and found none; an absent field means not reported. Sent only when service_features declares local_models_external_holders.",
          type: "array",
          minItems: 0,
          maxItems: 256,
          items: {
            $ref: "#/$defs/LocalModelPoolExternalHolder",
          },
        },
      },
    },
    LocalModelAvailabilityReason: {
      type: "object",
      additionalProperties: false,
      required: ["code"],
      properties: {
        code: {
          enum: [
            "MEMORY_INSUFFICIENT",
            "DISK_INSUFFICIENT",
            "PLATFORM_UNSUPPORTED",
            "GPU_UNSUPPORTED",
            "DRIVER_UPDATE_REQUIRED",
            "RUNTIME_DEPENDENCY_MISSING",
            "UNAVAILABLE",
          ],
        },
        need_bytes: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        have_bytes: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        memory_kind: {
          description:
            "With MEMORY_INSUFFICIENT: which memory space was short.",
          enum: ["vram", "ram", "unified"],
        },
        gpu_vendor: {
          description:
            "With GPU_UNSUPPORTED: detected GPU vendor class on this Computer.",
          enum: ["amd", "intel", "none", "unknown"],
        },
        required_cuda: {
          description:
            "With DRIVER_UPDATE_REQUIRED: minimum CUDA version required by the pinned engine.",
          type: "string",
          minLength: 1,
          maxLength: 32,
        },
        detected_cuda: {
          description:
            "With DRIVER_UPDATE_REQUIRED: CUDA version reported by the installed driver.",
          type: "string",
          minLength: 1,
          maxLength: 32,
        },
        driver_version: {
          description:
            "With DRIVER_UPDATE_REQUIRED: installed NVIDIA driver version.",
          type: "string",
          minLength: 1,
          maxLength: 64,
        },
        missing_libraries: {
          description:
            "With RUNTIME_DEPENDENCY_MISSING: missing shared libraries such as libgomp.so.1.",
          type: "array",
          minItems: 1,
          maxItems: 16,
          uniqueItems: true,
          items: {
            type: "string",
            minLength: 1,
            maxLength: 64,
          },
        },
        required_glibc: {
          description:
            "With RUNTIME_DEPENDENCY_MISSING: minimum glibc version required by the engine.",
          type: "string",
          minLength: 1,
          maxLength: 32,
        },
        detected_glibc: {
          description:
            "With RUNTIME_DEPENDENCY_MISSING: glibc version detected on this Computer.",
          type: "string",
          minLength: 1,
          maxLength: 32,
        },
      },
    },
    LocalModelsDebugInfo: {
      description:
        "Present on LocalModelsSnapshot only when localmodels debug mode (tiny or simulate) is active on the Computer.",
      type: "object",
      additionalProperties: false,
      required: ["mode", "source"],
      properties: {
        mode: {
          enum: ["tiny", "simulate"],
        },
        source: {
          enum: ["env", "state_config", "user_config"],
        },
        config_path: {
          description:
            "Local config file path when source is state_config or user_config; stripped for non-owners in the public view.",
          type: "string",
          minLength: 1,
          maxLength: 4096,
        },
      },
    },
    LocalModelAvailability: {
      type: "object",
      additionalProperties: false,
      required: ["downloadable"],
      properties: {
        downloadable: {
          type: "boolean",
        },
        reason: {
          description:
            "Why the model cannot be downloaded, or why a downloadable model cannot currently fit in memory (MEMORY_INSUFFICIENT).",
          $ref: "#/$defs/LocalModelAvailabilityReason",
        },
      },
    },
    LocalModelDownloadProgress: {
      type: "object",
      additionalProperties: false,
      required: ["step", "done_bytes", "total_bytes"],
      properties: {
        step: {
          enum: ["download", "verify"],
        },
        done_bytes: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        total_bytes: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        bytes_per_second: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        source: {
          description:
            "Download source the kit is using. Sent only when runner.welcome service_features names local_models_download_source.",
          type: "string",
          maxLength: 200,
        },
      },
    },
    LocalModelEndpoint: {
      type: "object",
      additionalProperties: false,
      required: ["base_url"],
      properties: {
        base_url: {
          type: "string",
          minLength: 1,
          maxLength: 2048,
        },
      },
    },
    LocalModelError: {
      type: "object",
      additionalProperties: false,
      required: ["code"],
      properties: {
        code: {
          $ref: "#/$defs/LocalModelErrorCode",
        },
        detail: {
          description: "Diagnostic text for display; never matched on.",
          type: "string",
          maxLength: 4000,
        },
        cause: {
          description:
            "Why a GATEWAY_REGISTRATION_FAILED happened, from the failed job's error line. GATEWAY_HOME_NOT_PRIVATE: the local gateway's private folder at path has another owner.",
          enum: ["GATEWAY_HOME_NOT_PRIVATE"],
        },
        path: {
          description: "The folder the cause names.",
          type: "string",
          minLength: 1,
          maxLength: 4096,
        },
        pool: {
          description: "With LOAD_NO_ROOM.",
          $ref: "#/$defs/LocalModelPoolId",
        },
        need_bytes: {
          description: "With LOAD_NO_ROOM.",
          $ref: "#/$defs/NonNegativeInteger",
        },
        free_bytes: {
          description: "With LOAD_NO_ROOM.",
          $ref: "#/$defs/NonNegativeInteger",
        },
        shortfall_bytes: {
          description:
            "Minimum additional free memory needed to load even at the lowest posture rung.",
          $ref: "#/$defs/NonNegativeInteger",
        },
        can_force: {
          description:
            "True when the owner may override admission with Load Anyway (--force).",
          type: "boolean",
        },
      },
    },
    LocalModelNote: {
      type: "object",
      additionalProperties: false,
      required: ["code"],
      properties: {
        code: {
          enum: ["NO_ROOM_TO_LOAD"],
        },
      },
    },
    LocalModelFamily: {
      description:
        "Model family for brand presentation; never inferred from name.",
      type: "string",
      enum: [
        "qwen",
        "gemma",
        "llama",
        "openai",
        "deepseek",
        "mistral",
        "phi",
        "glm",
        "kimi",
        "claude",
        "grok",
        "other",
      ],
    },
    LocalModelArchitecture: {
      description:
        "Weight activation topology: dense activates all parameters per token; moe activates a subset.",
      type: "string",
      enum: ["dense", "moe"],
    },
    LocalModelCapability: {
      description: "Model capability verified by localmodels on this platform.",
      type: "string",
      enum: ["vision", "tool_use", "reasoning", "coding", "multilingual"],
    },
    LocalModelEngine: {
      description:
        "Inference engine family that runs this model entry. Never inferred from name or description.",
      type: "string",
      enum: ["llama.cpp", "polystrata", "strata", "omlx", "mlx"],
    },
    LocalModelEngineDisplayName: {
      description:
        "Display name of the inference engine serving this model row.",
      type: "string",
      enum: ["llama.cpp", "PolyStrata", "Strata", "oMLX", "MLX"],
    },
    LocalModelQuantMethod: {
      description:
        "Quantization method family of the weights this row installs.",
      type: "string",
      enum: ["gsq_rco", "unsloth_dynamic", "qat", "mlx", "standard"],
    },
    LocalModelQuantFidelity: {
      description:
        "Plain-language fidelity tier of the quantization, from localmodels.",
      type: "string",
      enum: [
        "near_lossless",
        "high_fidelity_compact",
        "balanced",
        "compact",
        "ultra_compact",
      ],
    },
    LocalModelOffloadMode: {
      description:
        "How the planned or loaded deployment uses memory: all in VRAM, VRAM plus host RAM, unified memory, or CPU only.",
      type: "string",
      enum: ["gpu_resident", "hybrid_gpu_ram", "unified", "cpu"],
    },
    LocalModelRecommendationReason: {
      description:
        "One structured reason explaining a row's fit and strengths on this host.",
      type: "string",
      enum: [
        "polystrata_engine",
        "high_fidelity_compact_quant",
        "near_lossless_quant",
        "hybrid_gpu_ram_offload",
        "fits_low_vram",
        "smaller_footprint",
        "long_context",
        "best_quality_for_hardware",
        "prefix_cache",
      ],
    },
    LocalModelBaselineComparison: {
      description:
        "Savings against the larger Q4-class sibling in the same model group.",
      type: "object",
      additionalProperties: false,
      required: [
        "reference_quant",
        "download_saved_bytes",
        "memory_saved_bytes",
        "context_delta_tokens",
      ],
      properties: {
        reference_quant: {
          type: "string",
          minLength: 1,
          maxLength: 64,
        },
        download_saved_bytes: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        memory_saved_bytes: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        context_delta_tokens: {
          type: "integer",
          minimum: -9007199254740991,
          maximum: 9007199254740991,
        },
      },
    },
    LocalModelStorageFile: {
      description:
        "One local weight or companion file belonging to a model on disk.",
      type: "object",
      additionalProperties: false,
      required: ["path", "role", "size_bytes", "present", "shared"],
      properties: {
        path: {
          description: "Absolute native OS path to the file on the Computer.",
          type: "string",
          minLength: 1,
          maxLength: 4096,
        },
        role: {
          enum: ["weights", "mmproj", "other"],
        },
        size_bytes: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        present: {
          type: "boolean",
        },
        shared: {
          type: "boolean",
        },
      },
    },
    LocalModelStorage: {
      description:
        "On-disk storage location and files for a model on the Computer. Sent only when service_features declares local_models_storage.",
      type: "object",
      additionalProperties: false,
      required: [
        "dir",
        "primary_path",
        "dedicated_dir",
        "disk_bytes",
        "files_present",
        "files",
      ],
      properties: {
        dir: {
          description: "Absolute native OS directory containing primary_path.",
          type: "string",
          minLength: 1,
          maxLength: 4096,
        },
        primary_path: {
          description:
            "Absolute native OS path to the primary weight file for this model.",
          type: "string",
          minLength: 1,
          maxLength: 4096,
        },
        dedicated_dir: {
          type: "boolean",
        },
        disk_bytes: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        files_present: {
          type: "boolean",
        },
        files: {
          type: "array",
          minItems: 1,
          maxItems: 256,
          items: {
            $ref: "#/$defs/LocalModelStorageFile",
          },
        },
      },
    },
    LocalModelKvQuant: {
      description:
        "Symmetric KV-cache quantization of a model posture; omitted when asymmetric or unknown.",
      type: "string",
      enum: ["f16", "q8_0", "q4_0"],
    },
    LocalModelPosture: {
      description:
        "Context length, concurrent slots, and optional KV-cache quantization for a loaded or requested model posture.",
      type: "object",
      additionalProperties: false,
      required: ["context_tokens", "slots"],
      properties: {
        context_tokens: {
          $ref: "#/$defs/PositiveInteger",
        },
        slots: {
          type: "integer",
          minimum: 1,
          maximum: 64,
        },
        kv_cache_quant: {
          $ref: "#/$defs/LocalModelKvQuant",
        },
      },
    },
    LocalModelDegradationReason: {
      description:
        "Why a loaded model stepped down from its requested posture or overrode normal memory headroom.",
      type: "string",
      enum: [
        "reduced_slots",
        "reduced_context",
        "above_soft_budget",
        "oom_retry",
        "forced_overcommit",
      ],
    },
    LocalModelPressureWarning: {
      description: "Present when loaded under tight memory without failing.",
      type: "object",
      additionalProperties: false,
      required: ["level"],
      properties: {
        level: {
          type: "string",
          enum: ["soft", "high"],
        },
        pool: {
          $ref: "#/$defs/LocalModelPoolId",
        },
        free_bytes: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        budget_bytes: {
          $ref: "#/$defs/NonNegativeInteger",
        },
      },
    },
    LocalModel: {
      description:
        "One validated chat model of the catalog on this platform, with its state on this Computer. Bytes everywhere; the reader formats them.",
      type: "object",
      additionalProperties: false,
      required: [
        "id",
        "name",
        "description",
        "quant",
        "context_tokens",
        "vision",
        "download_bytes",
        "memory_bytes",
        "fit",
        "recommended",
        "availability",
        "state",
      ],
      properties: {
        id: {
          $ref: "#/$defs/LocalModelId",
        },
        name: {
          type: "string",
          minLength: 1,
          maxLength: 200,
        },
        description: {
          type: "string",
          maxLength: 2000,
        },
        quant: {
          type: "string",
          minLength: 1,
          maxLength: 64,
        },
        context_tokens: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        vision: {
          type: "boolean",
        },
        download_bytes: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        memory_bytes: {
          description:
            "Footprint when loaded at its context policy, from the localmodels estimator.",
          $ref: "#/$defs/NonNegativeInteger",
        },
        fit: {
          description:
            "Where the model can live judged on total capacity; stable across loads. system means localmodels can run it from RAM, slower.",
          enum: ["gpu", "unified", "system", "none"],
        },
        recommended: {
          description: "At most one model, only an absent downloadable one.",
          type: "boolean",
        },
        availability: {
          $ref: "#/$defs/LocalModelAvailability",
        },
        pool: {
          description:
            "Planned placement while absent, actual placement afterwards; absent when fit is none.",
          $ref: "#/$defs/LocalModelPoolId",
        },
        state: {
          enum: [
            "absent",
            "downloading",
            "idle",
            "loading",
            "loaded",
            "failed",
          ],
        },
        download: {
          description: "Present only while downloading.",
          $ref: "#/$defs/LocalModelDownloadProgress",
        },
        endpoint: {
          description: "Present only while loaded.",
          $ref: "#/$defs/LocalModelEndpoint",
        },
        pi_model: {
          description:
            "The runtime_model an Agent on runtime pi stores for this model, <pi provider>/<pi model id>; present while the model is on the Computer.",
          type: "string",
          minLength: 1,
          maxLength: 200,
        },
        tokens_per_second: {
          description:
            "Warm speed measured at the last load; absent when unknown.",
          type: "number",
          minimum: 0,
        },
        error: {
          description: "Present only when failed.",
          $ref: "#/$defs/LocalModelError",
        },
        note: {
          description:
            "Present only when idle and the automatic load after download was skipped.",
          $ref: "#/$defs/LocalModelNote",
        },
        family: {
          $ref: "#/$defs/LocalModelFamily",
        },
        publisher: {
          description: "Organization or author that published the weights.",
          type: "string",
          minLength: 1,
          maxLength: 120,
        },
        architecture: {
          $ref: "#/$defs/LocalModelArchitecture",
        },
        parameters: {
          description: "Total parameter scale for display, such as 30B or 4B.",
          type: "string",
          minLength: 1,
          maxLength: 32,
        },
        active_parameters: {
          description:
            "Parameters active per token on an moe model, such as 3B.",
          type: "string",
          minLength: 1,
          maxLength: 32,
        },
        capabilities: {
          description: "Capabilities verified by localmodels on this platform.",
          type: "array",
          uniqueItems: true,
          items: {
            $ref: "#/$defs/LocalModelCapability",
          },
        },
        license: {
          description:
            "SPDX identifier or license name, such as Apache-2.0 or Gemma Terms of Use.",
          type: "string",
          minLength: 1,
          maxLength: 120,
        },
        source_url: {
          description: "HTTPS model card or repository URL.",
          type: "string",
          minLength: 1,
          maxLength: 2048,
          pattern: "^https://[A-Za-z0-9._~:/?#\\[\\]@!$&'()*+,;=%-]+$",
        },
        prompt_tokens_per_second: {
          description:
            "Warm prompt-processing speed in tokens/s measured at the last load; absent when unknown.",
          type: "number",
          minimum: 0,
        },
        engine: {
          description:
            "Inference engine family for this model. Sent only when runner.welcome service_features names local_models_engine.",
          $ref: "#/$defs/LocalModelEngine",
        },
        engine_label: {
          description:
            "Display-only engine version and backend for this model. Sent only when runner.welcome service_features names local_models_engine.",
          type: "string",
          minLength: 1,
          maxLength: 120,
        },
        concurrency: {
          description:
            "Maximum concurrent request slots configured or probed for this model when loaded. Sent only when runner.welcome service_features names local_models_engine.",
          type: "integer",
          minimum: 1,
          maximum: 64,
        },
        concurrency_probing: {
          description:
            "True while a model is running its post-load max-concurrency probe before reporting loaded. Sent only when runner.welcome service_features names local_models_concurrency_probe.",
          type: "boolean",
        },
        host_ram_bytes: {
          description:
            "Additional host system RAM used alongside GPU VRAM for hybrid offload engines. Sent only when runner.welcome service_features names local_models_engine.",
          $ref: "#/$defs/NonNegativeInteger",
        },
        storage: {
          description:
            "On-disk storage location and files for this model. Sent only when runner.welcome service_features names local_models_storage.",
          $ref: "#/$defs/LocalModelStorage",
        },
        minimum_memory_bytes: {
          description:
            "Estimated footprint at the lowest elastic posture rung (floor context and 1 slot). Sent only when runner.welcome service_features names local_models_admission_v2.",
          $ref: "#/$defs/NonNegativeInteger",
        },
        degraded: {
          description:
            "True when loaded on a lower-memory posture rung than requested or after an OOM retry. Sent only when runner.welcome service_features names local_models_admission_v2.",
          type: "boolean",
        },
        requested_posture: {
          description:
            "Requested posture before elastic step-down. Sent only when runner.welcome service_features names local_models_admission_v2.",
          $ref: "#/$defs/LocalModelPosture",
        },
        effective_posture: {
          description:
            "Effective loaded posture. Sent only when runner.welcome service_features names local_models_admission_v2.",
          $ref: "#/$defs/LocalModelPosture",
        },
        degradation_reason: {
          description:
            "Why the loaded model stepped down or overrode normal memory headroom. Sent only when runner.welcome service_features names local_models_admission_v2.",
          $ref: "#/$defs/LocalModelDegradationReason",
        },
        memory_pressure_warning: {
          description:
            "Present when loaded under tight memory without failing. Sent only when runner.welcome service_features names local_models_admission_v2.",
          $ref: "#/$defs/LocalModelPressureWarning",
        },
        oom_retries: {
          description:
            "Number of automatic OOM step-down retries taken before this load succeeded; omitted when 0. Sent only when runner.welcome service_features names local_models_admission_v2.",
          type: "integer",
          minimum: 0,
          maximum: 64,
        },
        forced: {
          description:
            "True when loaded via --force overriding normal memory headroom checks; omitted when false. Sent only when runner.welcome service_features names local_models_admission_v2.",
          type: "boolean",
        },
        fits_now: {
          description:
            "Whether the model fits the memory free right now, counting hybrid host RAM. Sent only when runner.welcome service_features names local_models_catalog_v2.",
          type: "boolean",
        },
        group_id: {
          description:
            "Stable base-model group identifier shared by sibling quantizations and engines. Sent only when runner.welcome service_features names local_models_catalog_v2.",
          type: "string",
          minLength: 1,
          maxLength: 120,
          pattern: "^[a-z0-9][a-z0-9._-]*$",
        },
        display_name: {
          description:
            "Clean base model title without a trailing quantization label. Sent only when runner.welcome service_features names local_models_catalog_v2.",
          type: "string",
          minLength: 1,
          maxLength: 120,
        },
        suitability_rank: {
          description:
            "1-based preference rank of this row within its group_id for this host. Sent only when runner.welcome service_features names local_models_catalog_v2.",
          type: "integer",
          minimum: 1,
          maximum: 9007199254740991,
        },
        best_for_host: {
          description:
            "True on the top pick for this host, also after it is downloaded or loaded. Sent only when runner.welcome service_features names local_models_catalog_v2.",
          type: "boolean",
        },
        best_for_tier: {
          description:
            "True on the row the catalog presents first for this host's hardware tier, even though recommended still names the one-click default. Sent only when runner.welcome service_features names local_models_best_for_tier.",
          type: "boolean",
        },
        quant_method: {
          description:
            "Sent only when runner.welcome service_features names local_models_catalog_v2.",
          $ref: "#/$defs/LocalModelQuantMethod",
        },
        bits_per_weight: {
          description:
            "Average bits per weight of the quantization. Sent only when runner.welcome service_features names local_models_catalog_v2.",
          type: "number",
          minimum: 0,
          maximum: 32,
        },
        quant_fidelity: {
          description:
            "Sent only when runner.welcome service_features names local_models_catalog_v2.",
          $ref: "#/$defs/LocalModelQuantFidelity",
        },
        engine_display_name: {
          description:
            "Sent only when runner.welcome service_features names local_models_catalog_v2.",
          $ref: "#/$defs/LocalModelEngineDisplayName",
        },
        offload_mode: {
          description:
            "Sent only when runner.welcome service_features names local_models_catalog_v2.",
          $ref: "#/$defs/LocalModelOffloadMode",
        },
        recommendation_reasons: {
          description:
            "Structured reasons for this row's fit and strengths on this host. Sent only when runner.welcome service_features names local_models_catalog_v2.",
          type: "array",
          uniqueItems: true,
          minItems: 1,
          maxItems: 16,
          items: {
            $ref: "#/$defs/LocalModelRecommendationReason",
          },
        },
        baseline_comparison: {
          description:
            "Sent only when runner.welcome service_features names local_models_catalog_v2.",
          $ref: "#/$defs/LocalModelBaselineComparison",
        },
        quality_score: {
          description:
            "Intelligence score from 0 to 100; absent when unscored. Sent only when runner.welcome service_features names local_models_catalog_v2.",
          type: "integer",
          minimum: 0,
          maximum: 100,
        },
        estimated_tokens_per_second: {
          description:
            "Estimated single-stream decode speed on this host; absent when unknown. Sent only when runner.welcome service_features names local_models_catalog_v2.",
          type: "number",
          minimum: 0,
        },
        engine_update: {
          description:
            "Per-model inference engine drift and in-place upgrade state. Sent only when runner.welcome service_features names local_models_engine_upgrade.",
          $ref: "#/$defs/LocalModelEngineUpdate",
        },
      },
    },
    LocalModelEngineUpgradeState: {
      description:
        "Live in-place inference engine upgrade overlay managed by the Daemon while model.state preserves the model's underlying serving state.",
      enum: [
        "staging",
        "waiting_for_idle",
        "restarting",
        "rolled_back",
        "failed",
      ],
    },
    LocalModelEngineUpdate: {
      description:
        "Per-model inference engine drift and live upgrade state reported after a localmodels kit update. Sent only when runner.welcome service_features names local_models_engine_upgrade.",
      type: "object",
      additionalProperties: false,
      required: ["available", "upgradeable"],
      properties: {
        available: {
          type: "boolean",
        },
        upgradeable: {
          type: "boolean",
        },
        installed_version: {
          type: "string",
          minLength: 1,
          maxLength: 120,
        },
        target_version: {
          type: "string",
          minLength: 1,
          maxLength: 120,
        },
        installed_label: {
          type: "string",
          minLength: 1,
          maxLength: 160,
        },
        target_label: {
          type: "string",
          minLength: 1,
          maxLength: 160,
        },
        blocked_reason: {
          description:
            "Structured blocker code such as cuda_driver_update_required, unsupported_platform, glibc_too_old, missing_host_library, insufficient_disk, model_retired, or weights_changed.",
          type: "string",
          minLength: 1,
          maxLength: 64,
          pattern: "^[a-z0-9][a-z0-9._-]{0,63}$",
        },
        download_bytes: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        disk_delta_bytes: {
          type: "integer",
          minimum: -9007199254740991,
          maximum: 9007199254740991,
        },
        reuses_weights: {
          type: "boolean",
        },
        requires_restart: {
          type: "boolean",
        },
        release_notes: {
          type: "string",
          minLength: 1,
          maxLength: 500,
        },
        upgrade_state: {
          $ref: "#/$defs/LocalModelEngineUpgradeState",
        },
        progress: {
          $ref: "#/$defs/LocalModelDownloadProgress",
        },
        error: {
          $ref: "#/$defs/LocalModelError",
        },
        deferred: {
          type: "boolean",
        },
      },
    },
    LocalModelsUnavailableReason: {
      type: "object",
      additionalProperties: false,
      required: ["code"],
      properties: {
        code: {
          $ref: "#/$defs/LocalModelsUnavailableCode",
        },
        detail: {
          description: "Diagnostic text for display; never matched on.",
          type: "string",
          maxLength: 4000,
        },
      },
    },
    LocalModelStandbyPolicy: {
      description:
        "Policy governing background model calls when the target local model is unloaded on standby.",
      type: "string",
      enum: ["skip_when_standby", "wake_on_demand", "fallback_route"],
    },
    LocalModelsSnapshot: {
      description:
        "The Computer's model library, mapped from localmodels.library-status/v1. When available is false only reason and observed_at are meaningful and the lists are empty.",
      type: "object",
      additionalProperties: false,
      required: ["available", "observed_at", "pools", "models"],
      properties: {
        available: {
          type: "boolean",
        },
        reason: {
          description: "Present only when available is false.",
          $ref: "#/$defs/LocalModelsUnavailableReason",
        },
        observed_at: {
          $ref: "#/$defs/Timestamp",
        },
        tool_version: {
          type: "string",
          minLength: 1,
          maxLength: 64,
        },
        host: {
          description: "Present when available.",
          $ref: "#/$defs/LocalModelHost",
        },
        pools: {
          type: "array",
          maxItems: 65,
          items: {
            $ref: "#/$defs/LocalModelPool",
          },
        },
        models: {
          type: "array",
          maxItems: 1024,
          items: {
            $ref: "#/$defs/LocalModel",
          },
        },
        foreground_quiet_ms: {
          description:
            "Configured quiet window in milliseconds after foreground activity before background inference may resume on constrained local hardware. Sent only after a runner.welcome whose service_features names local_health_tuning.",
          $ref: "#/$defs/NonNegativeInteger",
        },
        standby_policy: {
          description:
            "Configured policy for background model calls when the target local model is on standby. Sent only after a runner.welcome whose service_features names local_health_tuning.",
          $ref: "#/$defs/LocalModelStandbyPolicy",
        },
        debug: {
          description:
            "Present only when localmodels debug mode is active and the Agent Service declared local_models_diagnostics.",
          $ref: "#/$defs/LocalModelsDebugInfo",
        },
      },
    },
    CapabilityLocalModelsExecute: {
      description:
        "Ask the Computer to act on its model library. The Computer answers at once with accepted or refused and supervises the localmodels job itself; progress and the outcome arrive as runner.local_models snapshots. refresh rereads the library and needs no model_id; every other action names one. unload_first and force are only for load; upgrade_engine, defer_until_idle, and force_terminate are sent only to Computer 0.76.0 and later.",
      type: "object",
      unevaluatedProperties: false,
      allOf: [
        {
          $ref: "#/$defs/LocalSkillCommandIdentity",
        },
        {
          type: "object",
          required: ["type", "kind", "action"],
          properties: {
            type: {
              const: "execute",
            },
            kind: {
              const: "local_models",
            },
            action: {
              enum: [
                "download",
                "cancel",
                "load",
                "unload",
                "remove",
                "refresh",
                "upgrade_engine",
              ],
            },
            model_id: {
              $ref: "#/$defs/LocalModelId",
            },
            selected_files: {
              description:
                "Only for download. Optional allowlist of clean POSIX relative filenames to fetch into the existing weights directory.",
              type: "array",
              minItems: 1,
              maxItems: 64,
              uniqueItems: true,
              items: {
                type: "string",
                minLength: 1,
                maxLength: 256,
              },
            },
            unload_first: {
              type: "array",
              maxItems: 64,
              uniqueItems: true,
              items: {
                $ref: "#/$defs/LocalModelId",
              },
            },
            force: {
              description:
                "Only for load. Override the memory safety guard when the Computer allows forced loading.",
              type: "boolean",
            },
            defer_until_idle: {
              description:
                "Only for upgrade_engine. Defer the engine swap until active inference leases release on a loaded model.",
              type: "boolean",
            },
            force_terminate: {
              description:
                "Only for upgrade_engine. Start the engine swap immediately after TeamHub stops active Agent Runs.",
              type: "boolean",
            },
          },
          if: {
            properties: {
              action: {
                const: "refresh",
              },
            },
          },
          then: {
            properties: {
              model_id: false,
              selected_files: false,
              unload_first: false,
              force: false,
              defer_until_idle: false,
              force_terminate: false,
            },
          },
          else: {
            properties: {
              model_id: {
                $ref: "#/$defs/LocalModelId",
              },
            },
            required: ["model_id"],
          },
        },
        {
          if: {
            properties: {
              action: {
                const: "download",
              },
            },
          },
          else: {
            properties: {
              selected_files: false,
            },
          },
        },
        {
          if: {
            properties: {
              action: {
                const: "load",
              },
            },
          },
          else: {
            properties: {
              unload_first: false,
              force: false,
            },
          },
        },
        {
          if: {
            properties: {
              action: {
                const: "upgrade_engine",
              },
            },
          },
          else: {
            properties: {
              defer_until_idle: false,
              force_terminate: false,
            },
          },
        },
      ],
    },
    CapabilityLocalModelsAccepted: {
      description:
        "The Computer started the action, or for refresh queued a fresh snapshot.",
      type: "object",
      unevaluatedProperties: false,
      allOf: [
        {
          $ref: "#/$defs/LocalSkillCommandIdentity",
        },
        {
          type: "object",
          required: ["type", "kind", "action", "outcome"],
          properties: {
            type: {
              const: "executed",
            },
            kind: {
              const: "local_models",
            },
            action: {
              enum: [
                "download",
                "cancel",
                "load",
                "unload",
                "remove",
                "refresh",
                "upgrade_engine",
              ],
            },
            model_id: {
              $ref: "#/$defs/LocalModelId",
            },
            outcome: {
              const: "accepted",
            },
          },
        },
      ],
    },
    LocalModelActionRefusal: {
      type: "object",
      additionalProperties: false,
      required: ["code"],
      properties: {
        code: {
          $ref: "#/$defs/LocalModelActionRefusalCode",
        },
        detail: {
          description: "Diagnostic text for display; never matched on.",
          type: "string",
          maxLength: 4000,
        },
        pool: {
          description: "With LOAD_NO_ROOM.",
          $ref: "#/$defs/LocalModelPoolId",
        },
        need_bytes: {
          description:
            "With LOAD_NO_ROOM, MEMORY_INSUFFICIENT or DISK_INSUFFICIENT.",
          $ref: "#/$defs/NonNegativeInteger",
        },
        free_bytes: {
          description:
            "With LOAD_NO_ROOM, MEMORY_INSUFFICIENT or DISK_INSUFFICIENT.",
          $ref: "#/$defs/NonNegativeInteger",
        },
        shortfall_bytes: {
          description:
            "With LOAD_NO_ROOM. Sent only when runner.welcome service_features names local_models_admission_v2.",
          $ref: "#/$defs/NonNegativeInteger",
        },
        can_force: {
          description:
            "With LOAD_NO_ROOM. Sent only when runner.welcome service_features names local_models_admission_v2.",
          type: "boolean",
        },
      },
    },
    CapabilityLocalModelsRefused: {
      description:
        "The Computer did not start the action; nothing changed on it.",
      type: "object",
      unevaluatedProperties: false,
      allOf: [
        {
          $ref: "#/$defs/LocalSkillCommandIdentity",
        },
        {
          type: "object",
          required: ["type", "kind", "action", "refusal", "outcome"],
          properties: {
            type: {
              const: "executed",
            },
            kind: {
              const: "local_models",
            },
            action: {
              enum: [
                "download",
                "cancel",
                "load",
                "unload",
                "remove",
                "refresh",
                "upgrade_engine",
              ],
            },
            model_id: {
              $ref: "#/$defs/LocalModelId",
            },
            refusal: {
              $ref: "#/$defs/LocalModelActionRefusal",
            },
            outcome: {
              const: "refused",
            },
          },
        },
      ],
    },
    RunnerLocalModels: {
      description:
        "The Computer's model library. Sent after a runner.welcome whose service_features names local_models, after every library change, and at most every 2 seconds while a download or load runs. revision grows within one connection.",
      type: "object",
      additionalProperties: false,
      required: [
        "type",
        "protocol_version",
        "runner_id",
        "sent_at",
        "revision",
        "local_models",
      ],
      properties: {
        type: {
          const: "runner.local_models",
        },
        protocol_version: {
          $ref: "#/$defs/ProtocolVersion",
        },
        runner_id: {
          $ref: "#/$defs/Id",
        },
        sent_at: {
          $ref: "#/$defs/Timestamp",
        },
        revision: {
          $ref: "#/$defs/PositiveInteger",
        },
        local_models: {
          $ref: "#/$defs/LocalModelsSnapshot",
        },
      },
    },
    LocalModelsKitUpdateState: {
      enum: [
        "idle",
        "checking",
        "up_to_date",
        "available",
        "incompatible",
        "downloading",
        "verifying",
        "waiting_for_jobs",
        "activating",
        "rolled_back",
        "failed",
        "disabled",
      ],
    },
    LocalModelsKitOrigin: {
      enum: ["active", "bundled", "dev"],
    },
    LocalModelsKitChannel: {
      enum: ["stable", "next"],
    },
    LocalModelsKitUpdateActionKind: {
      enum: ["check", "apply", "rollback", "dismiss", "set_auto_update"],
    },
    LocalModelsKitActionRefusalCode: {
      enum: [
        "KIT_UPDATE_DISABLED",
        "KIT_UPDATE_IN_PROGRESS",
        "KIT_NO_ROLLBACK_TARGET",
        "INVALID_ACTION",
        "UNKNOWN_ERROR",
      ],
    },
    LocalModelsKitActionRefusal: {
      type: "object",
      additionalProperties: false,
      required: ["code"],
      properties: {
        code: {
          $ref: "#/$defs/LocalModelsKitActionRefusalCode",
        },
        detail: {
          description: "Diagnostic text for display; never matched on.",
          type: "string",
          maxLength: 1000,
        },
      },
    },
    LocalModelsKitUpdateStatus: {
      type: "object",
      additionalProperties: false,
      required: ["state", "auto_check_enabled"],
      properties: {
        state: {
          $ref: "#/$defs/LocalModelsKitUpdateState",
        },
        channel: {
          type: "string",
          minLength: 1,
          maxLength: 32,
        },
        current_version: {
          type: "string",
          minLength: 1,
          maxLength: 64,
        },
        current_origin: {
          $ref: "#/$defs/LocalModelsKitOrigin",
        },
        current_engines: {
          description:
            "Installed inference and voice runtime engine versions in the active localmodels kit. Sent only when runner.welcome service_features names local_models_kit_current_engines.",
          type: "object",
          maxProperties: 32,
          propertyNames: {
            minLength: 1,
            maxLength: 64,
          },
          additionalProperties: {
            type: "string",
            minLength: 1,
            maxLength: 64,
          },
        },
        available_version: {
          type: "string",
          minLength: 1,
          maxLength: 64,
        },
        available_engines: {
          type: "object",
          maxProperties: 32,
          propertyNames: {
            minLength: 1,
            maxLength: 64,
          },
          additionalProperties: {
            type: "string",
            minLength: 1,
            maxLength: 64,
          },
        },
        release_notes: {
          type: "object",
          maxProperties: 16,
          propertyNames: {
            minLength: 1,
            maxLength: 32,
          },
          additionalProperties: {
            type: "array",
            maxItems: 32,
            items: {
              type: "string",
              minLength: 1,
              maxLength: 500,
            },
          },
        },
        download_bytes: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        downloaded_bytes: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        speed_bps: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        checked_at: {
          $ref: "#/$defs/Timestamp",
        },
        incompatible_reason: {
          type: "string",
          minLength: 1,
          maxLength: 128,
        },
        min_linger_version: {
          type: "string",
          minLength: 1,
          maxLength: 64,
        },
        error_code: {
          type: "string",
          minLength: 1,
          maxLength: 128,
        },
        error_message: {
          type: "string",
          minLength: 1,
          maxLength: 1000,
        },
        rolled_back_from: {
          type: "string",
          minLength: 1,
          maxLength: 64,
        },
        rolled_back_to: {
          type: "string",
          minLength: 1,
          maxLength: 64,
        },
        last_applied_at: {
          $ref: "#/$defs/Timestamp",
        },
        auto_check_enabled: {
          type: "boolean",
        },
        auto_update_enabled: {
          description:
            "Whether silent automatic installation of signed stable thin-kit localmodels updates is enabled. Sent only when runner.welcome service_features names local_models_kit_auto_update.",
          type: "boolean",
        },
        auto_update_env_forced: {
          description:
            "True when LINGER_LOCALMODELS_KIT_AUTO_UPDATE explicitly overrides the persisted automatic update preference. Sent only when runner.welcome service_features names local_models_kit_auto_update.",
          type: "boolean",
        },
        auto_updated: {
          description:
            "True when the active kit version was installed by a silent automatic update and has not been dismissed. Sent only when runner.welcome service_features names local_models_kit_auto_update.",
          type: "boolean",
        },
        auto_updated_at: {
          $ref: "#/$defs/Timestamp",
        },
        previous_version: {
          type: "string",
          minLength: 1,
          maxLength: 64,
        },
        rollback_available: {
          type: "boolean",
        },
        release_notes_url: {
          type: "string",
          minLength: 1,
          maxLength: 512,
        },
        auto_update_skip_reason: {
          type: "string",
          minLength: 1,
          maxLength: 64,
        },
        auto_update_last_error: {
          type: "string",
          minLength: 1,
          maxLength: 500,
        },
      },
    },
    CapabilityLocalModelsKitExecute: {
      description:
        "Ask the Computer to check for, apply, roll back, dismiss, or configure automatic localmodels kit updates. The Computer answers at once with accepted or refused; progress and outcomes arrive as runner.local_models_kit status frames.",
      type: "object",
      unevaluatedProperties: false,
      allOf: [
        {
          $ref: "#/$defs/LocalSkillCommandIdentity",
        },
        {
          type: "object",
          required: ["type", "kind", "action"],
          properties: {
            type: {
              const: "execute",
            },
            kind: {
              const: "local_models_kit",
            },
            action: {
              $ref: "#/$defs/LocalModelsKitUpdateActionKind",
            },
            force_retry: {
              type: "boolean",
            },
            channel: {
              $ref: "#/$defs/LocalModelsKitChannel",
            },
            auto_update_enabled: {
              type: "boolean",
            },
          },
        },
      ],
    },
    CapabilityLocalModelsKitAccepted: {
      description: "The Computer accepted the localmodels kit update action.",
      type: "object",
      unevaluatedProperties: false,
      allOf: [
        {
          $ref: "#/$defs/LocalSkillCommandIdentity",
        },
        {
          type: "object",
          required: ["type", "kind", "action", "outcome"],
          properties: {
            type: {
              const: "executed",
            },
            kind: {
              const: "local_models_kit",
            },
            action: {
              $ref: "#/$defs/LocalModelsKitUpdateActionKind",
            },
            outcome: {
              const: "accepted",
            },
            status: {
              $ref: "#/$defs/LocalModelsKitUpdateStatus",
            },
          },
        },
      ],
    },
    CapabilityLocalModelsKitRefused: {
      description:
        "The Computer refused the localmodels kit update action; nothing changed on it.",
      type: "object",
      unevaluatedProperties: false,
      allOf: [
        {
          $ref: "#/$defs/LocalSkillCommandIdentity",
        },
        {
          type: "object",
          required: ["type", "kind", "action", "outcome", "refusal"],
          properties: {
            type: {
              const: "executed",
            },
            kind: {
              const: "local_models_kit",
            },
            action: {
              $ref: "#/$defs/LocalModelsKitUpdateActionKind",
            },
            outcome: {
              const: "refused",
            },
            refusal: {
              $ref: "#/$defs/LocalModelsKitActionRefusal",
            },
          },
        },
      ],
    },
    RunnerLocalModelsKit: {
      description:
        "The Computer's localmodels kit update status. Sent after a runner.welcome whose service_features names local_models_kit_update, immediately on state changes, and throttled while downloading. revision grows within one connection.",
      type: "object",
      additionalProperties: false,
      required: [
        "type",
        "protocol_version",
        "runner_id",
        "sent_at",
        "revision",
        "observed_at",
        "status",
      ],
      properties: {
        type: {
          const: "runner.local_models_kit",
        },
        protocol_version: {
          $ref: "#/$defs/ProtocolVersion",
        },
        runner_id: {
          $ref: "#/$defs/Id",
        },
        sent_at: {
          $ref: "#/$defs/Timestamp",
        },
        revision: {
          $ref: "#/$defs/PositiveInteger",
        },
        observed_at: {
          $ref: "#/$defs/Timestamp",
        },
        status: {
          $ref: "#/$defs/LocalModelsKitUpdateStatus",
        },
      },
    },
    LocalSpeechModelId: {
      type: "string",
      pattern: "^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$",
    },
    LocalSpeechLanguage: {
      type: "string",
      pattern: "^(auto|[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*)$",
      maxLength: 32,
    },
    LocalSpokenLanguage: {
      type: "string",
      pattern: "^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$",
      minLength: 2,
      maxLength: 32,
    },
    LocalSpeechEngine: {
      description:
        "Speech inference engine identifier (such as sherpa-onnx, whisper.cpp, or a newer localmodels speech engine). Engines outside sherpa-onnx and whisper.cpp travel only when runner.welcome service_features names local_speech_forward_compat.",
      type: "string",
      minLength: 1,
      maxLength: 64,
    },
    LocalSpeechQualityRating: {
      description:
        "Known speech quality tier, or empty string when a newer kit reports an unrecognized tier (empty string travels only when runner.welcome service_features names local_speech_forward_compat).",
      type: "string",
      enum: ["fast-cjk", "high-multilingual", ""],
    },
    LocalSpeechModelState: {
      type: "string",
      enum: ["absent", "downloading", "idle", "loading", "loaded", "failed"],
    },
    LocalSpeechRuntimeState: {
      type: "string",
      enum: ["stopped", "standby", "loading", "loaded", "error"],
    },
    LocalSpeechRequestedDevice: {
      type: "string",
      enum: ["gpu", "cpu"],
    },
    LocalSpeechEffectiveDevice: {
      type: "string",
      enum: ["cuda", "metal", "vulkan", "directml", "cpu"],
    },
    LocalSpeechFallbackReason: {
      type: "string",
      enum: [
        "insufficient_vram",
        "insufficient_unified_memory",
        "memory_pressure_warn",
        "memory_pressure_critical",
        "driver_update_required",
        "vulkan_unavailable",
        "gpu_engine_unavailable",
        "gpu_unsupported_platform",
        "cpu_optimal_for_int8",
        "gpu_init_failed",
        "runtime_oom_fallback",
        "yielded_to_llm",
        "no_supported_gpu",
      ],
    },
    LocalSpeechDownloadProgress: {
      type: "object",
      additionalProperties: false,
      required: ["step", "done_bytes", "total_bytes", "bytes_per_second"],
      properties: {
        step: {
          enum: ["download", "verify"],
        },
        done_bytes: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        total_bytes: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        bytes_per_second: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        source: {
          type: "string",
          maxLength: 200,
        },
        connections: {
          type: "integer",
          minimum: 0,
          maximum: 64,
        },
      },
    },
    LocalSpeechError: {
      type: "object",
      additionalProperties: false,
      required: ["code", "message"],
      properties: {
        code: {
          type: "string",
          minLength: 1,
          maxLength: 128,
        },
        message: {
          type: "string",
          maxLength: 4000,
        },
      },
    },
    LocalSpeechConfig: {
      type: "object",
      additionalProperties: false,
      required: ["use_gpu", "keep_loaded_seconds", "language"],
      properties: {
        model_id: {
          $ref: "#/$defs/LocalSpeechModelId",
        },
        use_gpu: {
          type: "boolean",
        },
        keep_loaded_seconds: {
          type: "integer",
          minimum: -1,
          maximum: 86400,
        },
        language: {
          $ref: "#/$defs/LocalSpeechLanguage",
        },
      },
    },
    LocalSpeechModel: {
      type: "object",
      additionalProperties: false,
      required: [
        "id",
        "name",
        "engine",
        "languages",
        "language_count",
        "quality_rating",
        "license",
        "license_url",
        "disk_size_bytes",
        "vram_estimate_bytes",
        "ram_estimate_bytes",
        "gpu_supported",
        "state",
        "active",
      ],
      properties: {
        id: {
          $ref: "#/$defs/LocalSpeechModelId",
        },
        name: {
          type: "string",
          minLength: 1,
          maxLength: 200,
        },
        engine: {
          $ref: "#/$defs/LocalSpeechEngine",
        },
        languages: {
          type: "array",
          maxItems: 256,
          items: {
            type: "string",
            minLength: 1,
            maxLength: 32,
          },
        },
        language_count: {
          type: "integer",
          minimum: 0,
          maximum: 1000,
        },
        quality_rating: {
          $ref: "#/$defs/LocalSpeechQualityRating",
        },
        license: {
          type: "string",
          minLength: 1,
          maxLength: 128,
        },
        license_url: {
          type: "string",
          minLength: 1,
          maxLength: 2048,
        },
        commercial_notice: {
          type: "string",
          maxLength: 1000,
        },
        disk_size_bytes: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        vram_estimate_bytes: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        ram_estimate_bytes: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        gpu_supported: {
          type: "boolean",
        },
        state: {
          $ref: "#/$defs/LocalSpeechModelState",
        },
        active: {
          type: "boolean",
        },
        download: {
          $ref: "#/$defs/LocalSpeechDownloadProgress",
        },
        error: {
          $ref: "#/$defs/LocalSpeechError",
        },
      },
    },
    LocalSpeechRuntime: {
      type: "object",
      additionalProperties: false,
      required: [
        "running",
        "state",
        "requested_device",
        "vram_used_bytes",
        "ram_used_bytes",
        "keep_loaded_seconds",
        "active_sessions",
      ],
      properties: {
        running: {
          type: "boolean",
        },
        state: {
          $ref: "#/$defs/LocalSpeechRuntimeState",
        },
        active_model: {
          $ref: "#/$defs/LocalSpeechModelId",
        },
        engine: {
          $ref: "#/$defs/LocalSpeechEngine",
        },
        requested_device: {
          $ref: "#/$defs/LocalSpeechRequestedDevice",
        },
        effective_device: {
          $ref: "#/$defs/LocalSpeechEffectiveDevice",
        },
        fallback_reason: {
          $ref: "#/$defs/LocalSpeechFallbackReason",
        },
        fallback_detail: {
          type: "string",
          maxLength: 1000,
        },
        vram_used_bytes: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        ram_used_bytes: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        keep_loaded_seconds: {
          type: "integer",
          minimum: -1,
          maximum: 86400,
        },
        idle_remaining_seconds: {
          type: "integer",
          minimum: 0,
          maximum: 86400,
        },
        active_sessions: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        vad_detector: {
          type: "string",
          enum: ["silero", "rms_fallback", "unknown"],
        },
      },
    },
    LocalSpeechUnavailableReason: {
      type: "object",
      additionalProperties: false,
      required: ["code"],
      properties: {
        code: {
          enum: ["TOOL_NOT_INSTALLED", "SPEECH_UNSUPPORTED", "TOOL_FAILED"],
        },
        detail: {
          type: "string",
          maxLength: 4000,
        },
      },
    },
    LocalSpeechSnapshot: {
      type: "object",
      additionalProperties: false,
      required: ["available", "observed_at", "models"],
      properties: {
        remote: {
          type: "boolean",
          description: "The remote Kit host manages this deployment.",
        },
        available: {
          type: "boolean",
        },
        reason: {
          $ref: "#/$defs/LocalSpeechUnavailableReason",
        },
        observed_at: {
          $ref: "#/$defs/Timestamp",
        },
        tool_version: {
          type: "string",
          minLength: 1,
          maxLength: 64,
        },
        config: {
          $ref: "#/$defs/LocalSpeechConfig",
        },
        runtime: {
          $ref: "#/$defs/LocalSpeechRuntime",
        },
        models: {
          type: "array",
          maxItems: 64,
          items: {
            $ref: "#/$defs/LocalSpeechModel",
          },
        },
      },
    },
    LocalSpeechActionRefusalCode: {
      type: "string",
      enum: [
        "MODEL_UNKNOWN",
        "INVALID_STATE",
        "JOB_RUNNING",
        "DISK_INSUFFICIENT",
        "MEMORY_INSUFFICIENT",
        "PLATFORM_UNSUPPORTED",
        "DOWNLOAD_FAILED",
        "CHECKSUM_MISMATCH",
        "NETWORK_UNAVAILABLE",
        "ENGINE_START_FAILED",
        "MODEL_FILES_MISSING",
        "CANCELLED",
        "SPEECH_UNSUPPORTED",
        "TOOL_NOT_INSTALLED",
        "TOOL_FAILED",
        "UNKNOWN_ERROR",
      ],
    },
    LocalSpeechActionRefusal: {
      type: "object",
      additionalProperties: false,
      required: ["code"],
      properties: {
        code: {
          $ref: "#/$defs/LocalSpeechActionRefusalCode",
        },
        detail: {
          type: "string",
          maxLength: 4000,
        },
      },
    },
    LocalAsrTranscribeSegment: {
      type: "object",
      additionalProperties: false,
      required: ["start", "end", "text"],
      properties: {
        start: {
          type: "number",
          minimum: 0,
        },
        end: {
          type: "number",
          minimum: 0,
        },
        text: {
          type: "string",
          maxLength: 200000,
        },
      },
    },
    RunnerLocalSpeech: {
      description:
        "The Computer's local speech status. Sent after a runner.welcome whose service_features names local_voice_asr, after every speech change, and at most every 2 seconds while a download or load runs.",
      type: "object",
      additionalProperties: false,
      required: [
        "type",
        "protocol_version",
        "runner_id",
        "sent_at",
        "revision",
        "local_speech",
      ],
      properties: {
        type: {
          const: "runner.local_speech",
        },
        protocol_version: {
          $ref: "#/$defs/ProtocolVersion",
        },
        runner_id: {
          $ref: "#/$defs/Id",
        },
        sent_at: {
          $ref: "#/$defs/Timestamp",
        },
        revision: {
          $ref: "#/$defs/PositiveInteger",
        },
        local_speech: {
          $ref: "#/$defs/LocalSpeechSnapshot",
        },
      },
    },
    CapabilityLocalSpeechActionExecute: {
      description:
        "Ask the Computer to act on its localmodels speech library or runtime configuration.",
      type: "object",
      unevaluatedProperties: false,
      allOf: [
        {
          $ref: "#/$defs/LocalSkillCommandIdentity",
        },
        {
          type: "object",
          required: ["type", "kind", "action"],
          properties: {
            type: {
              const: "execute",
            },
            kind: {
              const: "local_speech_action",
            },
            action: {
              enum: [
                "download",
                "cancel",
                "remove",
                "load",
                "unload",
                "configure",
                "refresh",
              ],
            },
            model_id: {
              $ref: "#/$defs/LocalSpeechModelId",
            },
            use_gpu: {
              type: "boolean",
            },
            keep_loaded_seconds: {
              type: "integer",
              minimum: -1,
              maximum: 86400,
            },
            language: {
              $ref: "#/$defs/LocalSpeechLanguage",
            },
            include_gpu_engine: {
              type: "boolean",
            },
          },
        },
      ],
    },
    CapabilityLocalSpeechActionAccepted: {
      description:
        "The Computer started the local speech action or queued a refresh.",
      type: "object",
      unevaluatedProperties: false,
      allOf: [
        {
          $ref: "#/$defs/LocalSkillCommandIdentity",
        },
        {
          type: "object",
          required: ["type", "kind", "action", "outcome"],
          properties: {
            type: {
              const: "executed",
            },
            kind: {
              const: "local_speech_action",
            },
            action: {
              enum: [
                "download",
                "cancel",
                "remove",
                "load",
                "unload",
                "configure",
                "refresh",
              ],
            },
            model_id: {
              $ref: "#/$defs/LocalSpeechModelId",
            },
            outcome: {
              const: "accepted",
            },
          },
        },
      ],
    },
    CapabilityLocalSpeechActionRefused: {
      description: "The Computer refused the local speech action.",
      type: "object",
      unevaluatedProperties: false,
      allOf: [
        {
          $ref: "#/$defs/LocalSkillCommandIdentity",
        },
        {
          type: "object",
          required: ["type", "kind", "action", "refusal", "outcome"],
          properties: {
            type: {
              const: "executed",
            },
            kind: {
              const: "local_speech_action",
            },
            action: {
              enum: [
                "download",
                "cancel",
                "remove",
                "load",
                "unload",
                "configure",
                "refresh",
              ],
            },
            model_id: {
              $ref: "#/$defs/LocalSpeechModelId",
            },
            refusal: {
              $ref: "#/$defs/LocalSpeechActionRefusal",
            },
            outcome: {
              const: "refused",
            },
          },
        },
      ],
    },
    CapabilityLocalAsrTranscribeExecute: {
      description:
        "Relay one 16 kHz mono PCM WAV segment to the Computer's localmodels speech sidecar for transcription.",
      type: "object",
      unevaluatedProperties: false,
      allOf: [
        {
          $ref: "#/$defs/LocalSkillCommandIdentity",
        },
        {
          type: "object",
          required: ["type", "kind", "audio_wav_base64"],
          properties: {
            type: {
              const: "execute",
            },
            kind: {
              const: "local_asr_transcribe",
            },
            model_id: {
              $ref: "#/$defs/LocalSpeechModelId",
            },
            language: {
              $ref: "#/$defs/LocalSpeechLanguage",
            },
            spoken_languages: {
              type: "array",
              maxItems: 8,
              items: {
                $ref: "#/$defs/LocalSpokenLanguage",
              },
            },
            custom_vocabulary: {
              type: "array",
              maxItems: 200,
              items: {
                type: "string",
                minLength: 1,
                maxLength: 64,
              },
            },
            use_gpu: {
              type: "boolean",
            },
            keep_loaded_seconds: {
              type: "integer",
              minimum: -1,
              maximum: 86400,
            },
            is_final: {
              type: "boolean",
              description:
                "True for finals, false for previews. Presence negotiates loop feedback with this Agent.",
            },
            audio_wav_base64: {
              type: "string",
              minLength: 1,
              maxLength: 3145728,
            },
          },
        },
      ],
    },
    CapabilityLocalAsrTranscribeSucceeded: {
      description:
        "Transcription result returned from the Computer's local speech sidecar.",
      type: "object",
      unevaluatedProperties: false,
      allOf: [
        {
          $ref: "#/$defs/LocalSkillCommandIdentity",
        },
        {
          type: "object",
          required: [
            "type",
            "kind",
            "outcome",
            "text",
            "model",
            "requested_device",
          ],
          properties: {
            type: {
              const: "executed",
            },
            kind: {
              const: "local_asr_transcribe",
            },
            outcome: {
              const: "succeeded",
            },
            text: {
              type: "string",
              maxLength: 200000,
            },
            loop_detected: {
              type: "boolean",
              description:
                "A guarded preview needs a fresh final decode. Only send to Agents that supplied is_final.",
            },
            language: {
              type: "string",
              maxLength: 32,
            },
            duration: {
              type: "number",
              minimum: 0,
            },
            model: {
              type: "string",
              minLength: 1,
              maxLength: 160,
            },
            requested_device: {
              $ref: "#/$defs/LocalSpeechRequestedDevice",
            },
            effective_device: {
              $ref: "#/$defs/LocalSpeechEffectiveDevice",
            },
            fallback_reason: {
              $ref: "#/$defs/LocalSpeechFallbackReason",
            },
            segments: {
              type: "array",
              maxItems: 1000,
              items: {
                $ref: "#/$defs/LocalAsrTranscribeSegment",
              },
            },
          },
        },
      ],
    },
    CapabilityLocalAsrTranscribeFailed: {
      description: "Local ASR transcription failed on the Computer.",
      type: "object",
      unevaluatedProperties: false,
      allOf: [
        {
          $ref: "#/$defs/LocalSkillCommandIdentity",
        },
        {
          type: "object",
          required: ["type", "kind", "outcome", "error_code"],
          properties: {
            type: {
              const: "executed",
            },
            kind: {
              const: "local_asr_transcribe",
            },
            outcome: {
              const: "failed",
            },
            error_code: {
              type: "string",
              minLength: 1,
              maxLength: 128,
            },
            error_message: {
              type: "string",
              maxLength: 4000,
            },
            retryable: {
              type: "boolean",
            },
          },
        },
      ],
    },
    LocalTtsModelId: {
      type: "string",
      pattern: "^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$",
    },
    LocalTtsVoiceId: {
      type: "string",
      pattern: "^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$",
    },
    LocalTtsResponseFormat: {
      type: "string",
      enum: ["wav", "pcm"],
    },
    LocalTtsFallbackReason: {
      type: "string",
      enum: [
        "insufficient_vram",
        "insufficient_unified_memory",
        "memory_pressure_warn",
        "memory_pressure_critical",
        "driver_update_required",
        "vulkan_unavailable",
        "gpu_engine_unavailable",
        "gpu_unsupported_platform",
        "cpu_optimal_for_int8",
        "gpu_init_failed",
        "runtime_oom_fallback",
        "yielded_to_llm",
        "yielded_to_stt",
        "no_supported_gpu",
      ],
    },
    LocalTtsVoice: {
      type: "object",
      additionalProperties: false,
      required: ["id", "name"],
      properties: {
        id: {
          $ref: "#/$defs/LocalTtsVoiceId",
        },
        name: {
          type: "string",
          minLength: 1,
          maxLength: 200,
        },
        language: {
          type: "string",
          maxLength: 32,
        },
        gender: {
          type: "string",
          maxLength: 32,
        },
        is_clone: {
          type: "boolean",
        },
      },
    },
    LocalTtsConfig: {
      type: "object",
      additionalProperties: false,
      required: [
        "speed",
        "response_format",
        "use_gpu",
        "keep_loaded_seconds",
        "language",
      ],
      properties: {
        model_id: {
          $ref: "#/$defs/LocalTtsModelId",
        },
        voice: {
          $ref: "#/$defs/LocalTtsVoiceId",
        },
        speed: {
          type: "number",
          minimum: 0.5,
          maximum: 2,
        },
        response_format: {
          $ref: "#/$defs/LocalTtsResponseFormat",
        },
        use_gpu: {
          type: "boolean",
        },
        keep_loaded_seconds: {
          type: "integer",
          minimum: -1,
          maximum: 86400,
        },
        language: {
          $ref: "#/$defs/LocalSpeechLanguage",
        },
      },
    },
    LocalTtsModel: {
      type: "object",
      additionalProperties: false,
      required: [
        "id",
        "name",
        "engine",
        "languages",
        "language_count",
        "license",
        "license_url",
        "disk_size_bytes",
        "vram_estimate_bytes",
        "ram_estimate_bytes",
        "gpu_supported",
        "state",
        "active",
      ],
      properties: {
        id: {
          $ref: "#/$defs/LocalTtsModelId",
        },
        name: {
          type: "string",
          minLength: 1,
          maxLength: 200,
        },
        engine: {
          type: "string",
          minLength: 1,
          maxLength: 64,
        },
        languages: {
          type: "array",
          maxItems: 256,
          items: {
            type: "string",
            minLength: 1,
            maxLength: 32,
          },
        },
        language_count: {
          type: "integer",
          minimum: 0,
          maximum: 1000,
        },
        license: {
          type: "string",
          minLength: 1,
          maxLength: 128,
        },
        license_url: {
          type: "string",
          minLength: 1,
          maxLength: 2048,
        },
        commercial_notice: {
          type: "string",
          maxLength: 1000,
        },
        opt_in_only: {
          type: "boolean",
        },
        disk_size_bytes: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        vram_estimate_bytes: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        ram_estimate_bytes: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        gpu_supported: {
          type: "boolean",
        },
        streaming: {
          type: "boolean",
        },
        sample_rate: {
          type: "integer",
          minimum: 8000,
          maximum: 192000,
        },
        supports_clone: {
          type: "boolean",
        },
        default_voice: {
          $ref: "#/$defs/LocalTtsVoiceId",
        },
        voice_count: {
          type: "integer",
          minimum: 0,
          maximum: 10000,
        },
        voices: {
          type: "array",
          maxItems: 256,
          items: {
            $ref: "#/$defs/LocalTtsVoice",
          },
        },
        state: {
          $ref: "#/$defs/LocalSpeechModelState",
        },
        active: {
          type: "boolean",
        },
        download: {
          $ref: "#/$defs/LocalSpeechDownloadProgress",
        },
        error: {
          $ref: "#/$defs/LocalSpeechError",
        },
      },
    },
    LocalTtsRuntime: {
      type: "object",
      additionalProperties: false,
      required: [
        "running",
        "state",
        "requested_device",
        "vram_used_bytes",
        "ram_used_bytes",
        "keep_loaded_seconds",
        "active_sessions",
      ],
      properties: {
        running: {
          type: "boolean",
        },
        state: {
          $ref: "#/$defs/LocalSpeechRuntimeState",
        },
        active_model: {
          $ref: "#/$defs/LocalTtsModelId",
        },
        default_voice: {
          $ref: "#/$defs/LocalTtsVoiceId",
        },
        engine: {
          type: "string",
          minLength: 1,
          maxLength: 64,
        },
        requested_device: {
          $ref: "#/$defs/LocalSpeechRequestedDevice",
        },
        effective_device: {
          $ref: "#/$defs/LocalSpeechEffectiveDevice",
        },
        fallback_reason: {
          $ref: "#/$defs/LocalTtsFallbackReason",
        },
        fallback_detail: {
          type: "string",
          maxLength: 1000,
        },
        vram_used_bytes: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        ram_used_bytes: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        keep_loaded_seconds: {
          type: "integer",
          minimum: -1,
          maximum: 86400,
        },
        idle_remaining_seconds: {
          type: "integer",
          minimum: 0,
          maximum: 86400,
        },
        active_sessions: {
          $ref: "#/$defs/NonNegativeInteger",
        },
      },
    },
    LocalTtsUnavailableReason: {
      type: "object",
      additionalProperties: false,
      required: ["code"],
      properties: {
        code: {
          enum: ["TOOL_NOT_INSTALLED", "TTS_UNSUPPORTED", "TOOL_FAILED"],
        },
        detail: {
          type: "string",
          maxLength: 4000,
        },
      },
    },
    LocalTtsSnapshot: {
      type: "object",
      additionalProperties: false,
      required: ["available", "observed_at", "models"],
      properties: {
        remote: {
          type: "boolean",
          description: "The remote Kit host manages this deployment.",
        },
        available: {
          type: "boolean",
        },
        reason: {
          $ref: "#/$defs/LocalTtsUnavailableReason",
        },
        observed_at: {
          $ref: "#/$defs/Timestamp",
        },
        tool_version: {
          type: "string",
          minLength: 1,
          maxLength: 64,
        },
        config: {
          $ref: "#/$defs/LocalTtsConfig",
        },
        runtime: {
          $ref: "#/$defs/LocalTtsRuntime",
        },
        models: {
          type: "array",
          maxItems: 64,
          items: {
            $ref: "#/$defs/LocalTtsModel",
          },
        },
      },
    },
    LocalTtsActionRefusalCode: {
      type: "string",
      enum: [
        "MODEL_UNKNOWN",
        "VOICE_UNKNOWN",
        "INVALID_STATE",
        "JOB_RUNNING",
        "DISK_INSUFFICIENT",
        "MEMORY_INSUFFICIENT",
        "PLATFORM_UNSUPPORTED",
        "DOWNLOAD_FAILED",
        "CHECKSUM_MISMATCH",
        "NETWORK_UNAVAILABLE",
        "ENGINE_START_FAILED",
        "MODEL_FILES_MISSING",
        "CANCELLED",
        "TTS_UNSUPPORTED",
        "TOOL_NOT_INSTALLED",
        "TOOL_FAILED",
        "UNKNOWN_ERROR",
      ],
    },
    LocalTtsActionRefusal: {
      type: "object",
      additionalProperties: false,
      required: ["code"],
      properties: {
        code: {
          $ref: "#/$defs/LocalTtsActionRefusalCode",
        },
        detail: {
          type: "string",
          maxLength: 4000,
        },
      },
    },
    RunnerLocalTts: {
      description:
        "The Computer's local TTS status. Sent after a runner.welcome whose service_features names local_voice_tts, after every TTS change, and at most every 2 seconds while a download or load runs.",
      type: "object",
      additionalProperties: false,
      required: [
        "type",
        "protocol_version",
        "runner_id",
        "sent_at",
        "revision",
        "local_tts",
      ],
      properties: {
        type: {
          const: "runner.local_tts",
        },
        protocol_version: {
          $ref: "#/$defs/ProtocolVersion",
        },
        runner_id: {
          $ref: "#/$defs/Id",
        },
        sent_at: {
          $ref: "#/$defs/Timestamp",
        },
        revision: {
          $ref: "#/$defs/PositiveInteger",
        },
        local_tts: {
          $ref: "#/$defs/LocalTtsSnapshot",
        },
      },
    },
    CapabilityLocalTtsActionExecute: {
      description:
        "Ask the Computer to act on its localmodels tts library or runtime configuration.",
      type: "object",
      unevaluatedProperties: false,
      allOf: [
        {
          $ref: "#/$defs/LocalSkillCommandIdentity",
        },
        {
          type: "object",
          required: ["type", "kind", "action"],
          properties: {
            type: {
              const: "execute",
            },
            kind: {
              const: "local_tts_action",
            },
            action: {
              enum: [
                "download",
                "cancel",
                "remove",
                "load",
                "unload",
                "configure",
                "refresh",
              ],
            },
            model_id: {
              $ref: "#/$defs/LocalTtsModelId",
            },
            voice: {
              $ref: "#/$defs/LocalTtsVoiceId",
            },
            speed: {
              type: "number",
              minimum: 0.5,
              maximum: 2,
            },
            response_format: {
              $ref: "#/$defs/LocalTtsResponseFormat",
            },
            use_gpu: {
              type: "boolean",
            },
            keep_loaded_seconds: {
              type: "integer",
              minimum: -1,
              maximum: 86400,
            },
            language: {
              $ref: "#/$defs/LocalSpeechLanguage",
            },
            include_gpu_engine: {
              type: "boolean",
            },
          },
        },
      ],
    },
    CapabilityLocalTtsActionAccepted: {
      description:
        "The Computer started the local TTS action or queued a refresh.",
      type: "object",
      unevaluatedProperties: false,
      allOf: [
        {
          $ref: "#/$defs/LocalSkillCommandIdentity",
        },
        {
          type: "object",
          required: ["type", "kind", "action", "outcome"],
          properties: {
            type: {
              const: "executed",
            },
            kind: {
              const: "local_tts_action",
            },
            action: {
              enum: [
                "download",
                "cancel",
                "remove",
                "load",
                "unload",
                "configure",
                "refresh",
              ],
            },
            model_id: {
              $ref: "#/$defs/LocalTtsModelId",
            },
            outcome: {
              const: "accepted",
            },
          },
        },
      ],
    },
    CapabilityLocalTtsActionRefused: {
      description: "The Computer refused the local TTS action.",
      type: "object",
      unevaluatedProperties: false,
      allOf: [
        {
          $ref: "#/$defs/LocalSkillCommandIdentity",
        },
        {
          type: "object",
          required: ["type", "kind", "action", "refusal", "outcome"],
          properties: {
            type: {
              const: "executed",
            },
            kind: {
              const: "local_tts_action",
            },
            action: {
              enum: [
                "download",
                "cancel",
                "remove",
                "load",
                "unload",
                "configure",
                "refresh",
              ],
            },
            model_id: {
              $ref: "#/$defs/LocalTtsModelId",
            },
            refusal: {
              $ref: "#/$defs/LocalTtsActionRefusal",
            },
            outcome: {
              const: "refused",
            },
          },
        },
      ],
    },
    CapabilityLocalTtsSynthesizeExecute: {
      description:
        "Relay one text synthesis request to the Computer's localmodels tts sidecar.",
      type: "object",
      unevaluatedProperties: false,
      allOf: [
        {
          $ref: "#/$defs/LocalSkillCommandIdentity",
        },
        {
          type: "object",
          required: ["type", "kind", "input"],
          properties: {
            type: {
              const: "execute",
            },
            kind: {
              const: "local_tts_synthesize",
            },
            input: {
              type: "string",
              minLength: 1,
              maxLength: 4096,
            },
            model_id: {
              $ref: "#/$defs/LocalTtsModelId",
            },
            voice: {
              $ref: "#/$defs/LocalTtsVoiceId",
            },
            reference_audio_path: {
              type: "string",
              minLength: 1,
              maxLength: 4096,
            },
            speed: {
              type: "number",
              minimum: 0.5,
              maximum: 2,
            },
            response_format: {
              $ref: "#/$defs/LocalTtsResponseFormat",
            },
            use_gpu: {
              type: "boolean",
            },
            keep_loaded_seconds: {
              type: "integer",
              minimum: -1,
              maximum: 86400,
            },
            instructions: {
              type: "string",
              maxLength: 1000,
            },
            context_id: {
              type: "string",
              minLength: 1,
              maxLength: 128,
            },
          },
        },
      ],
    },
    CapabilityLocalTtsSynthesizeSucceeded: {
      description:
        "Synthesized speech audio returned from the Computer's local TTS sidecar.",
      type: "object",
      unevaluatedProperties: false,
      allOf: [
        {
          $ref: "#/$defs/LocalSkillCommandIdentity",
        },
        {
          type: "object",
          required: [
            "type",
            "kind",
            "outcome",
            "audio_wav_base64",
            "content_type",
            "sample_rate",
            "duration_seconds",
            "model",
            "voice",
            "requested_device",
          ],
          properties: {
            type: {
              const: "executed",
            },
            kind: {
              const: "local_tts_synthesize",
            },
            outcome: {
              const: "succeeded",
            },
            audio_wav_base64: {
              type: "string",
              minLength: 1,
              maxLength: 3600000,
            },
            content_type: {
              type: "string",
              minLength: 1,
              maxLength: 64,
            },
            sample_rate: {
              type: "integer",
              minimum: 8000,
              maximum: 192000,
            },
            duration_seconds: {
              type: "number",
              minimum: 0,
            },
            model: {
              type: "string",
              minLength: 1,
              maxLength: 160,
            },
            voice: {
              type: "string",
              minLength: 1,
              maxLength: 200,
            },
            requested_device: {
              $ref: "#/$defs/LocalSpeechRequestedDevice",
            },
            effective_device: {
              $ref: "#/$defs/LocalSpeechEffectiveDevice",
            },
            fallback_reason: {
              $ref: "#/$defs/LocalTtsFallbackReason",
            },
          },
        },
      ],
    },
    CapabilityLocalTtsSynthesizeFailed: {
      description: "Local TTS synthesis failed on the Computer.",
      type: "object",
      unevaluatedProperties: false,
      allOf: [
        {
          $ref: "#/$defs/LocalSkillCommandIdentity",
        },
        {
          type: "object",
          required: ["type", "kind", "outcome", "error_code"],
          properties: {
            type: {
              const: "executed",
            },
            kind: {
              const: "local_tts_synthesize",
            },
            outcome: {
              const: "failed",
            },
            error_code: {
              type: "string",
              minLength: 1,
              maxLength: 128,
            },
            error_message: {
              type: "string",
              maxLength: 4000,
            },
            retryable: {
              type: "boolean",
            },
          },
        },
      ],
    },
    CapabilityLocalTtsStreamExecute: {
      description:
        "Relay one streaming PCM synthesis request to the Computer's localmodels tts sidecar.",
      type: "object",
      unevaluatedProperties: false,
      allOf: [
        {
          $ref: "#/$defs/LocalSkillCommandIdentity",
        },
        {
          type: "object",
          required: ["type", "kind", "input"],
          properties: {
            type: {
              const: "execute",
            },
            kind: {
              const: "local_tts_stream",
            },
            input: {
              type: "string",
              minLength: 1,
              maxLength: 16000,
            },
            model_id: {
              $ref: "#/$defs/LocalTtsModelId",
            },
            voice: {
              $ref: "#/$defs/LocalTtsVoiceId",
            },
            speed: {
              type: "number",
              minimum: 0.5,
              maximum: 2,
            },
            use_gpu: {
              type: "boolean",
            },
            keep_loaded_seconds: {
              type: "integer",
              minimum: -1,
              maximum: 86400,
            },
            instructions: {
              type: "string",
              maxLength: 1000,
            },
            context_id: {
              type: "string",
              minLength: 1,
              maxLength: 128,
            },
          },
        },
      ],
    },
    CapabilityLocalTtsStreamChunk: {
      description:
        "One streamed mono 16-bit little-endian PCM audio chunk emitted during local_tts_stream execution.",
      type: "object",
      unevaluatedProperties: false,
      allOf: [
        {
          $ref: "#/$defs/LocalSkillCommandIdentity",
        },
        {
          type: "object",
          required: ["type", "seq", "sample_rate", "pcm_base64"],
          properties: {
            type: {
              const: "local_tts.stream_chunk",
            },
            seq: {
              type: "integer",
              minimum: 0,
            },
            sample_rate: {
              type: "integer",
              minimum: 8000,
              maximum: 192000,
            },
            pcm_base64: {
              type: "string",
              minLength: 1,
              maxLength: 262144,
            },
            model: {
              type: "string",
              minLength: 1,
              maxLength: 160,
            },
            voice: {
              type: "string",
              minLength: 1,
              maxLength: 200,
            },
            requested_device: {
              $ref: "#/$defs/LocalSpeechRequestedDevice",
            },
            effective_device: {
              $ref: "#/$defs/LocalSpeechEffectiveDevice",
            },
            fallback_reason: {
              $ref: "#/$defs/LocalTtsFallbackReason",
            },
          },
        },
      ],
    },
    CapabilityLocalTtsStreamSucceeded: {
      description:
        "Terminal success frame after all PCM chunks of a local_tts_stream command have been emitted.",
      type: "object",
      unevaluatedProperties: false,
      allOf: [
        {
          $ref: "#/$defs/LocalSkillCommandIdentity",
        },
        {
          type: "object",
          required: [
            "type",
            "kind",
            "outcome",
            "sample_rate",
            "total_bytes",
            "chunk_count",
            "duration_seconds",
            "model",
            "voice",
            "requested_device",
          ],
          properties: {
            type: {
              const: "executed",
            },
            kind: {
              const: "local_tts_stream",
            },
            outcome: {
              const: "succeeded",
            },
            sample_rate: {
              type: "integer",
              minimum: 8000,
              maximum: 192000,
            },
            total_bytes: {
              type: "integer",
              minimum: 0,
            },
            chunk_count: {
              type: "integer",
              minimum: 0,
            },
            duration_seconds: {
              type: "number",
              minimum: 0,
            },
            model: {
              type: "string",
              minLength: 1,
              maxLength: 160,
            },
            voice: {
              type: "string",
              minLength: 1,
              maxLength: 200,
            },
            requested_device: {
              $ref: "#/$defs/LocalSpeechRequestedDevice",
            },
            effective_device: {
              $ref: "#/$defs/LocalSpeechEffectiveDevice",
            },
            fallback_reason: {
              $ref: "#/$defs/LocalTtsFallbackReason",
            },
          },
        },
      ],
    },
    CapabilityLocalTtsStreamFailed: {
      description:
        "Terminal failure frame for a local_tts_stream command on the Computer.",
      type: "object",
      unevaluatedProperties: false,
      allOf: [
        {
          $ref: "#/$defs/LocalSkillCommandIdentity",
        },
        {
          type: "object",
          required: ["type", "kind", "outcome", "error_code"],
          properties: {
            type: {
              const: "executed",
            },
            kind: {
              const: "local_tts_stream",
            },
            outcome: {
              const: "failed",
            },
            error_code: {
              type: "string",
              minLength: 1,
              maxLength: 128,
            },
            error_message: {
              type: "string",
              maxLength: 4000,
            },
            retryable: {
              type: "boolean",
            },
          },
        },
      ],
    },
    RunnerHello: {
      type: "object",
      additionalProperties: false,
      required: [
        "type",
        "protocol_version",
        "runner_id",
        "connection_nonce",
        "sent_at",
        "runtimes",
        "runtime_diagnostics",
        "workspace_grants",
        "agent_runners",
        "active_operations",
        "daemon_version",
        "platform",
        "daemon_identity",
        "runtime_registrations",
        "capabilities",
      ],
      properties: {
        type: {
          const: "runner.hello",
        },
        protocol_version: {
          $ref: "#/$defs/ProtocolVersion",
        },
        daemon_version: {
          type: "string",
          minLength: 1,
          maxLength: 80,
        },
        platform: {
          enum: ["darwin", "linux", "win32"],
        },
        runner_id: {
          $ref: "#/$defs/Id",
        },
        display_name: {
          type: "string",
          minLength: 1,
          maxLength: 120,
        },
        connection_nonce: {
          $ref: "#/$defs/Id",
        },
        daemon_identity: {
          type: "object",
          additionalProperties: false,
          required: ["daemon_id", "public_key", "identity_version", "proof"],
          properties: {
            daemon_id: {
              type: "string",
              pattern: "^[A-Za-z0-9_-]{43}$",
            },
            public_key: {
              type: "string",
              contentEncoding: "base64",
              minLength: 44,
              maxLength: 44,
            },
            identity_version: {
              type: "integer",
              minimum: 1,
              maximum: 9007199254740991,
            },
            proof: {
              type: "string",
              contentEncoding: "base64",
              minLength: 88,
              maxLength: 88,
            },
          },
        },
        runtime_registrations: {
          type: "array",
          maxItems: 256,
          items: {
            $ref: "#/$defs/RuntimeRegistrationObservation",
          },
        },
        sent_at: {
          $ref: "#/$defs/Timestamp",
        },
        capacity: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          description:
            "Deprecated. Older Computers can report a locally enforced Operation limit. The gateway schedules by model endpoint.",
        },
        runtimes: {
          type: "array",
          minItems: 0,
          uniqueItems: true,
          items: {
            enum: [
              "codex",
              "claude",
              "pi",
              "antigravity",
              "gemini",
              "cursor",
              "opencode",
              "hermes",
              "dsh",
              "acp",
            ],
          },
        },
        runtime_diagnostics: {
          $ref: "#/$defs/RuntimeDiagnostics",
        },
        capabilities: {
          type: "array",
          uniqueItems: true,
          items: {
            $ref: "#/$defs/RunnerCapability",
          },
        },
        workspace_grants: {
          type: "array",
          items: {
            $ref: "#/$defs/WorkspaceGrant",
          },
        },
        agent_runners: {
          type: "array",
          items: {
            $ref: "#/$defs/AgentRunnerSnapshot",
          },
        },
        active_operations: {
          type: "array",
          items: {
            $ref: "#/$defs/ActiveOperation",
          },
        },
      },
    },
    RuntimeRegistrationSnapshot: {
      type: "object",
      additionalProperties: false,
      required: [
        "type",
        "protocol_version",
        "command_id",
        "runner_id",
        "connection_epoch",
        "registrations",
      ],
      properties: {
        type: {
          const: "runtime.registration.snapshot",
        },
        protocol_version: {
          $ref: "#/$defs/ProtocolVersion",
        },
        command_id: {
          $ref: "#/$defs/Id",
        },
        runner_id: {
          $ref: "#/$defs/Id",
        },
        connection_epoch: {
          $ref: "#/$defs/PositiveInteger",
        },
        registrations: {
          type: "array",
          maxItems: 256,
          items: {
            $ref: "#/$defs/RuntimeRegistration",
          },
        },
      },
    },
    RuntimeRegistrationObserved: {
      type: "object",
      additionalProperties: false,
      required: [
        "type",
        "protocol_version",
        "command_id",
        "runner_id",
        "connection_epoch",
        "observed_count",
      ],
      properties: {
        type: {
          const: "runtime.registration.observed",
        },
        protocol_version: {
          $ref: "#/$defs/ProtocolVersion",
        },
        command_id: {
          $ref: "#/$defs/Id",
        },
        runner_id: {
          $ref: "#/$defs/Id",
        },
        connection_epoch: {
          $ref: "#/$defs/PositiveInteger",
        },
        observed_count: {
          type: "integer",
          minimum: 0,
          maximum: 256,
        },
      },
    },
    RunnerHeartbeat: {
      type: "object",
      additionalProperties: false,
      required: [
        "type",
        "protocol_version",
        "runner_id",
        "sent_at",
        "active_operation_ids",
      ],
      properties: {
        type: {
          const: "runner.heartbeat",
        },
        protocol_version: {
          $ref: "#/$defs/ProtocolVersion",
        },
        runner_id: {
          $ref: "#/$defs/Id",
        },
        sent_at: {
          $ref: "#/$defs/Timestamp",
        },
        active_operation_ids: {
          type: "array",
          uniqueItems: true,
          items: {
            $ref: "#/$defs/Id",
          },
        },
        managed_services: {
          $ref: "#/$defs/ManagedServices",
        },
        draining: {
          description:
            "Whether the Computer is temporarily holding new Run and model_invoke admissions (for example during an update drain fence). Sent only when runner.welcome service_features names runner_draining.",
          type: "boolean",
        },
        host_memory_pressure: {
          description:
            "Host kernel or OS memory pressure level sampled with zero forks on the Computer. Sent only when runner.welcome service_features names host_memory_pressure.",
          enum: ["normal", "warning", "critical"],
        },
        host_swap_used_bytes: {
          description:
            "Host swap or pagefile usage in bytes at heartbeat time. Sent only when runner.welcome service_features names host_memory_pressure.",
          type: "integer",
          minimum: 0,
          maximum: 9007199254740991,
        },
        host_ram_total_bytes: {
          description:
            "Total physical host RAM in bytes. Sent only when runner.welcome service_features names host_memory_pressure.",
          type: "integer",
          minimum: 0,
          maximum: 9007199254740991,
        },
        host_ram_available_bytes: {
          description:
            "Available or reclaimable host RAM in bytes at heartbeat time. Sent only when runner.welcome service_features names host_memory_pressure.",
          type: "integer",
          minimum: 0,
          maximum: 9007199254740991,
        },
        host_memory_pressure_policy: {
          description:
            "Effective host memory pressure staggering policy configured on the Computer. Sent only when runner.welcome service_features names host_memory_pressure_policy.",
          $ref: "#/$defs/HostMemoryPressurePolicy",
        },
        cli_tools_supported: {
          description:
            "Curated CLI tools control is available after runner.welcome advertises cli_tools.",
          type: "boolean",
        },
        dsh_extensions_supported: {
          description:
            "Whether this Computer positively advertises managed DeepSeek Harness extension control actions (dsh_extensions_*). Sent only when runner.welcome service_features advertises dsh_extensions.",
          type: "boolean",
        },
        mcp_tools_baseline_supported: {
          description:
            "Whether this Computer supports MCP tools/list baseline digest verification, extended relay identity metadata, and mcp_tools_baseline_* control actions. Sent only when runner.welcome service_features advertises mcp_tools_baseline.",
          type: "boolean",
        },
      },
    },
    RunnerRuntimeDiagnostics: {
      type: "object",
      additionalProperties: false,
      required: [
        "type",
        "protocol_version",
        "runner_id",
        "sent_at",
        "revision",
        "runtime_diagnostics",
      ],
      properties: {
        type: {
          const: "runner.runtime_diagnostics",
        },
        protocol_version: {
          $ref: "#/$defs/ProtocolVersion",
        },
        runner_id: {
          $ref: "#/$defs/Id",
        },
        sent_at: {
          $ref: "#/$defs/Timestamp",
        },
        revision: {
          $ref: "#/$defs/PositiveInteger",
        },
        runtime_diagnostics: {
          $ref: "#/$defs/RuntimeDiagnostics",
        },
        runtime_diagnostics_pending: {
          description:
            "Sent only when runner.welcome service_features advertises runtime_diagnostics_pending.",
          type: "boolean",
        },
        windows_git_bash: {
          description:
            "Whether this Windows Computer has a usable non-WSL Git Bash runtime for dual-shell Pi runs. Sent only when runner.welcome service_features advertises windows_git_bash.",
          type: "boolean",
        },
        active_operations: {
          description:
            "Active Operations withheld from runner.hello before runner.welcome negotiated dsh_runtime. Sent only when runner.welcome service_features advertises dsh_runtime.",
          type: "array",
          items: {
            $ref: "#/$defs/ActiveOperation",
          },
        },
        agent_runners: {
          description:
            "Retained Agent Runner snapshots withheld from runner.hello before runner.welcome negotiated dsh_runtime. Sent only when runner.welcome service_features advertises dsh_runtime.",
          type: "array",
          items: {
            $ref: "#/$defs/AgentRunnerSnapshot",
          },
        },
        cli_tools_supported: {
          description:
            "Curated CLI tools control is available after runner.welcome advertises cli_tools.",
          type: "boolean",
        },
        dsh_extensions_supported: {
          description:
            "Whether this Computer positively advertises managed DeepSeek Harness extension control actions (dsh_extensions_*). Sent only when runner.welcome service_features advertises dsh_extensions.",
          type: "boolean",
        },
        mcp_tools_baseline_supported: {
          description:
            "Whether this Computer supports MCP tools/list baseline digest verification, extended relay identity metadata, and mcp_tools_baseline_* control actions. Sent only when runner.welcome service_features advertises mcp_tools_baseline.",
          type: "boolean",
        },
        byok_display_name: {
          description:
            "Whether this Computer supports optional UI-only display_name on BYOK model-source commands and summaries. Sent only when runner.welcome service_features advertises byok_display_name.",
          type: "boolean",
        },
        plugin_inventory: {
          $ref: "#/$defs/PluginInventory",
        },
      },
    },
    RunnerHerdrEvent: {
      type: "object",
      additionalProperties: false,
      description:
        "One herdr agent pane that just became blocked, or finished work (working to idle or done), on this Computer. Sent once per pane state change while connected; nothing is resent after a reconnect.",
      required: ["type", "protocol_version", "runner_id", "sent_at", "event"],
      properties: {
        type: {
          const: "runner.herdr_event",
        },
        protocol_version: {
          $ref: "#/$defs/ProtocolVersion",
        },
        runner_id: {
          $ref: "#/$defs/Id",
        },
        sent_at: {
          $ref: "#/$defs/Timestamp",
        },
        event: {
          $ref: "#/$defs/HerdrAgentEvent",
        },
      },
    },
    HerdrAgentEvent: {
      type: "object",
      additionalProperties: false,
      required: ["kind", "pane_id", "state_change_seq"],
      properties: {
        kind: {
          enum: ["agent_blocked", "agent_finished"],
        },
        pane_id: {
          type: "string",
          minLength: 1,
          maxLength: 128,
        },
        state_change_seq: {
          description:
            "herdr's per-pane state change counter; with pane_id it names one state of one pane.",
          $ref: "#/$defs/NonNegativeInteger",
        },
        agent: {
          type: "string",
          maxLength: 120,
        },
        name: {
          type: "string",
          maxLength: 120,
        },
        cwd: {
          type: "string",
          maxLength: 4096,
        },
        title: {
          type: "string",
          maxLength: 500,
        },
        tail: {
          description:
            "The last lines of the pane, with obvious secrets redacted.",
          type: "string",
          maxLength: 8000,
        },
      },
    },
    RunnerHerdrCoreEvent: {
      type: "object",
      additionalProperties: false,
      description:
        "One herdr-core terminal state transition reported by the Computer when service_features includes herdr_core_v1.",
      required: ["type", "protocol_version", "runner_id", "sent_at", "event"],
      properties: {
        type: {
          const: "runner.herdr_core_event",
        },
        protocol_version: {
          $ref: "#/$defs/ProtocolVersion",
        },
        runner_id: {
          $ref: "#/$defs/Id",
        },
        sent_at: {
          $ref: "#/$defs/Timestamp",
        },
        event: {
          $ref: "#/$defs/HerdrCoreEvent",
        },
      },
    },
    HerdrCoreTerminalStatus: {
      type: "object",
      additionalProperties: false,
      required: ["state"],
      properties: {
        state: {
          enum: ["idle", "working", "done", "blocked", "error"],
        },
        kind: {
          description:
            "Optional OSC 7501 blocked kind (for example permission, question, or auth). Sent only when runner.welcome service_features names herdr_core_status_kind.",
          type: "string",
          maxLength: 64,
        },
        app: {
          type: "string",
          maxLength: 120,
        },
        msg: {
          description:
            "Optional OSC 7501 status message or block reason, with obvious secrets redacted on the Computer.",
          type: "string",
          maxLength: 2000,
        },
        progress: {
          type: "number",
          minimum: 0,
          maximum: 100,
        },
        title: {
          type: "string",
          maxLength: 500,
        },
      },
    },
    HerdrCoreEvent: {
      type: "object",
      additionalProperties: false,
      required: ["kind", "address", "turn", "status_ms"],
      properties: {
        kind: {
          enum: [
            "agent_blocked",
            "agent_finished",
            "agent_error",
            "terminal_changed",
          ],
        },
        address: {
          type: "string",
          minLength: 1,
          maxLength: 256,
        },
        machine: {
          type: "string",
          maxLength: 128,
        },
        turn: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        status_ms: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        status: {
          $ref: "#/$defs/HerdrCoreTerminalStatus",
        },
        name: {
          type: "string",
          maxLength: 256,
        },
        cwd: {
          type: "string",
          maxLength: 4096,
        },
        title: {
          type: "string",
          maxLength: 500,
        },
        template: {
          type: "string",
          maxLength: 120,
        },
        parent: {
          type: "string",
          maxLength: 256,
        },
        labels: {
          type: "object",
          maxProperties: 32,
          additionalProperties: {
            type: "string",
            maxLength: 256,
          },
        },
        tail: {
          description:
            "The last lines of the terminal, with obvious secrets redacted.",
          type: "string",
          maxLength: 8000,
        },
        suppress_phone_push: {
          description:
            "Optional flag set by the Local Computer's PhoneAlertGate when mobile push delivery should be suppressed while still syncing TeamHub state and Needs-You Inbox. Sent only when runner.welcome service_features names herdr_core_phone_alert_gate.",
          type: "boolean",
        },
      },
    },
    RunnerReconciled: {
      type: "object",
      additionalProperties: false,
      required: ["type", "protocol_version", "runner_id", "connection_epoch"],
      properties: {
        type: {
          const: "runner.reconciled",
        },
        protocol_version: {
          $ref: "#/$defs/ProtocolVersion",
        },
        runner_id: {
          $ref: "#/$defs/Id",
        },
        connection_epoch: {
          $ref: "#/$defs/PositiveInteger",
        },
      },
    },
    RunnerWelcome: {
      type: "object",
      additionalProperties: false,
      required: [
        "type",
        "protocol_version",
        "runner_id",
        "connection_id",
        "connection_epoch",
        "heartbeat_interval_ms",
        "reconcile_operation_ids",
      ],
      properties: {
        type: {
          const: "runner.welcome",
        },
        protocol_version: {
          $ref: "#/$defs/ProtocolVersion",
        },
        runner_id: {
          $ref: "#/$defs/Id",
        },
        connection_id: {
          $ref: "#/$defs/Id",
        },
        connection_epoch: {
          $ref: "#/$defs/PositiveInteger",
        },
        heartbeat_interval_ms: {
          type: "integer",
          minimum: 1000,
          maximum: 9007199254740991,
        },
        reconcile_operation_ids: {
          type: "array",
          uniqueItems: true,
          items: {
            $ref: "#/$defs/Id",
          },
        },
        target_release: {
          $ref: "#/$defs/ComputerTargetRelease",
        },
        context_content_url: {
          description:
            "Base URL the Computer fetches Context View manifests (views/<view_digest>) and files (files/<sha256>) from while this connection is current.",
          type: "string",
          minLength: 1,
          maxLength: 2048,
          pattern: "^https?://",
        },
        service_features: {
          description:
            "Runner behaviors this Agent Service accepts beyond the protocol 2 base. A Computer sends runner.local_models and runs execute with kind local_models only when the list names local_models. The service sends the field only to a Computer release that decodes it.",
          type: "array",
          uniqueItems: true,
          items: {
            $ref: "#/$defs/ServiceFeature",
          },
        },
      },
    },
    ComputerReleaseArchive: {
      type: "object",
      additionalProperties: false,
      required: ["sha256", "size"],
      properties: {
        sha256: {
          type: "string",
          pattern: "^[0-9a-f]{64}$",
        },
        size: {
          type: "integer",
          minimum: 1,
          maximum: 9007199254740991,
        },
      },
    },
    ComputerTargetRelease: {
      type: "object",
      additionalProperties: false,
      required: ["targets"],
      properties: {
        targets: {
          type: "object",
          propertyNames: {
            enum: [
              "darwin-arm64",
              "darwin-x64",
              "linux-arm64",
              "linux-x64",
              "win32-arm64",
              "win32-x64",
            ],
          },
          additionalProperties: {
            type: "object",
            additionalProperties: false,
            required: ["app", "deps"],
            properties: {
              app: {
                $ref: "#/$defs/ComputerReleaseArchive",
              },
              deps: {
                $ref: "#/$defs/ComputerReleaseArchive",
              },
            },
          },
        },
      },
    },
    RuntimeConfig: {
      type: "object",
      additionalProperties: false,
      required: ["type"],
      properties: {
        type: {
          enum: [
            "codex",
            "claude",
            "pi",
            "antigravity",
            "gemini",
            "cursor",
            "opencode",
            "hermes",
            "dsh",
            "acp",
          ],
        },
        model: {
          type: "string",
          minLength: 1,
          maxLength: 160,
        },
        reasoning_effort: {
          $ref: "#/$defs/ReasoningEffort",
        },
      },
    },
    AgentRunnerWireIdentity: {
      type: "object",
      required: [
        "protocol_version",
        "command_id",
        "runner_id",
        "tenant_id",
        "agent_id",
        "connection_epoch",
        "runner_revision",
      ],
      properties: {
        protocol_version: {
          $ref: "#/$defs/ProtocolVersion",
        },
        command_id: {
          $ref: "#/$defs/Id",
        },
        runner_id: {
          $ref: "#/$defs/Id",
        },
        tenant_id: {
          $ref: "#/$defs/Id",
        },
        registration_id: {
          $ref: "#/$defs/Id",
        },
        assignment_revision: {
          $ref: "#/$defs/PositiveInteger",
        },
        agent_id: {
          $ref: "#/$defs/Id",
        },
        connection_epoch: {
          $ref: "#/$defs/PositiveInteger",
        },
        runner_revision: {
          $ref: "#/$defs/PositiveInteger",
        },
      },
    },
    AgentRunnerEnsure: {
      type: "object",
      allOf: [
        {
          $ref: "#/$defs/AgentRunnerWireIdentity",
        },
        {
          type: "object",
          required: [
            "type",
            "runtime",
            "workspace_grant_id",
            "registration_id",
            "assignment_revision",
          ],
          properties: {
            type: {
              const: "agent_runner.ensure",
            },
            runtime: {
              $ref: "#/$defs/RuntimeConfig",
            },
            workspace_grant_id: {
              $ref: "#/$defs/Id",
            },
            registration_id: {
              $ref: "#/$defs/Id",
            },
            assignment_revision: {
              $ref: "#/$defs/PositiveInteger",
            },
          },
        },
      ],
      unevaluatedProperties: false,
    },
    AgentRunnerRemove: {
      type: "object",
      allOf: [
        {
          $ref: "#/$defs/AgentRunnerWireIdentity",
        },
        {
          type: "object",
          required: ["type"],
          properties: {
            type: {
              const: "agent_runner.remove",
            },
          },
        },
      ],
      unevaluatedProperties: false,
    },
    AgentRunnerReady: {
      type: "object",
      allOf: [
        {
          $ref: "#/$defs/AgentRunnerWireIdentity",
        },
        {
          type: "object",
          required: [
            "type",
            "state",
            "runner_pid",
            "registration_id",
            "assignment_revision",
          ],
          properties: {
            type: {
              const: "agent_runner.state",
            },
            runner_pid: {
              $ref: "#/$defs/PositiveInteger",
            },
            cli_credential: {
              $ref: "#/$defs/AgentCliCredentialReport",
            },
            registration_id: {
              $ref: "#/$defs/Id",
            },
            assignment_revision: {
              $ref: "#/$defs/PositiveInteger",
            },
            state: {
              const: "ready",
            },
          },
        },
      ],
      unevaluatedProperties: false,
    },
    AgentRunnerRemoved: {
      type: "object",
      allOf: [
        {
          $ref: "#/$defs/AgentRunnerWireIdentity",
        },
        {
          type: "object",
          required: ["type", "state"],
          properties: {
            type: {
              const: "agent_runner.state",
            },
            state: {
              const: "removed",
            },
          },
        },
      ],
      unevaluatedProperties: false,
    },
    AgentRunnerFailed: {
      type: "object",
      allOf: [
        {
          $ref: "#/$defs/AgentRunnerWireIdentity",
        },
        {
          type: "object",
          required: ["type", "state", "error"],
          properties: {
            type: {
              const: "agent_runner.state",
            },
            error: {
              $ref: "#/$defs/AgentRunnerError",
            },
            state: {
              const: "failed",
            },
          },
        },
      ],
      unevaluatedProperties: false,
    },
    AgentCliCredentialPut: {
      type: "object",
      allOf: [
        {
          $ref: "#/$defs/AgentRunnerWireIdentity",
        },
        {
          type: "object",
          required: [
            "type",
            "kind",
            "profile",
            "access_token",
            "registration_id",
            "assignment_revision",
          ],
          properties: {
            type: {
              const: "execute",
            },
            profile: {
              $ref: "#/$defs/AgentCliProfile",
            },
            access_token: {
              type: "string",
              pattern: "^th_agent_[A-Za-z0-9_-]{43}$",
            },
            registration_id: {
              $ref: "#/$defs/Id",
            },
            assignment_revision: {
              $ref: "#/$defs/PositiveInteger",
            },
            kind: {
              const: "cli_credential",
            },
          },
        },
      ],
      unevaluatedProperties: false,
    },
    AgentCliProfile: {
      type: "object",
      additionalProperties: false,
      required: ["url", "tenant_id", "agent_id"],
      properties: {
        url: {
          type: "string",
          pattern: "^https?://",
          maxLength: 2048,
        },
        tenant_id: {
          $ref: "#/$defs/Id",
        },
        agent_id: {
          $ref: "#/$defs/Id",
        },
      },
    },
    AgentCliCredentialReport: {
      description:
        "The CLI credential the Daemon stores for the Agent, without its token, and the Runtime Assignment it was installed for.",
      type: "object",
      additionalProperties: false,
      required: ["sha256", "assignment_revision", "profile"],
      properties: {
        sha256: {
          description:
            "SHA-256 of the token itself, the hash TeamHub records for it.",
          $ref: "#/$defs/Sha256",
        },
        assignment_revision: {
          $ref: "#/$defs/PositiveInteger",
        },
        profile: {
          $ref: "#/$defs/AgentCliProfile",
        },
      },
    },
    AgentCliCredentialStored: {
      type: "object",
      allOf: [
        {
          $ref: "#/$defs/AgentRunnerWireIdentity",
        },
        {
          type: "object",
          required: [
            "type",
            "kind",
            "sha256",
            "registration_id",
            "assignment_revision",
            "outcome",
          ],
          properties: {
            type: {
              const: "executed",
            },
            sha256: {
              description: "SHA-256 of the stored token itself.",
              $ref: "#/$defs/Sha256",
            },
            registration_id: {
              $ref: "#/$defs/Id",
            },
            assignment_revision: {
              $ref: "#/$defs/PositiveInteger",
            },
            kind: {
              const: "cli_credential",
            },
            outcome: {
              const: "succeeded",
            },
          },
        },
      ],
      unevaluatedProperties: false,
    },
    AgentCliCredentialFailed: {
      type: "object",
      allOf: [
        {
          $ref: "#/$defs/AgentRunnerWireIdentity",
        },
        {
          type: "object",
          required: [
            "type",
            "kind",
            "error",
            "registration_id",
            "assignment_revision",
            "outcome",
          ],
          properties: {
            type: {
              const: "executed",
            },
            error: {
              $ref: "#/$defs/AgentRunnerError",
            },
            registration_id: {
              $ref: "#/$defs/Id",
            },
            assignment_revision: {
              $ref: "#/$defs/PositiveInteger",
            },
            kind: {
              const: "cli_credential",
            },
            outcome: {
              const: "failed",
            },
          },
        },
      ],
      unevaluatedProperties: false,
    },
    AgentRunnerError: {
      type: "object",
      additionalProperties: false,
      required: ["code", "message", "retryable"],
      properties: {
        code: {
          $ref: "#/$defs/Id",
        },
        message: {
          type: "string",
          minLength: 1,
          maxLength: 4000,
        },
        retryable: {
          type: "boolean",
        },
      },
    },
    AgentRunnerSnapshot: {
      oneOf: [
        {
          type: "object",
          additionalProperties: false,
          required: [
            "runner_id",
            "tenant_id",
            "agent_id",
            "runner_revision",
            "state",
            "runtime",
            "workspace_grant_id",
            "runner_pid",
            "registration_id",
            "assignment_revision",
          ],
          properties: {
            runner_id: {
              $ref: "#/$defs/Id",
            },
            tenant_id: {
              $ref: "#/$defs/Id",
            },
            registration_id: {
              $ref: "#/$defs/Id",
            },
            assignment_revision: {
              $ref: "#/$defs/PositiveInteger",
            },
            agent_id: {
              $ref: "#/$defs/Id",
            },
            runner_revision: {
              $ref: "#/$defs/PositiveInteger",
            },
            state: {
              const: "ready",
            },
            runtime: {
              $ref: "#/$defs/RuntimeConfig",
            },
            workspace_grant_id: {
              $ref: "#/$defs/Id",
            },
            runner_pid: {
              $ref: "#/$defs/PositiveInteger",
            },
          },
        },
        {
          type: "object",
          additionalProperties: false,
          required: [
            "runner_id",
            "tenant_id",
            "agent_id",
            "runner_revision",
            "state",
          ],
          properties: {
            runner_id: {
              $ref: "#/$defs/Id",
            },
            tenant_id: {
              $ref: "#/$defs/Id",
            },
            registration_id: {
              $ref: "#/$defs/Id",
            },
            assignment_revision: {
              $ref: "#/$defs/PositiveInteger",
            },
            agent_id: {
              $ref: "#/$defs/Id",
            },
            runner_revision: {
              $ref: "#/$defs/PositiveInteger",
            },
            state: {
              const: "removed",
            },
          },
        },
        {
          type: "object",
          additionalProperties: false,
          required: [
            "runner_id",
            "tenant_id",
            "agent_id",
            "runner_revision",
            "state",
            "error",
          ],
          properties: {
            runner_id: {
              $ref: "#/$defs/Id",
            },
            tenant_id: {
              $ref: "#/$defs/Id",
            },
            registration_id: {
              $ref: "#/$defs/Id",
            },
            assignment_revision: {
              $ref: "#/$defs/PositiveInteger",
            },
            agent_id: {
              $ref: "#/$defs/Id",
            },
            runner_revision: {
              $ref: "#/$defs/PositiveInteger",
            },
            state: {
              const: "failed",
            },
            runtime: {
              $ref: "#/$defs/RuntimeConfig",
            },
            workspace_grant_id: {
              $ref: "#/$defs/Id",
            },
            error: {
              $ref: "#/$defs/AgentRunnerError",
            },
          },
        },
      ],
    },
    SessionOptions: {
      type: "object",
      additionalProperties: false,
      required: ["thread_name"],
      properties: {
        thread_name: {
          type: "string",
          minLength: 1,
          maxLength: 200,
        },
        base_instructions: {
          type: "string",
          maxLength: 100000,
        },
        developer_instructions: {
          type: "string",
          maxLength: 100000,
        },
      },
    },
    AgentInput: {
      type: "object",
      additionalProperties: false,
      required: ["type", "text"],
      properties: {
        type: {
          const: "text",
        },
        text: {
          type: "string",
          maxLength: 1000000,
        },
        runtime_response: {
          type: "object",
          additionalProperties: false,
          required: ["request_id", "payload"],
          properties: {
            request_id: {
              $ref: "#/$defs/Id",
            },
            payload: {
              $ref: "#/$defs/OpaqueObject",
            },
          },
        },
      },
    },
    WorktreeIsolation: {
      type: "object",
      additionalProperties: false,
      required: ["enabled", "task_id"],
      description:
        "Requests an isolated Git worktree for a native Agent Task under <StateDirectory>/worktrees/agent-tasks/<task_id>. Sent only to Computer 0.82.0 and later.",
      properties: {
        enabled: {
          type: "boolean",
        },
        task_id: {
          $ref: "#/$defs/Id",
        },
        base_branch: {
          type: "string",
          minLength: 1,
          maxLength: 128,
        },
      },
    },
    WorktreeSummary: {
      type: "object",
      additionalProperties: false,
      required: ["branch", "head_sha", "changed_files_count"],
      description:
        "Compact deterministic Git summary captured from an Agent Task's isolated worktree upon completion. Sent only after a runner.welcome whose service_features names agent_task_worktree.",
      properties: {
        branch: {
          type: "string",
          minLength: 1,
          maxLength: 128,
        },
        head_sha: {
          type: "string",
          minLength: 1,
          maxLength: 64,
        },
        changed_files_count: {
          type: "integer",
          minimum: 0,
          maximum: 1000000,
        },
        diff_stat: {
          type: "string",
          maxLength: 4096,
        },
        dirty: {
          type: "boolean",
        },
      },
    },
    ContextRunContext: {
      type: "object",
      additionalProperties: false,
      required: ["execution_run_ref", "source_inbox_ids"],
      properties: {
        human_interactions: {
          type: "boolean",
        },
        permission_review: {
          type: "boolean",
          description:
            "The Daemon sends Runtime permission prompts as human_interaction.requested with kind permission_review; Agent Service answers each with an operation.input runtime_response.",
        },
        stop_hook: {
          type: "boolean",
          description:
            "The Daemon sends Runtime stop-hook checks as human_interaction.requested with kind runtime_hook (hook: stop); Agent Service answers each with an operation.input runtime_response.",
        },
        resume_after_yield: {
          type: "boolean",
          description:
            "Continue the exact native session of this Run after a confirmed scheduler cancellation.",
        },
        policy_mode: {
          type: "string",
          enum: ["default", "read_only_sweep"],
          description:
            "Hard local permission policy mode enforced by the Daemon for this Run. read_only_sweep restricts execution to read-only file inspection, strict allowlisted read-only git/gh/teamhub commands, and suggestion creation.",
        },
        worktree_isolation: {
          $ref: "#/$defs/WorktreeIsolation",
        },
        execution_run_ref: {
          $ref: "#/$defs/Id",
        },
        source_inbox_ids: {
          type: "array",
          maxItems: 1024,
          uniqueItems: true,
          items: {
            $ref: "#/$defs/Id",
          },
        },
      },
    },
    CliRunContext: {
      type: "object",
      additionalProperties: false,
      properties: {
        run_id: {
          $ref: "#/$defs/Id",
        },
        scope: {
          type: "object",
          additionalProperties: false,
          required: ["kind", "id"],
          properties: {
            kind: {
              enum: ["room", "task", "document"],
            },
            id: {
              $ref: "#/$defs/Id",
            },
          },
        },
      },
    },
    PreviousRuntimeSession: {
      type: "object",
      additionalProperties: false,
      description:
        "Identifies the superseded native session of this Context so a fresh run.start can export its local transcript (current Daemon builds write ./playground/.previous-context/<idx>.md) and inject the exported path into the turn's <system-reminder>.",
      required: ["provider_type", "session_id"],
      properties: {
        provider_type: {
          enum: [
            "codex",
            "claude",
            "pi",
            "antigravity",
            "gemini",
            "cursor",
            "opencode",
            "hermes",
            "dsh",
            "acp",
          ],
        },
        session_id: {
          type: "string",
          minLength: 1,
          maxLength: 256,
        },
      },
    },
    ContextRunStartRequest: {
      type: "object",
      additionalProperties: false,
      required: [
        "kind",
        "runtime",
        "session_options",
        "session",
        "input",
        "run_context",
        "run_resources",
      ],
      properties: {
        kind: {
          const: "run.start",
        },
        runtime: {
          $ref: "#/$defs/RuntimeConfig",
        },
        session_options: {
          $ref: "#/$defs/SessionOptions",
        },
        session: {
          $ref: "#/$defs/OpaqueObject",
        },
        previous_session: {
          $ref: "#/$defs/PreviousRuntimeSession",
        },
        input: {
          $ref: "#/$defs/AgentInput",
        },
        runtime_directives: {
          $ref: "#/$defs/RuntimeDirectives",
        },
        run_context: {
          $ref: "#/$defs/ContextRunContext",
        },
        cli_run_context: {
          $ref: "#/$defs/CliRunContext",
        },
        run_resources: {
          $ref: "#/$defs/LocalRunResources",
        },
        queue_wait_ms: {
          description:
            "Milliseconds the Run waited in the Agent Service ModelQueue before dispatch to the Computer, recorded without an extra round trip for local health diagnostics.",
          $ref: "#/$defs/NonNegativeInteger",
        },
      },
    },
    RuntimeOperationRequest: {
      oneOf: [
        {
          $ref: "#/$defs/ContextRunStartRequest",
        },
      ],
    },
    OperationStart: {
      type: "object",
      additionalProperties: false,
      allOf: [
        {
          $ref: "#/$defs/OperationScope",
        },
      ],
      required: [
        "type",
        "protocol_version",
        "command_id",
        "tenant_id",
        "registration_id",
        "assignment_revision",
        "runner_id",
        "agent_id",
        "operation_id",
        "connection_epoch",
        "runner_revision",
        "generation",
        "execution_lease_id",
        "workspace_grant_id",
        "runtime_type",
        "request",
      ],
      properties: {
        type: {
          const: "operation.start",
        },
        protocol_version: {
          $ref: "#/$defs/ProtocolVersion",
        },
        command_id: {
          $ref: "#/$defs/Id",
        },
        tenant_id: {
          $ref: "#/$defs/Id",
        },
        registration_id: {
          $ref: "#/$defs/Id",
        },
        assignment_revision: {
          $ref: "#/$defs/PositiveInteger",
        },
        runner_id: {
          $ref: "#/$defs/Id",
        },
        execution_context_key: {
          $ref: "#/$defs/ExecutionContextKey",
        },
        runtime_instance_id: {
          $ref: "#/$defs/ExecutionContextKey",
        },
        context_view_ref: {
          $ref: "#/$defs/ContextViewRef",
        },
        agent_id: {
          $ref: "#/$defs/Id",
        },
        operation_id: {
          $ref: "#/$defs/Id",
        },
        connection_epoch: {
          $ref: "#/$defs/PositiveInteger",
        },
        runner_revision: {
          $ref: "#/$defs/PositiveInteger",
        },
        generation: {
          $ref: "#/$defs/PositiveInteger",
        },
        execution_lease_id: {
          $ref: "#/$defs/Id",
        },
        workspace_grant_id: {
          $ref: "#/$defs/Id",
        },
        runtime_type: {
          enum: [
            "codex",
            "claude",
            "pi",
            "antigravity",
            "gemini",
            "cursor",
            "opencode",
            "hermes",
            "dsh",
            "acp",
          ],
        },
        host_access: {
          const: "trusted",
        },
        request: {
          $ref: "#/$defs/RuntimeOperationRequest",
        },
      },
    },
    OperationPrepare: {
      type: "object",
      allOf: [
        {
          $ref: "#/$defs/OperationIdentity",
        },
        {
          type: "object",
          required: [
            "type",
            "target",
            "command_id",
            "runtime",
            "session_options",
            "session",
            "mcp_relays",
          ],
          properties: {
            type: {
              const: "prepare",
            },
            command_id: {
              $ref: "#/$defs/Id",
            },
            host_access: {
              const: "trusted",
            },
            runtime: {
              $ref: "#/$defs/RuntimeConfig",
            },
            session_options: {
              $ref: "#/$defs/SessionOptions",
            },
            session: {
              $ref: "#/$defs/OpaqueObject",
            },
            permission_review: {
              const: true,
            },
            stop_hook: {
              const: true,
            },
            mcp_relays: {
              type: "array",
              maxItems: 64,
              items: {
                $ref: "#/$defs/LocalMcpRelayDescriptor",
              },
            },
            target: {
              const: "operation",
            },
          },
        },
      ],
      unevaluatedProperties: false,
    },
    OperationIdentity: {
      type: "object",
      allOf: [
        {
          $ref: "#/$defs/OperationScope",
        },
      ],
      required: [
        "protocol_version",
        "tenant_id",
        "registration_id",
        "assignment_revision",
        "runner_id",
        "agent_id",
        "operation_id",
        "connection_epoch",
        "runner_revision",
        "generation",
        "execution_lease_id",
        "workspace_grant_id",
        "runtime_type",
      ],
      properties: {
        protocol_version: {
          $ref: "#/$defs/ProtocolVersion",
        },
        tenant_id: {
          $ref: "#/$defs/Id",
        },
        registration_id: {
          $ref: "#/$defs/Id",
        },
        assignment_revision: {
          $ref: "#/$defs/PositiveInteger",
        },
        runner_id: {
          $ref: "#/$defs/Id",
        },
        execution_context_key: {
          $ref: "#/$defs/ExecutionContextKey",
        },
        runtime_instance_id: {
          $ref: "#/$defs/ExecutionContextKey",
        },
        context_view_ref: {
          $ref: "#/$defs/ContextViewRef",
        },
        agent_id: {
          $ref: "#/$defs/Id",
        },
        operation_id: {
          $ref: "#/$defs/Id",
        },
        connection_epoch: {
          $ref: "#/$defs/PositiveInteger",
        },
        runner_revision: {
          $ref: "#/$defs/PositiveInteger",
        },
        generation: {
          $ref: "#/$defs/PositiveInteger",
        },
        execution_lease_id: {
          $ref: "#/$defs/Id",
        },
        workspace_grant_id: {
          $ref: "#/$defs/Id",
        },
        runtime_type: {
          enum: [
            "codex",
            "claude",
            "pi",
            "antigravity",
            "gemini",
            "cursor",
            "opencode",
            "hermes",
            "dsh",
            "acp",
          ],
        },
      },
    },
    OperationInput: {
      type: "object",
      allOf: [
        {
          $ref: "#/$defs/OperationIdentity",
        },
        {
          type: "object",
          required: [
            "type",
            "command_id",
            "expected_turn_id",
            "input_context_view_ref",
            "input",
          ],
          properties: {
            type: {
              const: "operation.input",
            },
            command_id: {
              $ref: "#/$defs/Id",
            },
            expected_turn_id: {
              $ref: "#/$defs/Id",
            },
            input_context_view_ref: {
              $ref: "#/$defs/ContextViewRef",
            },
            input: {
              $ref: "#/$defs/AgentInput",
            },
          },
        },
      ],
      unevaluatedProperties: false,
    },
    OperationCancel: {
      type: "object",
      allOf: [
        {
          $ref: "#/$defs/OperationIdentity",
        },
        {
          type: "object",
          required: ["type", "target", "command_id", "reason"],
          properties: {
            type: {
              const: "cancel",
            },
            command_id: {
              $ref: "#/$defs/Id",
            },
            reason: {
              type: "string",
              minLength: 1,
              maxLength: 500,
            },
            target: {
              const: "operation",
            },
          },
        },
      ],
      unevaluatedProperties: false,
    },
    ModelInvokeCancel: {
      description:
        "Stops one model_invoke the Daemon is running. Its executed model_invoke follows as usual, canceled unless the call finished first; a cancel for a call that is not running does nothing. The Agent Service sends it only to a Computer release that decodes it.",
      type: "object",
      additionalProperties: false,
      required: [
        "type",
        "target",
        "command_id",
        "invoke_id",
        "protocol_version",
        "runner_id",
        "connection_epoch",
        "reason",
      ],
      properties: {
        type: {
          const: "cancel",
        },
        target: {
          const: "model_invoke",
        },
        command_id: {
          $ref: "#/$defs/Id",
        },
        invoke_id: {
          $ref: "#/$defs/Id",
        },
        protocol_version: {
          $ref: "#/$defs/ProtocolVersion",
        },
        runner_id: {
          $ref: "#/$defs/Id",
        },
        connection_epoch: {
          $ref: "#/$defs/PositiveInteger",
        },
        reason: {
          enum: ["scheduler_yield"],
        },
      },
    },
    LocalTtsStreamCancel: {
      description:
        "Stops one local_tts_stream execution on the Daemon immediately so local synthesis releases CPU/GPU resources. Canceling an already-ended stream does nothing.",
      type: "object",
      additionalProperties: false,
      required: [
        "type",
        "target",
        "command_id",
        "stream_command_id",
        "protocol_version",
        "runner_id",
        "connection_epoch",
      ],
      properties: {
        type: {
          const: "cancel",
        },
        target: {
          const: "local_tts_stream",
        },
        command_id: {
          $ref: "#/$defs/Id",
        },
        stream_command_id: {
          $ref: "#/$defs/Id",
        },
        protocol_version: {
          $ref: "#/$defs/ProtocolVersion",
        },
        runner_id: {
          $ref: "#/$defs/Id",
        },
        connection_epoch: {
          $ref: "#/$defs/PositiveInteger",
        },
      },
    },
    OperationAck: {
      type: "object",
      allOf: [
        {
          $ref: "#/$defs/OperationIdentity",
        },
        {
          type: "object",
          required: ["type", "command_id", "through_seq"],
          properties: {
            type: {
              const: "operation.ack",
            },
            command_id: {
              $ref: "#/$defs/Id",
            },
            through_seq: {
              $ref: "#/$defs/PositiveInteger",
            },
          },
        },
      ],
      unevaluatedProperties: false,
    },
    OperationAccepted: {
      type: "object",
      allOf: [
        {
          $ref: "#/$defs/OperationIdentity",
        },
        {
          type: "object",
          required: ["type", "seq", "command_id", "runner_pid"],
          properties: {
            type: {
              const: "operation.accepted",
            },
            seq: {
              $ref: "#/$defs/PositiveInteger",
            },
            command_id: {
              $ref: "#/$defs/Id",
            },
            runner_pid: {
              $ref: "#/$defs/PositiveInteger",
            },
            runtime_pid: {
              $ref: "#/$defs/PositiveInteger",
            },
            session: {
              $ref: "#/$defs/OpaqueObject",
            },
          },
        },
      ],
      unevaluatedProperties: false,
    },
    OperationPrepared: {
      type: "object",
      allOf: [
        {
          $ref: "#/$defs/OperationIdentity",
        },
        {
          type: "object",
          required: [
            "type",
            "target",
            "command_id",
            "prepare_command_id",
            "prepared",
            "outcome",
            "duration_ms",
          ],
          properties: {
            type: {
              const: "prepared",
            },
            command_id: {
              $ref: "#/$defs/Id",
            },
            prepare_command_id: {
              $ref: "#/$defs/Id",
            },
            prepared: {
              type: "boolean",
            },
            prepare_native_resume: {
              $ref: "#/$defs/NativeResumeMeasurement",
            },
            outcome: {
              enum: ["ready", "fallback"],
            },
            duration_ms: {
              $ref: "#/$defs/NonNegativeInteger",
            },
            error: {
              $ref: "#/$defs/AgentRunnerError",
            },
            reason: {
              type: "string",
              minLength: 1,
              maxLength: 240,
            },
            target: {
              const: "operation",
            },
          },
        },
      ],
      unevaluatedProperties: false,
    },
    ProviderPrepare: {
      type: "object",
      additionalProperties: false,
      required: [
        "type",
        "target",
        "command_id",
        "prepare_id",
        "protocol_version",
        "host_access",
        "tenant_id",
        "registration_id",
        "assignment_revision",
        "runner_id",
        "runner_revision",
        "connection_epoch",
        "agent_id",
        "workspace_grant_id",
        "runtime_type",
        "execution_context_key",
        "runtime_instance_id",
        "context_view_ref",
        "runtime",
        "session_options",
        "session",
      ],
      properties: {
        type: {
          const: "prepare",
        },
        command_id: {
          $ref: "#/$defs/Id",
        },
        prepare_id: {
          $ref: "#/$defs/Id",
        },
        protocol_version: {
          $ref: "#/$defs/ProtocolVersion",
        },
        host_access: {
          const: "trusted",
        },
        tenant_id: {
          $ref: "#/$defs/Id",
        },
        registration_id: {
          $ref: "#/$defs/Id",
        },
        assignment_revision: {
          $ref: "#/$defs/PositiveInteger",
        },
        runner_id: {
          $ref: "#/$defs/Id",
        },
        runner_revision: {
          $ref: "#/$defs/PositiveInteger",
        },
        connection_epoch: {
          $ref: "#/$defs/PositiveInteger",
        },
        agent_id: {
          $ref: "#/$defs/Id",
        },
        workspace_grant_id: {
          $ref: "#/$defs/Id",
        },
        runtime_type: {
          enum: [
            "codex",
            "claude",
            "pi",
            "antigravity",
            "gemini",
            "cursor",
            "opencode",
            "hermes",
            "dsh",
            "acp",
          ],
        },
        execution_context_key: {
          $ref: "#/$defs/ExecutionContextKey",
        },
        runtime_instance_id: {
          $ref: "#/$defs/ExecutionContextKey",
        },
        context_view_ref: {
          $ref: "#/$defs/ContextViewRef",
        },
        runtime: {
          $ref: "#/$defs/RuntimeConfig",
        },
        session_options: {
          $ref: "#/$defs/SessionOptions",
        },
        session: {
          $ref: "#/$defs/OpaqueObject",
        },
        run_context: {
          $ref: "#/$defs/ProviderPrepareRunContext",
        },
        warm_prefix: {
          type: "boolean",
        },
        target: {
          const: "provider",
        },
      },
    },
    ProviderPrepareRunContext: {
      type: "object",
      additionalProperties: false,
      properties: {
        human_interactions: {
          type: "boolean",
        },
        permission_review: {
          type: "boolean",
        },
        stop_hook: {
          type: "boolean",
        },
      },
    },
    SessionCompact: {
      description:
        "Compacts the native session of the process parked for this Context with the Runtime's own compaction. It never starts a process; without a parked process the answer is no_process. Pi and Antigravity compaction are sent only to Computer releases that decode them.",
      type: "object",
      additionalProperties: false,
      required: [
        "type",
        "kind",
        "command_id",
        "compact_id",
        "protocol_version",
        "runner_id",
        "connection_epoch",
        "agent_id",
        "runtime_type",
        "execution_context_key",
      ],
      properties: {
        type: {
          const: "execute",
        },
        command_id: {
          $ref: "#/$defs/Id",
        },
        compact_id: {
          $ref: "#/$defs/Id",
        },
        protocol_version: {
          $ref: "#/$defs/ProtocolVersion",
        },
        runner_id: {
          $ref: "#/$defs/Id",
        },
        connection_epoch: {
          $ref: "#/$defs/PositiveInteger",
        },
        agent_id: {
          $ref: "#/$defs/Id",
        },
        runtime_type: {
          enum: [
            "codex",
            "claude",
            "pi",
            "antigravity",
            "gemini",
            "cursor",
            "opencode",
            "hermes",
            "dsh",
          ],
        },
        execution_context_key: {
          $ref: "#/$defs/ExecutionContextKey",
        },
        instructions: {
          type: "string",
          minLength: 1,
          maxLength: 8192,
        },
        kind: {
          const: "session_compact",
        },
      },
    },
    ModelInvoke: {
      description:
        "Runs one model call on the Computer's signed-in Codex, Claude, Pi, or Antigravity CLI in a fresh temporary directory, outside the Operation ledger and without a Context. Only structured carries output_schema, which it requires; only workspace carries workspace_files, the input files of the temporary directory, and gets its tree back. A workspace file may not be AGENTS.md, AGENTS.override.md or CLAUDE.md at the root or lie under a .codex or .claude directory. Codex cannot read files in workspace mode, so the Daemon also inlines the workspace files into the prompt and Codex writes only through apply_patch. Pi and Antigravity do not support workspace mode. The Daemon answers failed for a request that breaks these rules, and for a reply whose encoded model.invoked would exceed the frame limit.",
      type: "object",
      additionalProperties: false,
      required: [
        "type",
        "kind",
        "command_id",
        "invoke_id",
        "protocol_version",
        "runner_id",
        "connection_epoch",
        "tenant_id",
        "owner_actor_id",
        "agent_id",
        "runtime_type",
        "mode",
        "reasoning_effort",
        "input",
        "timeout_ms",
      ],
      properties: {
        type: {
          const: "execute",
        },
        command_id: {
          $ref: "#/$defs/Id",
        },
        invoke_id: {
          $ref: "#/$defs/Id",
        },
        protocol_version: {
          $ref: "#/$defs/ProtocolVersion",
        },
        runner_id: {
          $ref: "#/$defs/Id",
        },
        connection_epoch: {
          $ref: "#/$defs/PositiveInteger",
        },
        tenant_id: {
          $ref: "#/$defs/Id",
        },
        owner_actor_id: {
          $ref: "#/$defs/Id",
        },
        agent_id: {
          $ref: "#/$defs/Id",
        },
        runtime_type: {
          enum: [
            "codex",
            "claude",
            "pi",
            "antigravity",
            "gemini",
            "cursor",
            "opencode",
            "hermes",
            "dsh",
          ],
        },
        model: {
          description:
            "Explicit provider model to run on this Runtime. Omitted leaves selection to the Runtime's own default; sent only to a Computer release that decodes it.",
          type: "string",
          minLength: 1,
          maxLength: 160,
        },
        mode: {
          enum: ["structured", "text", "workspace"],
        },
        reasoning_effort: {
          enum: ["none", "low", "medium", "high"],
        },
        instructions: {
          type: "string",
          minLength: 1,
          maxLength: 3145728,
        },
        input: {
          type: "string",
          minLength: 1,
          maxLength: 3145728,
        },
        output_schema: {
          $ref: "#/$defs/OpaqueObject",
        },
        workspace_files: {
          type: "array",
          maxItems: 256,
          items: {
            $ref: "#/$defs/ModelInvokeFile",
          },
        },
        timeout_ms: {
          type: "integer",
          minimum: 1000,
          maximum: 14400000,
        },
        kind: {
          const: "model_invoke",
        },
        max_output_chars: {
          description:
            "Caps the characters the model may stream in its reply. A Daemon interrupts a session call that streams more and answers output_limited with what it streamed. Calls that run on their own are bounded by timeout_ms only.",
          type: "integer",
          minimum: 1000,
          maximum: 1048576,
        },
        session_key: {
          description:
            "Names the session a structured call belongs to. A Daemon answers the Codex calls of one session in one resident thread whose base instructions are the call's instructions, so only the input is new to the provider; while that thread answers another call, and for Claude, the call runs on its own. Either way the result is the same.",
          type: "string",
          minLength: 1,
          maxLength: 200,
        },
        wake_local_model: {
          description:
            "Whether the Computer may load an unloaded local model to answer this call. Omitted defaults to true for backward compatibility; sent only to a Computer release that decodes it.",
          type: "boolean",
        },
        stream_deltas: {
          description:
            "Whether the Computer should emit incremental model_invoke.delta frames as reply tokens arrive. Omitted defaults to false; sent only to a Computer release that decodes it (0.78.0 and later).",
          type: "boolean",
        },
        expected_session_instance_id: {
          description:
            "Optional resident session instance identifier previously returned in ModelInvoked.session_instance_id. When set, the Daemon executes only if the live retained resident session for session_key matches this instance and otherwise fails fast with session_mismatch=true without spawning an empty process. Sent only to Computer 0.78.0 and later.",
          type: "string",
          minLength: 1,
          maxLength: 128,
        },
        queue_wait_ms: {
          description:
            "Milliseconds the call waited in the Agent Service ModelQueue before dispatch to the Computer, recorded without an extra round trip for local health diagnostics. Sent only to a Computer release that decodes it.",
          $ref: "#/$defs/NonNegativeInteger",
        },
        temperature: {
          description:
            "Optional explicit sampling temperature in [0.0, 2.0] for local and compatible Runtimes. Omitted preserves the provider default; sent only to Computer 0.86.0 and later.",
          type: "number",
          minimum: 0,
          maximum: 2,
        },
        max_tokens: {
          description:
            "Optional maximum completion token ceiling for local and compatible Runtimes to prevent runaway generations on background workloads. Omitted preserves the provider default; sent only to Computer 0.86.0 and later.",
          type: "integer",
          minimum: 1,
          maximum: 131072,
        },
        warmup: {
          description:
            "True for speculative session warm-up calls so the Daemon may retain a verified idle resident process after recoverable empty or length-truncated warm-up output. Sent only to Computer 0.87.0 and later.",
          type: "boolean",
        },
      },
    },
    ModelInvokeFile: {
      type: "object",
      additionalProperties: false,
      required: ["path", "content_base64"],
      properties: {
        path: {
          type: "string",
          minLength: 1,
          maxLength: 512,
        },
        content_base64: {
          type: "string",
          maxLength: 2796204,
          contentEncoding: "base64",
        },
      },
    },
    ModelInvokeDelta: {
      description:
        "Advisory streamed text chunk emitted during one model_invoke with stream_deltas=true. Sent only after a runner.welcome whose service_features names model_invoke_delta; a chunk nobody waits for is ignored.",
      type: "object",
      additionalProperties: false,
      required: [
        "type",
        "command_id",
        "runner_id",
        "invoke_id",
        "seq",
        "delta",
      ],
      properties: {
        type: {
          const: "model_invoke.delta",
        },
        command_id: {
          $ref: "#/$defs/Id",
        },
        runner_id: {
          $ref: "#/$defs/Id",
        },
        invoke_id: {
          $ref: "#/$defs/Id",
        },
        seq: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        delta: {
          type: "string",
          minLength: 1,
          maxLength: 65536,
        },
      },
    },
    ModelInvokeFailureCode: {
      description:
        "Structured failure classification for non-completed ModelInvoked outcomes so callers never match on human-readable reason text.",
      type: "string",
      enum: [
        "local_model_standby",
        "computer_offline",
        "daemon_draining",
        "agent_locally_stopped",
        "local_model_load_failed",
        "model_gateway_unavailable",
        "runtime_unavailable",
        "auth_required",
        "rate_limited",
        "context_too_long",
        "unsupported",
        "timed_out",
        "canceled",
        "failed",
      ],
    },
    ModelInvoked: {
      description:
        "Advisory outcome of one model.invoke. An outcome nobody waits for is ignored.",
      type: "object",
      additionalProperties: false,
      required: [
        "type",
        "kind",
        "command_id",
        "runner_id",
        "invoke_id",
        "outcome",
        "duration_ms",
      ],
      properties: {
        type: {
          const: "executed",
        },
        command_id: {
          $ref: "#/$defs/Id",
        },
        runner_id: {
          $ref: "#/$defs/Id",
        },
        invoke_id: {
          $ref: "#/$defs/Id",
        },
        outcome: {
          description:
            "context_too_long and unsupported are sent only after a runner.welcome whose service_features names model_invoke_outcomes (otherwise downgraded to failed and runtime_unavailable); rate_limited is sent only after a runner.welcome whose service_features names byok_concurrency (otherwise downgraded to failed).",
          enum: [
            "completed",
            "timed_out",
            "output_limited",
            "canceled",
            "unavailable",
            "runtime_unavailable",
            "auth_required",
            "runtime_incompatible",
            "context_too_long",
            "unsupported",
            "rate_limited",
            "failed",
          ],
        },
        failure_code: {
          description:
            "Optional structured failure classification for non-completed outcomes, keeping local_model_standby distinct from computer_offline. Sent only after a runner.welcome whose service_features names model_invoke_failure_code.",
          $ref: "#/$defs/ModelInvokeFailureCode",
        },
        text: {
          description:
            "The reply of a completed call. For a session call that timed_out, was output_limited or canceled, what the model had streamed so far, when anything.",
          type: "string",
          maxLength: 1048576,
        },
        workspace_files: {
          type: "array",
          maxItems: 256,
          items: {
            $ref: "#/$defs/ModelInvokeFile",
          },
        },
        model: {
          type: "string",
          minLength: 1,
          maxLength: 200,
        },
        runtime_version: {
          type: "string",
          minLength: 1,
          maxLength: 128,
        },
        stateful_session: {
          description:
            "True when the Runtime executed this call inside a resident stateful session for the requested session_key and retained that session for follow-up turns (including verified idle retention after a recoverable warm-up failure when warmup=true). Sent only after a runner.welcome whose service_features names model_invoke_delta.",
          type: "boolean",
        },
        session_instance_id: {
          description:
            "Opaque identifier of the live retained resident session instance when stateful_session is true. Sent only after a runner.welcome whose service_features names model_invoke_delta.",
          type: "string",
          minLength: 1,
          maxLength: 128,
        },
        session_mismatch: {
          description:
            "True on a failed outcome when expected_session_instance_id did not match a live retained resident session on the Computer, instructing the caller to re-seed with full history. Sent only after a runner.welcome whose service_features names model_invoke_delta.",
          type: "boolean",
        },
        usage: {
          type: "object",
          description:
            "Token counts reported for the call across any outcome that produced usage. When input_includes_cached is true (or on codex/antigravity), input_tokens includes cached_input_tokens and cache_write_input_tokens; when input_includes_cached is absent on claude/pi, input_tokens comes from an older Daemon where cached tokens were excluded. output_tokens includes reasoning_tokens when present. Optional fields input_includes_cached, cache_write_input_tokens, and reasoning_tokens are sent only after a runner.welcome whose service_features names model_invoke_usage_details.",
          additionalProperties: false,
          required: ["input_tokens", "cached_input_tokens", "output_tokens"],
          properties: {
            input_tokens: {
              $ref: "#/$defs/NonNegativeInteger",
            },
            cached_input_tokens: {
              $ref: "#/$defs/NonNegativeInteger",
            },
            cache_write_input_tokens: {
              $ref: "#/$defs/NonNegativeInteger",
            },
            input_includes_cached: {
              type: "boolean",
            },
            output_tokens: {
              $ref: "#/$defs/NonNegativeInteger",
            },
            reasoning_tokens: {
              $ref: "#/$defs/NonNegativeInteger",
            },
          },
        },
        reason: {
          type: "string",
          minLength: 1,
          maxLength: 512,
        },
        duration_ms: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        kind: {
          const: "model_invoke",
        },
      },
    },
    SessionCompacted: {
      type: "object",
      additionalProperties: false,
      required: [
        "type",
        "kind",
        "command_id",
        "runner_id",
        "compact_id",
        "execution_context_key",
        "outcome",
        "duration_ms",
      ],
      properties: {
        type: {
          const: "executed",
        },
        command_id: {
          $ref: "#/$defs/Id",
        },
        runner_id: {
          $ref: "#/$defs/Id",
        },
        compact_id: {
          $ref: "#/$defs/Id",
        },
        execution_context_key: {
          $ref: "#/$defs/ExecutionContextKey",
        },
        outcome: {
          enum: [
            "compacted",
            "nothing_to_compact",
            "no_process",
            "canceled",
            "failed",
          ],
        },
        pre_tokens: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        post_tokens: {
          $ref: "#/$defs/NonNegativeInteger",
          description:
            "Observed post-compaction context size in tokens when reported by the Runtime. Sent only after a runner.welcome whose service_features names compaction_token_details.",
        },
        model: {
          description:
            "Primary session model identifier reported during compaction. Sent only after a runner.welcome whose service_features names session_compact_usage.",
          type: "string",
          minLength: 1,
          maxLength: 128,
        },
        usage: {
          $ref: "#/$defs/RunTokenCounts",
          description:
            "Token counts consumed during compaction, where input excludes cache_read and cache_write. Sent only after a runner.welcome whose service_features names session_compact_usage.",
        },
        usage_entries: {
          type: "array",
          minItems: 1,
          maxItems: 32,
          items: {
            $ref: "#/$defs/SessionCompactedUsageEntry",
          },
          description:
            "Per-model token counts consumed during compaction, where input excludes cache_read and cache_write. Sent only after a runner.welcome whose service_features names session_compact_usage.",
        },
        reason: {
          type: "string",
          minLength: 1,
          maxLength: 512,
        },
        duration_ms: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        kind: {
          const: "session_compact",
        },
      },
    },
    ProviderPrepared: {
      type: "object",
      additionalProperties: false,
      required: [
        "type",
        "target",
        "command_id",
        "runner_id",
        "prepare_id",
        "execution_context_key",
        "outcome",
        "duration_ms",
      ],
      properties: {
        type: {
          const: "prepared",
        },
        command_id: {
          $ref: "#/$defs/Id",
        },
        runner_id: {
          $ref: "#/$defs/Id",
        },
        prepare_id: {
          $ref: "#/$defs/Id",
        },
        execution_context_key: {
          $ref: "#/$defs/ExecutionContextKey",
        },
        outcome: {
          enum: [
            "ready",
            "already_ready",
            "not_eligible",
            "failed",
            "canceled",
          ],
        },
        reason: {
          type: "string",
          minLength: 1,
          maxLength: 512,
        },
        duration_ms: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        target: {
          const: "provider",
        },
      },
    },
    RunPlanStep: {
      type: "object",
      additionalProperties: false,
      required: ["content", "status"],
      properties: {
        content: {
          type: "string",
          maxLength: 262144,
        },
        status: {
          enum: ["pending", "in_progress", "completed", "canceled"],
        },
      },
    },
    RunActivityProgress: {
      type: "object",
      additionalProperties: false,
      properties: {
        done: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        total: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        cached: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        percent: {
          type: "integer",
          minimum: 0,
          maximum: 100,
        },
      },
    },
    RunActivityContentBlock: {
      type: "object",
      additionalProperties: false,
      required: ["format", "content"],
      properties: {
        format: {
          enum: ["text", "code", "json"],
        },
        label: {
          type: "string",
          minLength: 1,
          maxLength: 80,
        },
        content: {
          type: "string",
          minLength: 1,
          maxLength: 4000,
        },
      },
    },
    RunEvent: {
      oneOf: [
        {
          type: "object",
          additionalProperties: false,
          required: ["type", "request"],
          properties: {
            type: {
              const: "human_interaction.requested",
            },
            request: {
              $ref: "#/$defs/OpaqueObject",
            },
          },
        },
        {
          type: "object",
          additionalProperties: false,
          required: ["type", "turn_id"],
          properties: {
            type: {
              const: "run.started",
            },
            turn_id: {
              $ref: "#/$defs/Id",
            },
            session: {
              $ref: "#/$defs/OpaqueObject",
            },
            process_reused: {
              type: "boolean",
            },
            dispatched_at_unix_ms: {
              $ref: "#/$defs/NonNegativeInteger",
            },
          },
        },
        {
          type: "object",
          additionalProperties: false,
          required: ["type", "status", "stage"],
          properties: {
            type: {
              const: "status.changed",
            },
            status: {
              const: "queued",
            },
            stage: {
              enum: [
                "loading_local_model",
                "retrying_model",
                "compacting_context",
              ],
            },
          },
        },
        {
          type: "object",
          additionalProperties: false,
          required: ["type", "status"],
          properties: {
            type: {
              const: "status.changed",
            },
            status: {
              const: "working",
            },
            mcp_diagnosis: {
              $ref: "#/$defs/McpDiagnosisSummary",
            },
          },
        },
        {
          type: "object",
          additionalProperties: false,
          required: ["type", "status"],
          properties: {
            type: {
              const: "status.changed",
            },
            status: {
              const: "thinking",
            },
            title: {
              type: "string",
              minLength: 1,
              maxLength: 50000,
            },
          },
        },
        {
          type: "object",
          additionalProperties: false,
          required: ["type", "steps"],
          properties: {
            type: {
              const: "plan.updated",
            },
            explanation: {
              type: "string",
              maxLength: 262144,
            },
            steps: {
              type: "array",
              maxItems: 1024,
              items: {
                $ref: "#/$defs/RunPlanStep",
              },
            },
          },
        },
        {
          type: "object",
          additionalProperties: false,
          required: ["type", "activity_id", "kind", "title"],
          properties: {
            type: {
              const: "activity.started",
            },
            activity_id: {
              $ref: "#/$defs/Id",
            },
            kind: {
              enum: [
                "command",
                "tool",
                "file_change",
                "search",
                "read",
                "browse",
                "message",
                "message_read",
                "image",
                "delegation",
                "response",
                "interaction",
                "recovery",
                "review",
              ],
            },
            title: {
              type: "string",
              minLength: 1,
              maxLength: 200,
            },
            content: {
              type: "array",
              maxItems: 6,
              items: {
                $ref: "#/$defs/RunActivityContentBlock",
              },
            },
            progress: {
              $ref: "#/$defs/RunActivityProgress",
            },
          },
        },
        {
          type: "object",
          additionalProperties: false,
          required: ["type", "activity_id", "detail"],
          properties: {
            type: {
              const: "activity.updated",
            },
            activity_id: {
              $ref: "#/$defs/Id",
            },
            detail: {
              type: "string",
              minLength: 1,
              maxLength: 200,
            },
            progress: {
              $ref: "#/$defs/RunActivityProgress",
            },
          },
        },
        {
          type: "object",
          additionalProperties: false,
          required: ["type", "activity_id", "outcome"],
          properties: {
            type: {
              const: "activity.finished",
            },
            activity_id: {
              $ref: "#/$defs/Id",
            },
            outcome: {
              enum: ["succeeded", "failed", "canceled", "declined"],
            },
            content: {
              type: "array",
              maxItems: 6,
              items: {
                $ref: "#/$defs/RunActivityContentBlock",
              },
            },
          },
        },
        {
          type: "object",
          additionalProperties: false,
          required: ["type", "message_id", "delta"],
          properties: {
            type: {
              const: "message.delta",
            },
            message_id: {
              $ref: "#/$defs/Id",
            },
            delta: {
              type: "string",
              maxLength: 262144,
            },
            observed_at_unix_ms: {
              $ref: "#/$defs/NonNegativeInteger",
            },
          },
        },
        {
          type: "object",
          additionalProperties: false,
          required: ["type", "call_id", "tool_name", "input"],
          properties: {
            type: {
              const: "tool.called",
            },
            call_id: {
              $ref: "#/$defs/Id",
            },
            tool_name: {
              type: "string",
              minLength: 1,
              maxLength: 200,
            },
            input: {
              $ref: "#/$defs/JsonValue",
            },
            observed_at_unix_ms: {
              $ref: "#/$defs/NonNegativeInteger",
            },
          },
        },
        {
          type: "object",
          additionalProperties: false,
          required: ["type", "call_id", "tool_name", "output", "is_error"],
          properties: {
            type: {
              const: "tool.returned",
            },
            call_id: {
              $ref: "#/$defs/Id",
            },
            tool_name: {
              type: "string",
              minLength: 1,
              maxLength: 200,
            },
            output: {
              anyOf: [
                {
                  type: "string",
                },
                {
                  $ref: "#/$defs/JsonValue",
                },
              ],
            },
            is_error: {
              type: "boolean",
            },
            observed_at_unix_ms: {
              $ref: "#/$defs/NonNegativeInteger",
            },
          },
        },
        {
          description:
            "One completed model request, reported once per native response. started_at is when the Runtime had the request's inputs; first_item_at is the first observable output at the stated granularity and is not a time to first token.",
          type: "object",
          additionalProperties: false,
          required: [
            "type",
            "responded_at_unix_ms",
            "started_at_unix_ms",
            "granularity",
            "usage",
          ],
          properties: {
            type: {
              const: "model.responded",
            },
            responded_at_unix_ms: {
              $ref: "#/$defs/NonNegativeInteger",
            },
            started_at_unix_ms: {
              $ref: "#/$defs/NonNegativeInteger",
            },
            first_item_at_unix_ms: {
              $ref: "#/$defs/NonNegativeInteger",
            },
            granularity: {
              enum: ["item", "block", "delta"],
            },
            model: {
              type: "string",
              minLength: 1,
              maxLength: 200,
            },
            message_id: {
              $ref: "#/$defs/Id",
            },
            usage: {
              $ref: "#/$defs/RunTokenCounts",
            },
            agent: {
              description:
                "Present for a sub-agent's request; absent for the Run's own agent.",
              type: "object",
              additionalProperties: false,
              required: ["id"],
              properties: {
                id: {
                  $ref: "#/$defs/Id",
                },
                parent_call_id: {
                  $ref: "#/$defs/Id",
                },
              },
            },
            engine: {
              type: "string",
              minLength: 1,
              maxLength: 64,
            },
            prompt_ms: {
              type: "number",
              minimum: 0,
            },
            decode_ms: {
              type: "number",
              minimum: 0,
            },
            tokens_per_second: {
              type: "number",
              minimum: 0,
            },
            kv_hit_ratio: {
              type: "number",
              minimum: 0,
              maximum: 1,
            },
            cumulative_kv_hit_ratio: {
              type: "number",
              minimum: 0,
              maximum: 1,
            },
            kv_degraded_reason: {
              type: "string",
              minLength: 1,
              maxLength: 64,
            },
            truncated_reason: {
              enum: ["max_tokens"],
            },
            prompt_cache_ttl_seconds: {
              type: "integer",
              minimum: 1,
              maximum: 86400,
            },
            prompt_cache_expires_at: {
              $ref: "#/$defs/Timestamp",
            },
            prompt_cache_estimated: {
              type: "boolean",
            },
          },
        },
        {
          type: "object",
          additionalProperties: false,
          required: ["type", "path"],
          properties: {
            type: {
              enum: ["file.created", "file.updated", "file.deleted"],
            },
            path: {
              type: "string",
              minLength: 1,
              maxLength: 4096,
            },
          },
        },
        {
          type: "object",
          additionalProperties: false,
          required: ["type", "observed_at_unix_ms", "tools"],
          properties: {
            type: {
              const: "run.background_waiting",
            },
            observed_at_unix_ms: {
              $ref: "#/$defs/NonNegativeInteger",
            },
            tools: {
              type: "array",
              items: {
                type: "object",
                additionalProperties: false,
                required: ["call_id", "tool_name", "started_at_unix_ms"],
                properties: {
                  call_id: {
                    $ref: "#/$defs/Id",
                  },
                  tool_name: {
                    type: "string",
                    minLength: 1,
                    maxLength: 200,
                  },
                  started_at_unix_ms: {
                    $ref: "#/$defs/NonNegativeInteger",
                  },
                },
              },
            },
          },
        },
        {
          type: "object",
          additionalProperties: false,
          required: ["type", "observed_at_unix_ms", "trigger"],
          properties: {
            type: {
              const: "run.background_resumed",
            },
            observed_at_unix_ms: {
              $ref: "#/$defs/NonNegativeInteger",
            },
            trigger: {
              type: "string",
              enum: ["background_continuation", "user_input"],
            },
          },
        },
        {
          type: "object",
          additionalProperties: false,
          required: ["type"],
          properties: {
            type: {
              const: "run.completed",
            },
          },
        },
        {
          type: "object",
          additionalProperties: false,
          required: ["type", "message"],
          properties: {
            type: {
              const: "run.failed",
            },
            message: {
              type: "string",
              minLength: 1,
              maxLength: 4000,
            },
          },
        },
      ],
    },
    OperationEvent: {
      type: "object",
      allOf: [
        {
          $ref: "#/$defs/OperationIdentity",
        },
        {
          type: "object",
          required: ["type", "seq", "event"],
          properties: {
            type: {
              const: "operation.event",
            },
            seq: {
              $ref: "#/$defs/PositiveInteger",
            },
            event: {
              $ref: "#/$defs/RunEvent",
            },
          },
        },
      ],
      unevaluatedProperties: false,
    },
    OperationInputAck: {
      type: "object",
      allOf: [
        {
          $ref: "#/$defs/OperationIdentity",
        },
        {
          type: "object",
          required: ["type", "outcome", "seq", "command_id", "turn_id"],
          properties: {
            type: {
              const: "operation.input_result",
            },
            seq: {
              $ref: "#/$defs/PositiveInteger",
            },
            command_id: {
              $ref: "#/$defs/Id",
            },
            turn_id: {
              $ref: "#/$defs/Id",
            },
            outcome: {
              const: "accepted",
            },
          },
        },
      ],
      unevaluatedProperties: false,
    },
    OperationInputClosed: {
      description:
        "Durable command receipt for an input targeting a terminal Operation. Does not belong to or advance the immutable Operation event sequence.",
      type: "object",
      allOf: [
        {
          $ref: "#/$defs/OperationIdentity",
        },
        {
          type: "object",
          required: [
            "type",
            "outcome",
            "command_id",
            "expected_turn_id",
            "effect",
          ],
          properties: {
            type: {
              const: "operation.input_result",
            },
            command_id: {
              $ref: "#/$defs/Id",
            },
            expected_turn_id: {
              $ref: "#/$defs/Id",
            },
            effect: {
              enum: ["definitely_not_applied", "uncertain"],
            },
            outcome: {
              const: "closed",
            },
          },
        },
      ],
      unevaluatedProperties: false,
    },
    OperationInputRejected: {
      type: "object",
      allOf: [
        {
          $ref: "#/$defs/OperationIdentity",
        },
        {
          type: "object",
          required: [
            "type",
            "outcome",
            "seq",
            "command_id",
            "expected_turn_id",
            "effect",
            "reason",
            "message",
          ],
          properties: {
            type: {
              const: "operation.input_result",
            },
            seq: {
              $ref: "#/$defs/PositiveInteger",
            },
            command_id: {
              $ref: "#/$defs/Id",
            },
            expected_turn_id: {
              $ref: "#/$defs/Id",
            },
            actual_turn_id: {
              $ref: "#/$defs/Id",
            },
            effect: {
              enum: ["definitely_not_applied", "uncertain"],
            },
            reason: {
              enum: [
                "target_mismatch",
                "no_active_turn",
                "rejected",
                "ack_mismatch",
                "transport",
              ],
            },
            message: {
              type: "string",
              minLength: 1,
              maxLength: 4000,
            },
            outcome: {
              const: "rejected",
            },
          },
        },
      ],
      unevaluatedProperties: false,
    },
    RunTokenCounts: {
      type: "object",
      additionalProperties: false,
      required: ["input", "cache_read", "cache_write", "output"],
      properties: {
        input: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        cache_read: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        cache_write: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        output: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        reasoning: {
          $ref: "#/$defs/NonNegativeInteger",
        },
      },
    },
    SessionCompactedUsageEntry: {
      type: "object",
      additionalProperties: false,
      required: ["model", "input", "cache_read", "cache_write", "output"],
      properties: {
        model: {
          type: "string",
          minLength: 1,
          maxLength: 128,
        },
        input: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        cache_read: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        cache_write: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        output: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        reasoning: {
          $ref: "#/$defs/NonNegativeInteger",
        },
      },
    },
    NativeResumeMeasurement: {
      type: "object",
      additionalProperties: false,
      required: ["duration_ms", "result"],
      properties: {
        duration_ms: {
          $ref: "#/$defs/NonNegativeInteger",
        },
        result: {
          enum: ["success", "error", "canceled"],
        },
      },
    },
    RunUsage: {
      type: "array",
      minItems: 1,
      maxItems: 32,
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "model",
          "provider",
          "input",
          "cache_read",
          "cache_write",
          "output",
        ],
        properties: {
          input: {
            $ref: "#/$defs/NonNegativeInteger",
          },
          cache_read: {
            $ref: "#/$defs/NonNegativeInteger",
          },
          cache_write: {
            $ref: "#/$defs/NonNegativeInteger",
          },
          output: {
            $ref: "#/$defs/NonNegativeInteger",
          },
          reasoning: {
            $ref: "#/$defs/NonNegativeInteger",
          },
          model: {
            type: "string",
            minLength: 1,
            maxLength: 128,
          },
          provider: {
            enum: [
              "openai",
              "anthropic",
              "antigravity",
              "pi",
              "gemini",
              "cursor",
              "opencode",
              "hermes",
              "dsh",
              "unknown",
            ],
          },
          last: {
            $ref: "#/$defs/RunTokenCounts",
          },
          compaction_count: {
            $ref: "#/$defs/NonNegativeInteger",
          },
          compaction_pre_tokens: {
            $ref: "#/$defs/NonNegativeInteger",
            description:
              "Observed context size in tokens immediately before compaction during this Operation. Sent only after a runner.welcome whose service_features names compaction_token_details.",
          },
          compaction_post_tokens: {
            $ref: "#/$defs/NonNegativeInteger",
            description:
              "Observed context size in tokens immediately after compaction during this Operation. Sent only after a runner.welcome whose service_features names compaction_token_details.",
          },
          compaction_fallback_model: {
            type: "string",
            minLength: 1,
            maxLength: 128,
            description:
              "The explicitly selected same-privacy-boundary fallback model used after the primary compaction model was rate limited. Sent only with compaction_token_details.",
          },
        },
      },
    },
    RunResult: {
      type: "object",
      additionalProperties: false,
      required: ["type", "final_response", "session"],
      properties: {
        type: {
          const: "run",
        },
        final_response: {
          type: "string",
          maxLength: 1000000,
        },
        session: {
          $ref: "#/$defs/OpaqueObject",
        },
        native_resume: {
          $ref: "#/$defs/NativeResumeMeasurement",
        },
        prepare_native_resume: {
          $ref: "#/$defs/NativeResumeMeasurement",
        },
        usage: {
          $ref: "#/$defs/RunUsage",
        },
        worktree_summary: {
          $ref: "#/$defs/WorktreeSummary",
        },
      },
    },
    OperationResult: {
      oneOf: [
        {
          $ref: "#/$defs/RunResult",
        },
      ],
    },
    OperationCompleted: {
      type: "object",
      allOf: [
        {
          $ref: "#/$defs/OperationIdentity",
        },
        {
          type: "object",
          required: ["type", "seq", "result"],
          properties: {
            type: {
              const: "operation.completed",
            },
            seq: {
              $ref: "#/$defs/PositiveInteger",
            },
            result: {
              $ref: "#/$defs/OperationResult",
            },
          },
        },
      ],
      unevaluatedProperties: false,
    },
    RuntimeExecutionFailure: {
      type: "object",
      additionalProperties: false,
      required: ["code", "runtime_type"],
      properties: {
        code: {
          enum: [
            "session_not_found",
            "protocol_incompatible",
            "authentication_required",
            "byok_authentication_failed",
            "network_error",
            "rate_limited",
            "model_unavailable",
            "model_not_offered",
            "local_model_unavailable",
            "model_gateway_unavailable",
            "airgap_cloud_model_blocked",
            "context_too_long",
            "model_service_error",
            "timeout",
            "execution_failed",
          ],
        },
        runtime_type: {
          enum: [
            "codex",
            "claude",
            "pi",
            "antigravity",
            "gemini",
            "cursor",
            "opencode",
            "hermes",
            "dsh",
            "acp",
          ],
        },
        runtime_version: {
          type: "string",
          pattern: "^[0-9]+\\.[0-9]+\\.[0-9]+(?:[-+][A-Za-z0-9.-]+)?$",
          maxLength: 80,
        },
        detail: {
          type: "string",
          minLength: 1,
          maxLength: 500,
        },
        quota_resets_at: {
          type: "string",
          format: "date-time",
          maxLength: 64,
        },
        profile_id: {
          type: "string",
          minLength: 1,
          maxLength: 128,
        },
        account_email: {
          type: "string",
          minLength: 1,
          maxLength: 254,
        },
        executable_override: {
          type: "string",
          minLength: 1,
          maxLength: 240,
        },
        executable_override_source: {
          enum: ["env", "config"],
        },
      },
    },
    RuntimeFailureDiagnostics: {
      type: "object",
      additionalProperties: false,
      properties: {
        exitCode: {
          type: "integer",
          minimum: -2147483648,
          maximum: 2147483647,
        },
        signal: {
          type: "string",
          pattern: "^SIG[A-Z0-9]{1,16}$",
        },
        code: {
          type: "string",
          pattern: "^[A-Za-z][A-Za-z0-9_]{0,63}$",
        },
        statusCode: {
          type: "integer",
          minimum: 100,
          maximum: 599,
        },
      },
    },
    OperationFailed: {
      type: "object",
      allOf: [
        {
          $ref: "#/$defs/OperationIdentity",
        },
        {
          type: "object",
          required: ["type", "seq", "error"],
          properties: {
            native_resume: {
              $ref: "#/$defs/NativeResumeMeasurement",
            },
            prepare_native_resume: {
              $ref: "#/$defs/NativeResumeMeasurement",
            },
            usage: {
              $ref: "#/$defs/RunUsage",
            },
            type: {
              const: "operation.failed",
            },
            seq: {
              $ref: "#/$defs/PositiveInteger",
            },
            stage: {
              enum: [
                "operation_admission",
                "workspace_preparation",
                "runtime_execution",
                "runtime_cleanup",
              ],
            },
            error: {
              type: "object",
              additionalProperties: false,
              required: ["code", "message", "retryable"],
              properties: {
                code: {
                  $ref: "#/$defs/Id",
                },
                message: {
                  type: "string",
                  minLength: 1,
                  maxLength: 4000,
                },
                retryable: {
                  type: "boolean",
                },
                failure: {
                  $ref: "#/$defs/RuntimeExecutionFailure",
                },
                diagnostics: {
                  $ref: "#/$defs/RuntimeFailureDiagnostics",
                },
              },
            },
          },
        },
      ],
      unevaluatedProperties: false,
    },
    OperationCancelled: {
      type: "object",
      allOf: [
        {
          $ref: "#/$defs/OperationIdentity",
        },
        {
          type: "object",
          required: ["type", "seq", "reason"],
          properties: {
            native_resume: {
              $ref: "#/$defs/NativeResumeMeasurement",
            },
            prepare_native_resume: {
              $ref: "#/$defs/NativeResumeMeasurement",
            },
            usage: {
              $ref: "#/$defs/RunUsage",
            },
            type: {
              const: "operation.cancelled",
            },
            seq: {
              $ref: "#/$defs/PositiveInteger",
            },
            reason: {
              type: "string",
              minLength: 1,
              maxLength: 500,
            },
          },
        },
      ],
      unevaluatedProperties: false,
    },
    ComputerToolCall: {
      type: "object",
      additionalProperties: false,
      required: [
        "type",
        "kind",
        "protocol_version",
        "command_id",
        "runner_id",
        "connection_epoch",
        "tenant_id",
        "owner_actor_id",
        "agent_id",
        "tool_session_id",
        "server",
        "tool_name",
        "arguments",
        "deadline_ms",
      ],
      properties: {
        type: {
          const: "execute",
        },
        protocol_version: {
          $ref: "#/$defs/ProtocolVersion",
        },
        command_id: {
          $ref: "#/$defs/Id",
        },
        runner_id: {
          $ref: "#/$defs/Id",
        },
        connection_epoch: {
          $ref: "#/$defs/PositiveInteger",
        },
        tenant_id: {
          $ref: "#/$defs/Id",
        },
        owner_actor_id: {
          $ref: "#/$defs/Id",
        },
        agent_id: {
          $ref: "#/$defs/Id",
        },
        tool_session_id: {
          $ref: "#/$defs/Id",
        },
        server: {
          enum: ["browser", "playground", "herdr", "herdr_core", "feishu_mail"],
        },
        tool_name: {
          type: "string",
          minLength: 1,
          maxLength: 80,
        },
        arguments: {
          $ref: "#/$defs/OpaqueObject",
        },
        deadline_ms: {
          type: "integer",
          minimum: 1000,
          maximum: 120000,
        },
        kind: {
          const: "computer_tool",
        },
      },
    },
    ComputerToolResult: {
      type: "object",
      additionalProperties: false,
      required: [
        "type",
        "kind",
        "protocol_version",
        "command_id",
        "runner_id",
        "connection_epoch",
        "tenant_id",
        "owner_actor_id",
        "agent_id",
        "result",
      ],
      properties: {
        type: {
          const: "executed",
        },
        protocol_version: {
          $ref: "#/$defs/ProtocolVersion",
        },
        command_id: {
          $ref: "#/$defs/Id",
        },
        runner_id: {
          $ref: "#/$defs/Id",
        },
        connection_epoch: {
          $ref: "#/$defs/PositiveInteger",
        },
        tenant_id: {
          $ref: "#/$defs/Id",
        },
        owner_actor_id: {
          $ref: "#/$defs/Id",
        },
        agent_id: {
          $ref: "#/$defs/Id",
        },
        result: {
          $ref: "#/$defs/OpaqueObject",
        },
        kind: {
          const: "computer_tool",
        },
      },
    },
    CapabilityPlugin: {
      type: "object",
      unevaluatedProperties: false,
      allOf: [
        {
          $ref: "#/$defs/LocalSkillCommandIdentity",
        },
        {
          type: "object",
          required: ["type", "kind", "action", "plugin_id"],
          properties: {
            type: {
              const: "execute",
            },
            kind: {
              const: "local_plugin",
            },
            action: {
              enum: ["configure", "channel"],
            },
            fingerprint: {
              type: "string",
              pattern: "^[a-f0-9]{64}$",
            },
            channel_request: {
              $ref: "#/$defs/PluginChannelRequest",
            },
            plugin_id: {
              $ref: "#/$defs/PluginId",
            },
            disconnect_connector: {
              $ref: "#/$defs/PluginId",
            },
            authorize_connector: {
              $ref: "#/$defs/PluginId",
            },
            sign_in: {
              type: "boolean",
            },
            install: {
              type: "boolean",
            },
            enabled: {
              type: "boolean",
            },
            allow_unverified: {
              type: "boolean",
            },
            uninstall: {
              type: "boolean",
            },
            env_entries: {
              type: "array",
              maxItems: 16,
              items: {
                $ref: "#/$defs/PluginEnvEntry",
              },
            },
            clear_env_keys: {
              type: "array",
              maxItems: 16,
              uniqueItems: true,
              items: {
                type: "string",
                minLength: 1,
                maxLength: 64,
              },
            },
          },
        },
      ],
    },
    CapabilityPluginFailed: {
      type: "object",
      unevaluatedProperties: false,
      allOf: [
        {
          $ref: "#/$defs/LocalSkillCommandIdentity",
        },
        {
          type: "object",
          required: ["type", "kind", "action", "error", "outcome"],
          properties: {
            type: {
              const: "executed",
            },
            kind: {
              const: "local_plugin",
            },
            action: {
              enum: ["configure", "channel"],
            },
            error: {
              $ref: "#/$defs/AgentRunnerError",
            },
            outcome: {
              const: "failed",
            },
          },
        },
      ],
    },
    CapabilityPluginSucceeded: {
      type: "object",
      unevaluatedProperties: false,
      allOf: [
        {
          $ref: "#/$defs/LocalSkillCommandIdentity",
        },
        {
          type: "object",
          required: ["type", "kind", "action", "outcome", "plugin"],
          properties: {
            type: {
              const: "executed",
            },
            kind: {
              const: "local_plugin",
            },
            action: {
              enum: ["configure", "channel"],
            },
            outcome: {
              const: "succeeded",
            },
            channel_result: {
              $ref: "#/$defs/PluginChannelResult",
            },
            plugin: {
              $ref: "#/$defs/PluginDiagnostic",
            },
          },
        },
      ],
    },
    PluginChannel: {
      type: "object",
      additionalProperties: false,
      required: ["id", "name"],
      properties: {
        id: {
          $ref: "#/$defs/PluginId",
        },
        name: {
          type: "string",
          maxLength: 120,
        },
        status: {
          enum: [
            "pairable",
            "disabled",
            "blocked",
            "authentication_required",
            "not_installed",
            "error",
          ],
        },
        capabilities: {
          type: "array",
          items: {
            enum: ["text", "typing", "image", "file"],
          },
          uniqueItems: true,
          maxItems: 4,
        },
        max_text_chars: {
          type: "integer",
          minimum: 128,
          maximum: 4096,
        },
      },
    },
    PluginChannelChallenge: {
      type: "object",
      additionalProperties: false,
      required: ["type"],
      properties: {
        type: {
          enum: ["qr", "url", "code", "view"],
        },
        value: {
          type: "string",
          maxLength: 3072,
        },
        components: {
          type: "array",
          minItems: 1,
          maxItems: 8,
          items: {
            $ref: "#/$defs/PluginPairingComponent",
          },
        },
      },
    },
    PluginChannelRequest: {
      type: "object",
      additionalProperties: false,
      required: ["channel_id", "method", "session"],
      properties: {
        channel_id: {
          $ref: "#/$defs/PluginId",
        },
        method: {
          enum: [
            "pair",
            "receive",
            "send",
            "stop",
            "disconnect",
            "typing",
            "send_media",
          ],
        },
        session: {
          type: "string",
          maxLength: 128,
        },
        peer: {
          type: "string",
          maxLength: 192,
        },
        cursor: {
          type: "string",
          maxLength: 512,
        },
        text: {
          type: "string",
          maxLength: 16384,
        },
        delivery_id: {
          type: "string",
          maxLength: 256,
        },
        verify_code: {
          type: "string",
          maxLength: 512,
        },
        language: {
          description:
            "Language tag of the interface the owner pairs from. Only in a pair request, and only to a Computer whose plugin inventory has media_download.",
          type: "string",
          maxLength: 35,
        },
        filename: {
          type: "string",
          maxLength: 255,
        },
        media_type: {
          type: "string",
          maxLength: 128,
        },
        data_base64: {
          description: "One file to send, of at most 512 KiB before encoding.",
          type: "string",
          maxLength: 699052,
        },
        data_sha256: {
          description:
            "Names a larger file to send. The Computer downloads it from context_content_url at media/<data_sha256>. Sent instead of data_base64, and only to a Computer whose plugin inventory has media_download.",
          type: "string",
          pattern: "^[a-f0-9]{64}$",
        },
        active: {
          type: "boolean",
        },
      },
    },
    PluginChannelResult: {
      type: "object",
      additionalProperties: false,
      required: ["state"],
      properties: {
        state: {
          enum: [
            "waiting",
            "paired",
            "idle",
            "message",
            "sent",
            "rejected",
            "unknown",
            "stopped",
            "failed",
          ],
        },
        qr: {
          type: "string",
          maxLength: 3072,
        },
        peer: {
          type: "string",
          maxLength: 192,
        },
        account: {
          description:
            "The account on the external service that Another Me uses, for the owner to read. Only in a paired result, and only when runner.welcome service_features names local_plugin_media.",
          type: "string",
          maxLength: 192,
        },
        cursor: {
          type: "string",
          maxLength: 512,
        },
        external_id: {
          type: "string",
          maxLength: 256,
        },
        text: {
          type: "string",
          maxLength: 16384,
        },
        filename: {
          type: "string",
          maxLength: 255,
        },
        media_type: {
          type: "string",
          maxLength: 128,
        },
        data_base64: {
          description:
            "One received attachment of at most 1 MiB before encoding. Sent only when runner.welcome service_features names local_plugin_media.",
          type: "string",
          maxLength: 1398104,
        },
        challenge: {
          $ref: "#/$defs/PluginChannelChallenge",
        },
      },
    },
    PluginConnector: {
      type: "object",
      additionalProperties: false,
      required: ["id", "name", "transport", "status", "tool_count"],
      properties: {
        id: {
          $ref: "#/$defs/PluginId",
        },
        name: {
          type: "string",
          minLength: 1,
          maxLength: 120,
        },
        description: {
          type: "string",
          maxLength: 280,
        },
        transport: {
          enum: ["stdio", "http"],
        },
        status: {
          enum: [
            "disabled",
            "discovered",
            "not_installed",
            "authentication_required",
            "ready",
            "incompatible",
            "error",
          ],
        },
        authorization: {
          enum: ["required", "expired", "partial", "unverified", "ready"],
        },
        authorization_attempt: {
          enum: ["pending", "failed"],
        },
        has_saved_grant: {
          type: "boolean",
        },
        tool_count: {
          type: "integer",
          minimum: 0,
          maximum: 128,
        },
        message: {
          type: "string",
          maxLength: 512,
        },
      },
    },
    PluginInstall: {
      type: "object",
      additionalProperties: false,
      required: ["state", "packages"],
      properties: {
        state: {
          enum: ["available", "installing", "failed"],
        },
        packages: {
          type: "array",
          maxItems: 17,
          items: {
            type: "string",
            maxLength: 256,
          },
        },
        progress: {
          $ref: "#/$defs/RuntimeSetupProgress",
        },
        message: {
          type: "string",
          maxLength: 512,
        },
      },
    },
    PluginDiagnostic: {
      type: "object",
      additionalProperties: false,
      required: [
        "id",
        "name",
        "source",
        "enabled",
        "installed",
        "status",
        "allowed_env",
        "configured_env_keys",
        "models",
      ],
      properties: {
        id: {
          $ref: "#/$defs/PluginId",
        },
        name: {
          type: "string",
          minLength: 1,
          maxLength: 120,
        },
        description: {
          type: "string",
          maxLength: 280,
        },
        source: {
          enum: ["builtin", "local"],
        },
        enabled: {
          type: "boolean",
        },
        installed: {
          type: "boolean",
        },
        status: {
          enum: [
            "disabled",
            "discovered",
            "not_installed",
            "authentication_required",
            "ready",
            "incompatible",
            "error",
          ],
        },
        version: {
          type: "string",
          maxLength: 120,
        },
        fingerprint: {
          type: "string",
          pattern: "^[a-f0-9]{64}$",
        },
        plugin_version: {
          type: "string",
          maxLength: 64,
        },
        icon_svg: {
          type: "string",
          maxLength: 16384,
        },
        uninstalled: {
          type: "boolean",
        },
        allow_unverified: {
          description:
            "True when this plugin may run local programs whatever the Computer-wide switch says. Otherwise the switch decides.",
          type: "boolean",
        },
        install_hint: {
          type: "string",
          maxLength: 240,
        },
        authorization_origins: {
          type: "array",
          maxItems: 8,
          uniqueItems: true,
          items: {
            type: "string",
            maxLength: 255,
          },
        },
        subscription_url: {
          type: "string",
          maxLength: 512,
        },
        sign_in: {
          enum: ["available", "pending", "failed", "signed_in"],
        },
        install: {
          $ref: "#/$defs/PluginInstall",
        },
        docs_url: {
          type: "string",
          maxLength: 512,
        },
        allowed_env: {
          type: "array",
          maxItems: 16,
          items: {
            $ref: "#/$defs/PluginEnvKeySpec",
          },
        },
        configured_env_keys: {
          type: "array",
          maxItems: 16,
          uniqueItems: true,
          items: {
            type: "string",
            minLength: 1,
            maxLength: 64,
          },
        },
        models: {
          type: "array",
          maxItems: 100,
          items: {
            $ref: "#/$defs/RuntimeModel",
          },
        },
        capabilities: {
          type: "array",
          maxItems: 4,
          uniqueItems: true,
          items: {
            enum: ["runtime", "connector", "skill", "channel"],
          },
        },
        channels: {
          type: "array",
          maxItems: 8,
          items: {
            $ref: "#/$defs/PluginChannel",
          },
        },
        skills: {
          type: "array",
          maxItems: 32,
          items: {
            $ref: "#/$defs/PluginSkill",
          },
        },
        connectors: {
          type: "array",
          maxItems: 16,
          items: {
            $ref: "#/$defs/PluginConnector",
          },
        },
        error: {
          type: "object",
          additionalProperties: false,
          required: ["code", "message"],
          properties: {
            code: {
              enum: [
                "RUNTIME_NOT_INSTALLED",
                "RUNTIME_AUTHENTICATION_REQUIRED",
                "RUNTIME_INCOMPATIBLE",
                "RUNTIME_DIAGNOSTIC_FAILED",
                "PLUGIN_CREDENTIALS_LOCKED",
                "PLUGIN_PACKAGE_UNVERIFIED",
              ],
            },
            message: {
              type: "string",
              minLength: 1,
              maxLength: 240,
            },
          },
        },
      },
    },
    PluginEnvEntry: {
      type: "object",
      additionalProperties: false,
      required: ["key", "value"],
      properties: {
        key: {
          type: "string",
          minLength: 1,
          maxLength: 64,
          pattern: "^[A-Z][A-Z0-9_]{0,63}$",
        },
        value: {
          type: "string",
          maxLength: 4096,
        },
      },
    },
    PluginEnvKeySpec: {
      type: "object",
      additionalProperties: false,
      required: ["key", "label", "secret"],
      properties: {
        key: {
          type: "string",
          minLength: 1,
          maxLength: 64,
          pattern: "^[A-Z][A-Z0-9_]{0,63}$",
        },
        label: {
          type: "string",
          minLength: 1,
          maxLength: 120,
        },
        secret: {
          type: "boolean",
        },
        required: {
          type: "boolean",
        },
        placeholder: {
          type: "string",
          maxLength: 160,
        },
      },
    },
    PluginId: {
      type: "string",
      minLength: 1,
      maxLength: 32,
      pattern: "^[a-z0-9][a-z0-9_-]{0,31}$",
    },
    PluginInventory: {
      description:
        "Redacted Computer snapshot after local_plugins negotiation. An empty array means no plugins are installed.",
      type: "object",
      additionalProperties: false,
      required: ["plugins", "allow_unverified"],
      properties: {
        plugins: {
          type: "array",
          maxItems: 32,
          items: {
            $ref: "#/$defs/PluginDiagnostic",
          },
        },
        media_download: {
          description:
            "The Computer can download a file named by data_sha256 and accepts language in a channel request. Sent only when runner.welcome service_features names local_plugin_media.",
          type: "boolean",
        },
        allow_unverified: {
          type: "boolean",
        },
      },
    },
    PluginPairingComponent: {
      type: "object",
      additionalProperties: false,
      required: ["type"],
      properties: {
        type: {
          enum: ["qr", "link", "notice", "input", "confirm", "select"],
        },
        value: {
          type: "string",
          maxLength: 3072,
        },
        label: {
          type: "string",
          maxLength: 256,
        },
        translations: {
          type: "object",
          maxProperties: 16,
          additionalProperties: {
            type: "string",
            maxLength: 256,
          },
        },
        tone: {
          enum: ["error", "info"],
        },
        secret: {
          type: "boolean",
        },
        options: {
          type: "array",
          minItems: 1,
          maxItems: 32,
          items: {
            $ref: "#/$defs/PluginPairingOption",
          },
        },
      },
    },
    PluginPairingOption: {
      type: "object",
      additionalProperties: false,
      required: ["value", "label"],
      properties: {
        value: {
          type: "string",
          minLength: 1,
          maxLength: 128,
        },
        label: {
          type: "string",
          minLength: 1,
          maxLength: 128,
        },
        translations: {
          type: "object",
          maxProperties: 16,
          additionalProperties: {
            type: "string",
            maxLength: 128,
          },
        },
      },
    },
    PluginSkill: {
      type: "object",
      additionalProperties: false,
      required: ["name", "description"],
      properties: {
        name: {
          type: "string",
          minLength: 1,
          maxLength: 64,
          pattern: "^[a-z0-9]+(?:-[a-z0-9]+)*$",
        },
        description: {
          type: "string",
          minLength: 1,
          maxLength: 1024,
        },
        has_scripts: {
          type: "boolean",
        },
      },
    },
    SelfHostedStatus: {
      type: "object",
      additionalProperties: false,
      required: ["active", "kit", "audio", "endpoint"],
      properties: {
        active: {
          type: "boolean",
        },
        kit: {
          type: "boolean",
        },
        audio: {
          type: "boolean",
        },
        endpoint: {
          $ref: "#/$defs/ByokSummary",
        },
      },
    },
  },
} as const;
