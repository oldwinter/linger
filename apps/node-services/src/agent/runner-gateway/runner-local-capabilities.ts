import type {
  PluginDiagnostic,
  PluginChannelRequest,
  ByokModelList,
  ByokTestResult,
  CapabilityPlugin,
  CapabilityPluginFailed,
  CapabilityPluginSucceeded,
  CapabilityDownloadSourceFailed,
  CapabilityDownloadSourceSucceeded,
  CapabilityBrowserConnected,
  CapabilityBrowserFailed,
  CapabilityComputerPermissionFailed,
  CapabilityComputerPermissionSucceeded,
  CapabilityLocalAiControlFailed,
  CapabilityLocalAiControlSucceeded,
  CapabilityModelSourceFailed,
  CapabilityModelSourceSucceeded,
  CapabilityRuntimeSetupFailed,
  CapabilityRuntimeSetupSucceeded,
  CapabilitySkillsPackaged,
  CapabilitySkillsScanned,
  CapabilitySystemTelemetryFailed,
  CapabilitySystemTelemetrySucceeded,
  DaemonToAgentEnvelope,
  DownloadSourceState,
  LocalSkillCommandIdentity,
  ModelSourceStatus,
  SystemTelemetrySnapshot,
} from "@linger/wire-contracts/runner-gateway/types";
import {
  RUNNER_GATEWAY_PROTOCOL_VERSION,
  parseAgentToDaemonEnvelope,
} from "@linger/wire-contracts/runner-gateway/validator";
import {
  FIRST_BROWSER_PAIRING_COMPUTER_VERSION,
  FIRST_BYOK_CONCURRENCY_COMPUTER_VERSION,
  FIRST_BYOK_ENDPOINT_COMPUTER_VERSION,
  FIRST_SELF_HOSTED_COMPUTER_VERSION,
  FIRST_DOWNLOAD_SOURCE_COMPUTER_VERSION,
  FIRST_DSH_LOCAL_SKILLS_COMPUTER_VERSION,
  FIRST_EXTENDED_LOCAL_SKILLS_SCAN_COMPUTER_VERSION,
  FIRST_LOCAL_SKILL_IMPORT_COMPUTER_VERSION,
  FIRST_LOCAL_AI_CONTROL_COMPUTER_VERSION,
  FIRST_LOCAL_HEALTH_TUNING_COMPUTER_VERSION,
  isCliToolsControlAction,
  isDshExtensionsControlAction,
  isMcpToolsBaselineControlAction,
  isSupportedLocalRuntimeType,
  FIRST_MODEL_SOURCE_COMPUTER_VERSION,
  FIRST_RUNTIME_SETUP_COMPUTER_VERSION,
  FIRST_SYSTEM_TELEMETRY_COMPUTER_VERSION,
  isComputerVersionAtLeast,
  LocalAiControlError,
  LocalPluginError,
  LocalBrowserConnectionError,
  LocalComputerCapabilityError,
  LocalComputerNotFoundError,
  LocalComputerOfflineError,
  LocalComputerPermissionError,
  LocalDownloadSourceError,
  LocalModelSourceError,
  LocalRuntimeSetupError,
  LocalSkillOperationError,
  LocalSystemTelemetryError,
  type LocalAiControlCommand,
  type LocalAiControlResult,
  type LocalPluginConfigureCommand,
  type LocalBrowserConnectionCommand,
  type LocalBrowserConnectionStatus,
  type LocalComputerPermissionCommand,
  type LocalComputerPermissionStatus,
  type LocalDownloadSourceCommand,
  type LocalModelSourceCommand,
  type LocalRuntimeSetupCommand,
  type LocalRuntimeSetupStatus,
  type LocalSkillPackageArchive,
  type LocalSkillPackageCommand,
  type LocalSkillScanCommand,
  type LocalSkillScanResult,
  type LocalSystemTelemetryCommand,
} from "./local-computer-management.js";
import { isServingConnection } from "./runner-connections.js";
import type {
  ConnectedRunner,
  LocalSkillOutcome,
  RunnerGatewayContext,
  RunnerGatewayControllers,
} from "./runner-gateway-context.js";
import { RunnerGatewayProtocolError } from "./runner-operation.js";
import { isLocalHealthControlAction } from "./standby-policy.js";

interface OwnerCommand {
  readonly computerId: string;
  readonly tenantId: string;
  readonly ownerActorId: string;
  readonly signal?: AbortSignal;
}

interface CommandWaiter<Outcome, Target> {
  readonly connection: ConnectedRunner;
  readonly tenantId: string;
  readonly ownerActorId: string;
  readonly target: Target;
  readonly resolve: (outcome: Outcome) => void;
  readonly reject: (error: unknown) => void;
}

export class RunnerLocalCapabilities {
  readonly #localSkillWaiters = new Map<
    string,
    Set<{
      readonly connection: ConnectedRunner;
      readonly tenantId: string;
      readonly ownerActorId: string;
      readonly kind: "skills_scan" | "skills_package";
      readonly scanId?: string;
      readonly skillName?: string;
      readonly runtimeType: LocalSkillScanCommand["runtimeType"];
      resolve(outcome: LocalSkillOutcome): void;
      reject(error: unknown): void;
    }>
  >();

  readonly #browserWaiters = new Map<
    string,
    CommandWaiter<
      CapabilityBrowserConnected | CapabilityBrowserFailed,
      Pick<LocalBrowserConnectionCommand, "action">
    >
  >();
  readonly #permissionWaiters = new Map<
    string,
    CommandWaiter<
      | CapabilityComputerPermissionSucceeded
      | CapabilityComputerPermissionFailed,
      Pick<LocalComputerPermissionCommand, "action">
    >
  >();
  readonly #downloadSourceWaiters = new Map<
    string,
    CommandWaiter<
      CapabilityDownloadSourceSucceeded | CapabilityDownloadSourceFailed,
      Pick<LocalDownloadSourceCommand, "action">
    >
  >();
  readonly #modelSourceWaiters = new Map<
    string,
    CommandWaiter<
      CapabilityModelSourceSucceeded | CapabilityModelSourceFailed,
      Pick<LocalModelSourceCommand, "action">
    >
  >();
  readonly #localPluginWaiters = new Map<
    string,
    CommandWaiter<
      CapabilityPluginSucceeded | CapabilityPluginFailed,
      Pick<CapabilityPlugin, "action" | "plugin_id" | "fingerprint">
    >
  >();
  readonly #telemetryWaiters = new Map<
    string,
    {
      readonly connection: ConnectedRunner;
      readonly tenantId: string;
      readonly ownerActorId: string;
      readonly resolve: (
        outcome:
          | CapabilitySystemTelemetrySucceeded
          | CapabilitySystemTelemetryFailed,
      ) => void;
      readonly reject: (error: unknown) => void;
    }
  >();

