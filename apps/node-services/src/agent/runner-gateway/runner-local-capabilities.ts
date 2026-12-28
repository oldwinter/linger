import type {
  ByokModelList,
  ByokTestResult,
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
    {
      readonly connection: ConnectedRunner;
      readonly tenantId: string;
      readonly ownerActorId: string;
      readonly action: LocalBrowserConnectionCommand["action"];
      readonly resolve: (
        outcome: CapabilityBrowserConnected | CapabilityBrowserFailed,
      ) => void;
      readonly reject: (error: unknown) => void;
    }
  >();

  readonly #permissionWaiters = new Map<
    string,
    {
      readonly connection: ConnectedRunner;
      readonly tenantId: string;
      readonly ownerActorId: string;
      readonly action: LocalComputerPermissionCommand["action"];
      readonly resolve: (
        outcome:
          | CapabilityComputerPermissionSucceeded
          | CapabilityComputerPermissionFailed,
      ) => void;
      readonly reject: (error: unknown) => void;
    }
  >();

  readonly #downloadSourceWaiters = new Map<
    string,
    {
      readonly connection: ConnectedRunner;
      readonly tenantId: string;
      readonly ownerActorId: string;
      readonly action: LocalDownloadSourceCommand["action"];
      readonly resolve: (
        outcome:
          | CapabilityDownloadSourceSucceeded
          | CapabilityDownloadSourceFailed,
      ) => void;
      readonly reject: (error: unknown) => void;
    }
  >();

  readonly #modelSourceWaiters = new Map<
    string,
    {
      readonly connection: ConnectedRunner;
      readonly tenantId: string;
      readonly ownerActorId: string;
      readonly action: LocalModelSourceCommand["action"];
      readonly resolve: (
        outcome: CapabilityModelSourceSucceeded | CapabilityModelSourceFailed,
      ) => void;
      readonly reject: (error: unknown) => void;
    }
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
    {
      readonly connection: ConnectedRunner;
      readonly tenantId: string;
      readonly ownerActorId: string;
      readonly runtime: LocalRuntimeSetupCommand["runtime"];
      readonly action: LocalRuntimeSetupCommand["action"];
      readonly resolve: (
        outcome: CapabilityRuntimeSetupSucceeded | CapabilityRuntimeSetupFailed,
      ) => void;
      readonly reject: (error: unknown) => void;
    }
  >();

  constructor(
    private readonly context: RunnerGatewayContext,
    private readonly owners: Pick<RunnerGatewayControllers, "connections">,
  ) {}

  /**
   * Sends one browser connection command and waits for its outcome. The
   * extension token travels only inside the envelope; it is never logged,
   * stored, or echoed back.
   */
  async connectLocalBrowser(
    command: LocalBrowserConnectionCommand,
  ): Promise<LocalBrowserConnectionStatus> {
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
    const commandId = this.context.createId();
    const envelope = parseAgentToDaemonEnvelope({
      type: "execute",
      kind: "browser_connect",
      protocol_version: RUNNER_GATEWAY_PROTOCOL_VERSION,
      command_id: commandId,
      runner_id: command.computerId,
      tenant_id: command.tenantId,
      owner_actor_id: command.ownerActorId,
      connection_epoch: connection.connectionEpoch,
      expires_at: new Date(
        Date.now() + BROWSER_CONNECTION_TIMEOUT_MS,
      ).toISOString(),
      action: command.action,
      ...(command.profile ? { profile: command.profile } : {}),
      ...(command.extensionToken !== undefined
        ? { extension_token: command.extensionToken }
        : {}),
    });
    const signal = command.signal;
    let onAbort: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = new Promise<
      CapabilityBrowserConnected | CapabilityBrowserFailed
    >((resolve, reject) => {
      timer = setTimeout(() => {
        reject(
          new LocalBrowserConnectionError(
            "BROWSER_CONNECTION_TIMEOUT",
            "Local Computer did not answer the browser connection command",
            true,
          ),
        );
      }, BROWSER_CONNECTION_TIMEOUT_MS);
      timer.unref();
      onAbort = () => reject(signal?.reason);
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#browserWaiters.set(commandId, {
        connection,
        tenantId: command.tenantId,
        ownerActorId: command.ownerActorId,
        action: command.action,
        resolve,
        reject,
      });
    });
    let result: CapabilityBrowserConnected | CapabilityBrowserFailed;
    try {
      [, result] = await Promise.all([
        this.owners.connections().sendToCurrentRunner(envelope),
        outcome,
      ]);
    } finally {
      clearTimeout(timer);
      if (onAbort) signal?.removeEventListener("abort", onAbort);
      this.#browserWaiters.delete(commandId);
    }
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
    const commandId = this.context.createId();
    const envelope = parseAgentToDaemonEnvelope({
      type: "execute",
      kind: "computer_permission",
      protocol_version: RUNNER_GATEWAY_PROTOCOL_VERSION,
      command_id: commandId,
      runner_id: command.computerId,
      tenant_id: command.tenantId,
      owner_actor_id: command.ownerActorId,
      connection_epoch: connection.connectionEpoch,
      expires_at: new Date(
        Date.now() + COMPUTER_PERMISSION_TIMEOUT_MS,
      ).toISOString(),
      action: command.action,
      ...(command.subject ? { subject: command.subject } : {}),
      ...(command.permission ? { permission: command.permission } : {}),
    });
    const signal = command.signal;
    let onAbort: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = new Promise<
      CapabilityComputerPermissionSucceeded | CapabilityComputerPermissionFailed
    >((resolve, reject) => {
      timer = setTimeout(() => {
        reject(
          new LocalComputerPermissionError(
            "COMPUTER_PERMISSION_TIMEOUT",
            "Local Computer did not answer the permission command",
            true,
          ),
        );
      }, COMPUTER_PERMISSION_TIMEOUT_MS);
      timer.unref();
      onAbort = () => reject(signal?.reason);
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#permissionWaiters.set(commandId, {
        connection,
        tenantId: command.tenantId,
        ownerActorId: command.ownerActorId,
        action: command.action,
        resolve,
        reject,
      });
    });
    let result:
      | CapabilityComputerPermissionSucceeded
      | CapabilityComputerPermissionFailed;
    try {
      [, result] = await Promise.all([
        this.owners.connections().sendToCurrentRunner(envelope),
        outcome,
      ]);
    } finally {
      clearTimeout(timer);
      if (onAbort) signal?.removeEventListener("abort", onAbort);
      this.#permissionWaiters.delete(commandId);
    }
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
    const commandId = this.context.createId();
    const wireByok = command.byok;
    const envelope = parseAgentToDaemonEnvelope({
      type: "execute",
      kind: "model_source",
      protocol_version: RUNNER_GATEWAY_PROTOCOL_VERSION,
      command_id: commandId,
      runner_id: command.computerId,
      tenant_id: command.tenantId,
      owner_actor_id: command.ownerActorId,
      connection_epoch: connection.connectionEpoch,
      expires_at: new Date(Date.now() + timeoutMs).toISOString(),
      action: command.action,
      ...(command.mode ? { mode: command.mode } : {}),
      ...(command.runtime ? { runtime: command.runtime } : {}),
      ...(command.localModelId ? { local_model_id: command.localModelId } : {}),
      ...(wireByok ? { byok: wireByok } : {}),
    });
    const signal = command.signal;
    let onAbort: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = new Promise<
      CapabilityModelSourceSucceeded | CapabilityModelSourceFailed
    >((resolve, reject) => {
      timer = setTimeout(() => {
        reject(
          new LocalModelSourceError(
            "MODEL_SOURCE_TIMEOUT",
            "Local Computer did not answer the model source command",
            true,
          ),
        );
      }, timeoutMs);
      timer.unref();
      onAbort = () => reject(signal?.reason);
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#modelSourceWaiters.set(commandId, {
        connection,
        tenantId: command.tenantId,
        ownerActorId: command.ownerActorId,
        action: command.action,
        resolve,
        reject,
      });
    });
    let result: CapabilityModelSourceSucceeded | CapabilityModelSourceFailed;
    try {
      [, result] = await Promise.all([
        this.owners.connections().sendToCurrentRunner(envelope),
        outcome,
      ]);
    } finally {
      clearTimeout(timer);
      if (onAbort) signal?.removeEventListener("abort", onAbort);
      this.#modelSourceWaiters.delete(commandId);
    }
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
        FIRST_DOWNLOAD_SOURCE_COMPUTER_VERSION,
      )
    ) {
      throw new LocalComputerCapabilityError(
        "Local Computer must be upgraded to change its download source",
      );
    }
    const timeoutMs = 15_000;
    const commandId = this.context.createId();
    const envelope = parseAgentToDaemonEnvelope({
      type: "execute",
      kind: "download_source",
      protocol_version: RUNNER_GATEWAY_PROTOCOL_VERSION,
      command_id: commandId,
      runner_id: command.computerId,
      tenant_id: command.tenantId,
      owner_actor_id: command.ownerActorId,
      connection_epoch: connection.connectionEpoch,
      expires_at: new Date(Date.now() + timeoutMs).toISOString(),
      action: command.action,
      ...(command.preference ? { preference: command.preference } : {}),
    });
    const signal = command.signal;
    let onAbort: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = new Promise<
      CapabilityDownloadSourceSucceeded | CapabilityDownloadSourceFailed
    >((resolve, reject) => {
      timer = setTimeout(() => {
        reject(
          new LocalDownloadSourceError(
            "DOWNLOAD_SOURCE_TIMEOUT",
            "Local Computer did not answer the download source command",
            true,
          ),
        );
      }, timeoutMs);
      timer.unref();
      onAbort = () => reject(signal?.reason);
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#downloadSourceWaiters.set(commandId, {
        connection,
        tenantId: command.tenantId,
        ownerActorId: command.ownerActorId,
        action: command.action,
        resolve,
        reject,
      });
    });
    let result:
      | CapabilityDownloadSourceSucceeded
      | CapabilityDownloadSourceFailed;
    try {
      [, result] = await Promise.all([
        this.owners.connections().sendToCurrentRunner(envelope),
        outcome,
      ]);
    } finally {
      clearTimeout(timer);
      if (onAbort) signal?.removeEventListener("abort", onAbort);
      this.#downloadSourceWaiters.delete(commandId);
    }
    if (result.outcome === "failed") {
      throw new LocalDownloadSourceError(
        result.error.code,
        result.error.message,
        result.error.retryable,
      );
    }
    return result.download_source;
  }

  /** Sends one managed runtime setup command (status, install, login, submit_code, cancel). */
  async runtimeSetup(
    command: LocalRuntimeSetupCommand,
  ): Promise<LocalRuntimeSetupStatus> {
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
        FIRST_RUNTIME_SETUP_COMPUTER_VERSION,
      )
    ) {
      throw new LocalComputerCapabilityError(
        "Local Computer must be upgraded to run one-click runtime setup",
      );
    }
    const commandId = this.context.createId();
    const envelope = parseAgentToDaemonEnvelope({
      type: "execute",
      kind: "runtime_setup",
      protocol_version: RUNNER_GATEWAY_PROTOCOL_VERSION,
      command_id: commandId,
      runner_id: command.computerId,
      tenant_id: command.tenantId,
      owner_actor_id: command.ownerActorId,
      connection_epoch: connection.connectionEpoch,
      expires_at: new Date(Date.now() + RUNTIME_SETUP_TIMEOUT_MS).toISOString(),
      runtime: command.runtime,
      action: command.action,
      ...(command.method ? { method: command.method } : {}),
      ...(command.code ? { code: command.code } : {}),
    });
    const signal = command.signal;
    let onAbort: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = new Promise<
      CapabilityRuntimeSetupSucceeded | CapabilityRuntimeSetupFailed
    >((resolve, reject) => {
      timer = setTimeout(() => {
        reject(
          new LocalRuntimeSetupError(
            "RUNTIME_SETUP_TIMEOUT",
            "Local Computer did not answer the runtime setup command",
            true,
          ),
        );
      }, RUNTIME_SETUP_TIMEOUT_MS);
      timer.unref();
      onAbort = () => reject(signal?.reason);
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#runtimeSetupWaiters.set(commandId, {
        connection,
        tenantId: command.tenantId,
        ownerActorId: command.ownerActorId,
        runtime: command.runtime,
        action: command.action,
        resolve,
        reject,
      });
    });
    let result: CapabilityRuntimeSetupSucceeded | CapabilityRuntimeSetupFailed;
    try {
      [, result] = await Promise.all([
        this.owners.connections().sendToCurrentRunner(envelope),
        outcome,
      ]);
    } finally {
      clearTimeout(timer);
      if (onAbort) signal?.removeEventListener("abort", onAbort);
      this.#runtimeSetupWaiters.delete(commandId);
    }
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
    for (const [commandId, waiter] of this.#browserWaiters) {
      if (waiter.connection !== connection) continue;
      this.#browserWaiters.delete(commandId);
      waiter.reject(new LocalComputerOfflineError());
    }
    for (const [commandId, waiter] of this.#permissionWaiters) {
      if (waiter.connection !== connection) continue;
      this.#permissionWaiters.delete(commandId);
      waiter.reject(new LocalComputerOfflineError());
    }
    for (const [commandId, waiter] of this.#modelSourceWaiters) {
      if (waiter.connection !== connection) continue;
      this.#modelSourceWaiters.delete(commandId);
      waiter.reject(new LocalComputerOfflineError());
    }
    for (const [commandId, waiter] of this.#downloadSourceWaiters) {
      if (waiter.connection !== connection) continue;
      this.#downloadSourceWaiters.delete(commandId);
      waiter.reject(new LocalComputerOfflineError());
    }
    for (const [commandId, waiter] of this.#runtimeSetupWaiters) {
      if (waiter.connection !== connection) continue;
      this.#runtimeSetupWaiters.delete(commandId);
      waiter.reject(new LocalComputerOfflineError());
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
    const connection = this.#requireLocalSkillConnection(command);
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
    const connection = this.#requireLocalSkillConnection(command);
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

  #requireLocalSkillConnection(command: {
    readonly computerId: string;
    readonly tenantId: string;
    readonly ownerActorId: string;
  }): ConnectedRunner {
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

  receiveBrowserOutcome(
    connection: ConnectedRunner,
    envelope: CapabilityBrowserConnected | CapabilityBrowserFailed,
  ): void {
    if (
      envelope.connection_epoch !== connection.connectionEpoch ||
      connection.tenantOwners.get(envelope.tenant_id) !==
        envelope.owner_actor_id
    ) {
      throw new RunnerGatewayProtocolError(
        "Runner browser connection outcome identity mismatch",
      );
    }
    const waiter = this.#browserWaiters.get(envelope.command_id);
    if (!waiter) return;
    if (
      waiter.connection !== connection ||
      waiter.tenantId !== envelope.tenant_id ||
      waiter.ownerActorId !== envelope.owner_actor_id ||
      waiter.action !== envelope.action
    ) {
      throw new RunnerGatewayProtocolError(
        "Runner browser connection command identity mismatch",
      );
    }
    this.#browserWaiters.delete(envelope.command_id);
    waiter.resolve(envelope);
    return;
  }

  receivePermissionOutcome(
    connection: ConnectedRunner,
    envelope:
      | CapabilityComputerPermissionSucceeded
      | CapabilityComputerPermissionFailed,
  ): void {
    if (
      envelope.connection_epoch !== connection.connectionEpoch ||
      connection.tenantOwners.get(envelope.tenant_id) !==
        envelope.owner_actor_id
    ) {
      throw new RunnerGatewayProtocolError(
        "Runner computer permission outcome identity mismatch",
      );
    }
    const waiter = this.#permissionWaiters.get(envelope.command_id);
    if (!waiter) return;
    if (
      waiter.connection !== connection ||
      waiter.tenantId !== envelope.tenant_id ||
      waiter.ownerActorId !== envelope.owner_actor_id ||
      waiter.action !== envelope.action
    ) {
      throw new RunnerGatewayProtocolError(
        "Runner computer permission command identity mismatch",
      );
    }
    this.#permissionWaiters.delete(envelope.command_id);
    waiter.resolve(envelope);
  }

  receiveModelSourceOutcome(
    connection: ConnectedRunner,
    envelope: CapabilityModelSourceSucceeded | CapabilityModelSourceFailed,
  ): void {
    if (
      envelope.connection_epoch !== connection.connectionEpoch ||
      connection.tenantOwners.get(envelope.tenant_id) !==
        envelope.owner_actor_id
    ) {
      throw new RunnerGatewayProtocolError(
        "Runner model source outcome identity mismatch",
      );
    }
    const waiter = this.#modelSourceWaiters.get(envelope.command_id);
    if (!waiter) return;
    if (
      waiter.connection !== connection ||
      waiter.tenantId !== envelope.tenant_id ||
      waiter.ownerActorId !== envelope.owner_actor_id ||
      waiter.action !== envelope.action
    ) {
      throw new RunnerGatewayProtocolError(
        "Runner model source command identity mismatch",
      );
    }
    this.#modelSourceWaiters.delete(envelope.command_id);
    waiter.resolve(envelope);
  }

  receiveDownloadSourceOutcome(
    connection: ConnectedRunner,
    envelope:
      | CapabilityDownloadSourceSucceeded
      | CapabilityDownloadSourceFailed,
  ): void {
    if (
      envelope.connection_epoch !== connection.connectionEpoch ||
      connection.tenantOwners.get(envelope.tenant_id) !==
        envelope.owner_actor_id
    ) {
      throw new RunnerGatewayProtocolError(
        "Runner download source outcome identity mismatch",
      );
    }
    const waiter = this.#downloadSourceWaiters.get(envelope.command_id);
    if (!waiter) return;
    if (
      waiter.connection !== connection ||
      waiter.tenantId !== envelope.tenant_id ||
      waiter.ownerActorId !== envelope.owner_actor_id ||
      waiter.action !== envelope.action
    ) {
      throw new RunnerGatewayProtocolError(
        "Runner download source command identity mismatch",
      );
    }
    this.#downloadSourceWaiters.delete(envelope.command_id);
    waiter.resolve(envelope);
  }

  receiveRuntimeSetupOutcome(
    connection: ConnectedRunner,
    envelope: CapabilityRuntimeSetupSucceeded | CapabilityRuntimeSetupFailed,
  ): void {
    if (
      envelope.connection_epoch !== connection.connectionEpoch ||
      connection.tenantOwners.get(envelope.tenant_id) !==
        envelope.owner_actor_id
    ) {
      throw new RunnerGatewayProtocolError(
        "Runner runtime setup outcome identity mismatch",
      );
    }
    const waiter = this.#runtimeSetupWaiters.get(envelope.command_id);
    if (!waiter) return;
    if (
      waiter.connection !== connection ||
      waiter.tenantId !== envelope.tenant_id ||
      waiter.ownerActorId !== envelope.owner_actor_id ||
      waiter.runtime !== envelope.runtime ||
      waiter.action !== envelope.action
    ) {
      throw new RunnerGatewayProtocolError(
        "Runner runtime setup command identity mismatch",
      );
    }
    this.#runtimeSetupWaiters.delete(envelope.command_id);
    waiter.resolve(envelope);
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