  readonly #localAiControlWaiters = new Map<
    string,
    {
      readonly connection: ConnectedRunner;
      readonly tenantId: string;
      readonly ownerActorId: string;
      readonly resolve: (
        outcome:
          | CapabilityLocalAiControlSucceeded
          | CapabilityLocalAiControlFailed,
      ) => void;
      readonly reject: (error: unknown) => void;
    }
  >();

  readonly #runtimeSetupWaiters = new Map<
    string,
    CommandWaiter<
      CapabilityRuntimeSetupSucceeded | CapabilityRuntimeSetupFailed,
      Pick<LocalRuntimeSetupCommand, "action" | "runtime">
    >
  >();

  constructor(
    private readonly context: RunnerGatewayContext,
    private readonly owners: Pick<
      RunnerGatewayControllers,
      "connections" | "contextViewContent"
    >,
  ) {}

  /**
   * Sends one browser connection command and waits for its outcome. The
   * extension token travels only inside the envelope; it is never logged,
   * stored, or echoed back.
   */
  async connectLocalBrowser(
    command: LocalBrowserConnectionCommand,
  ): Promise<LocalBrowserConnectionStatus> {
    const connection = this.#requireOwnerConnection(command);
    if (!connection.capabilities.has("browser_connection")) {
      throw new LocalComputerCapabilityError(
        "Local Computer must be upgraded to connect the user's browser",
      );
    }
    if (
      (command.action === "start_pairing" ||
        command.action === "cancel_pairing") &&
      !isComputerVersionAtLeast(
        connection.hello.daemon_version,
        FIRST_BROWSER_PAIRING_COMPUTER_VERSION,
      )
    ) {
      throw new LocalComputerCapabilityError(
        "Local Computer must be upgraded to pair the Linger Chrome extension",
      );
    }
    if (
      (command.action === "configure") !==
      (command.extensionToken !== undefined)
    ) {
      throw new LocalBrowserConnectionError(
        "BROWSER_CONNECTION_INVALID",
        "Only configure carries an extension token",
        false,
      );
    }
    const result = await this.#sendCommand(
      this.#browserWaiters,
      connection,
      command,
      {
        kind: "browser_connect",
        target: { action: command.action },
        fields: {
          ...(command.profile ? { profile: command.profile } : {}),
          ...(command.extensionToken !== undefined
            ? { extension_token: command.extensionToken }
            : {}),
        },
        timeoutMs: BROWSER_CONNECTION_TIMEOUT_MS,
        timeoutError: () =>
          new LocalBrowserConnectionError(
            "BROWSER_CONNECTION_TIMEOUT",
            "Local Computer did not answer the browser connection command",
            true,
          ),
      },
    );
    if (result.outcome === "failed") {
      throw new LocalBrowserConnectionError(
        result.error.code,
        result.error.message,
        result.error.retryable,
      );
    }
    return result.status;
  }

  /** Sends one macOS permission command and waits for the resulting status. */
  async computerPermissions(
    command: LocalComputerPermissionCommand,
  ): Promise<LocalComputerPermissionStatus> {
    const connection = this.#requireOwnerConnection(command);
    if (!connection.capabilities.has("computer_permissions")) {
      throw new LocalComputerCapabilityError(
        "Local Computer must be upgraded to manage macOS permissions",
      );
    }
    if (
      (command.action === "status") !== (command.subject === undefined) ||
      (command.action === "prompt" || command.action === "open_settings") !==
        (command.permission !== undefined)
    ) {
      throw new LocalComputerPermissionError(
        "COMPUTER_PERMISSION_INVALID",
        "Only prompt and open_settings name a permission, and only status omits the subject",
        false,
      );
    }
    const result = await this.#sendCommand(
      this.#permissionWaiters,
      connection,
      command,
      {
        kind: "computer_permission",
        target: { action: command.action },
        fields: {
          ...(command.subject ? { subject: command.subject } : {}),
          ...(command.permission ? { permission: command.permission } : {}),
        },
        timeoutMs: COMPUTER_PERMISSION_TIMEOUT_MS,
        timeoutError: () =>
          new LocalComputerPermissionError(
            "COMPUTER_PERMISSION_TIMEOUT",
            "Local Computer did not answer the permission command",
            true,
          ),
      },
    );
    if (result.outcome === "failed") {
      throw new LocalComputerPermissionError(
        result.error.code,
        result.error.message,
        result.error.retryable,
      );
    }
    return result.status;
  }

  /**
   * Sends one model-source status, test, models, or apply command to the Computer.
   * API keys stay strictly inside the transient envelope and are never logged,
   * stored, or echoed back.
   */
  async modelSource(command: LocalModelSourceCommand): Promise<{
    readonly status?: ModelSourceStatus & {
      readonly byok_display_name_supported?: boolean;
    };
    readonly testResult?: ByokTestResult;
    readonly modelList?: ByokModelList;
  }> {
    const connection = this.#requireOwnerConnection(command);
    if (
      !isComputerVersionAtLeast(
        connection.hello.daemon_version,
        FIRST_MODEL_SOURCE_COMPUTER_VERSION,
      )
    ) {
      throw new LocalComputerCapabilityError(
        "Local Computer must be upgraded to switch model sources",
      );
    }
    if (
      command.byok &&
      !isComputerVersionAtLeast(
        connection.hello.daemon_version,
        FIRST_BYOK_ENDPOINT_COMPUTER_VERSION,
      )
    ) {
      throw new LocalComputerCapabilityError(
        "Local Computer must be upgraded to use a BYOK endpoint",
      );
    }
    if (
      (command.forgetSelfHosted ||
        command.selfHosted ||
        command.kitAudio !== undefined) &&
      !isComputerVersionAtLeast(
        connection.hello.daemon_version,
        FIRST_SELF_HOSTED_COMPUTER_VERSION,
      )
    ) {
      throw new LocalComputerCapabilityError(
        "Upgrade this Computer to configure self-hosted models",
      );
    }
    if (
      command.byok?.concurrency !== undefined &&
      !isComputerVersionAtLeast(
        connection.hello.daemon_version,
        FIRST_BYOK_CONCURRENCY_COMPUTER_VERSION,
      )
    ) {
      throw new LocalComputerCapabilityError(
        "Local Computer must be upgraded to configure BYOK concurrency",
      );
    }
    if (
      command.runtime === "antigravity" &&
      !isComputerVersionAtLeast(
        connection.hello.daemon_version,
        FIRST_RUNTIME_SETUP_COMPUTER_VERSION,
      )
    ) {
      throw new LocalComputerCapabilityError(
        "Local Computer must be upgraded to use Antigravity as a model source",
      );
    }
    const byokDisplayNameSupported =
      connection.byokDisplayNameSupported === true;
    if (command.byok?.display_name !== undefined && !byokDisplayNameSupported) {
      throw new LocalComputerCapabilityError(
        "Local Computer must be upgraded to configure BYOK model display aliases",
      );
    }
    const timeoutMs =
      command.action === "apply"
        ? MODEL_SOURCE_APPLY_TIMEOUT_MS
        : MODEL_SOURCE_STATUS_TIMEOUT_MS;
    const result = await this.#sendCommand(
      this.#modelSourceWaiters,
      connection,
      command,
      {
        kind: "model_source",
        target: { action: command.action },
        fields: {
          ...(command.mode ? { mode: command.mode } : {}),
          ...(command.runtime ? { runtime: command.runtime } : {}),
          ...(command.localModelId
            ? { local_model_id: command.localModelId }
            : {}),
          ...(command.byok ? { byok: command.byok } : {}),
          ...(command.forgetSelfHosted ? { forget_self_hosted: true } : {}),
          ...(command.selfHosted ? { self_hosted: command.selfHosted } : {}),
          ...(command.kitAudio !== undefined
            ? { kit_audio: command.kitAudio }
            : {}),
        },
        timeoutMs,
        timeoutError: () =>
          new LocalModelSourceError(
            "MODEL_SOURCE_TIMEOUT",
            "Local Computer did not answer the model source command",
            true,
          ),
      },
    );
    if (result.outcome === "failed") {
      throw new LocalModelSourceError(
        result.error.code,
        result.error.message,
        result.error.retryable,
      );
    }
    return {
      ...(result.status
        ? {
            status: {
              ...result.status,
              byok_display_name_supported:
                connection.byokDisplayNameSupported === true,
            },
          }
        : {}),
      ...(result.test_result ? { testResult: result.test_result } : {}),
      ...(result.model_list ? { modelList: result.model_list } : {}),
    };
  }

  /** Samples live rootless hardware and local LLM inference telemetry from the Computer. */
  async systemTelemetry(
    command: LocalSystemTelemetryCommand,
  ): Promise<SystemTelemetrySnapshot> {
    command.signal?.throwIfAborted();
    const connection = this.owners
      .connections()
      .getConnection(command.computerId);
    if (!isServingConnection(connection)) {
      throw new LocalComputerOfflineError();
    }
    if (
      connection.tenantOwners.get(command.tenantId) !== command.ownerActorId
    ) {
      throw new LocalComputerNotFoundError();
    }
    if (
      !isComputerVersionAtLeast(
        connection.hello.daemon_version,
        FIRST_SYSTEM_TELEMETRY_COMPUTER_VERSION,
      )
    ) {
      throw new LocalComputerCapabilityError(
        "Local Computer must be upgraded to report live system telemetry",
      );
    }
    const commandId = this.context.createId();
    const envelope = parseAgentToDaemonEnvelope({
      type: "execute",
      kind: "system_telemetry",
      protocol_version: RUNNER_GATEWAY_PROTOCOL_VERSION,
      command_id: commandId,
      runner_id: command.computerId,
      tenant_id: command.tenantId,
      owner_actor_id: command.ownerActorId,
      connection_epoch: connection.connectionEpoch,
      expires_at: new Date(
        Date.now() + SYSTEM_TELEMETRY_TIMEOUT_MS,
      ).toISOString(),
      action: "snapshot",
    });
    const signal = command.signal;
    let onAbort: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = new Promise<
      CapabilitySystemTelemetrySucceeded | CapabilitySystemTelemetryFailed
    >((resolve, reject) => {
      timer = setTimeout(() => {
        reject(
          new LocalSystemTelemetryError(
            "SYSTEM_TELEMETRY_TIMEOUT",
            "Local Computer did not answer the system telemetry probe",
            true,
          ),
        );
      }, SYSTEM_TELEMETRY_TIMEOUT_MS);
      timer.unref();
      onAbort = () => reject(signal?.reason);
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#telemetryWaiters.set(commandId, {
        connection,
        tenantId: command.tenantId,
        ownerActorId: command.ownerActorId,
        resolve,
        reject,
      });
    });
    let result:
      | CapabilitySystemTelemetrySucceeded
      | CapabilitySystemTelemetryFailed;
    try {
      [, result] = await Promise.all([
        this.owners.connections().sendToCurrentRunner(envelope),
        outcome,
      ]);
    } finally {
      clearTimeout(timer);
      if (onAbort) signal?.removeEventListener("abort", onAbort);
      this.#telemetryWaiters.delete(commandId);
    }
    if (result.outcome === "failed") {
      throw new LocalSystemTelemetryError(
        result.error.code,
        result.error.message,
        result.error.retryable,
      );
    }
    return result.telemetry;
  }

  async localAiControl(
    command: LocalAiControlCommand,
  ): Promise<LocalAiControlResult> {
    command.signal?.throwIfAborted();
    const connection = this.owners
      .connections()
      .getConnection(command.computerId);
    if (!isServingConnection(connection)) {
      throw new LocalComputerOfflineError();
    }
    if (
      connection.tenantOwners.get(command.tenantId) !== command.ownerActorId
    ) {
      throw new LocalComputerNotFoundError();
    }
    if (
      isCliToolsControlAction(command.action) &&
      !connection.cliToolsSupported
    ) {
      throw new LocalAiControlError(
        "CLI_TOOLS_UNSUPPORTED_DAEMON",
        "Update this Local Computer to manage CLI tools.",
        false,
      );
    }
    if (
      !isComputerVersionAtLeast(
        connection.hello.daemon_version,
        FIRST_LOCAL_AI_CONTROL_COMPUTER_VERSION,
      )
    ) {
      throw new LocalComputerCapabilityError(
        "Local Computer must be upgraded to support Local AI control",
      );
    }
    if (
      isLocalHealthControlAction(command.action) &&
      !isComputerVersionAtLeast(
        connection.hello.daemon_version,
        FIRST_LOCAL_HEALTH_TUNING_COMPUTER_VERSION,
      )
    ) {
      throw new LocalComputerCapabilityError(
        "Local Computer must be upgraded to support local model health checkup",
      );
    }
    if (
      isDshExtensionsControlAction(command.action) &&
      !connection.dshExtensionsSupported
    ) {
      throw new LocalComputerCapabilityError(
        "Local Computer must be upgraded to support DeepSeek Harness extension management",
      );
    }
    if (
      isMcpToolsBaselineControlAction(command.action) &&
      !connection.mcpToolsBaselineSupported
    ) {
      throw new LocalComputerCapabilityError(
        "Local Computer must be upgraded to support MCP tool baseline protection",
      );
    }
    const timeoutMs = localAiControlTimeoutMs(command.action);
    const commandId = this.context.createId();
    const envelope = parseAgentToDaemonEnvelope({
      type: "execute",
      kind: "local_ai_control",
      protocol_version: RUNNER_GATEWAY_PROTOCOL_VERSION,
      command_id: commandId,
      runner_id: command.computerId,
      tenant_id: command.tenantId,
      owner_actor_id: command.ownerActorId,
      connection_epoch: connection.connectionEpoch,
      expires_at: new Date(Date.now() + timeoutMs).toISOString(),
      action: command.action,
      ...(command.payload ? { payload: command.payload } : {}),
    });
    const signal = command.signal;
    let onAbort: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = new Promise<
      CapabilityLocalAiControlSucceeded | CapabilityLocalAiControlFailed
    >((resolve, reject) => {
      timer = setTimeout(() => {
        reject(
          new LocalAiControlError(
            "LOCAL_AI_CONTROL_TIMEOUT",
            "Local Computer did not answer the local AI control command",
            true,
          ),
        );
      }, timeoutMs);
      timer.unref();
      onAbort = () => reject(signal?.reason);
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#localAiControlWaiters.set(commandId, {
        connection,
        tenantId: command.tenantId,
        ownerActorId: command.ownerActorId,
        resolve,
        reject,
      });
    });
    let result:
      | CapabilityLocalAiControlSucceeded
      | CapabilityLocalAiControlFailed;
    try {
      [, result] = await Promise.all([
        this.owners.connections().sendToCurrentRunner(envelope),
        outcome,
      ]);
    } finally {
      clearTimeout(timer);
      if (onAbort) signal?.removeEventListener("abort", onAbort);
      this.#localAiControlWaiters.delete(commandId);
    }
    if (result.outcome === "failed") {
      throw new LocalAiControlError(
        result.error.code,
        result.error.message,
        result.error.retryable,
      );
    }
    return {
      action: command.action,
      result: result.result,
    };
  }

  async downloadSource(
    command: LocalDownloadSourceCommand,
  ): Promise<DownloadSourceState> {
    const connection = this.#requireOwnerConnection(command);
    if (
      !isComputerVersionAtLeast(
        connection.hello.daemon_version,
        FIRST_DOWNLOAD_SOURCE_COMPUTER_VERSION,
      )
    ) {
      throw new LocalComputerCapabilityError(
        "Local Computer must be upgraded to change its download source",
      );
    }
    const timeoutMs = 15_000;
    const result = await this.#sendCommand(
      this.#downloadSourceWaiters,
      connection,
      command,
      {
        kind: "download_source",
        target: { action: command.action },
        fields: {
          ...(command.preference ? { preference: command.preference } : {}),
        },
        timeoutMs,
        timeoutError: () =>
          new LocalDownloadSourceError(
            "DOWNLOAD_SOURCE_TIMEOUT",
            "Local Computer did not answer the download source command",
            true,
          ),
      },
    );
    if (result.outcome === "failed") {
      throw new LocalDownloadSourceError(
        result.error.code,
        result.error.message,
        result.error.retryable,
      );
    }
    return result.download_source;
  }

  /**
   * Sends one owner-scoped local plugin configuration command to the Computer.
   * Allowlisted secret values travel only inside the transient envelope and are
   * never logged, stored in TeamHub, or echoed back.
   */
  async configurePlugin(
    command: LocalPluginConfigureCommand,
  ): Promise<PluginDiagnostic> {
    return (await this.#executePlugin(command)).plugin;
  }

  async exchangeChannel(
    command: LocalPluginConfigureCommand,
    request: PluginChannelRequest,
    media?: Uint8Array,
  ) {
    if (!media) return this.#exchangeChannel(command, request);
    if (media.byteLength <= MAX_INLINE_MEDIA_BYTES)
      return this.#exchangeChannel(command, {
        ...request,
        data_base64: Buffer.from(media).toString("base64"),
      });
    // A larger file does not fit the control frame, so the Computer downloads it.
    const content = this.owners.contextViewContent();
    const connection = this.#requireOwnerConnection(command);
    if (!content || !connection.pluginInventory?.media_download)
      throw new LocalPluginError(
        "CHANNEL_MEDIA_TOO_LARGE",
        "Local Computer must be upgraded to send a file this large",
        false,
      );
    const file = content.publishMedia(command.computerId, media);
    try {
      return await this.#exchangeChannel(command, {
        ...request,
        data_sha256: file.sha256,
      });
    } finally {
      file.release();
    }
  }

  async #exchangeChannel(
    command: LocalPluginConfigureCommand,
    request: PluginChannelRequest,
  ) {
    const sent = { ...request };
    // An older Computer closes the connection on a field it cannot decode.
    if (!this.#requireOwnerConnection(command).pluginInventory?.media_download)
      delete sent.language;
    const reply = await this.#executePlugin(command, sent);
    if (!reply.channel_result)
      throw new Error("Missing local channel response");
    if (request.method === "disconnect") return reply.channel_result;
    const channel = reply.plugin.channels?.find(
      (item) => item.id === request.channel_id,
    );
    if (!channel) throw new Error("Channel descriptor missing");
    return {
      ...reply.channel_result,
      label: channel.name,
      capabilities: channel.capabilities ?? ["text"],
      max_text_chars: channel.max_text_chars ?? 3000,
    };
  }

  async #executePlugin(
    command: LocalPluginConfigureCommand,
    request?: PluginChannelRequest,
  ) {
    const connection = this.#requireOwnerConnection(command);
    // Welcome advertises Gateway support only. An empty inventory is a
    // positive acknowledgement from this exact Computer connection.
    if (!connection.pluginInventory) {
      throw new LocalComputerCapabilityError(
        "Local Computer has not reported plugin support on this connection",
      );
    }
    // An older Computer closes the connection on a field it cannot decode.
    // Only one that installs and signs in to plugins reports these states.
    if (
      (command.signIn !== undefined || command.install !== undefined) &&
      !connection.pluginInventory.plugins.some(
        (plugin) =>
          plugin.id === command.pluginId && (plugin.sign_in || plugin.install),
      )
    ) {
      throw new LocalComputerCapabilityError(
        "Local Computer cannot install or sign in to this plugin",
      );
    }
    const result = await this.#sendCommand(
      this.#localPluginWaiters,
      connection,
      command,
      {
        kind: "local_plugin",
        target: {
          action: request ? "channel" : "configure",
          plugin_id: command.pluginId,
          ...(command.fingerprint ? { fingerprint: command.fingerprint } : {}),
        },
        fields: {
          ...(request ? { channel_request: request } : {}),
          ...(command.enabled !== undefined
            ? { enabled: command.enabled }
            : {}),
          ...(command.allowUnverified !== undefined
            ? { allow_unverified: command.allowUnverified }
            : {}),
          ...(command.disconnectConnector
            ? { disconnect_connector: command.disconnectConnector }
            : {}),
          ...(command.authorizeConnector
            ? { authorize_connector: command.authorizeConnector }
            : {}),
          ...(command.signIn !== undefined ? { sign_in: command.signIn } : {}),
          ...(command.install !== undefined
            ? { install: command.install }
            : {}),
          ...(command.uninstall ? { uninstall: true } : {}),
          ...(command.envEntries && command.envEntries.length > 0
            ? { env_entries: [...command.envEntries] }
            : {}),
          ...(command.clearEnvKeys && command.clearEnvKeys.length > 0
            ? { clear_env_keys: [...command.clearEnvKeys] }
            : {}),
        },
        timeoutMs:
          request?.method === "send_media"
            ? CHANNEL_MEDIA_TIMEOUT_MS
            : request
              ? 20_000
              : LOCAL_PLUGIN_TIMEOUT_MS,
        timeoutError: () =>
          new LocalPluginError(
            "LOCAL_PLUGIN_TIMEOUT",
            "Local Computer did not answer the local plugin command",
            true,
          ),
      },
    );
    if (result.outcome === "failed") {
      throw new LocalPluginError(
        result.error.code,
        result.error.message,
        result.error.retryable,
      );
    }
    return result;
  }

  /** Sends one managed runtime setup command (status, install, login, submit_code, cancel). */
  async runtimeSetup(
    command: LocalRuntimeSetupCommand,
  ): Promise<LocalRuntimeSetupStatus> {
    const connection = this.#requireOwnerConnection(command);
    if (
      !isComputerVersionAtLeast(
        connection.hello.daemon_version,
        FIRST_RUNTIME_SETUP_COMPUTER_VERSION,
      )
    ) {
      throw new LocalComputerCapabilityError(
        "Local Computer must be upgraded to run one-click runtime setup",
      );
    }
    const result = await this.#sendCommand(
      this.#runtimeSetupWaiters,
      connection,
      command,
      {
        kind: "runtime_setup",
        target: { runtime: command.runtime, action: command.action },
        fields: {
          ...(command.method ? { method: command.method } : {}),
          ...(command.code ? { code: command.code } : {}),
        },
        timeoutMs: RUNTIME_SETUP_TIMEOUT_MS,
        timeoutError: () =>
          new LocalRuntimeSetupError(
            "RUNTIME_SETUP_TIMEOUT",
            "Local Computer did not answer the runtime setup command",
            true,
          ),
      },
    );
    if (result.outcome === "failed") {
      throw new LocalRuntimeSetupError(
        result.error.code,
        result.error.message,
        result.error.retryable,
      );
    }
    return result.status;
  }

  /** Fails every browser, permission, model-source, download-source, runtime-setup, telemetry, local-AI-control, and local-skill command waiting on this connection. */
  rejectConnectionWaiters(connection: ConnectedRunner): void {
    for (const waiters of [
      this.#browserWaiters,
      this.#permissionWaiters,
      this.#modelSourceWaiters,
      this.#downloadSourceWaiters,
      this.#localPluginWaiters,
      this.#runtimeSetupWaiters,
    ]) {
      for (const [commandId, waiter] of waiters) {
        if (waiter.connection !== connection) continue;
        waiters.delete(commandId);
        waiter.reject(new LocalComputerOfflineError());
      }
    }
    for (const [commandId, waiter] of this.#telemetryWaiters) {
      if (waiter.connection !== connection) continue;
      this.#telemetryWaiters.delete(commandId);
      waiter.reject(new LocalComputerOfflineError());
    }
    for (const [commandId, waiter] of this.#localAiControlWaiters) {
      if (waiter.connection !== connection) continue;
      this.#localAiControlWaiters.delete(commandId);
      waiter.reject(new LocalComputerOfflineError());
    }
    for (const [commandId, waiters] of this.#localSkillWaiters) {
      for (const waiter of [...waiters]) {
        if (waiter.connection !== connection) continue;
        waiter.reject(new LocalComputerOfflineError());
      }
      if (waiters.size === 0) this.#localSkillWaiters.delete(commandId);
    }
  }

  async scanLocalSkills(
    command: LocalSkillScanCommand,
  ): Promise<LocalSkillScanResult> {
    command.signal?.throwIfAborted();
    if (!isSupportedLocalRuntimeType(command.runtimeType)) {
      throw new LocalSkillOperationError(
        "LOCAL_SKILL_COMMAND_INVALID",
        "Local Skill Runtime type is invalid",
        false,
      );
    }
    const connection = this.#requireOwnerConnection(command);
    this.#assertLocalSkillScanSupported(connection, command.runtimeType);
    const envelope = parseAgentToDaemonEnvelope({
      type: "execute",
      kind: "skills_scan",
      protocol_version: RUNNER_GATEWAY_PROTOCOL_VERSION,
      command_id: command.commandId,
      runner_id: command.computerId,
      tenant_id: command.tenantId,
      owner_actor_id: command.ownerActorId,
      connection_epoch: connection.connectionEpoch,
      expires_at: command.expiresAt,
      scan_id: command.scanId,
      runtime_type: command.runtimeType,
    });
    if (envelope.type !== "execute" || envelope.kind !== "skills_scan") {
      throw new RunnerGatewayProtocolError("Invalid Local Skill scan command");
    }
    const outcome = this.#waitForLocalSkillOutcome(
      {
        commandId: command.commandId,
        expiresAt: command.expiresAt,
        kind: "skills_scan",
        ownerActorId: command.ownerActorId,
        runtimeType: command.runtimeType,
        scanId: command.scanId,
        signal: command.signal,
        tenantId: command.tenantId,
      },
      connection,
    );
    await this.owners
      .connections()
      .sendToCurrentRunner(envelope)
      .catch(() => undefined);
    const result = requireLocalSkillScan(await outcome);
    return {
      scanId: result.scan_id,
      computerId: result.runner_id,
      runtimeType: result.runtime_type,
      expiresAt: result.expires_at,
      items: result.items.map((item) => ({
        candidateRef: item.candidate_ref,
        ...(item.native_source
          ? {
              nativeSource: item.native_source,
              nativeEnabled: item.native_enabled,
            }
          : {}),
        name: item.name,
        description: item.description,
        packageSha256: item.package_sha256,
        fileCount: item.file_count,
        sizeBytes: item.size_bytes,
        normalizations: [...item.normalizations],
        riskFlags: [...item.risk_flags],
        importability: item.importability,
        ...(item.error_code ? { errorCode: item.error_code } : {}),
        ...(item.error_detail ? { errorDetail: item.error_detail } : {}),
        ...(item.manifest_excerpt
          ? { manifestExcerpt: item.manifest_excerpt }
          : {}),
      })),
    };
  }

  async packageLocalSkill(
    command: LocalSkillPackageCommand,
  ): Promise<LocalSkillPackageArchive> {
    command.signal?.throwIfAborted();
    if (!isSupportedLocalRuntimeType(command.runtimeType)) {
      throw new LocalSkillOperationError(
        "LOCAL_SKILL_COMMAND_INVALID",
        "Local Skill Runtime type is invalid",
        false,
      );
    }
    const connection = this.#requireOwnerConnection(command);
    this.#assertLocalSkillPackageSupported(connection, command.runtimeType);
    const envelope = parseAgentToDaemonEnvelope({
      type: "execute",
      kind: "skills_package",
      protocol_version: RUNNER_GATEWAY_PROTOCOL_VERSION,
      command_id: command.commandId,
      runner_id: command.computerId,
      tenant_id: command.tenantId,
      owner_actor_id: command.ownerActorId,
      connection_epoch: connection.connectionEpoch,
      expires_at: command.expiresAt,
      runtime_type: command.runtimeType,
      skill_name: command.skillName,
      ...(command.expectedPackageSha256
        ? { expected_package_sha256: command.expectedPackageSha256 }
        : {}),
    });
    if (envelope.type !== "execute" || envelope.kind !== "skills_package") {
      throw new RunnerGatewayProtocolError(
        "Invalid Local Skill package command",
      );
    }
    const outcome = this.#waitForLocalSkillOutcome(
      {
        commandId: command.commandId,
        expiresAt: command.expiresAt,
        kind: "skills_package",
        ownerActorId: command.ownerActorId,
        runtimeType: command.runtimeType,
        skillName: command.skillName,
        signal: command.signal,
        tenantId: command.tenantId,
      },
      connection,
    );
    await this.owners
      .connections()
      .sendToCurrentRunner(envelope)
      .catch(() => undefined);
    const result = requireLocalSkillPackage(await outcome);
    return {
      computerId: result.runner_id,
      runtimeType: result.runtime_type,
      skillName: result.skill_name,
      description: result.description,
      packageSha256: result.package_sha256,
      fileCount: result.file_count,
      sizeBytes: result.size_bytes,
      riskFlags: [...result.risk_flags],
      archiveZipBase64: result.archive_zip_base64,
    };
  }

  receiveLocalSkillOutcome(
    connection: ConnectedRunner,
    outcome: LocalSkillOutcome,
  ): void {
    if (
      outcome.runner_id !== connection.runnerId ||
      outcome.connection_epoch !== connection.connectionEpoch ||
      connection.tenantOwners.get(outcome.tenant_id) !== outcome.owner_actor_id
    ) {
      throw new RunnerGatewayProtocolError(
        "Runner Local Skill outcome identity mismatch",
      );
    }
    const waiters = this.#localSkillWaiters.get(outcome.command_id);
    if (!waiters) return;
    const matched = [...waiters].filter((waiter) => {
      if (
        waiter.connection !== connection ||
        waiter.tenantId !== outcome.tenant_id ||
        waiter.ownerActorId !== outcome.owner_actor_id ||
        waiter.kind !== outcome.kind
      ) {
        return false;
      }
      if (outcome.kind === "skills_scan") {
        return (
          waiter.scanId === outcome.scan_id &&
          (!("runtime_type" in outcome) ||
            waiter.runtimeType === outcome.runtime_type)
        );
      }
      return (
        (!("skill_name" in outcome) ||
          !outcome.skill_name ||
          waiter.skillName === outcome.skill_name) &&
        (!("runtime_type" in outcome) ||
          waiter.runtimeType === outcome.runtime_type)
      );
    });
    if (matched.length === 0) {
      throw new RunnerGatewayProtocolError(
        "Runner Local Skill command identity mismatch",
      );
    }
    for (const waiter of matched) waiter.resolve(outcome);
  }

  #waitForLocalSkillOutcome(
    command: {
      readonly commandId: string;
      readonly expiresAt: string;
      readonly kind: "skills_scan" | "skills_package";
      readonly ownerActorId: string;
      readonly runtimeType: LocalSkillScanCommand["runtimeType"];
      readonly scanId?: string;
      readonly skillName?: string;
      readonly signal?: AbortSignal;
      readonly tenantId: string;
    },
    connection: ConnectedRunner,
  ): Promise<LocalSkillOutcome> {
    const { commandId, expiresAt, signal } = command;
    return new Promise<LocalSkillOutcome>((resolve, reject) => {
      const waiters = this.#localSkillWaiters.get(commandId) ?? new Set();
      const finish = (
        result:
          | { readonly outcome: LocalSkillOutcome }
          | { readonly error: unknown },
      ) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        waiters.delete(waiter);
        if (waiters.size === 0) this.#localSkillWaiters.delete(commandId);
        if ("outcome" in result) resolve(result.outcome);
        else reject(result.error);
      };
      const waiter = {
        connection,
        kind: command.kind,
        tenantId: command.tenantId,
        ownerActorId: command.ownerActorId,
        scanId: command.scanId,
        skillName: command.skillName,
        runtimeType: command.runtimeType,
        resolve: (outcome: LocalSkillOutcome) => finish({ outcome }),
        reject: (error: unknown) => finish({ error }),
      };
      const onAbort = () => finish({ error: signal?.reason });
      const timeoutMs = Math.min(
        2_147_483_647,
        Math.max(0, Date.parse(expiresAt) - Date.now()),
      );
      const timer = setTimeout(
        () =>
          finish({
            error: new LocalSkillOperationError(
              "LOCAL_SKILL_COMMAND_EXPIRED",
              "Local Skill command expired",
              false,
            ),
          }),
        timeoutMs,
      );
      timer.unref();
      waiters.add(waiter);
      this.#localSkillWaiters.set(commandId, waiters);
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) onAbort();
    });
  }

  // Only the non-secret target is retained for response matching. Credentials
  // and login codes belong to the outbound envelope alone.
  async #sendCommand<
    Outcome extends { kind: string },
    Target extends { action: string },
  >(
    waiters: Map<string, CommandWaiter<Outcome, Target>>,
    connection: ConnectedRunner,
    command: OwnerCommand,
    request: {
      readonly kind: Outcome["kind"];
      readonly target: Target;
      readonly fields: Readonly<Record<string, unknown>>;
      readonly timeoutMs: number;
      readonly timeoutError: () => Error;
    },
  ): Promise<Outcome> {
    const commandId = this.context.createId();
    const { signal, tenantId, ownerActorId } = command;
    const { target, timeoutMs, timeoutError } = request;
    const envelope = parseAgentToDaemonEnvelope({
      ...request.fields,
      ...target,
      type: "execute",
      kind: request.kind,
      protocol_version: RUNNER_GATEWAY_PROTOCOL_VERSION,
      command_id: commandId,
      runner_id: command.computerId,
      tenant_id: tenantId,
      owner_actor_id: ownerActorId,
      connection_epoch: connection.connectionEpoch,
      expires_at: new Date(Date.now() + timeoutMs).toISOString(),
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const outcome = new Promise<Outcome>((resolve, reject) => {
      timer = setTimeout(() => reject(timeoutError()), timeoutMs);
      timer.unref();
      onAbort = () => reject(signal?.reason);
      signal?.addEventListener("abort", onAbort, { once: true });
      waiters.set(commandId, {
        connection,
        tenantId,
        ownerActorId,
        target,
        resolve,
        reject,
      });
    });
    try {
      const [, result] = await Promise.all([
        this.owners.connections().sendToCurrentRunner(envelope),
        outcome,
      ]);
      return result;
    } finally {
      clearTimeout(timer);
      if (onAbort) signal?.removeEventListener("abort", onAbort);
      waiters.delete(commandId);
    }
  }

  #requireOwnerConnection(command: OwnerCommand): ConnectedRunner {
    command.signal?.throwIfAborted();
    const connection = this.owners
      .connections()
      .getConnection(command.computerId);
    if (!isServingConnection(connection)) {
      throw new LocalComputerOfflineError();
    }
    if (
      connection.tenantOwners.get(command.tenantId) !== command.ownerActorId
    ) {
      throw new LocalComputerNotFoundError();
    }
    return connection;
  }

  /**
   * The Daemon scans local Skill directories directly on disk without requiring
   * the target Runtime to be live in `hello.runtimes`, so capability gating
   * depends only on whether the Daemon release decodes that Runtime.
   */
  #assertLocalSkillScanSupported(
    connection: ConnectedRunner,
    runtimeType: LocalSkillScanCommand["runtimeType"],
  ): void {
    if (runtimeType === "codex" || runtimeType === "claude") {
      return;
    }
    if (runtimeType === "dsh") {
      if (
        !isComputerVersionAtLeast(
          connection.hello.daemon_version,
          FIRST_DSH_LOCAL_SKILLS_COMPUTER_VERSION,
        )
      ) {
        throw new LocalComputerCapabilityError(
          'Upgrade Local Computer to scan "dsh" Skills',
        );
      }
      return;
    }
    if (
      !isComputerVersionAtLeast(
        connection.hello.daemon_version,
        FIRST_EXTENDED_LOCAL_SKILLS_SCAN_COMPUTER_VERSION,
      )
    ) {
      throw new LocalComputerCapabilityError(
        `Upgrade Local Computer to scan "${runtimeType}" Skills`,
      );
    }
  }

  /**
   * Packaging a local Skill reads only the Runtime's whitelisted disk roots, so
   * dispatch is gated on Daemon protocol support rather than `hello.runtimes`.
   */
  #assertLocalSkillPackageSupported(
    connection: ConnectedRunner,
    runtimeType: LocalSkillPackageCommand["runtimeType"],
  ): void {
    if (
      !isComputerVersionAtLeast(
        connection.hello.daemon_version,
        FIRST_LOCAL_SKILL_IMPORT_COMPUTER_VERSION,
      )
    ) {
      throw new LocalComputerCapabilityError(
        "Upgrade Local Computer to import local Skills",
      );
    }
    if (
      runtimeType === "dsh" &&
      !isComputerVersionAtLeast(
        connection.hello.daemon_version,
        FIRST_DSH_LOCAL_SKILLS_COMPUTER_VERSION,
      )
    ) {
      throw new LocalComputerCapabilityError(
        'Upgrade Local Computer to import "dsh" Skills',
      );
    }
  }

  #receiveCommand<
    Outcome extends LocalSkillCommandIdentity & {
      kind: string;
      action: string;
    },
    Target extends { action: string },
  >(
    waiters: Map<string, CommandWaiter<Outcome, Target>>,
    connection: ConnectedRunner,
    envelope: Outcome,
    matchesTarget?: (target: Target) => boolean,
  ): void {
    if (
      envelope.connection_epoch !== connection.connectionEpoch ||
      connection.tenantOwners.get(envelope.tenant_id) !==
        envelope.owner_actor_id
    ) {
      throw new RunnerGatewayProtocolError(
        `Runner ${envelope.kind} outcome identity mismatch`,
      );
    }
    const waiter = waiters.get(envelope.command_id);
    if (!waiter) return;
    if (
      waiter.connection !== connection ||
      waiter.tenantId !== envelope.tenant_id ||
      waiter.ownerActorId !== envelope.owner_actor_id ||
      waiter.target.action !== envelope.action ||
      (matchesTarget && !matchesTarget(waiter.target))
    ) {
      throw new RunnerGatewayProtocolError(
        `Runner ${envelope.kind} command identity mismatch`,
      );
    }
    waiters.delete(envelope.command_id);
    waiter.resolve(envelope);
  }

  receiveBrowserOutcome(
    connection: ConnectedRunner,
    envelope: CapabilityBrowserConnected | CapabilityBrowserFailed,
  ): void {
    this.#receiveCommand(this.#browserWaiters, connection, envelope);
  }

  receivePermissionOutcome(
    connection: ConnectedRunner,
    envelope:
      | CapabilityComputerPermissionSucceeded
      | CapabilityComputerPermissionFailed,
  ): void {
    this.#receiveCommand(this.#permissionWaiters, connection, envelope);
  }

  receiveModelSourceOutcome(
    connection: ConnectedRunner,
    envelope: CapabilityModelSourceSucceeded | CapabilityModelSourceFailed,
  ): void {
    this.#receiveCommand(this.#modelSourceWaiters, connection, envelope);
  }

  receiveDownloadSourceOutcome(
    connection: ConnectedRunner,
    envelope:
      | CapabilityDownloadSourceSucceeded
      | CapabilityDownloadSourceFailed,
  ): void {
    this.#receiveCommand(this.#downloadSourceWaiters, connection, envelope);
  }

  receivePluginOutcome(
    connection: ConnectedRunner,
    envelope: CapabilityPluginSucceeded | CapabilityPluginFailed,
  ): void {
    this.#receiveCommand(
      this.#localPluginWaiters,
      connection,
      envelope,
      (target) =>
        envelope.outcome === "failed" ||
        (target.plugin_id === envelope.plugin.id &&
          (target.fingerprint === undefined ||
            target.fingerprint === envelope.plugin.fingerprint)),
    );
  }

  receiveRuntimeSetupOutcome(
    connection: ConnectedRunner,
    envelope: CapabilityRuntimeSetupSucceeded | CapabilityRuntimeSetupFailed,
  ): void {
    this.#receiveCommand(
      this.#runtimeSetupWaiters,
      connection,
      envelope,
      (target) => target.runtime === envelope.runtime,
    );
  }

  receiveSystemTelemetryOutcome(
    connection: ConnectedRunner,
    envelope:
      | CapabilitySystemTelemetrySucceeded
      | CapabilitySystemTelemetryFailed,
  ): void {
    if (
      envelope.connection_epoch !== connection.connectionEpoch ||
      connection.tenantOwners.get(envelope.tenant_id) !==
        envelope.owner_actor_id
    ) {
      throw new RunnerGatewayProtocolError(
        "Runner system telemetry outcome identity mismatch",
      );
    }
    const waiter = this.#telemetryWaiters.get(envelope.command_id);
    if (!waiter) return;
    if (
      waiter.connection !== connection ||
      waiter.tenantId !== envelope.tenant_id ||
      waiter.ownerActorId !== envelope.owner_actor_id
    ) {
      throw new RunnerGatewayProtocolError(
        "Runner system telemetry command identity mismatch",
      );
    }
    this.#telemetryWaiters.delete(envelope.command_id);
    waiter.resolve(envelope);
  }

  receiveLocalAiControlOutcome(
    connection: ConnectedRunner,
    envelope:
      | CapabilityLocalAiControlSucceeded
      | CapabilityLocalAiControlFailed,
  ): void {
    if (
      envelope.connection_epoch !== connection.connectionEpoch ||
      connection.tenantOwners.get(envelope.tenant_id) !==
        envelope.owner_actor_id
    ) {
      throw new RunnerGatewayProtocolError(
        "Runner local AI control outcome identity mismatch",
      );
    }
    const waiter = this.#localAiControlWaiters.get(envelope.command_id);
    if (!waiter) return;
    if (
      waiter.connection !== connection ||
      waiter.tenantId !== envelope.tenant_id ||
      waiter.ownerActorId !== envelope.owner_actor_id
    ) {
      throw new RunnerGatewayProtocolError(
        "Runner local AI control command identity mismatch",
      );
    }
    this.#localAiControlWaiters.delete(envelope.command_id);
    waiter.resolve(envelope);
  }
}

export const isLocalSkillOutcome = (
  envelope: DaemonToAgentEnvelope,
): envelope is LocalSkillOutcome =>
  envelope.type === "executed" &&
  (envelope.kind === "skills_scan" || envelope.kind === "skills_package");

// The Computer verifies a configure by connecting through the extension.
const BROWSER_CONNECTION_TIMEOUT_MS = 60_000;
// A prompt can hold the Computer briefly while macOS shows its dialog; the
// Computer itself gives Desktop 10 s per step.
const COMPUTER_PERMISSION_TIMEOUT_MS = 30_000;
const MODEL_SOURCE_STATUS_TIMEOUT_MS = 45_000;
const MODEL_SOURCE_APPLY_TIMEOUT_MS = 180_000;
const SYSTEM_TELEMETRY_TIMEOUT_MS = 10_000;
const LOCAL_AI_CONTROL_TIMEOUT_MS = 10_000;
const LOCAL_HEALTH_MUTATION_TIMEOUT_MS = 30_000;
const LOCAL_OCR_TIMEOUT_MS = 60_000;
const DSH_EXTENSIONS_LIST_TIMEOUT_MS = 15_000;
const DSH_EXTENSIONS_MARKET_TIMEOUT_MS = 25_000;
const DSH_EXTENSIONS_PROBE_TIMEOUT_MS = 35_000;
const DSH_EXTENSIONS_INSTALL_TIMEOUT_MS = 150_000;
const LOCAL_HEALTH_EXTENDED_TIMEOUT_ACTIONS: ReadonlySet<string> = new Set([
  "local_health_run_checkup",
  "local_health_prepare_apply",
  "local_health_apply_daemon",
  "local_health_finalize_snapshot",
  "local_health_rollback_daemon",
]);
const localAiControlTimeoutMs = (action: string): number => {
  if (action === "local_ocr") return LOCAL_OCR_TIMEOUT_MS;
  if (
    action === "dsh_extensions_install" ||
    action === "dsh_extensions_uninstall"
  ) {
    return DSH_EXTENSIONS_INSTALL_TIMEOUT_MS;
  }
  if (
    action === "dsh_extensions_set_enabled" ||
    action === "dsh_extensions_probe"
  ) {
    return DSH_EXTENSIONS_PROBE_TIMEOUT_MS;
  }
  if (action === "dsh_extensions_refresh_market") {
    return DSH_EXTENSIONS_MARKET_TIMEOUT_MS;
  }
  if (action === "dsh_extensions_list") {
    return DSH_EXTENSIONS_LIST_TIMEOUT_MS;
  }
  return LOCAL_HEALTH_EXTENDED_TIMEOUT_ACTIONS.has(action)
    ? LOCAL_HEALTH_MUTATION_TIMEOUT_MS
    : LOCAL_AI_CONTROL_TIMEOUT_MS;
};
const LOCAL_PLUGIN_TIMEOUT_MS = 45_000;
// The Computer downloads the file and the plugin uploads it within this time.
const CHANNEL_MEDIA_TIMEOUT_MS = 180_000;
const MAX_INLINE_MEDIA_BYTES = 512 * 1024;
const RUNTIME_SETUP_TIMEOUT_MS = 35_000;

const requireLocalSkillScan = (
  outcome: LocalSkillOutcome,
): CapabilitySkillsScanned => {
  if (outcome.kind !== "skills_scan") {
    throw new RunnerGatewayProtocolError(
      "Unexpected Local Skill scan outcome kind",
    );
  }
  if (outcome.outcome === "failed") {
    throw new LocalSkillOperationError(
      outcome.error.code,
      outcome.error.message,
      outcome.error.retryable,
    );
  }
  return outcome;
};

const requireLocalSkillPackage = (
  outcome: LocalSkillOutcome,
): CapabilitySkillsPackaged => {
  if (outcome.kind !== "skills_package") {
    throw new RunnerGatewayProtocolError(
      "Unexpected Local Skill package outcome kind",
    );
  }
  if (outcome.outcome === "failed") {
    throw new LocalSkillOperationError(
      outcome.error.code,
      outcome.error.message,
      outcome.error.retryable,
    );
  }
  return outcome;
};
