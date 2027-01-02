// Code generated from contracts/runner-gateway/envelope.schema.json. DO NOT EDIT.

// Package runnergateway holds the Runner Gateway message shapes the Daemon
// exchanges with the Agent Service.
package runnergateway

import (
	"bytes"
	"encoding/json"
	"fmt"
)

// ProtocolVersion is the only Runner Gateway protocol this release speaks.
const ProtocolVersion = "2"

// Runner capabilities name host features; everything else is part of the protocol.
const (
	CapabilityBrowserConnection   = "browser_connection"
	CapabilityComputerPermissions = "computer_permissions"
)

// Message types.
const (
	TypeRunnerWelcome               = "runner.welcome"
	TypeRunnerReconciled            = "runner.reconciled"
	TypeRuntimeRegistrationSnapshot = "runtime.registration.snapshot"
	TypeAgentRunnerEnsure           = "agent_runner.ensure"
	TypeAgentRunnerRemove           = "agent_runner.remove"
	TypeExecute                     = "execute"
	TypePrepare                     = "prepare"
	TypeOperationStart              = "operation.start"
	TypeOperationInput              = "operation.input"
	TypeCancel                      = "cancel"
	TypeOperationAck                = "operation.ack"
	TypeRunnerHello                 = "runner.hello"
	TypeRunnerHeartbeat             = "runner.heartbeat"
	TypeRunnerRuntimeDiagnostics    = "runner.runtime_diagnostics"
	TypeRunnerHerdrEvent            = "runner.herdr_event"
	TypeRunnerHerdrCoreEvent        = "runner.herdr_core_event"
	TypeRunnerLocalModels           = "runner.local_models"
	TypeRunnerLocalModelsKit        = "runner.local_models_kit"
	TypeRunnerLocalSpeech           = "runner.local_speech"
	TypeRunnerLocalTts              = "runner.local_tts"
	TypeRuntimeRegistrationObserved = "runtime.registration.observed"
	TypeAgentRunnerState            = "agent_runner.state"
	TypeExecuted                    = "executed"
	TypeLocalTtsStreamChunk         = "local_tts.stream_chunk"
	TypePrepared                    = "prepared"
	TypeModelInvokeDelta            = "model_invoke.delta"
	TypeOperationAccepted           = "operation.accepted"
	TypeOperationEvent              = "operation.event"
	TypeOperationInputResult        = "operation.input_result"
	TypeOperationCompleted          = "operation.completed"
	TypeOperationFailed             = "operation.failed"
	TypeOperationCancelled          = "operation.cancelled"
)

// Message discriminators within one type.
const (
	KindCLICredential            = "cli_credential"
	KindDebugHistory             = "debug_history"
	KindSkillsScan               = "skills_scan"
	KindSkillsPackage            = "skills_package"
	KindBrowserConnect           = "browser_connect"
	KindComputerPermission       = "computer_permission"
	KindLocalModels              = "local_models"
	KindLocalModelsKit           = "local_models_kit"
	KindLocalSpeechAction        = "local_speech_action"
	KindLocalAsrTranscribe       = "local_asr_transcribe"
	KindLocalTtsAction           = "local_tts_action"
	KindLocalTtsSynthesize       = "local_tts_synthesize"
	KindLocalTtsStream           = "local_tts_stream"
	KindModelSource              = "model_source"
	KindDownloadSource           = "download_source"
	KindSystemTelemetry          = "system_telemetry"
	KindLocalAiControl           = "local_ai_control"
	KindAntigravityVault         = "antigravity_vault"
	KindGoogleDirect             = "google_direct"
	KindLocalModelsStaticMetrics = "local_models_static_metrics"
	KindRuntimeSetup             = "runtime_setup"
	KindRoutinePrecheck          = "routine_precheck"
	KindLookAroundProbe          = "look_around_probe"
	TargetOperation              = "operation"
	TargetProvider               = "provider"
	KindSessionCompact           = "session_compact"
	KindModelInvoke              = "model_invoke"
	TargetModelInvoke            = "model_invoke"
	TargetLocalTtsStream         = "local_tts_stream"
	KindComputerTool             = "computer_tool"
	KindLocalPlugin              = "local_plugin"
	StateReady                   = "ready"
	StateRemoved                 = "removed"
	StateFailed                  = "failed"
	OutcomeSucceeded             = "succeeded"
	OutcomeFailed                = "failed"
	OutcomeAccepted              = "accepted"
	OutcomeRefused               = "refused"
	OutcomeRejected              = "rejected"
	OutcomeClosed                = "closed"
)

// Message names one frame shape by its type and the constant fields that
// tell it apart from the other shapes of that type.
type Message struct {
	Name  string
	Type  string
	Match map[string]string
}

// AgentToDaemonMessages lists every frame the Agent Service sends.
var AgentToDaemonMessages = []Message{
	{Name: "RunnerWelcome", Type: "runner.welcome", Match: nil},
	{Name: "RunnerReconciled", Type: "runner.reconciled", Match: nil},
	{Name: "RuntimeRegistrationSnapshot", Type: "runtime.registration.snapshot", Match: nil},
	{Name: "AgentRunnerEnsure", Type: "agent_runner.ensure", Match: nil},
	{Name: "AgentRunnerRemove", Type: "agent_runner.remove", Match: nil},
	{Name: "AgentCliCredentialPut", Type: "execute", Match: map[string]string{"kind": "cli_credential"}},
	{Name: "DebugInspect", Type: "execute", Match: map[string]string{"kind": "debug_history"}},
	{Name: "CapabilitySkillsScan", Type: "execute", Match: map[string]string{"kind": "skills_scan"}},
	{Name: "CapabilitySkillsPackage", Type: "execute", Match: map[string]string{"kind": "skills_package"}},
	{Name: "CapabilityBrowserConnect", Type: "execute", Match: map[string]string{"kind": "browser_connect"}},
	{Name: "CapabilityComputerPermission", Type: "execute", Match: map[string]string{"kind": "computer_permission"}},
	{Name: "CapabilityLocalModelsExecute", Type: "execute", Match: map[string]string{"kind": "local_models"}},
	{Name: "CapabilityLocalModelsKitExecute", Type: "execute", Match: map[string]string{"kind": "local_models_kit"}},
	{Name: "CapabilityLocalSpeechActionExecute", Type: "execute", Match: map[string]string{"kind": "local_speech_action"}},
	{Name: "CapabilityLocalAsrTranscribeExecute", Type: "execute", Match: map[string]string{"kind": "local_asr_transcribe"}},
	{Name: "CapabilityLocalTtsActionExecute", Type: "execute", Match: map[string]string{"kind": "local_tts_action"}},
	{Name: "CapabilityLocalTtsSynthesizeExecute", Type: "execute", Match: map[string]string{"kind": "local_tts_synthesize"}},
	{Name: "CapabilityLocalTtsStreamExecute", Type: "execute", Match: map[string]string{"kind": "local_tts_stream"}},
	{Name: "CapabilityModelSource", Type: "execute", Match: map[string]string{"kind": "model_source"}},
	{Name: "CapabilityDownloadSource", Type: "execute", Match: map[string]string{"kind": "download_source"}},
	{Name: "CapabilitySystemTelemetry", Type: "execute", Match: map[string]string{"kind": "system_telemetry"}},
	{Name: "CapabilityLocalAiControl", Type: "execute", Match: map[string]string{"kind": "local_ai_control"}},
	{Name: "CapabilityAntigravityVault", Type: "execute", Match: map[string]string{"kind": "antigravity_vault"}},
	{Name: "CapabilityGoogleDirect", Type: "execute", Match: map[string]string{"kind": "google_direct"}},
	{Name: "CapabilityLocalModelsStaticMetrics", Type: "execute", Match: map[string]string{"kind": "local_models_static_metrics"}},
	{Name: "CapabilityRuntimeSetup", Type: "execute", Match: map[string]string{"kind": "runtime_setup"}},
	{Name: "CapabilityRoutinePrecheck", Type: "execute", Match: map[string]string{"kind": "routine_precheck"}},
	{Name: "CapabilityLookAroundProbe", Type: "execute", Match: map[string]string{"kind": "look_around_probe"}},
	{Name: "OperationPrepare", Type: "prepare", Match: map[string]string{"target": "operation"}},
	{Name: "ProviderPrepare", Type: "prepare", Match: map[string]string{"target": "provider"}},
	{Name: "SessionCompact", Type: "execute", Match: map[string]string{"kind": "session_compact"}},
	{Name: "ModelInvoke", Type: "execute", Match: map[string]string{"kind": "model_invoke"}},
	{Name: "OperationStart", Type: "operation.start", Match: nil},
	{Name: "OperationInput", Type: "operation.input", Match: nil},
	{Name: "OperationCancel", Type: "cancel", Match: map[string]string{"target": "operation"}},
	{Name: "ModelInvokeCancel", Type: "cancel", Match: map[string]string{"target": "model_invoke"}},
	{Name: "LocalTtsStreamCancel", Type: "cancel", Match: map[string]string{"target": "local_tts_stream"}},
	{Name: "OperationAck", Type: "operation.ack", Match: nil},
	{Name: "ComputerToolCall", Type: "execute", Match: map[string]string{"kind": "computer_tool"}},
	{Name: "CapabilityPlugin", Type: "execute", Match: map[string]string{"kind": "local_plugin"}},
}

// DaemonToAgentMessages lists every frame the Daemon sends.
var DaemonToAgentMessages = []Message{
	{Name: "RunnerHello", Type: "runner.hello", Match: nil},
	{Name: "RunnerHeartbeat", Type: "runner.heartbeat", Match: nil},
	{Name: "RunnerRuntimeDiagnostics", Type: "runner.runtime_diagnostics", Match: nil},
	{Name: "RunnerHerdrEvent", Type: "runner.herdr_event", Match: nil},
	{Name: "RunnerHerdrCoreEvent", Type: "runner.herdr_core_event", Match: nil},
	{Name: "RunnerLocalModels", Type: "runner.local_models", Match: nil},
	{Name: "RunnerLocalModelsKit", Type: "runner.local_models_kit", Match: nil},
	{Name: "RunnerLocalSpeech", Type: "runner.local_speech", Match: nil},
	{Name: "RunnerLocalTts", Type: "runner.local_tts", Match: nil},
	{Name: "RuntimeRegistrationObserved", Type: "runtime.registration.observed", Match: nil},
	{Name: "AgentRunnerReady", Type: "agent_runner.state", Match: map[string]string{"state": "ready"}},
	{Name: "AgentRunnerRemoved", Type: "agent_runner.state", Match: map[string]string{"state": "removed"}},
	{Name: "AgentRunnerFailed", Type: "agent_runner.state", Match: map[string]string{"state": "failed"}},
	{Name: "AgentCliCredentialStored", Type: "executed", Match: map[string]string{"kind": "cli_credential", "outcome": "succeeded"}},
	{Name: "AgentCliCredentialFailed", Type: "executed", Match: map[string]string{"kind": "cli_credential", "outcome": "failed"}},
	{Name: "DebugInspected", Type: "executed", Match: map[string]string{"kind": "debug_history"}},
	{Name: "CapabilitySkillsScanned", Type: "executed", Match: map[string]string{"kind": "skills_scan", "outcome": "succeeded"}},
	{Name: "CapabilitySkillsFailed", Type: "executed", Match: map[string]string{"kind": "skills_scan", "outcome": "failed"}},
	{Name: "CapabilitySkillsPackaged", Type: "executed", Match: map[string]string{"kind": "skills_package", "outcome": "succeeded"}},
	{Name: "CapabilitySkillsPackageFailed", Type: "executed", Match: map[string]string{"kind": "skills_package", "outcome": "failed"}},
	{Name: "CapabilityBrowserConnected", Type: "executed", Match: map[string]string{"kind": "browser_connect", "outcome": "succeeded"}},
	{Name: "CapabilityBrowserFailed", Type: "executed", Match: map[string]string{"kind": "browser_connect", "outcome": "failed"}},
	{Name: "CapabilityComputerPermissionSucceeded", Type: "executed", Match: map[string]string{"kind": "computer_permission", "outcome": "succeeded"}},
	{Name: "CapabilityComputerPermissionFailed", Type: "executed", Match: map[string]string{"kind": "computer_permission", "outcome": "failed"}},
	{Name: "CapabilityLocalModelsAccepted", Type: "executed", Match: map[string]string{"kind": "local_models", "outcome": "accepted"}},
	{Name: "CapabilityLocalModelsRefused", Type: "executed", Match: map[string]string{"kind": "local_models", "outcome": "refused"}},
	{Name: "CapabilityLocalModelsKitAccepted", Type: "executed", Match: map[string]string{"kind": "local_models_kit", "outcome": "accepted"}},
	{Name: "CapabilityLocalModelsKitRefused", Type: "executed", Match: map[string]string{"kind": "local_models_kit", "outcome": "refused"}},
	{Name: "CapabilityLocalSpeechActionAccepted", Type: "executed", Match: map[string]string{"kind": "local_speech_action", "outcome": "accepted"}},
	{Name: "CapabilityLocalSpeechActionRefused", Type: "executed", Match: map[string]string{"kind": "local_speech_action", "outcome": "refused"}},
	{Name: "CapabilityLocalAsrTranscribeSucceeded", Type: "executed", Match: map[string]string{"kind": "local_asr_transcribe", "outcome": "succeeded"}},
	{Name: "CapabilityLocalAsrTranscribeFailed", Type: "executed", Match: map[string]string{"kind": "local_asr_transcribe", "outcome": "failed"}},
	{Name: "CapabilityLocalTtsActionAccepted", Type: "executed", Match: map[string]string{"kind": "local_tts_action", "outcome": "accepted"}},
	{Name: "CapabilityLocalTtsActionRefused", Type: "executed", Match: map[string]string{"kind": "local_tts_action", "outcome": "refused"}},
	{Name: "CapabilityLocalTtsSynthesizeSucceeded", Type: "executed", Match: map[string]string{"kind": "local_tts_synthesize", "outcome": "succeeded"}},
	{Name: "CapabilityLocalTtsSynthesizeFailed", Type: "executed", Match: map[string]string{"kind": "local_tts_synthesize", "outcome": "failed"}},
	{Name: "CapabilityLocalTtsStreamChunk", Type: "local_tts.stream_chunk", Match: nil},
	{Name: "CapabilityLocalTtsStreamSucceeded", Type: "executed", Match: map[string]string{"kind": "local_tts_stream", "outcome": "succeeded"}},
	{Name: "CapabilityLocalTtsStreamFailed", Type: "executed", Match: map[string]string{"kind": "local_tts_stream", "outcome": "failed"}},
	{Name: "CapabilityModelSourceSucceeded", Type: "executed", Match: map[string]string{"kind": "model_source", "outcome": "succeeded"}},
	{Name: "CapabilityModelSourceFailed", Type: "executed", Match: map[string]string{"kind": "model_source", "outcome": "failed"}},
	{Name: "CapabilityDownloadSourceSucceeded", Type: "executed", Match: map[string]string{"kind": "download_source", "outcome": "succeeded"}},
	{Name: "CapabilityDownloadSourceFailed", Type: "executed", Match: map[string]string{"kind": "download_source", "outcome": "failed"}},
	{Name: "CapabilitySystemTelemetrySucceeded", Type: "executed", Match: map[string]string{"kind": "system_telemetry", "outcome": "succeeded"}},
	{Name: "CapabilitySystemTelemetryFailed", Type: "executed", Match: map[string]string{"kind": "system_telemetry", "outcome": "failed"}},
	{Name: "CapabilityLocalAiControlSucceeded", Type: "executed", Match: map[string]string{"kind": "local_ai_control", "outcome": "succeeded"}},
	{Name: "CapabilityLocalAiControlFailed", Type: "executed", Match: map[string]string{"kind": "local_ai_control", "outcome": "failed"}},
	{Name: "CapabilityAntigravityVaultSucceeded", Type: "executed", Match: map[string]string{"kind": "antigravity_vault", "outcome": "succeeded"}},
	{Name: "CapabilityAntigravityVaultFailed", Type: "executed", Match: map[string]string{"kind": "antigravity_vault", "outcome": "failed"}},
	{Name: "CapabilityGoogleDirectSucceeded", Type: "executed", Match: map[string]string{"kind": "google_direct", "outcome": "succeeded"}},
	{Name: "CapabilityGoogleDirectFailed", Type: "executed", Match: map[string]string{"kind": "google_direct", "outcome": "failed"}},
	{Name: "CapabilityLocalModelsStaticMetricsSucceeded", Type: "executed", Match: map[string]string{"kind": "local_models_static_metrics", "outcome": "succeeded"}},
	{Name: "CapabilityLocalModelsStaticMetricsFailed", Type: "executed", Match: map[string]string{"kind": "local_models_static_metrics", "outcome": "failed"}},
	{Name: "CapabilityRuntimeSetupSucceeded", Type: "executed", Match: map[string]string{"kind": "runtime_setup", "outcome": "succeeded"}},
	{Name: "CapabilityRuntimeSetupFailed", Type: "executed", Match: map[string]string{"kind": "runtime_setup", "outcome": "failed"}},
	{Name: "CapabilityRoutinePrecheckSucceeded", Type: "executed", Match: map[string]string{"kind": "routine_precheck", "outcome": "succeeded"}},
	{Name: "CapabilityRoutinePrecheckFailed", Type: "executed", Match: map[string]string{"kind": "routine_precheck", "outcome": "failed"}},
	{Name: "CapabilityLookAroundProbeSucceeded", Type: "executed", Match: map[string]string{"kind": "look_around_probe", "outcome": "succeeded"}},
	{Name: "CapabilityLookAroundProbeFailed", Type: "executed", Match: map[string]string{"kind": "look_around_probe", "outcome": "failed"}},
	{Name: "OperationPrepared", Type: "prepared", Match: map[string]string{"target": "operation"}},
	{Name: "ProviderPrepared", Type: "prepared", Match: map[string]string{"target": "provider"}},
	{Name: "SessionCompacted", Type: "executed", Match: map[string]string{"kind": "session_compact"}},
	{Name: "ModelInvokeDelta", Type: "model_invoke.delta", Match: nil},
	{Name: "ModelInvoked", Type: "executed", Match: map[string]string{"kind": "model_invoke"}},
	{Name: "OperationAccepted", Type: "operation.accepted", Match: nil},
	{Name: "OperationEvent", Type: "operation.event", Match: nil},
	{Name: "OperationInputAck", Type: "operation.input_result", Match: map[string]string{"outcome": "accepted"}},
	{Name: "OperationInputRejected", Type: "operation.input_result", Match: map[string]string{"outcome": "rejected"}},
	{Name: "OperationInputClosed", Type: "operation.input_result", Match: map[string]string{"outcome": "closed"}},
	{Name: "OperationCompleted", Type: "operation.completed", Match: nil},
	{Name: "OperationFailed", Type: "operation.failed", Match: nil},
	{Name: "OperationCancelled", Type: "operation.cancelled", Match: nil},
	{Name: "ComputerToolResult", Type: "executed", Match: map[string]string{"kind": "computer_tool"}},
	{Name: "CapabilityPluginSucceeded", Type: "executed", Match: map[string]string{"kind": "local_plugin", "outcome": "succeeded"}},
	{Name: "CapabilityPluginFailed", Type: "executed", Match: map[string]string{"kind": "local_plugin", "outcome": "failed"}},
}

// McpServerDiagnosis mirrors the McpServerDiagnosis schema shape.
type McpServerDiagnosis struct {
	ServerID    string `json:"server_id"`
	DisplayName string `json:"display_name"`
	Reason      string `json:"reason"`
	Detail      string `json:"detail,omitempty"`
	Retryable   bool   `json:"retryable"`
}

// FixedFields lists the keys whose value the schema fixes for a McpServerDiagnosis.
func (McpServerDiagnosis) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a McpServerDiagnosis must carry.
func (McpServerDiagnosis) RequiredFields() []string {
	return []string{"server_id", "display_name", "reason", "retryable"}
}

// McpDiagnosisSummary mirrors the McpDiagnosisSummary schema shape.
type McpDiagnosisSummary struct {
	Status        string               `json:"status"`
	Servers       []McpServerDiagnosis `json:"servers,omitempty"`
	Retryable     bool                 `json:"retryable"`
	SettingsRoute string               `json:"settings_route,omitempty"`
	AgentActorID  string               `json:"agent_actor_id,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a McpDiagnosisSummary.
func (McpDiagnosisSummary) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a McpDiagnosisSummary must carry.
func (McpDiagnosisSummary) RequiredFields() []string { return []string{"status", "retryable"} }

// RuntimeModel mirrors the RuntimeModel schema shape.
type RuntimeModel struct {
	ID                     string   `json:"id"`
	Label                  string   `json:"label"`
	AllowedReasoningEffort []string `json:"allowed_reasoning_effort"`
	DefaultReasoningEffort string   `json:"default_reasoning_effort,omitempty"`
	ContextWindow          *uint64  `json:"context_window,omitempty"`
	Link                   string   `json:"link,omitempty"`
	IsDefault              *bool    `json:"is_default,omitempty"`
	Concurrency            *uint64  `json:"concurrency,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a RuntimeModel.
func (RuntimeModel) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a RuntimeModel must carry.
func (RuntimeModel) RequiredFields() []string {
	return []string{"id", "label", "allowed_reasoning_effort"}
}

// RuntimeDiagnosticError mirrors the RuntimeDiagnosticError schema shape.
type RuntimeDiagnosticError struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

// FixedFields lists the keys whose value the schema fixes for a RuntimeDiagnosticError.
func (RuntimeDiagnosticError) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a RuntimeDiagnosticError must carry.
func (RuntimeDiagnosticError) RequiredFields() []string { return []string{"code", "message"} }

// ManagedServiceHealth mirrors the ManagedServiceHealth schema shape.
type ManagedServiceHealth struct {
	Status     string  `json:"status"`
	HTTPStatus *uint64 `json:"http_status,omitempty"`
	CheckedAt  string  `json:"checked_at"`
}

// FixedFields lists the keys whose value the schema fixes for a ManagedServiceHealth.
func (ManagedServiceHealth) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a ManagedServiceHealth must carry.
func (ManagedServiceHealth) RequiredFields() []string { return []string{"status", "checked_at"} }

// ManagedService mirrors the ManagedService schema shape.
type ManagedService struct {
	Name       string                `json:"name"`
	Command    string                `json:"command"`
	Cwd        string                `json:"cwd"`
	LogPath    string                `json:"log_path"`
	PID        uint64                `json:"pid"`
	State      string                `json:"state"`
	ObservedAt string                `json:"observed_at"`
	LostAt     string                `json:"lost_at,omitempty"`
	StoppedAt  string                `json:"stopped_at,omitempty"`
	URL        string                `json:"url,omitempty"`
	Port       *uint64               `json:"port,omitempty"`
	Health     *ManagedServiceHealth `json:"health,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a ManagedService.
func (ManagedService) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a ManagedService must carry.
func (ManagedService) RequiredFields() []string {
	return []string{"name", "command", "cwd", "log_path", "pid", "state", "observed_at"}
}

// RuntimeHealthObservation mirrors the RuntimeHealthObservation schema shape.
type RuntimeHealthObservation struct {
	State         string `json:"state"`
	Evidence      string `json:"evidence"`
	FailureReason string `json:"failure_reason"`
	Next          string `json:"next"`
}

// FixedFields lists the keys whose value the schema fixes for a RuntimeHealthObservation.
func (RuntimeHealthObservation) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a RuntimeHealthObservation must carry.
func (RuntimeHealthObservation) RequiredFields() []string {
	return []string{"state", "evidence", "failure_reason", "next"}
}

// SandboxPassport mirrors the SandboxPassport schema shape.
type SandboxPassport struct {
	Backend             string   `json:"backend"`
	Enforced            bool     `json:"enforced"`
	ReadOnlySweep       bool     `json:"read_only_sweep"`
	NetworkMode         string   `json:"network_mode"`
	WritableScopeLabels []string `json:"writable_scope_labels"`
	DeniedCategories    []string `json:"denied_categories"`
	GitGatewayRepos     []string `json:"git_gateway_repos"`
	DegradedReason      string   `json:"degraded_reason,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a SandboxPassport.
func (SandboxPassport) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a SandboxPassport must carry.
func (SandboxPassport) RequiredFields() []string {
	return []string{"backend", "enforced", "read_only_sweep", "network_mode", "writable_scope_labels", "denied_categories", "git_gateway_repos"}
}

// RuntimeHealth mirrors the RuntimeHealth schema shape.
type RuntimeHealth struct {
	OverallState    string                   `json:"overall_state"`
	Trigger         string                   `json:"trigger"`
	Model           RuntimeHealthObservation `json:"model"`
	Communication   RuntimeHealthObservation `json:"communication"`
	Execution       RuntimeHealthObservation `json:"execution"`
	Files           RuntimeHealthObservation `json:"files"`
	Permissions     RuntimeHealthObservation `json:"permissions"`
	SandboxPassport *SandboxPassport         `json:"sandbox_passport,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a RuntimeHealth.
func (RuntimeHealth) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a RuntimeHealth must carry.
func (RuntimeHealth) RequiredFields() []string {
	return []string{"overall_state", "trigger", "model", "communication", "execution", "files", "permissions"}
}

// RuntimeCommandInput mirrors the RuntimeCommandInput schema shape.
type RuntimeCommandInput struct {
	Hint string `json:"hint,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a RuntimeCommandInput.
func (RuntimeCommandInput) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a RuntimeCommandInput must carry.
func (RuntimeCommandInput) RequiredFields() []string { return nil }

// RuntimeCommand mirrors the RuntimeCommand schema shape.
type RuntimeCommand struct {
	Name        string               `json:"name"`
	Description string               `json:"description,omitempty"`
	Input       *RuntimeCommandInput `json:"input,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a RuntimeCommand.
func (RuntimeCommand) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a RuntimeCommand must carry.
func (RuntimeCommand) RequiredFields() []string { return []string{"name"} }

// RuntimeDiagnostic mirrors the RuntimeDiagnostic schema shape.
type RuntimeDiagnostic struct {
	Type                     string                  `json:"type"`
	Status                   string                  `json:"status"`
	Protocol                 string                  `json:"protocol"`
	CheckedAt                string                  `json:"checked_at"`
	Version                  string                  `json:"version,omitempty"`
	AvailableVersion         string                  `json:"available_version,omitempty"`
	AccountEmail             string                  `json:"account_email,omitempty"`
	ExecutableOverride       string                  `json:"executable_override,omitempty"`
	ExecutableOverrideSource string                  `json:"executable_override_source,omitempty"`
	Models                   []RuntimeModel          `json:"models"`
	ModelCatalogError        string                  `json:"model_catalog_error,omitempty"`
	Preferred                *bool                   `json:"preferred,omitempty"`
	Error                    *RuntimeDiagnosticError `json:"error,omitempty"`
	ManagedServices          []ManagedService        `json:"managed_services,omitempty"`
	Health                   *RuntimeHealth          `json:"health,omitempty"`
	AvailableCommands        []RuntimeCommand        `json:"available_commands,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a RuntimeDiagnostic.
func (RuntimeDiagnostic) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a RuntimeDiagnostic must carry.
func (RuntimeDiagnostic) RequiredFields() []string {
	return []string{"type", "status", "protocol", "checked_at", "models"}
}

// RuntimeDirectives mirrors the RuntimeDirectives schema shape.
type RuntimeDirectives struct {
	Runtime    string   `json:"runtime,omitempty"`
	Commands   []string `json:"commands"`
	PromptBody string   `json:"prompt_body,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a RuntimeDirectives.
func (RuntimeDirectives) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a RuntimeDirectives must carry.
func (RuntimeDirectives) RequiredFields() []string { return []string{"commands"} }

// HostMemoryPressurePolicy mirrors the HostMemoryPressurePolicy schema shape.
type HostMemoryPressurePolicy struct {
	StaggerEnabled          bool     `json:"stagger_enabled"`
	SwapWarningBytes        *uint64  `json:"swap_warning_bytes,omitempty"`
	SwapWarningExitBytes    *uint64  `json:"swap_warning_exit_bytes,omitempty"`
	SwapCriticalBytes       *uint64  `json:"swap_critical_bytes,omitempty"`
	SwapCriticalExitBytes   *uint64  `json:"swap_critical_exit_bytes,omitempty"`
	RamWarningAvailPct      *float64 `json:"ram_warning_avail_pct,omitempty"`
	RamWarningExitAvailPct  *float64 `json:"ram_warning_exit_avail_pct,omitempty"`
	RamCriticalAvailPct     *float64 `json:"ram_critical_avail_pct,omitempty"`
	RamCriticalExitAvailPct *float64 `json:"ram_critical_exit_avail_pct,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a HostMemoryPressurePolicy.
func (HostMemoryPressurePolicy) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a HostMemoryPressurePolicy must carry.
func (HostMemoryPressurePolicy) RequiredFields() []string { return []string{"stagger_enabled"} }

// RuntimeRegistrationObservation mirrors the RuntimeRegistrationObservation schema shape.
type RuntimeRegistrationObservation struct {
	TenantID           string          `json:"tenant_id"`
	OwnerActorID       string          `json:"owner_actor_id"`
	ProviderType       string          `json:"provider_type"`
	Status             string          `json:"status"`
	Revision           uint64          `json:"revision"`
	Capabilities       []string        `json:"capabilities"`
	RuntimeDiagnostics json.RawMessage `json:"runtime_diagnostics"`
}

// FixedFields lists the keys whose value the schema fixes for a RuntimeRegistrationObservation.
func (RuntimeRegistrationObservation) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a RuntimeRegistrationObservation must carry.
func (RuntimeRegistrationObservation) RequiredFields() []string {
	return []string{"tenant_id", "owner_actor_id", "provider_type", "status", "revision", "capabilities", "runtime_diagnostics"}
}

// RuntimeRegistration mirrors the RuntimeRegistration schema shape.
type RuntimeRegistration struct {
	RegistrationID string                         `json:"registration_id"`
	Observation    RuntimeRegistrationObservation `json:"observation"`
}

// FixedFields lists the keys whose value the schema fixes for a RuntimeRegistration.
func (RuntimeRegistration) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a RuntimeRegistration must carry.
func (RuntimeRegistration) RequiredFields() []string {
	return []string{"registration_id", "observation"}
}

// ContextViewFileInput mirrors the ContextViewFileInput schema shape.
type ContextViewFileInput struct {
	RelativePath string `json:"relative_path"`
	MediaType    string `json:"media_type"`
	SizeBytes    uint64 `json:"size_bytes"`
	SHA256       string `json:"sha256"`
	Executable   *bool  `json:"executable,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a ContextViewFileInput.
func (ContextViewFileInput) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a ContextViewFileInput must carry.
func (ContextViewFileInput) RequiredFields() []string {
	return []string{"relative_path", "media_type", "size_bytes", "sha256"}
}

// ContextViewMapping mirrors the ContextViewMapping schema shape.
type ContextViewMapping struct {
	Kind       string                 `json:"kind"`
	TargetPath string                 `json:"target_path"`
	Access     string                 `json:"access"`
	Files      []ContextViewFileInput `json:"files"`
}

// FixedFields lists the keys whose value the schema fixes for a ContextViewMapping.
func (ContextViewMapping) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a ContextViewMapping must carry.
func (ContextViewMapping) RequiredFields() []string {
	return []string{"kind", "target_path", "access", "files"}
}

// ContextViewSkill mirrors the ContextViewSkill schema shape.
type ContextViewSkill struct {
	PackageName   string `json:"package_name"`
	ManifestID    string `json:"manifest_id"`
	PackageSHA256 string `json:"package_sha256"`
}

// FixedFields lists the keys whose value the schema fixes for a ContextViewSkill.
func (ContextViewSkill) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a ContextViewSkill must carry.
func (ContextViewSkill) RequiredFields() []string {
	return []string{"package_name", "manifest_id", "package_sha256"}
}

// SharedTaskScope mirrors the SharedTaskScope schema shape.
type SharedTaskScope struct {
	Version      json.RawMessage `json:"version"`
	TenantID     string          `json:"tenant_id"`
	AgentID      string          `json:"agent_id"`
	OriginRoomID string          `json:"origin_room_id"`
	Role         string          `json:"role"`
	TaskID       string          `json:"task_id,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a SharedTaskScope.
func (SharedTaskScope) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a SharedTaskScope must carry.
func (SharedTaskScope) RequiredFields() []string {
	return []string{"version", "tenant_id", "agent_id", "origin_room_id", "role"}
}

// ContextViewManifest mirrors the ContextViewManifest schema shape.
type ContextViewManifest struct {
	Version             json.RawMessage      `json:"version"`
	ExecutionContextKey string               `json:"execution_context_key"`
	RuntimeInstanceID   string               `json:"runtime_instance_id"`
	SharedTaskScope     *SharedTaskScope     `json:"shared_task_scope,omitempty"`
	Mappings            []ContextViewMapping `json:"mappings"`
	Skills              []ContextViewSkill   `json:"skills"`
}

// FixedFields lists the keys whose value the schema fixes for a ContextViewManifest.
func (ContextViewManifest) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a ContextViewManifest must carry.
func (ContextViewManifest) RequiredFields() []string {
	return []string{"version", "execution_context_key", "runtime_instance_id", "mappings", "skills"}
}

// LocalMcpRelayDescriptor mirrors the LocalMcpRelayDescriptor schema shape.
type LocalMcpRelayDescriptor struct {
	Name                string   `json:"name"`
	ServerID            string   `json:"server_id,omitempty"`
	Transport           string   `json:"transport,omitempty"`
	EndpointFingerprint string   `json:"endpoint_fingerprint,omitempty"`
	RelayURL            string   `json:"relay_url"`
	RelayToken          string   `json:"relay_token"`
	ToolNames           []string `json:"tool_names"`
	ExpiresAt           string   `json:"expires_at"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalMcpRelayDescriptor.
func (LocalMcpRelayDescriptor) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalMcpRelayDescriptor must carry.
func (LocalMcpRelayDescriptor) RequiredFields() []string {
	return []string{"name", "relay_url", "relay_token", "tool_names", "expires_at"}
}

// LocalRunResources mirrors the LocalRunResources schema shape.
type LocalRunResources struct {
	MCPServers    []LocalMcpRelayDescriptor `json:"mcp_servers"`
	LocalVaultIDs []string                  `json:"local_vault_ids,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalRunResources.
func (LocalRunResources) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalRunResources must carry.
func (LocalRunResources) RequiredFields() []string { return []string{"mcp_servers"} }

// WorkspaceGrant mirrors the WorkspaceGrant schema shape.
type WorkspaceGrant struct {
	GrantID  string `json:"grant_id"`
	TenantID string `json:"tenant_id"`
	Label    string `json:"label,omitempty"`
	Mode     string `json:"mode"`
	Scope    string `json:"scope,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a WorkspaceGrant.
func (WorkspaceGrant) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a WorkspaceGrant must carry.
func (WorkspaceGrant) RequiredFields() []string { return []string{"grant_id", "tenant_id", "mode"} }

// ContextViewRef mirrors the ContextViewRef schema shape.
type ContextViewRef struct {
	ViewDigest string `json:"view_digest"`
}

// FixedFields lists the keys whose value the schema fixes for a ContextViewRef.
func (ContextViewRef) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a ContextViewRef must carry.
func (ContextViewRef) RequiredFields() []string { return []string{"view_digest"} }

// OperationScope mirrors the OperationScope schema shape.
type OperationScope struct {
	ProtocolVersion     string         `json:"protocol_version"`
	HostAccess          string         `json:"host_access"`
	ExecutionContextKey string         `json:"execution_context_key"`
	RuntimeInstanceID   string         `json:"runtime_instance_id"`
	ContextViewRef      ContextViewRef `json:"context_view_ref"`
}

// FixedFields lists the keys whose value the schema fixes for a OperationScope.
func (OperationScope) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "host_access": "trusted"}
}

// RequiredFields lists the keys a OperationScope must carry.
func (OperationScope) RequiredFields() []string {
	return []string{"protocol_version", "host_access", "execution_context_key", "runtime_instance_id", "context_view_ref"}
}

// ActiveOperation mirrors the ActiveOperation schema shape.
type ActiveOperation struct {
	ProtocolVersion     string         `json:"protocol_version"`
	HostAccess          string         `json:"host_access"`
	ExecutionContextKey string         `json:"execution_context_key"`
	RuntimeInstanceID   string         `json:"runtime_instance_id"`
	ContextViewRef      ContextViewRef `json:"context_view_ref"`
	TenantID            string         `json:"tenant_id"`
	RegistrationID      string         `json:"registration_id"`
	AssignmentRevision  uint64         `json:"assignment_revision"`
	RunnerID            string         `json:"runner_id"`
	AgentID             string         `json:"agent_id"`
	OperationID         string         `json:"operation_id"`
	ConnectionEpoch     uint64         `json:"connection_epoch"`
	RunnerRevision      uint64         `json:"runner_revision"`
	Generation          uint64         `json:"generation"`
	ExecutionLeaseID    string         `json:"execution_lease_id"`
	WorkspaceGrantID    string         `json:"workspace_grant_id"`
	RuntimeType         string         `json:"runtime_type"`
	Kind                string         `json:"kind"`
	LastEmittedSeq      uint64         `json:"last_emitted_seq"`
	LastAckedSeq        uint64         `json:"last_acked_seq"`
}

// FixedFields lists the keys whose value the schema fixes for a ActiveOperation.
func (ActiveOperation) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "host_access": "trusted", "kind": "run.start"}
}

// RequiredFields lists the keys a ActiveOperation must carry.
func (ActiveOperation) RequiredFields() []string {
	return []string{"protocol_version", "host_access", "execution_context_key", "runtime_instance_id", "context_view_ref", "tenant_id", "registration_id", "assignment_revision", "runner_id", "agent_id", "operation_id", "connection_epoch", "runner_revision", "generation", "execution_lease_id", "workspace_grant_id", "runtime_type", "kind", "last_emitted_seq", "last_acked_seq"}
}

// RuntimeConfig mirrors the RuntimeConfig schema shape.
type RuntimeConfig struct {
	Type            string `json:"type"`
	Model           string `json:"model,omitempty"`
	ReasoningEffort string `json:"reasoning_effort,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a RuntimeConfig.
func (RuntimeConfig) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a RuntimeConfig must carry.
func (RuntimeConfig) RequiredFields() []string { return []string{"type"} }

// DebugHistoryInspectionRequest mirrors the DebugHistoryInspectionRequest schema shape.
type DebugHistoryInspectionRequest struct {
	Runtime RuntimeConfig   `json:"runtime"`
	Session json.RawMessage `json:"session"`
	Cursor  string          `json:"cursor,omitempty"`
	Limit   *uint64         `json:"limit,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a DebugHistoryInspectionRequest.
func (DebugHistoryInspectionRequest) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a DebugHistoryInspectionRequest must carry.
func (DebugHistoryInspectionRequest) RequiredFields() []string { return []string{"runtime", "session"} }

// DebugInspect mirrors the DebugInspect schema shape.
type DebugInspect struct {
	ProtocolVersion     string                        `json:"protocol_version"`
	CommandID           string                        `json:"command_id"`
	TenantID            string                        `json:"tenant_id"`
	RegistrationID      string                        `json:"registration_id,omitempty"`
	AssignmentRevision  *uint64                       `json:"assignment_revision,omitempty"`
	RunnerID            string                        `json:"runner_id"`
	AgentID             string                        `json:"agent_id"`
	ConnectionEpoch     uint64                        `json:"connection_epoch"`
	RunnerRevision      *uint64                       `json:"runner_revision,omitempty"`
	WorkspaceGrantID    string                        `json:"workspace_grant_id"`
	ExecutionContextKey string                        `json:"execution_context_key"`
	RuntimeInstanceID   string                        `json:"runtime_instance_id"`
	ViewDigest          string                        `json:"view_digest,omitempty"`
	Type                string                        `json:"type"`
	Request             DebugHistoryInspectionRequest `json:"request"`
	DetachedHistory     *bool                         `json:"detached_history,omitempty"`
	Kind                string                        `json:"kind"`
}

// FixedFields lists the keys whose value the schema fixes for a DebugInspect.
func (DebugInspect) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "execute", "kind": "debug_history"}
}

// RequiredFields lists the keys a DebugInspect must carry.
func (DebugInspect) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "tenant_id", "runner_id", "agent_id", "connection_epoch", "workspace_grant_id", "execution_context_key", "runtime_instance_id", "type", "request", "kind"}
}

// DebugHistorySnapshot mirrors the DebugHistorySnapshot schema shape.
type DebugHistorySnapshot struct {
	ID          string `json:"id"`
	ThreadID    string `json:"thread_id"`
	CapturedAt  string `json:"captured_at"`
	RecordCount uint64 `json:"record_count"`
	TailState   string `json:"tail_state"`
}

// FixedFields lists the keys whose value the schema fixes for a DebugHistorySnapshot.
func (DebugHistorySnapshot) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a DebugHistorySnapshot must carry.
func (DebugHistorySnapshot) RequiredFields() []string {
	return []string{"id", "thread_id", "captured_at", "record_count", "tail_state"}
}

// DebugHistoryInstructionBlock mirrors the DebugHistoryInstructionBlock schema shape.
type DebugHistoryInstructionBlock struct {
	RecordOrdinal  uint64  `json:"record_ordinal"`
	RecordType     string  `json:"record_type"`
	Field          string  `json:"field"`
	ContentOrdinal *uint64 `json:"content_ordinal,omitempty"`
	Timestamp      string  `json:"timestamp,omitempty"`
	Text           string  `json:"text"`
}

// FixedFields lists the keys whose value the schema fixes for a DebugHistoryInstructionBlock.
func (DebugHistoryInstructionBlock) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a DebugHistoryInstructionBlock must carry.
func (DebugHistoryInstructionBlock) RequiredFields() []string {
	return []string{"record_ordinal", "record_type", "field", "text"}
}

// DebugHistoryInstructions mirrors the DebugHistoryInstructions schema shape.
type DebugHistoryInstructions struct {
	Status string                         `json:"status"`
	Source string                         `json:"source"`
	Reason string                         `json:"reason,omitempty"`
	Blocks []DebugHistoryInstructionBlock `json:"blocks"`
}

// FixedFields lists the keys whose value the schema fixes for a DebugHistoryInstructions.
func (DebugHistoryInstructions) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a DebugHistoryInstructions must carry.
func (DebugHistoryInstructions) RequiredFields() []string {
	return []string{"status", "source", "blocks"}
}

// DebugHistoryRedactedField mirrors the DebugHistoryRedactedField schema shape.
type DebugHistoryRedactedField struct {
	Path      string  `json:"path"`
	Reason    string  `json:"reason"`
	ByteCount *uint64 `json:"byte_count,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a DebugHistoryRedactedField.
func (DebugHistoryRedactedField) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a DebugHistoryRedactedField must carry.
func (DebugHistoryRedactedField) RequiredFields() []string { return []string{"path", "reason"} }

// DebugHistoryRecord mirrors the DebugHistoryRecord schema shape.
type DebugHistoryRecord struct {
	Ordinal        uint64                      `json:"ordinal"`
	Timestamp      string                      `json:"timestamp,omitempty"`
	TurnID         string                      `json:"turn_id,omitempty"`
	Category       string                      `json:"category"`
	NativeType     string                      `json:"native_type"`
	ToolCallID     string                      `json:"tool_call_id,omitempty"`
	ToolName       string                      `json:"tool_name,omitempty"`
	Role           string                      `json:"role,omitempty"`
	Phase          string                      `json:"phase,omitempty"`
	NativeRecord   json.RawMessage             `json:"native_record"`
	RedactedFields []DebugHistoryRedactedField `json:"redacted_fields"`
}

// FixedFields lists the keys whose value the schema fixes for a DebugHistoryRecord.
func (DebugHistoryRecord) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a DebugHistoryRecord must carry.
func (DebugHistoryRecord) RequiredFields() []string {
	return []string{"ordinal", "category", "native_type", "native_record", "redacted_fields"}
}

// DebugHistoryInspectionResult mirrors the DebugHistoryInspectionResult schema shape.
type DebugHistoryInspectionResult struct {
	Status         string                   `json:"status"`
	ProviderKind   string                   `json:"provider_kind"`
	Reason         string                   `json:"reason,omitempty"`
	Source         string                   `json:"source,omitempty"`
	Snapshot       *DebugHistorySnapshot    `json:"snapshot,omitempty"`
	Instructions   DebugHistoryInstructions `json:"instructions"`
	Records        []DebugHistoryRecord     `json:"records"`
	PreviousCursor string                   `json:"previous_cursor,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a DebugHistoryInspectionResult.
func (DebugHistoryInspectionResult) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a DebugHistoryInspectionResult must carry.
func (DebugHistoryInspectionResult) RequiredFields() []string {
	return []string{"status", "provider_kind", "instructions", "records"}
}

// DebugInspected mirrors the DebugInspected schema shape.
type DebugInspected struct {
	ProtocolVersion     string                       `json:"protocol_version"`
	CommandID           string                       `json:"command_id"`
	TenantID            string                       `json:"tenant_id"`
	RegistrationID      string                       `json:"registration_id,omitempty"`
	AssignmentRevision  *uint64                      `json:"assignment_revision,omitempty"`
	RunnerID            string                       `json:"runner_id"`
	AgentID             string                       `json:"agent_id"`
	ConnectionEpoch     uint64                       `json:"connection_epoch"`
	RunnerRevision      *uint64                      `json:"runner_revision,omitempty"`
	WorkspaceGrantID    string                       `json:"workspace_grant_id"`
	ExecutionContextKey string                       `json:"execution_context_key"`
	RuntimeInstanceID   string                       `json:"runtime_instance_id"`
	ViewDigest          string                       `json:"view_digest,omitempty"`
	Type                string                       `json:"type"`
	Result              DebugHistoryInspectionResult `json:"result"`
	DetachedHistory     *bool                        `json:"detached_history,omitempty"`
	Kind                string                       `json:"kind"`
}

// FixedFields lists the keys whose value the schema fixes for a DebugInspected.
func (DebugInspected) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "executed", "kind": "debug_history"}
}

// RequiredFields lists the keys a DebugInspected must carry.
func (DebugInspected) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "tenant_id", "runner_id", "agent_id", "connection_epoch", "workspace_grant_id", "execution_context_key", "runtime_instance_id", "type", "result", "kind"}
}

// LocalSkillCandidate mirrors the LocalSkillCandidate schema shape.
type LocalSkillCandidate struct {
	NativeSource    string   `json:"native_source,omitempty"`
	NativeEnabled   *bool    `json:"native_enabled,omitempty"`
	CandidateRef    string   `json:"candidate_ref"`
	Name            string   `json:"name"`
	Description     string   `json:"description"`
	PackageSHA256   string   `json:"package_sha256"`
	FileCount       uint64   `json:"file_count"`
	SizeBytes       uint64   `json:"size_bytes"`
	Normalizations  []string `json:"normalizations"`
	RiskFlags       []string `json:"risk_flags"`
	Importability   string   `json:"importability"`
	ErrorCode       string   `json:"error_code,omitempty"`
	ErrorDetail     string   `json:"error_detail,omitempty"`
	ManifestExcerpt string   `json:"manifest_excerpt,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalSkillCandidate.
func (LocalSkillCandidate) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalSkillCandidate must carry.
func (LocalSkillCandidate) RequiredFields() []string {
	return []string{"candidate_ref", "name", "description", "package_sha256", "file_count", "size_bytes", "normalizations", "risk_flags", "importability"}
}

// LocalSkillCommandIdentity mirrors the LocalSkillCommandIdentity schema shape.
type LocalSkillCommandIdentity struct {
	ProtocolVersion string `json:"protocol_version"`
	CommandID       string `json:"command_id"`
	RunnerID        string `json:"runner_id"`
	TenantID        string `json:"tenant_id"`
	OwnerActorID    string `json:"owner_actor_id"`
	ConnectionEpoch uint64 `json:"connection_epoch"`
	ExpiresAt       string `json:"expires_at"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalSkillCommandIdentity.
func (LocalSkillCommandIdentity) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2"}
}

// RequiredFields lists the keys a LocalSkillCommandIdentity must carry.
func (LocalSkillCommandIdentity) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at"}
}

// CapabilitySkillsScan mirrors the CapabilitySkillsScan schema shape.
type CapabilitySkillsScan struct {
	ProtocolVersion string `json:"protocol_version"`
	CommandID       string `json:"command_id"`
	RunnerID        string `json:"runner_id"`
	TenantID        string `json:"tenant_id"`
	OwnerActorID    string `json:"owner_actor_id"`
	ConnectionEpoch uint64 `json:"connection_epoch"`
	ExpiresAt       string `json:"expires_at"`
	Type            string `json:"type"`
	ScanID          string `json:"scan_id"`
	RuntimeType     string `json:"runtime_type"`
	Kind            string `json:"kind"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilitySkillsScan.
func (CapabilitySkillsScan) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "execute", "kind": "skills_scan"}
}

// RequiredFields lists the keys a CapabilitySkillsScan must carry.
func (CapabilitySkillsScan) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "scan_id", "runtime_type", "kind"}
}

// CapabilitySkillsScanned mirrors the CapabilitySkillsScanned schema shape.
type CapabilitySkillsScanned struct {
	ProtocolVersion string                `json:"protocol_version"`
	CommandID       string                `json:"command_id"`
	RunnerID        string                `json:"runner_id"`
	TenantID        string                `json:"tenant_id"`
	OwnerActorID    string                `json:"owner_actor_id"`
	ConnectionEpoch uint64                `json:"connection_epoch"`
	ExpiresAt       string                `json:"expires_at"`
	Type            string                `json:"type"`
	ScanID          string                `json:"scan_id"`
	RuntimeType     string                `json:"runtime_type"`
	Items           []LocalSkillCandidate `json:"items"`
	Kind            string                `json:"kind"`
	Outcome         string                `json:"outcome"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilitySkillsScanned.
func (CapabilitySkillsScanned) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "executed", "kind": "skills_scan", "outcome": "succeeded"}
}

// RequiredFields lists the keys a CapabilitySkillsScanned must carry.
func (CapabilitySkillsScanned) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "scan_id", "runtime_type", "items", "kind", "outcome"}
}

// CapabilitySkillsPackage mirrors the CapabilitySkillsPackage schema shape.
type CapabilitySkillsPackage struct {
	ProtocolVersion       string `json:"protocol_version"`
	CommandID             string `json:"command_id"`
	RunnerID              string `json:"runner_id"`
	TenantID              string `json:"tenant_id"`
	OwnerActorID          string `json:"owner_actor_id"`
	ConnectionEpoch       uint64 `json:"connection_epoch"`
	ExpiresAt             string `json:"expires_at"`
	Type                  string `json:"type"`
	Kind                  string `json:"kind"`
	RuntimeType           string `json:"runtime_type"`
	SkillName             string `json:"skill_name"`
	ExpectedPackageSHA256 string `json:"expected_package_sha256,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilitySkillsPackage.
func (CapabilitySkillsPackage) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "execute", "kind": "skills_package"}
}

// RequiredFields lists the keys a CapabilitySkillsPackage must carry.
func (CapabilitySkillsPackage) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "runtime_type", "skill_name"}
}

// CapabilitySkillsPackaged mirrors the CapabilitySkillsPackaged schema shape.
type CapabilitySkillsPackaged struct {
	ProtocolVersion  string   `json:"protocol_version"`
	CommandID        string   `json:"command_id"`
	RunnerID         string   `json:"runner_id"`
	TenantID         string   `json:"tenant_id"`
	OwnerActorID     string   `json:"owner_actor_id"`
	ConnectionEpoch  uint64   `json:"connection_epoch"`
	ExpiresAt        string   `json:"expires_at"`
	Type             string   `json:"type"`
	Kind             string   `json:"kind"`
	Outcome          string   `json:"outcome"`
	RuntimeType      string   `json:"runtime_type"`
	SkillName        string   `json:"skill_name"`
	Description      string   `json:"description"`
	PackageSHA256    string   `json:"package_sha256"`
	FileCount        uint64   `json:"file_count"`
	SizeBytes        uint64   `json:"size_bytes"`
	RiskFlags        []string `json:"risk_flags"`
	ArchiveZipBase64 string   `json:"archive_zip_base64"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilitySkillsPackaged.
func (CapabilitySkillsPackaged) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "executed", "kind": "skills_package", "outcome": "succeeded"}
}

// RequiredFields lists the keys a CapabilitySkillsPackaged must carry.
func (CapabilitySkillsPackaged) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "outcome", "runtime_type", "skill_name", "description", "package_sha256", "file_count", "size_bytes", "risk_flags", "archive_zip_base64"}
}

// BrowserPairingState mirrors the BrowserPairingState schema shape.
type BrowserPairingState struct {
	State     string `json:"state"`
	RequestID string `json:"request_id,omitempty"`
	Code      string `json:"code,omitempty"`
	ExpiresAt string `json:"expires_at,omitempty"`
	ErrorCode string `json:"error_code,omitempty"`
	Message   string `json:"message,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a BrowserPairingState.
func (BrowserPairingState) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a BrowserPairingState must carry.
func (BrowserPairingState) RequiredFields() []string { return []string{"state"} }

// BrowserConnectionStatus mirrors the BrowserConnectionStatus schema shape.
type BrowserConnectionStatus struct {
	Mode               string               `json:"mode"`
	State              string               `json:"state"`
	Platform           string               `json:"platform"`
	Browser            string               `json:"browser,omitempty"`
	Extension          string               `json:"extension,omitempty"`
	Profile            string               `json:"profile,omitempty"`
	ConfiguredAt       string               `json:"configured_at,omitempty"`
	VerifiedAt         string               `json:"verified_at,omitempty"`
	Message            string               `json:"message,omitempty"`
	PairingSupported   *bool                `json:"pairing_supported,omitempty"`
	ExtensionInstalled *bool                `json:"extension_installed,omitempty"`
	FileAccessAllowed  *bool                `json:"file_access_allowed,omitempty"`
	Pairing            *BrowserPairingState `json:"pairing,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a BrowserConnectionStatus.
func (BrowserConnectionStatus) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a BrowserConnectionStatus must carry.
func (BrowserConnectionStatus) RequiredFields() []string {
	return []string{"mode", "state", "platform"}
}

// CapabilityBrowserConnect mirrors the CapabilityBrowserConnect schema shape.
type CapabilityBrowserConnect struct {
	ProtocolVersion string `json:"protocol_version"`
	CommandID       string `json:"command_id"`
	RunnerID        string `json:"runner_id"`
	TenantID        string `json:"tenant_id"`
	OwnerActorID    string `json:"owner_actor_id"`
	ConnectionEpoch uint64 `json:"connection_epoch"`
	ExpiresAt       string `json:"expires_at"`
	Type            string `json:"type"`
	Action          string `json:"action"`
	Profile         string `json:"profile,omitempty"`
	ExtensionToken  string `json:"extension_token,omitempty"`
	Kind            string `json:"kind"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityBrowserConnect.
func (CapabilityBrowserConnect) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "execute", "kind": "browser_connect"}
}

// RequiredFields lists the keys a CapabilityBrowserConnect must carry.
func (CapabilityBrowserConnect) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "action", "kind"}
}

// CapabilityBrowserConnected mirrors the CapabilityBrowserConnected schema shape.
type CapabilityBrowserConnected struct {
	ProtocolVersion string                  `json:"protocol_version"`
	CommandID       string                  `json:"command_id"`
	RunnerID        string                  `json:"runner_id"`
	TenantID        string                  `json:"tenant_id"`
	OwnerActorID    string                  `json:"owner_actor_id"`
	ConnectionEpoch uint64                  `json:"connection_epoch"`
	ExpiresAt       string                  `json:"expires_at"`
	Type            string                  `json:"type"`
	Action          string                  `json:"action"`
	Status          BrowserConnectionStatus `json:"status"`
	Kind            string                  `json:"kind"`
	Outcome         string                  `json:"outcome"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityBrowserConnected.
func (CapabilityBrowserConnected) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "executed", "kind": "browser_connect", "outcome": "succeeded"}
}

// RequiredFields lists the keys a CapabilityBrowserConnected must carry.
func (CapabilityBrowserConnected) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "action", "status", "kind", "outcome"}
}

// AgentRunnerError mirrors the AgentRunnerError schema shape.
type AgentRunnerError struct {
	Code      string `json:"code"`
	Message   string `json:"message"`
	Retryable bool   `json:"retryable"`
}

// FixedFields lists the keys whose value the schema fixes for a AgentRunnerError.
func (AgentRunnerError) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a AgentRunnerError must carry.
func (AgentRunnerError) RequiredFields() []string { return []string{"code", "message", "retryable"} }

// CapabilityBrowserFailed mirrors the CapabilityBrowserFailed schema shape.
type CapabilityBrowserFailed struct {
	ProtocolVersion string           `json:"protocol_version"`
	CommandID       string           `json:"command_id"`
	RunnerID        string           `json:"runner_id"`
	TenantID        string           `json:"tenant_id"`
	OwnerActorID    string           `json:"owner_actor_id"`
	ConnectionEpoch uint64           `json:"connection_epoch"`
	ExpiresAt       string           `json:"expires_at"`
	Type            string           `json:"type"`
	Action          string           `json:"action"`
	Error           AgentRunnerError `json:"error"`
	Kind            string           `json:"kind"`
	Outcome         string           `json:"outcome"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityBrowserFailed.
func (CapabilityBrowserFailed) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "executed", "kind": "browser_connect", "outcome": "failed"}
}

// RequiredFields lists the keys a CapabilityBrowserFailed must carry.
func (CapabilityBrowserFailed) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "action", "error", "kind", "outcome"}
}

// ByokConfigInput mirrors the ByokConfigInput schema shape.
type ByokConfigInput struct {
	BaseURL       string  `json:"base_url"`
	Path          string  `json:"path"`
	Endpoint      string  `json:"endpoint"`
	Protocol      string  `json:"protocol"`
	APIKey        string  `json:"api_key,omitempty"`
	ModelID       string  `json:"model_id,omitempty"`
	DisplayName   *string `json:"display_name,omitempty"`
	ContextWindow *uint64 `json:"context_window,omitempty"`
	Concurrency   *uint64 `json:"concurrency,omitempty"`
	ReuseSavedKey *bool   `json:"reuse_saved_key,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a ByokConfigInput.
func (ByokConfigInput) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a ByokConfigInput must carry.
func (ByokConfigInput) RequiredFields() []string {
	return []string{"base_url", "path", "endpoint", "protocol"}
}

// ByokSummary mirrors the ByokSummary schema shape.
type ByokSummary struct {
	Configured    bool    `json:"configured"`
	Protocol      string  `json:"protocol,omitempty"`
	BaseURL       string  `json:"base_url,omitempty"`
	Path          string  `json:"path,omitempty"`
	Endpoint      string  `json:"endpoint,omitempty"`
	ModelID       string  `json:"model_id,omitempty"`
	DisplayName   string  `json:"display_name,omitempty"`
	ContextWindow *uint64 `json:"context_window,omitempty"`
	Concurrency   *uint64 `json:"concurrency,omitempty"`
	KeySaved      bool    `json:"key_saved"`
}

// FixedFields lists the keys whose value the schema fixes for a ByokSummary.
func (ByokSummary) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a ByokSummary must carry.
func (ByokSummary) RequiredFields() []string { return []string{"configured", "key_saved"} }

// SelfHostedStatus mirrors the SelfHostedStatus schema shape.
type SelfHostedStatus struct {
	Active   bool        `json:"active"`
	Kit      bool        `json:"kit"`
	Audio    bool        `json:"audio"`
	Endpoint ByokSummary `json:"endpoint"`
}

// FixedFields lists the keys whose value the schema fixes for a SelfHostedStatus.
func (SelfHostedStatus) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a SelfHostedStatus must carry.
func (SelfHostedStatus) RequiredFields() []string {
	return []string{"active", "kit", "audio", "endpoint"}
}

// ModelSourceStatus mirrors the ModelSourceStatus schema shape.
type ModelSourceStatus struct {
	Mode            string            `json:"mode"`
	Runtime         string            `json:"runtime"`
	RuntimeModel    string            `json:"runtime_model"`
	ReasoningEffort string            `json:"reasoning_effort,omitempty"`
	GatewayURL      string            `json:"gateway_url,omitempty"`
	DirectPi        *bool             `json:"direct_pi,omitempty"`
	Byok            ByokSummary       `json:"byok"`
	SelfHosted      *SelfHostedStatus `json:"self_hosted,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a ModelSourceStatus.
func (ModelSourceStatus) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a ModelSourceStatus must carry.
func (ModelSourceStatus) RequiredFields() []string {
	return []string{"mode", "runtime", "runtime_model", "byok"}
}

// ByokModel mirrors the ByokModel schema shape.
type ByokModel struct {
	ID                  string   `json:"id"`
	Name                string   `json:"name,omitempty"`
	ContextWindow       *uint64  `json:"context_window,omitempty"`
	DetectedBackend     string   `json:"detected_backend,omitempty"`
	State               string   `json:"state,omitempty"`
	LoadedContextWindow *uint64  `json:"loaded_context_window,omitempty"`
	MaxContextWindow    *uint64  `json:"max_context_window,omitempty"`
	SizeBytes           *uint64  `json:"size_bytes,omitempty"`
	VramBytes           *uint64  `json:"vram_bytes,omitempty"`
	Quantization        string   `json:"quantization,omitempty"`
	Architecture        string   `json:"architecture,omitempty"`
	ParameterSize       string   `json:"parameter_size,omitempty"`
	Publisher           string   `json:"publisher,omitempty"`
	ModelType           string   `json:"model_type,omitempty"`
	Capabilities        []string `json:"capabilities,omitempty"`
	ExpiresAt           string   `json:"expires_at,omitempty"`
	BuildInfo           string   `json:"build_info,omitempty"`
	Concurrency         *uint64  `json:"concurrency,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a ByokModel.
func (ByokModel) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a ByokModel must carry.
func (ByokModel) RequiredFields() []string { return []string{"id"} }

// ByokModelList mirrors the ByokModelList schema shape.
type ByokModelList struct {
	URL             string      `json:"url"`
	DetectedBackend string      `json:"detected_backend,omitempty"`
	Models          []ByokModel `json:"models"`
	Audio           *bool       `json:"audio,omitempty"`
	Kit             *bool       `json:"kit,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a ByokModelList.
func (ByokModelList) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a ByokModelList must carry.
func (ByokModelList) RequiredFields() []string { return []string{"url", "models"} }

// ByokTestResult mirrors the ByokTestResult schema shape.
type ByokTestResult struct {
	Ok              bool       `json:"ok"`
	Protocol        string     `json:"protocol"`
	URL             string     `json:"url"`
	ModelID         string     `json:"model_id"`
	ContextWindow   uint64     `json:"context_window"`
	DetectedBackend string     `json:"detected_backend,omitempty"`
	ModelInfo       *ByokModel `json:"model_info,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a ByokTestResult.
func (ByokTestResult) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a ByokTestResult must carry.
func (ByokTestResult) RequiredFields() []string {
	return []string{"ok", "protocol", "url", "model_id", "context_window"}
}

// CapabilityModelSource mirrors the CapabilityModelSource schema shape.
type CapabilityModelSource struct {
	ProtocolVersion  string           `json:"protocol_version"`
	CommandID        string           `json:"command_id"`
	RunnerID         string           `json:"runner_id"`
	TenantID         string           `json:"tenant_id"`
	OwnerActorID     string           `json:"owner_actor_id"`
	ConnectionEpoch  uint64           `json:"connection_epoch"`
	ExpiresAt        string           `json:"expires_at"`
	Type             string           `json:"type"`
	Kind             string           `json:"kind"`
	Action           string           `json:"action"`
	Mode             string           `json:"mode,omitempty"`
	Runtime          string           `json:"runtime,omitempty"`
	LocalModelID     string           `json:"local_model_id,omitempty"`
	Byok             *ByokConfigInput `json:"byok,omitempty"`
	ForgetSelfHosted *bool            `json:"forget_self_hosted,omitempty"`
	SelfHosted       *ByokConfigInput `json:"self_hosted,omitempty"`
	KitAudio         *bool            `json:"kit_audio,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityModelSource.
func (CapabilityModelSource) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "execute", "kind": "model_source"}
}

// RequiredFields lists the keys a CapabilityModelSource must carry.
func (CapabilityModelSource) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "action"}
}

// CapabilityModelSourceSucceeded mirrors the CapabilityModelSourceSucceeded schema shape.
type CapabilityModelSourceSucceeded struct {
	ProtocolVersion string             `json:"protocol_version"`
	CommandID       string             `json:"command_id"`
	RunnerID        string             `json:"runner_id"`
	TenantID        string             `json:"tenant_id"`
	OwnerActorID    string             `json:"owner_actor_id"`
	ConnectionEpoch uint64             `json:"connection_epoch"`
	ExpiresAt       string             `json:"expires_at"`
	Type            string             `json:"type"`
	Kind            string             `json:"kind"`
	Action          string             `json:"action"`
	Outcome         string             `json:"outcome"`
	Status          *ModelSourceStatus `json:"status,omitempty"`
	TestResult      *ByokTestResult    `json:"test_result,omitempty"`
	ModelList       *ByokModelList     `json:"model_list,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityModelSourceSucceeded.
func (CapabilityModelSourceSucceeded) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "executed", "kind": "model_source", "outcome": "succeeded"}
}

// RequiredFields lists the keys a CapabilityModelSourceSucceeded must carry.
func (CapabilityModelSourceSucceeded) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "action", "outcome"}
}

// CapabilityModelSourceFailed mirrors the CapabilityModelSourceFailed schema shape.
type CapabilityModelSourceFailed struct {
	ProtocolVersion string           `json:"protocol_version"`
	CommandID       string           `json:"command_id"`
	RunnerID        string           `json:"runner_id"`
	TenantID        string           `json:"tenant_id"`
	OwnerActorID    string           `json:"owner_actor_id"`
	ConnectionEpoch uint64           `json:"connection_epoch"`
	ExpiresAt       string           `json:"expires_at"`
	Type            string           `json:"type"`
	Kind            string           `json:"kind"`
	Action          string           `json:"action"`
	Error           AgentRunnerError `json:"error"`
	Outcome         string           `json:"outcome"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityModelSourceFailed.
func (CapabilityModelSourceFailed) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "executed", "kind": "model_source", "outcome": "failed"}
}

// RequiredFields lists the keys a CapabilityModelSourceFailed must carry.
func (CapabilityModelSourceFailed) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "action", "error", "outcome"}
}

// SystemTelemetryCpuCluster mirrors the SystemTelemetryCpuCluster schema shape.
type SystemTelemetryCpuCluster struct {
	ID      string   `json:"id"`
	Name    string   `json:"name"`
	Kind    string   `json:"kind"`
	Cores   uint64   `json:"cores"`
	LoadPct *float64 `json:"load_pct,omitempty"`
	FreqGhz *float64 `json:"freq_ghz,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a SystemTelemetryCpuCluster.
func (SystemTelemetryCpuCluster) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a SystemTelemetryCpuCluster must carry.
func (SystemTelemetryCpuCluster) RequiredFields() []string {
	return []string{"id", "name", "kind", "cores"}
}

// SystemTelemetryMemory mirrors the SystemTelemetryMemory schema shape.
type SystemTelemetryMemory struct {
	TotalBytes                 uint64   `json:"total_bytes"`
	UsedBytes                  uint64   `json:"used_bytes"`
	RecommendedWorkingSetBytes *uint64  `json:"recommended_working_set_bytes,omitempty"`
	ModelWeightsBytes          uint64   `json:"model_weights_bytes"`
	KvCacheBytes               uint64   `json:"kv_cache_bytes"`
	ComputeBufferBytes         uint64   `json:"compute_buffer_bytes"`
	PinnedRetrievalBytes       *uint64  `json:"pinned_retrieval_bytes,omitempty"`
	PinnedRetrievalSource      string   `json:"pinned_retrieval_source,omitempty"`
	MultimodalBytes            *uint64  `json:"multimodal_bytes,omitempty"`
	VoiceBytes                 *uint64  `json:"voice_bytes,omitempty"`
	OsWiredBytes               *uint64  `json:"os_wired_bytes,omitempty"`
	ActiveAppsBytes            uint64   `json:"active_apps_bytes"`
	CompressedBytes            *uint64  `json:"compressed_bytes,omitempty"`
	FreeHeadroomBytes          uint64   `json:"free_headroom_bytes"`
	VramTotalBytes             *uint64  `json:"vram_total_bytes,omitempty"`
	VramUsedBytes              *uint64  `json:"vram_used_bytes,omitempty"`
	VramFreeBytes              *uint64  `json:"vram_free_bytes,omitempty"`
	SystemRamTotalBytes        uint64   `json:"system_ram_total_bytes"`
	SystemRamUsedBytes         uint64   `json:"system_ram_used_bytes"`
	SystemRamAvailableBytes    uint64   `json:"system_ram_available_bytes"`
	MemoryPressure             string   `json:"memory_pressure,omitempty"`
	SwapUsedBytes              *uint64  `json:"swap_used_bytes,omitempty"`
	SwapTotalBytes             *uint64  `json:"swap_total_bytes,omitempty"`
	SwapIoMbS                  *float64 `json:"swap_io_mb_s,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a SystemTelemetryMemory.
func (SystemTelemetryMemory) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a SystemTelemetryMemory must carry.
func (SystemTelemetryMemory) RequiredFields() []string {
	return []string{"total_bytes", "used_bytes", "model_weights_bytes", "kv_cache_bytes", "compute_buffer_bytes", "active_apps_bytes", "free_headroom_bytes", "system_ram_total_bytes", "system_ram_used_bytes", "system_ram_available_bytes"}
}

// SystemTelemetryBandwidth mirrors the SystemTelemetryBandwidth schema shape.
type SystemTelemetryBandwidth struct {
	EffectiveDecodeGbS *float64 `json:"effective_decode_gb_s,omitempty"`
	TheoreticalGbS     *float64 `json:"theoretical_gb_s,omitempty"`
	UtilizationPct     *float64 `json:"utilization_pct,omitempty"`
	Source             string   `json:"source"`
}

// FixedFields lists the keys whose value the schema fixes for a SystemTelemetryBandwidth.
func (SystemTelemetryBandwidth) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a SystemTelemetryBandwidth must carry.
func (SystemTelemetryBandwidth) RequiredFields() []string { return []string{"source"} }

// SystemTelemetryDisk mirrors the SystemTelemetryDisk schema shape.
type SystemTelemetryDisk struct {
	TotalBytes      *uint64  `json:"total_bytes,omitempty"`
	FreeBytes       *uint64  `json:"free_bytes,omitempty"`
	ModelCacheBytes *uint64  `json:"model_cache_bytes,omitempty"`
	ReadMbS         *float64 `json:"read_mb_s,omitempty"`
	WriteMbS        *float64 `json:"write_mb_s,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a SystemTelemetryDisk.
func (SystemTelemetryDisk) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a SystemTelemetryDisk must carry.
func (SystemTelemetryDisk) RequiredFields() []string { return nil }

// SystemTelemetryCpu mirrors the SystemTelemetryCpu schema shape.
type SystemTelemetryCpu struct {
	TotalCores     uint64                      `json:"total_cores"`
	LogicalThreads *uint64                     `json:"logical_threads,omitempty"`
	LoadPct        *float64                    `json:"load_pct,omitempty"`
	LoadAvg        []float64                   `json:"load_avg,omitempty"`
	Clusters       []SystemTelemetryCpuCluster `json:"clusters"`
}

// FixedFields lists the keys whose value the schema fixes for a SystemTelemetryCpu.
func (SystemTelemetryCpu) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a SystemTelemetryCpu must carry.
func (SystemTelemetryCpu) RequiredFields() []string { return []string{"total_cores", "clusters"} }

// SystemTelemetryGpu mirrors the SystemTelemetryGpu schema shape.
type SystemTelemetryGpu struct {
	UtilPct          *float64 `json:"util_pct,omitempty"`
	RendererPct      *float64 `json:"renderer_pct,omitempty"`
	TilerPct         *float64 `json:"tiler_pct,omitempty"`
	AllocSystemBytes *uint64  `json:"alloc_system_bytes,omitempty"`
	InUseSystemBytes *uint64  `json:"in_use_system_bytes,omitempty"`
	FreqMhz          *float64 `json:"freq_mhz,omitempty"`
	MaxFreqMhz       *float64 `json:"max_freq_mhz,omitempty"`
	AneUtilPct       *float64 `json:"ane_util_pct,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a SystemTelemetryGpu.
func (SystemTelemetryGpu) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a SystemTelemetryGpu must carry.
func (SystemTelemetryGpu) RequiredFields() []string { return nil }

// SystemTelemetryPower mirrors the SystemTelemetryPower schema shape.
type SystemTelemetryPower struct {
	PackageW *float64 `json:"package_w,omitempty"`
	LimitW   *float64 `json:"limit_w,omitempty"`
	CpuW     *float64 `json:"cpu_w,omitempty"`
	GpuW     *float64 `json:"gpu_w,omitempty"`
	AneW     *float64 `json:"ane_w,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a SystemTelemetryPower.
func (SystemTelemetryPower) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a SystemTelemetryPower must carry.
func (SystemTelemetryPower) RequiredFields() []string { return nil }

// SystemTelemetryThermal mirrors the SystemTelemetryThermal schema shape.
type SystemTelemetryThermal struct {
	SocTempC         *float64 `json:"soc_temp_c,omitempty"`
	GpuTempC         *float64 `json:"gpu_temp_c,omitempty"`
	ThrottleTempC    *float64 `json:"throttle_temp_c,omitempty"`
	State            string   `json:"state,omitempty"`
	Throttling       bool     `json:"throttling"`
	CpuSpeedLimitPct *float64 `json:"cpu_speed_limit_pct,omitempty"`
	ThrottleReason   string   `json:"throttle_reason,omitempty"`
	FanRpm           *float64 `json:"fan_rpm,omitempty"`
	FanMaxRpm        *float64 `json:"fan_max_rpm,omitempty"`
	FanPct           *float64 `json:"fan_pct,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a SystemTelemetryThermal.
func (SystemTelemetryThermal) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a SystemTelemetryThermal must carry.
func (SystemTelemetryThermal) RequiredFields() []string { return []string{"throttling"} }

// SystemTelemetryHardware mirrors the SystemTelemetryHardware schema shape.
type SystemTelemetryHardware struct {
	Architecture string                   `json:"architecture"`
	Platform     string                   `json:"platform"`
	Arch         string                   `json:"arch"`
	Hostname     string                   `json:"hostname"`
	ChipName     string                   `json:"chip_name"`
	OsLabel      string                   `json:"os_label"`
	GpuName      string                   `json:"gpu_name,omitempty"`
	GpuCoreCount *uint64                  `json:"gpu_core_count,omitempty"`
	AneCores     *uint64                  `json:"ane_cores,omitempty"`
	Memory       SystemTelemetryMemory    `json:"memory"`
	Bandwidth    SystemTelemetryBandwidth `json:"bandwidth"`
	Disk         SystemTelemetryDisk      `json:"disk"`
	Cpu          SystemTelemetryCpu       `json:"cpu"`
	Gpu          SystemTelemetryGpu       `json:"gpu"`
	Power        SystemTelemetryPower     `json:"power"`
	Thermal      SystemTelemetryThermal   `json:"thermal"`
}

// FixedFields lists the keys whose value the schema fixes for a SystemTelemetryHardware.
func (SystemTelemetryHardware) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a SystemTelemetryHardware must carry.
func (SystemTelemetryHardware) RequiredFields() []string {
	return []string{"architecture", "platform", "arch", "hostname", "chip_name", "os_label", "memory", "bandwidth", "disk", "cpu", "gpu", "power", "thermal"}
}

// SystemTelemetryLoadedModel mirrors the SystemTelemetryLoadedModel schema shape.
type SystemTelemetryLoadedModel struct {
	ID                     string   `json:"id"`
	Name                   string   `json:"name"`
	Engine                 string   `json:"engine"`
	Quant                  string   `json:"quant"`
	VramBytes              uint64   `json:"vram_bytes"`
	KvBytes                *uint64  `json:"kv_bytes,omitempty"`
	RamBytes               *uint64  `json:"ram_bytes,omitempty"`
	ContextWindow          uint64   `json:"context_window"`
	Slots                  uint64   `json:"slots"`
	ActiveSlots            uint64   `json:"active_slots"`
	KeepAliveRemainingSec  *uint64  `json:"keep_alive_remaining_sec,omitempty"`
	Status                 string   `json:"status"`
	WarmDecodeTokS         *float64 `json:"warm_decode_tok_s,omitempty"`
	WarmPrefillTokS        *float64 `json:"warm_prefill_tok_s,omitempty"`
	TrainedContextTokens   *uint64  `json:"trained_context_tokens,omitempty"`
	KvCacheUsageRatio      *float64 `json:"kv_cache_usage_ratio,omitempty"`
	RequestsDeferred       *uint64  `json:"requests_deferred,omitempty"`
	HotCacheUsedBytes      *uint64  `json:"hot_cache_used_bytes,omitempty"`
	HotCacheMaxBytes       *uint64  `json:"hot_cache_max_bytes,omitempty"`
	PagedSsdCacheUsedBytes *uint64  `json:"paged_ssd_cache_used_bytes,omitempty"`
	PagedSsdCacheMaxBytes  *uint64  `json:"paged_ssd_cache_max_bytes,omitempty"`
	CacheEfficiency        *float64 `json:"cache_efficiency,omitempty"`
	AvgPrefillTps          *float64 `json:"avg_prefill_tps,omitempty"`
	AvgGenerationTps       *float64 `json:"avg_generation_tps,omitempty"`
	AnePrefillAvailable    *bool    `json:"ane_prefill_available,omitempty"`
	NativeKernelActive     *bool    `json:"native_kernel_active,omitempty"`
	CustomKernelsAvailable *uint64  `json:"custom_kernels_available,omitempty"`
	CustomKernelsTotal     *uint64  `json:"custom_kernels_total,omitempty"`
	WaitingRequests        *uint64  `json:"waiting_requests,omitempty"`
	PrefillingRequests     *uint64  `json:"prefilling_requests,omitempty"`
	GeneratingRequests     *uint64  `json:"generating_requests,omitempty"`
	PreflightRejections    *uint64  `json:"preflight_rejections,omitempty"`
	OldestActiveSeconds    *float64 `json:"oldest_active_seconds,omitempty"`
	Stalled                *bool    `json:"stalled,omitempty"`
	MemoryGuardMode        string   `json:"memory_guard_mode,omitempty"`
	MemoryGuardGb          *uint64  `json:"memory_guard_gb,omitempty"`
	MemoryPressureLevel    string   `json:"memory_pressure_level,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a SystemTelemetryLoadedModel.
func (SystemTelemetryLoadedModel) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a SystemTelemetryLoadedModel must carry.
func (SystemTelemetryLoadedModel) RequiredFields() []string {
	return []string{"id", "name", "engine", "quant", "vram_bytes", "context_window", "slots", "active_slots", "status"}
}

// SystemTelemetrySlot mirrors the SystemTelemetrySlot schema shape.
type SystemTelemetrySlot struct {
	ID                 uint64   `json:"id"`
	ModelID            string   `json:"model_id"`
	Busy               bool     `json:"busy"`
	NCtx               *uint64  `json:"n_ctx,omitempty"`
	PromptTokens       *uint64  `json:"prompt_tokens,omitempty"`
	PromptProcessed    *uint64  `json:"prompt_processed,omitempty"`
	CachedPromptTokens *uint64  `json:"cached_prompt_tokens,omitempty"`
	DecodedTokens      *uint64  `json:"decoded_tokens,omitempty"`
	LiveDecodeTokS     *float64 `json:"live_decode_tok_s,omitempty"`
	Client             string   `json:"client,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a SystemTelemetrySlot.
func (SystemTelemetrySlot) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a SystemTelemetrySlot must carry.
func (SystemTelemetrySlot) RequiredFields() []string { return []string{"id", "model_id", "busy"} }

// SystemTelemetryRequest mirrors the SystemTelemetryRequest schema shape.
type SystemTelemetryRequest struct {
	ID                 string   `json:"id"`
	Client             string   `json:"client"`
	ModelID            string   `json:"model_id"`
	ModelName          string   `json:"model_name"`
	Stage              string   `json:"stage"`
	SlotID             *uint64  `json:"slot_id,omitempty"`
	PromptTokens       uint64   `json:"prompt_tokens"`
	PromptProcessed    uint64   `json:"prompt_processed"`
	CachedPromptTokens uint64   `json:"cached_prompt_tokens"`
	DecodedTokens      uint64   `json:"decoded_tokens"`
	TtftMs             *float64 `json:"ttft_ms,omitempty"`
	GatewayMs          float64  `json:"gateway_ms"`
	PrefillMs          float64  `json:"prefill_ms"`
	DecodeMs           float64  `json:"decode_ms"`
	LiveDecodeTokS     *float64 `json:"live_decode_tok_s,omitempty"`
	ContextUsedPct     *float64 `json:"context_used_pct,omitempty"`
	StartedAtMs        uint64   `json:"started_at_ms"`
	CompletedAtMs      *uint64  `json:"completed_at_ms,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a SystemTelemetryRequest.
func (SystemTelemetryRequest) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a SystemTelemetryRequest must carry.
func (SystemTelemetryRequest) RequiredFields() []string {
	return []string{"id", "client", "model_id", "model_name", "stage", "prompt_tokens", "prompt_processed", "cached_prompt_tokens", "decoded_tokens", "gateway_ms", "prefill_ms", "decode_ms", "started_at_ms"}
}

// SystemTelemetryBottleneck mirrors the SystemTelemetryBottleneck schema shape.
type SystemTelemetryBottleneck struct {
	Kind              string   `json:"kind"`
	Severity          string   `json:"severity"`
	DominantFactorPct *float64 `json:"dominant_factor_pct,omitempty"`
	ReasonCode        string   `json:"reason_code"`
}

// FixedFields lists the keys whose value the schema fixes for a SystemTelemetryBottleneck.
func (SystemTelemetryBottleneck) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a SystemTelemetryBottleneck must carry.
func (SystemTelemetryBottleneck) RequiredFields() []string {
	return []string{"kind", "severity", "reason_code"}
}

// SystemTelemetryInference mirrors the SystemTelemetryInference schema shape.
type SystemTelemetryInference struct {
	TtftLiveMs                   *float64                     `json:"ttft_live_ms,omitempty"`
	TtftP50Ms                    *float64                     `json:"ttft_p50_ms,omitempty"`
	TtftP95Ms                    *float64                     `json:"ttft_p95_ms,omitempty"`
	PrefillTokS                  float64                      `json:"prefill_tok_s"`
	DecodeTokS                   float64                      `json:"decode_tok_s"`
	TheoreticalDecodeCeilingTokS *float64                     `json:"theoretical_decode_ceiling_tok_s,omitempty"`
	BandwidthEfficiencyPct       *float64                     `json:"bandwidth_efficiency_pct,omitempty"`
	ActiveRequestsCount          uint64                       `json:"active_requests_count"`
	QueuedRequestsCount          uint64                       `json:"queued_requests_count"`
	RequestsDeferred             *uint64                      `json:"requests_deferred,omitempty"`
	ActiveSlots                  uint64                       `json:"active_slots"`
	TotalSlots                   uint64                       `json:"total_slots"`
	KvCacheUsedPct               *float64                     `json:"kv_cache_used_pct,omitempty"`
	KvCacheUsageRatio            *float64                     `json:"kv_cache_usage_ratio,omitempty"`
	KvCacheTokensUsed            uint64                       `json:"kv_cache_tokens_used"`
	KvCacheTokensCapacity        uint64                       `json:"kv_cache_tokens_capacity"`
	PrefixCacheHitRatePct        *float64                     `json:"prefix_cache_hit_rate_pct,omitempty"`
	TotalTokensSession           uint64                       `json:"total_tokens_session"`
	LoadedModels                 []SystemTelemetryLoadedModel `json:"loaded_models"`
	Slots                        []SystemTelemetrySlot        `json:"slots"`
	Requests                     []SystemTelemetryRequest     `json:"requests"`
	Bottleneck                   SystemTelemetryBottleneck    `json:"bottleneck"`
}

// FixedFields lists the keys whose value the schema fixes for a SystemTelemetryInference.
func (SystemTelemetryInference) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a SystemTelemetryInference must carry.
func (SystemTelemetryInference) RequiredFields() []string {
	return []string{"prefill_tok_s", "decode_tok_s", "active_requests_count", "queued_requests_count", "active_slots", "total_slots", "kv_cache_tokens_used", "kv_cache_tokens_capacity", "total_tokens_session", "loaded_models", "slots", "requests", "bottleneck"}
}

// SystemTelemetryHistorySample mirrors the SystemTelemetryHistorySample schema shape.
type SystemTelemetryHistorySample struct {
	TimestampMs   uint64   `json:"timestamp_ms"`
	DecodeTokS    float64  `json:"decode_tok_s"`
	PrefillTokS   float64  `json:"prefill_tok_s"`
	TtftMs        *float64 `json:"ttft_ms,omitempty"`
	MemoryUsedPct float64  `json:"memory_used_pct"`
	SwapUsedBytes *uint64  `json:"swap_used_bytes,omitempty"`
	GpuUtilPct    *float64 `json:"gpu_util_pct,omitempty"`
	SystemPowerW  *float64 `json:"system_power_w,omitempty"`
	GpuTempC      *float64 `json:"gpu_temp_c,omitempty"`
	ActiveSlots   uint64   `json:"active_slots"`
}

// FixedFields lists the keys whose value the schema fixes for a SystemTelemetryHistorySample.
func (SystemTelemetryHistorySample) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a SystemTelemetryHistorySample must carry.
func (SystemTelemetryHistorySample) RequiredFields() []string {
	return []string{"timestamp_ms", "decode_tok_s", "prefill_tok_s", "memory_used_pct", "active_slots"}
}

// SystemTelemetryEvent mirrors the SystemTelemetryEvent schema shape.
type SystemTelemetryEvent struct {
	ID          string          `json:"id"`
	TimestampMs uint64          `json:"timestamp_ms"`
	Kind        string          `json:"kind"`
	Severity    string          `json:"severity"`
	ModelID     string          `json:"model_id,omitempty"`
	Subsystem   string          `json:"subsystem"`
	Summary     string          `json:"summary"`
	Detail      json.RawMessage `json:"detail,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a SystemTelemetryEvent.
func (SystemTelemetryEvent) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a SystemTelemetryEvent must carry.
func (SystemTelemetryEvent) RequiredFields() []string {
	return []string{"id", "timestamp_ms", "kind", "severity", "subsystem", "summary"}
}

// SystemTelemetrySnapshot mirrors the SystemTelemetrySnapshot schema shape.
type SystemTelemetrySnapshot struct {
	ObservedAt       string                         `json:"observed_at"`
	SampleIntervalMs *uint64                        `json:"sample_interval_ms,omitempty"`
	Hardware         SystemTelemetryHardware        `json:"hardware"`
	Inference        SystemTelemetryInference       `json:"inference"`
	History          []SystemTelemetryHistorySample `json:"history,omitempty"`
	HistoryDelta     *bool                          `json:"history_delta,omitempty"`
	Events           []SystemTelemetryEvent         `json:"events,omitempty"`
	EventsDelta      *bool                          `json:"events_delta,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a SystemTelemetrySnapshot.
func (SystemTelemetrySnapshot) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a SystemTelemetrySnapshot must carry.
func (SystemTelemetrySnapshot) RequiredFields() []string {
	return []string{"observed_at", "hardware", "inference"}
}

// CapabilitySystemTelemetry mirrors the CapabilitySystemTelemetry schema shape.
type CapabilitySystemTelemetry struct {
	ProtocolVersion string `json:"protocol_version"`
	CommandID       string `json:"command_id"`
	RunnerID        string `json:"runner_id"`
	TenantID        string `json:"tenant_id"`
	OwnerActorID    string `json:"owner_actor_id"`
	ConnectionEpoch uint64 `json:"connection_epoch"`
	ExpiresAt       string `json:"expires_at"`
	Type            string `json:"type"`
	Kind            string `json:"kind"`
	Action          string `json:"action"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilitySystemTelemetry.
func (CapabilitySystemTelemetry) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "execute", "kind": "system_telemetry"}
}

// RequiredFields lists the keys a CapabilitySystemTelemetry must carry.
func (CapabilitySystemTelemetry) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "action"}
}

// CapabilitySystemTelemetrySucceeded mirrors the CapabilitySystemTelemetrySucceeded schema shape.
type CapabilitySystemTelemetrySucceeded struct {
	ProtocolVersion string                  `json:"protocol_version"`
	CommandID       string                  `json:"command_id"`
	RunnerID        string                  `json:"runner_id"`
	TenantID        string                  `json:"tenant_id"`
	OwnerActorID    string                  `json:"owner_actor_id"`
	ConnectionEpoch uint64                  `json:"connection_epoch"`
	ExpiresAt       string                  `json:"expires_at"`
	Type            string                  `json:"type"`
	Kind            string                  `json:"kind"`
	Action          string                  `json:"action"`
	Outcome         string                  `json:"outcome"`
	Telemetry       SystemTelemetrySnapshot `json:"telemetry"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilitySystemTelemetrySucceeded.
func (CapabilitySystemTelemetrySucceeded) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "executed", "kind": "system_telemetry", "outcome": "succeeded"}
}

// RequiredFields lists the keys a CapabilitySystemTelemetrySucceeded must carry.
func (CapabilitySystemTelemetrySucceeded) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "action", "outcome", "telemetry"}
}

// CapabilitySystemTelemetryFailed mirrors the CapabilitySystemTelemetryFailed schema shape.
type CapabilitySystemTelemetryFailed struct {
	ProtocolVersion string           `json:"protocol_version"`
	CommandID       string           `json:"command_id"`
	RunnerID        string           `json:"runner_id"`
	TenantID        string           `json:"tenant_id"`
	OwnerActorID    string           `json:"owner_actor_id"`
	ConnectionEpoch uint64           `json:"connection_epoch"`
	ExpiresAt       string           `json:"expires_at"`
	Type            string           `json:"type"`
	Kind            string           `json:"kind"`
	Action          string           `json:"action"`
	Error           AgentRunnerError `json:"error"`
	Outcome         string           `json:"outcome"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilitySystemTelemetryFailed.
func (CapabilitySystemTelemetryFailed) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "executed", "kind": "system_telemetry", "outcome": "failed"}
}

// RequiredFields lists the keys a CapabilitySystemTelemetryFailed must carry.
func (CapabilitySystemTelemetryFailed) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "action", "error", "outcome"}
}

// CapabilityLocalAiControl mirrors the CapabilityLocalAiControl schema shape.
type CapabilityLocalAiControl struct {
	ProtocolVersion string          `json:"protocol_version"`
	CommandID       string          `json:"command_id"`
	RunnerID        string          `json:"runner_id"`
	TenantID        string          `json:"tenant_id"`
	OwnerActorID    string          `json:"owner_actor_id"`
	ConnectionEpoch uint64          `json:"connection_epoch"`
	ExpiresAt       string          `json:"expires_at"`
	Type            string          `json:"type"`
	Kind            string          `json:"kind"`
	Action          string          `json:"action"`
	Payload         json.RawMessage `json:"payload,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityLocalAiControl.
func (CapabilityLocalAiControl) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "execute", "kind": "local_ai_control"}
}

// RequiredFields lists the keys a CapabilityLocalAiControl must carry.
func (CapabilityLocalAiControl) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "action"}
}

// CapabilityLocalAiControlSucceeded mirrors the CapabilityLocalAiControlSucceeded schema shape.
type CapabilityLocalAiControlSucceeded struct {
	ProtocolVersion string          `json:"protocol_version"`
	CommandID       string          `json:"command_id"`
	RunnerID        string          `json:"runner_id"`
	TenantID        string          `json:"tenant_id"`
	OwnerActorID    string          `json:"owner_actor_id"`
	ConnectionEpoch uint64          `json:"connection_epoch"`
	ExpiresAt       string          `json:"expires_at"`
	Type            string          `json:"type"`
	Kind            string          `json:"kind"`
	Action          string          `json:"action"`
	Outcome         string          `json:"outcome"`
	Result          json.RawMessage `json:"result"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityLocalAiControlSucceeded.
func (CapabilityLocalAiControlSucceeded) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "executed", "kind": "local_ai_control", "outcome": "succeeded"}
}

// RequiredFields lists the keys a CapabilityLocalAiControlSucceeded must carry.
func (CapabilityLocalAiControlSucceeded) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "action", "outcome", "result"}
}

// CapabilityLocalAiControlFailed mirrors the CapabilityLocalAiControlFailed schema shape.
type CapabilityLocalAiControlFailed struct {
	ProtocolVersion string           `json:"protocol_version"`
	CommandID       string           `json:"command_id"`
	RunnerID        string           `json:"runner_id"`
	TenantID        string           `json:"tenant_id"`
	OwnerActorID    string           `json:"owner_actor_id"`
	ConnectionEpoch uint64           `json:"connection_epoch"`
	ExpiresAt       string           `json:"expires_at"`
	Type            string           `json:"type"`
	Kind            string           `json:"kind"`
	Action          string           `json:"action"`
	Error           AgentRunnerError `json:"error"`
	Outcome         string           `json:"outcome"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityLocalAiControlFailed.
func (CapabilityLocalAiControlFailed) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "executed", "kind": "local_ai_control", "outcome": "failed"}
}

// RequiredFields lists the keys a CapabilityLocalAiControlFailed must carry.
func (CapabilityLocalAiControlFailed) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "action", "error", "outcome"}
}

// AntigravityQuotaBucket mirrors the AntigravityQuotaBucket schema shape.
type AntigravityQuotaBucket struct {
	ID          string `json:"id"`
	Bucket      string `json:"bucket"`
	Window      string `json:"window"`
	UsedPercent uint64 `json:"used_percent"`
	ResetsAt    string `json:"resets_at,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a AntigravityQuotaBucket.
func (AntigravityQuotaBucket) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a AntigravityQuotaBucket must carry.
func (AntigravityQuotaBucket) RequiredFields() []string {
	return []string{"id", "bucket", "window", "used_percent"}
}

// AntigravityVaultCurrentAccount mirrors the AntigravityVaultCurrentAccount schema shape.
type AntigravityVaultCurrentAccount struct {
	Present     bool   `json:"present"`
	AccountID   string `json:"account_id,omitempty"`
	Email       string `json:"email,omitempty"`
	DisplayName string `json:"display_name,omitempty"`
	Subject     string `json:"subject,omitempty"`
	AuthMethod  string `json:"auth_method,omitempty"`
	StorageMode string `json:"storage_mode"`
}

// FixedFields lists the keys whose value the schema fixes for a AntigravityVaultCurrentAccount.
func (AntigravityVaultCurrentAccount) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a AntigravityVaultCurrentAccount must carry.
func (AntigravityVaultCurrentAccount) RequiredFields() []string {
	return []string{"present", "storage_mode"}
}

// AntigravityVaultAccount mirrors the AntigravityVaultAccount schema shape.
type AntigravityVaultAccount struct {
	ID           string                   `json:"id"`
	Email        string                   `json:"email,omitempty"`
	DisplayName  string                   `json:"display_name"`
	Subject      string                   `json:"subject,omitempty"`
	AuthMethod   string                   `json:"auth_method,omitempty"`
	IsActive     bool                     `json:"is_active"`
	IsSelected   *bool                    `json:"is_selected,omitempty"`
	QuotaBuckets []AntigravityQuotaBucket `json:"quota_buckets,omitempty"`
	CreatedAt    string                   `json:"created_at,omitempty"`
	UpdatedAt    string                   `json:"updated_at,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a AntigravityVaultAccount.
func (AntigravityVaultAccount) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a AntigravityVaultAccount must carry.
func (AntigravityVaultAccount) RequiredFields() []string {
	return []string{"id", "display_name", "is_active"}
}

// AntigravityVaultSnapshot mirrors the AntigravityVaultSnapshot schema shape.
type AntigravityVaultSnapshot struct {
	Source         string                         `json:"source"`
	OrcaInstalled  bool                           `json:"orca_installed"`
	StorageMode    string                         `json:"storage_mode"`
	CurrentAccount AntigravityVaultCurrentAccount `json:"current_account"`
	Accounts       []AntigravityVaultAccount      `json:"accounts"`
}

// FixedFields lists the keys whose value the schema fixes for a AntigravityVaultSnapshot.
func (AntigravityVaultSnapshot) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a AntigravityVaultSnapshot must carry.
func (AntigravityVaultSnapshot) RequiredFields() []string {
	return []string{"source", "orca_installed", "storage_mode", "current_account", "accounts"}
}

// CapabilityAntigravityVault mirrors the CapabilityAntigravityVault schema shape.
type CapabilityAntigravityVault struct {
	ProtocolVersion string `json:"protocol_version"`
	CommandID       string `json:"command_id"`
	RunnerID        string `json:"runner_id"`
	TenantID        string `json:"tenant_id"`
	OwnerActorID    string `json:"owner_actor_id"`
	ConnectionEpoch uint64 `json:"connection_epoch"`
	ExpiresAt       string `json:"expires_at"`
	Type            string `json:"type"`
	Kind            string `json:"kind"`
	Action          string `json:"action"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityAntigravityVault.
func (CapabilityAntigravityVault) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "execute", "kind": "antigravity_vault"}
}

// RequiredFields lists the keys a CapabilityAntigravityVault must carry.
func (CapabilityAntigravityVault) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "action"}
}

// CapabilityAntigravityVaultSucceeded mirrors the CapabilityAntigravityVaultSucceeded schema shape.
type CapabilityAntigravityVaultSucceeded struct {
	ProtocolVersion string                   `json:"protocol_version"`
	CommandID       string                   `json:"command_id"`
	RunnerID        string                   `json:"runner_id"`
	TenantID        string                   `json:"tenant_id"`
	OwnerActorID    string                   `json:"owner_actor_id"`
	ConnectionEpoch uint64                   `json:"connection_epoch"`
	ExpiresAt       string                   `json:"expires_at"`
	Type            string                   `json:"type"`
	Kind            string                   `json:"kind"`
	Action          string                   `json:"action"`
	Outcome         string                   `json:"outcome"`
	Snapshot        AntigravityVaultSnapshot `json:"snapshot"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityAntigravityVaultSucceeded.
func (CapabilityAntigravityVaultSucceeded) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "executed", "kind": "antigravity_vault", "outcome": "succeeded"}
}

// RequiredFields lists the keys a CapabilityAntigravityVaultSucceeded must carry.
func (CapabilityAntigravityVaultSucceeded) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "action", "outcome", "snapshot"}
}

// CapabilityAntigravityVaultFailed mirrors the CapabilityAntigravityVaultFailed schema shape.
type CapabilityAntigravityVaultFailed struct {
	ProtocolVersion string           `json:"protocol_version"`
	CommandID       string           `json:"command_id"`
	RunnerID        string           `json:"runner_id"`
	TenantID        string           `json:"tenant_id"`
	OwnerActorID    string           `json:"owner_actor_id"`
	ConnectionEpoch uint64           `json:"connection_epoch"`
	ExpiresAt       string           `json:"expires_at"`
	Type            string           `json:"type"`
	Kind            string           `json:"kind"`
	Action          string           `json:"action"`
	Outcome         string           `json:"outcome"`
	Error           AgentRunnerError `json:"error"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityAntigravityVaultFailed.
func (CapabilityAntigravityVaultFailed) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "executed", "kind": "antigravity_vault", "outcome": "failed"}
}

// RequiredFields lists the keys a CapabilityAntigravityVaultFailed must carry.
func (CapabilityAntigravityVaultFailed) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "action", "outcome", "error"}
}

// GoogleDirectTokenHealth mirrors the GoogleDirectTokenHealth schema shape.
type GoogleDirectTokenHealth struct {
	Configured      bool     `json:"configured"`
	Connected       bool     `json:"connected"`
	TokenHealthy    bool     `json:"token_healthy"`
	NeedsReauth     bool     `json:"needs_reauth"`
	HasRefreshToken bool     `json:"has_refresh_token"`
	AccountEmail    string   `json:"account_email,omitempty"`
	Scopes          []string `json:"scopes,omitempty"`
	Services        []string `json:"services,omitempty"`
	TokenExpiresAt  string   `json:"token_expires_at,omitempty"`
	ObservedAt      string   `json:"observed_at"`
	LastError       string   `json:"last_error,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a GoogleDirectTokenHealth.
func (GoogleDirectTokenHealth) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a GoogleDirectTokenHealth must carry.
func (GoogleDirectTokenHealth) RequiredFields() []string {
	return []string{"configured", "connected", "token_healthy", "needs_reauth", "has_refresh_token", "observed_at"}
}

// CapabilityGoogleDirect mirrors the CapabilityGoogleDirect schema shape.
type CapabilityGoogleDirect struct {
	ProtocolVersion string          `json:"protocol_version"`
	CommandID       string          `json:"command_id"`
	RunnerID        string          `json:"runner_id"`
	TenantID        string          `json:"tenant_id"`
	OwnerActorID    string          `json:"owner_actor_id"`
	ConnectionEpoch uint64          `json:"connection_epoch"`
	ExpiresAt       string          `json:"expires_at"`
	Type            string          `json:"type"`
	Kind            string          `json:"kind"`
	Action          string          `json:"action"`
	Arguments       json.RawMessage `json:"arguments,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityGoogleDirect.
func (CapabilityGoogleDirect) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "execute", "kind": "google_direct"}
}

// RequiredFields lists the keys a CapabilityGoogleDirect must carry.
func (CapabilityGoogleDirect) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "action"}
}

// CapabilityGoogleDirectSucceeded mirrors the CapabilityGoogleDirectSucceeded schema shape.
type CapabilityGoogleDirectSucceeded struct {
	ProtocolVersion string                  `json:"protocol_version"`
	CommandID       string                  `json:"command_id"`
	RunnerID        string                  `json:"runner_id"`
	TenantID        string                  `json:"tenant_id"`
	OwnerActorID    string                  `json:"owner_actor_id"`
	ConnectionEpoch uint64                  `json:"connection_epoch"`
	ExpiresAt       string                  `json:"expires_at"`
	Type            string                  `json:"type"`
	Kind            string                  `json:"kind"`
	Action          string                  `json:"action"`
	Outcome         string                  `json:"outcome"`
	Result          json.RawMessage         `json:"result"`
	TokenHealth     GoogleDirectTokenHealth `json:"token_health"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityGoogleDirectSucceeded.
func (CapabilityGoogleDirectSucceeded) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "executed", "kind": "google_direct", "outcome": "succeeded"}
}

// RequiredFields lists the keys a CapabilityGoogleDirectSucceeded must carry.
func (CapabilityGoogleDirectSucceeded) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "action", "outcome", "result", "token_health"}
}

// CapabilityGoogleDirectFailed mirrors the CapabilityGoogleDirectFailed schema shape.
type CapabilityGoogleDirectFailed struct {
	ProtocolVersion string                   `json:"protocol_version"`
	CommandID       string                   `json:"command_id"`
	RunnerID        string                   `json:"runner_id"`
	TenantID        string                   `json:"tenant_id"`
	OwnerActorID    string                   `json:"owner_actor_id"`
	ConnectionEpoch uint64                   `json:"connection_epoch"`
	ExpiresAt       string                   `json:"expires_at"`
	Type            string                   `json:"type"`
	Kind            string                   `json:"kind"`
	Action          string                   `json:"action"`
	Outcome         string                   `json:"outcome"`
	Error           AgentRunnerError         `json:"error"`
	TokenHealth     *GoogleDirectTokenHealth `json:"token_health,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityGoogleDirectFailed.
func (CapabilityGoogleDirectFailed) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "executed", "kind": "google_direct", "outcome": "failed"}
}

// RequiredFields lists the keys a CapabilityGoogleDirectFailed must carry.
func (CapabilityGoogleDirectFailed) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "action", "outcome", "error"}
}

// DownloadSourceState mirrors the DownloadSourceState schema shape.
type DownloadSourceState struct {
	Preference      string `json:"preference"`
	EffectiveRegion string `json:"effective_region,omitempty"`
	Method          string `json:"method,omitempty"`
	ResolvedAt      string `json:"resolved_at,omitempty"`
	EnvForced       bool   `json:"env_forced"`
}

// FixedFields lists the keys whose value the schema fixes for a DownloadSourceState.
func (DownloadSourceState) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a DownloadSourceState must carry.
func (DownloadSourceState) RequiredFields() []string { return []string{"preference", "env_forced"} }

// CapabilityDownloadSource mirrors the CapabilityDownloadSource schema shape.
type CapabilityDownloadSource struct {
	ProtocolVersion string `json:"protocol_version"`
	CommandID       string `json:"command_id"`
	RunnerID        string `json:"runner_id"`
	TenantID        string `json:"tenant_id"`
	OwnerActorID    string `json:"owner_actor_id"`
	ConnectionEpoch uint64 `json:"connection_epoch"`
	ExpiresAt       string `json:"expires_at"`
	Type            string `json:"type"`
	Kind            string `json:"kind"`
	Action          string `json:"action"`
	Preference      string `json:"preference,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityDownloadSource.
func (CapabilityDownloadSource) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "execute", "kind": "download_source"}
}

// RequiredFields lists the keys a CapabilityDownloadSource must carry.
func (CapabilityDownloadSource) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "action"}
}

// CapabilityDownloadSourceSucceeded mirrors the CapabilityDownloadSourceSucceeded schema shape.
type CapabilityDownloadSourceSucceeded struct {
	ProtocolVersion string              `json:"protocol_version"`
	CommandID       string              `json:"command_id"`
	RunnerID        string              `json:"runner_id"`
	TenantID        string              `json:"tenant_id"`
	OwnerActorID    string              `json:"owner_actor_id"`
	ConnectionEpoch uint64              `json:"connection_epoch"`
	ExpiresAt       string              `json:"expires_at"`
	Type            string              `json:"type"`
	Kind            string              `json:"kind"`
	Action          string              `json:"action"`
	Outcome         string              `json:"outcome"`
	DownloadSource  DownloadSourceState `json:"download_source"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityDownloadSourceSucceeded.
func (CapabilityDownloadSourceSucceeded) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "executed", "kind": "download_source", "outcome": "succeeded"}
}

// RequiredFields lists the keys a CapabilityDownloadSourceSucceeded must carry.
func (CapabilityDownloadSourceSucceeded) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "action", "outcome", "download_source"}
}

// CapabilityDownloadSourceFailed mirrors the CapabilityDownloadSourceFailed schema shape.
type CapabilityDownloadSourceFailed struct {
	ProtocolVersion string           `json:"protocol_version"`
	CommandID       string           `json:"command_id"`
	RunnerID        string           `json:"runner_id"`
	TenantID        string           `json:"tenant_id"`
	OwnerActorID    string           `json:"owner_actor_id"`
	ConnectionEpoch uint64           `json:"connection_epoch"`
	ExpiresAt       string           `json:"expires_at"`
	Type            string           `json:"type"`
	Kind            string           `json:"kind"`
	Action          string           `json:"action"`
	Error           AgentRunnerError `json:"error"`
	Outcome         string           `json:"outcome"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityDownloadSourceFailed.
func (CapabilityDownloadSourceFailed) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "executed", "kind": "download_source", "outcome": "failed"}
}

// RequiredFields lists the keys a CapabilityDownloadSourceFailed must carry.
func (CapabilityDownloadSourceFailed) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "action", "error", "outcome"}
}

// LocalModelStaticMetricsVramBudget mirrors the LocalModelStaticMetricsVramBudget schema shape.
type LocalModelStaticMetricsVramBudget struct {
	LimitBytes    uint64 `json:"limit_bytes"`
	PoolKind      string `json:"pool_kind"`
	TotalRamBytes uint64 `json:"total_ram_bytes"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalModelStaticMetricsVramBudget.
func (LocalModelStaticMetricsVramBudget) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalModelStaticMetricsVramBudget must carry.
func (LocalModelStaticMetricsVramBudget) RequiredFields() []string {
	return []string{"limit_bytes", "pool_kind", "total_ram_bytes"}
}

// LocalModelStaticMetricsLogRow mirrors the LocalModelStaticMetricsLogRow schema shape.
type LocalModelStaticMetricsLogRow struct {
	PromptTokens     *uint64  `json:"prompt_tokens,omitempty"`
	ReadTokens       uint64   `json:"read_tokens"`
	GenTokens        uint64   `json:"gen_tokens"`
	GenTokPerSec     float64  `json:"gen_tok_per_sec"`
	TtftMs           *uint64  `json:"ttft_ms,omitempty"`
	PrefillTokPerSec *float64 `json:"prefill_tok_per_sec,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalModelStaticMetricsLogRow.
func (LocalModelStaticMetricsLogRow) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalModelStaticMetricsLogRow must carry.
func (LocalModelStaticMetricsLogRow) RequiredFields() []string {
	return []string{"read_tokens", "gen_tokens", "gen_tok_per_sec"}
}

// LocalModelStaticMetricsRaw mirrors the LocalModelStaticMetricsRaw schema shape.
type LocalModelStaticMetricsRaw struct {
	ID                       string                          `json:"id"`
	CatalogID                string                          `json:"catalog_id"`
	PiModel                  string                          `json:"pi_model,omitempty"`
	DisplayName              string                          `json:"display_name"`
	ContextWindow            *uint64                         `json:"context_window,omitempty"`
	VramBytes                *uint64                         `json:"vram_bytes,omitempty"`
	VramLimitBytes           *uint64                         `json:"vram_limit_bytes,omitempty"`
	VramPoolKind             string                          `json:"vram_pool_kind,omitempty"`
	LogSource                string                          `json:"log_source"`
	FallbackDecodeTokPerSec  *float64                        `json:"fallback_decode_tok_per_sec,omitempty"`
	FallbackPrefillTokPerSec *float64                        `json:"fallback_prefill_tok_per_sec,omitempty"`
	RecentRows               []LocalModelStaticMetricsLogRow `json:"recent_rows"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalModelStaticMetricsRaw.
func (LocalModelStaticMetricsRaw) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalModelStaticMetricsRaw must carry.
func (LocalModelStaticMetricsRaw) RequiredFields() []string {
	return []string{"id", "catalog_id", "display_name", "log_source", "recent_rows"}
}

// LocalModelsStaticMetricsSnapshot mirrors the LocalModelsStaticMetricsSnapshot schema shape.
type LocalModelsStaticMetricsSnapshot struct {
	CapturedAt string                            `json:"captured_at"`
	VramBudget LocalModelStaticMetricsVramBudget `json:"vram_budget"`
	Models     []LocalModelStaticMetricsRaw      `json:"models"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalModelsStaticMetricsSnapshot.
func (LocalModelsStaticMetricsSnapshot) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalModelsStaticMetricsSnapshot must carry.
func (LocalModelsStaticMetricsSnapshot) RequiredFields() []string {
	return []string{"captured_at", "vram_budget", "models"}
}

// CapabilityLocalModelsStaticMetrics mirrors the CapabilityLocalModelsStaticMetrics schema shape.
type CapabilityLocalModelsStaticMetrics struct {
	ProtocolVersion      string          `json:"protocol_version"`
	CommandID            string          `json:"command_id"`
	RunnerID             string          `json:"runner_id"`
	TenantID             string          `json:"tenant_id"`
	OwnerActorID         string          `json:"owner_actor_id"`
	ConnectionEpoch      uint64          `json:"connection_epoch"`
	ExpiresAt            string          `json:"expires_at"`
	Type                 string          `json:"type"`
	Kind                 string          `json:"kind"`
	ConfirmedKeysByModel json.RawMessage `json:"confirmed_keys_by_model,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityLocalModelsStaticMetrics.
func (CapabilityLocalModelsStaticMetrics) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "execute", "kind": "local_models_static_metrics"}
}

// RequiredFields lists the keys a CapabilityLocalModelsStaticMetrics must carry.
func (CapabilityLocalModelsStaticMetrics) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind"}
}

// CapabilityLocalModelsStaticMetricsSucceeded mirrors the CapabilityLocalModelsStaticMetricsSucceeded schema shape.
type CapabilityLocalModelsStaticMetricsSucceeded struct {
	ProtocolVersion string                           `json:"protocol_version"`
	CommandID       string                           `json:"command_id"`
	RunnerID        string                           `json:"runner_id"`
	TenantID        string                           `json:"tenant_id"`
	OwnerActorID    string                           `json:"owner_actor_id"`
	ConnectionEpoch uint64                           `json:"connection_epoch"`
	ExpiresAt       string                           `json:"expires_at"`
	Type            string                           `json:"type"`
	Kind            string                           `json:"kind"`
	Outcome         string                           `json:"outcome"`
	Metrics         LocalModelsStaticMetricsSnapshot `json:"metrics"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityLocalModelsStaticMetricsSucceeded.
func (CapabilityLocalModelsStaticMetricsSucceeded) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "executed", "kind": "local_models_static_metrics", "outcome": "succeeded"}
}

// RequiredFields lists the keys a CapabilityLocalModelsStaticMetricsSucceeded must carry.
func (CapabilityLocalModelsStaticMetricsSucceeded) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "outcome", "metrics"}
}

// CapabilityLocalModelsStaticMetricsFailed mirrors the CapabilityLocalModelsStaticMetricsFailed schema shape.
type CapabilityLocalModelsStaticMetricsFailed struct {
	ProtocolVersion string           `json:"protocol_version"`
	CommandID       string           `json:"command_id"`
	RunnerID        string           `json:"runner_id"`
	TenantID        string           `json:"tenant_id"`
	OwnerActorID    string           `json:"owner_actor_id"`
	ConnectionEpoch uint64           `json:"connection_epoch"`
	ExpiresAt       string           `json:"expires_at"`
	Type            string           `json:"type"`
	Kind            string           `json:"kind"`
	Outcome         string           `json:"outcome"`
	Error           AgentRunnerError `json:"error"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityLocalModelsStaticMetricsFailed.
func (CapabilityLocalModelsStaticMetricsFailed) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "executed", "kind": "local_models_static_metrics", "outcome": "failed"}
}

// RequiredFields lists the keys a CapabilityLocalModelsStaticMetricsFailed must carry.
func (CapabilityLocalModelsStaticMetricsFailed) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "outcome", "error"}
}

// RuntimeSetupProgress mirrors the RuntimeSetupProgress schema shape.
type RuntimeSetupProgress struct {
	Completed uint64  `json:"completed"`
	Total     *uint64 `json:"total,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a RuntimeSetupProgress.
func (RuntimeSetupProgress) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a RuntimeSetupProgress must carry.
func (RuntimeSetupProgress) RequiredFields() []string { return []string{"completed"} }

// RuntimeSetupStatus mirrors the RuntimeSetupStatus schema shape.
type RuntimeSetupStatus struct {
	Runtime     string                `json:"runtime"`
	Phase       string                `json:"phase"`
	AuthURL     string                `json:"auth_url,omitempty"`
	UserCode    string                `json:"user_code,omitempty"`
	AcceptsCode *bool                 `json:"accepts_code,omitempty"`
	Progress    *RuntimeSetupProgress `json:"progress,omitempty"`
	Error       *AgentRunnerError     `json:"error,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a RuntimeSetupStatus.
func (RuntimeSetupStatus) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a RuntimeSetupStatus must carry.
func (RuntimeSetupStatus) RequiredFields() []string { return []string{"runtime", "phase"} }

// CapabilityRuntimeSetup mirrors the CapabilityRuntimeSetup schema shape.
type CapabilityRuntimeSetup struct {
	ProtocolVersion string `json:"protocol_version"`
	CommandID       string `json:"command_id"`
	RunnerID        string `json:"runner_id"`
	TenantID        string `json:"tenant_id"`
	OwnerActorID    string `json:"owner_actor_id"`
	ConnectionEpoch uint64 `json:"connection_epoch"`
	ExpiresAt       string `json:"expires_at"`
	Type            string `json:"type"`
	Kind            string `json:"kind"`
	Runtime         string `json:"runtime"`
	Action          string `json:"action"`
	Method          string `json:"method,omitempty"`
	Code            string `json:"code,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityRuntimeSetup.
func (CapabilityRuntimeSetup) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "execute", "kind": "runtime_setup"}
}

// RequiredFields lists the keys a CapabilityRuntimeSetup must carry.
func (CapabilityRuntimeSetup) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "runtime", "action"}
}

// CapabilityRuntimeSetupSucceeded mirrors the CapabilityRuntimeSetupSucceeded schema shape.
type CapabilityRuntimeSetupSucceeded struct {
	ProtocolVersion string             `json:"protocol_version"`
	CommandID       string             `json:"command_id"`
	RunnerID        string             `json:"runner_id"`
	TenantID        string             `json:"tenant_id"`
	OwnerActorID    string             `json:"owner_actor_id"`
	ConnectionEpoch uint64             `json:"connection_epoch"`
	ExpiresAt       string             `json:"expires_at"`
	Type            string             `json:"type"`
	Kind            string             `json:"kind"`
	Runtime         string             `json:"runtime"`
	Action          string             `json:"action"`
	Status          RuntimeSetupStatus `json:"status"`
	Outcome         string             `json:"outcome"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityRuntimeSetupSucceeded.
func (CapabilityRuntimeSetupSucceeded) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "executed", "kind": "runtime_setup", "outcome": "succeeded"}
}

// RequiredFields lists the keys a CapabilityRuntimeSetupSucceeded must carry.
func (CapabilityRuntimeSetupSucceeded) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "runtime", "action", "status", "outcome"}
}

// CapabilityRuntimeSetupFailed mirrors the CapabilityRuntimeSetupFailed schema shape.
type CapabilityRuntimeSetupFailed struct {
	ProtocolVersion string           `json:"protocol_version"`
	CommandID       string           `json:"command_id"`
	RunnerID        string           `json:"runner_id"`
	TenantID        string           `json:"tenant_id"`
	OwnerActorID    string           `json:"owner_actor_id"`
	ConnectionEpoch uint64           `json:"connection_epoch"`
	ExpiresAt       string           `json:"expires_at"`
	Type            string           `json:"type"`
	Kind            string           `json:"kind"`
	Runtime         string           `json:"runtime"`
	Action          string           `json:"action"`
	Error           AgentRunnerError `json:"error"`
	Outcome         string           `json:"outcome"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityRuntimeSetupFailed.
func (CapabilityRuntimeSetupFailed) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "executed", "kind": "runtime_setup", "outcome": "failed"}
}

// RequiredFields lists the keys a CapabilityRuntimeSetupFailed must carry.
func (CapabilityRuntimeSetupFailed) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "runtime", "action", "error", "outcome"}
}

// RoutinePrecheckResult mirrors the RoutinePrecheckResult schema shape.
type RoutinePrecheckResult struct {
	Passed           bool   `json:"passed"`
	ExitCode         int64  `json:"exit_code"`
	Output           string `json:"output,omitempty"`
	Truncated        bool   `json:"truncated"`
	Detail           string `json:"detail,omitempty"`
	RejectedByPolicy *bool  `json:"rejected_by_policy,omitempty"`
	TimedOut         *bool  `json:"timed_out,omitempty"`
	DurationMs       uint64 `json:"duration_ms"`
}

// FixedFields lists the keys whose value the schema fixes for a RoutinePrecheckResult.
func (RoutinePrecheckResult) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a RoutinePrecheckResult must carry.
func (RoutinePrecheckResult) RequiredFields() []string {
	return []string{"passed", "exit_code", "truncated", "duration_ms"}
}

// CapabilityRoutinePrecheck mirrors the CapabilityRoutinePrecheck schema shape.
type CapabilityRoutinePrecheck struct {
	ProtocolVersion  string  `json:"protocol_version"`
	CommandID        string  `json:"command_id"`
	RunnerID         string  `json:"runner_id"`
	TenantID         string  `json:"tenant_id"`
	OwnerActorID     string  `json:"owner_actor_id"`
	ConnectionEpoch  uint64  `json:"connection_epoch"`
	ExpiresAt        string  `json:"expires_at"`
	Type             string  `json:"type"`
	Kind             string  `json:"kind"`
	WorkspaceGrantID string  `json:"workspace_grant_id"`
	Command          string  `json:"command"`
	TimeoutMs        *uint64 `json:"timeout_ms,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityRoutinePrecheck.
func (CapabilityRoutinePrecheck) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "execute", "kind": "routine_precheck"}
}

// RequiredFields lists the keys a CapabilityRoutinePrecheck must carry.
func (CapabilityRoutinePrecheck) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "workspace_grant_id", "command"}
}

// CapabilityRoutinePrecheckSucceeded mirrors the CapabilityRoutinePrecheckSucceeded schema shape.
type CapabilityRoutinePrecheckSucceeded struct {
	ProtocolVersion string                `json:"protocol_version"`
	CommandID       string                `json:"command_id"`
	RunnerID        string                `json:"runner_id"`
	TenantID        string                `json:"tenant_id"`
	OwnerActorID    string                `json:"owner_actor_id"`
	ConnectionEpoch uint64                `json:"connection_epoch"`
	ExpiresAt       string                `json:"expires_at"`
	Type            string                `json:"type"`
	Kind            string                `json:"kind"`
	Outcome         string                `json:"outcome"`
	Result          RoutinePrecheckResult `json:"result"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityRoutinePrecheckSucceeded.
func (CapabilityRoutinePrecheckSucceeded) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "executed", "kind": "routine_precheck", "outcome": "succeeded"}
}

// RequiredFields lists the keys a CapabilityRoutinePrecheckSucceeded must carry.
func (CapabilityRoutinePrecheckSucceeded) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "outcome", "result"}
}

// CapabilityRoutinePrecheckFailed mirrors the CapabilityRoutinePrecheckFailed schema shape.
type CapabilityRoutinePrecheckFailed struct {
	ProtocolVersion string           `json:"protocol_version"`
	CommandID       string           `json:"command_id"`
	RunnerID        string           `json:"runner_id"`
	TenantID        string           `json:"tenant_id"`
	OwnerActorID    string           `json:"owner_actor_id"`
	ConnectionEpoch uint64           `json:"connection_epoch"`
	ExpiresAt       string           `json:"expires_at"`
	Type            string           `json:"type"`
	Kind            string           `json:"kind"`
	Outcome         string           `json:"outcome"`
	Error           AgentRunnerError `json:"error"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityRoutinePrecheckFailed.
func (CapabilityRoutinePrecheckFailed) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "executed", "kind": "routine_precheck", "outcome": "failed"}
}

// RequiredFields lists the keys a CapabilityRoutinePrecheckFailed must carry.
func (CapabilityRoutinePrecheckFailed) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "outcome", "error"}
}

// LookAroundProbeResult mirrors the LookAroundProbeResult schema shape.
type LookAroundProbeResult struct {
	Awake                bool   `json:"awake"`
	WakeReason           string `json:"wake_reason,omitempty"`
	WorkspaceFingerprint string `json:"workspace_fingerprint"`
	RepoCount            uint64 `json:"repo_count"`
	GhDigestIncluded     *bool  `json:"gh_digest_included,omitempty"`
	Detail               string `json:"detail,omitempty"`
	DurationMs           uint64 `json:"duration_ms"`
}

// FixedFields lists the keys whose value the schema fixes for a LookAroundProbeResult.
func (LookAroundProbeResult) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LookAroundProbeResult must carry.
func (LookAroundProbeResult) RequiredFields() []string {
	return []string{"awake", "workspace_fingerprint", "repo_count", "duration_ms"}
}

// CapabilityLookAroundProbe mirrors the CapabilityLookAroundProbe schema shape.
type CapabilityLookAroundProbe struct {
	ProtocolVersion  string   `json:"protocol_version"`
	CommandID        string   `json:"command_id"`
	RunnerID         string   `json:"runner_id"`
	TenantID         string   `json:"tenant_id"`
	OwnerActorID     string   `json:"owner_actor_id"`
	ConnectionEpoch  uint64   `json:"connection_epoch"`
	ExpiresAt        string   `json:"expires_at"`
	Type             string   `json:"type"`
	Kind             string   `json:"kind"`
	WorkspaceGrantID string   `json:"workspace_grant_id"`
	ScopeRepos       []string `json:"scope_repos,omitempty"`
	CheckWake        *bool    `json:"check_wake,omitempty"`
	IncludeGh        *bool    `json:"include_gh,omitempty"`
	TimeoutMs        *uint64  `json:"timeout_ms,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityLookAroundProbe.
func (CapabilityLookAroundProbe) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "execute", "kind": "look_around_probe"}
}

// RequiredFields lists the keys a CapabilityLookAroundProbe must carry.
func (CapabilityLookAroundProbe) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "workspace_grant_id"}
}

// CapabilityLookAroundProbeSucceeded mirrors the CapabilityLookAroundProbeSucceeded schema shape.
type CapabilityLookAroundProbeSucceeded struct {
	ProtocolVersion string                `json:"protocol_version"`
	CommandID       string                `json:"command_id"`
	RunnerID        string                `json:"runner_id"`
	TenantID        string                `json:"tenant_id"`
	OwnerActorID    string                `json:"owner_actor_id"`
	ConnectionEpoch uint64                `json:"connection_epoch"`
	ExpiresAt       string                `json:"expires_at"`
	Type            string                `json:"type"`
	Kind            string                `json:"kind"`
	Outcome         string                `json:"outcome"`
	Result          LookAroundProbeResult `json:"result"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityLookAroundProbeSucceeded.
func (CapabilityLookAroundProbeSucceeded) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "executed", "kind": "look_around_probe", "outcome": "succeeded"}
}

// RequiredFields lists the keys a CapabilityLookAroundProbeSucceeded must carry.
func (CapabilityLookAroundProbeSucceeded) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "outcome", "result"}
}

// CapabilityLookAroundProbeFailed mirrors the CapabilityLookAroundProbeFailed schema shape.
type CapabilityLookAroundProbeFailed struct {
	ProtocolVersion string           `json:"protocol_version"`
	CommandID       string           `json:"command_id"`
	RunnerID        string           `json:"runner_id"`
	TenantID        string           `json:"tenant_id"`
	OwnerActorID    string           `json:"owner_actor_id"`
	ConnectionEpoch uint64           `json:"connection_epoch"`
	ExpiresAt       string           `json:"expires_at"`
	Type            string           `json:"type"`
	Kind            string           `json:"kind"`
	Outcome         string           `json:"outcome"`
	Error           AgentRunnerError `json:"error"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityLookAroundProbeFailed.
func (CapabilityLookAroundProbeFailed) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "executed", "kind": "look_around_probe", "outcome": "failed"}
}

// RequiredFields lists the keys a CapabilityLookAroundProbeFailed must carry.
func (CapabilityLookAroundProbeFailed) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "outcome", "error"}
}

// ComputerPermissionStatusSubjectsItemPermissionsItem mirrors the ComputerPermissionStatusSubjectsItemPermissionsItem schema shape.
type ComputerPermissionStatusSubjectsItemPermissionsItem struct {
	ID               string `json:"id"`
	State            string `json:"state"`
	Prompt           string `json:"prompt"`
	RelaunchRequired bool   `json:"relaunch_required"`
}

// FixedFields lists the keys whose value the schema fixes for a ComputerPermissionStatusSubjectsItemPermissionsItem.
func (ComputerPermissionStatusSubjectsItemPermissionsItem) FixedFields() map[string]string {
	return nil
}

// RequiredFields lists the keys a ComputerPermissionStatusSubjectsItemPermissionsItem must carry.
func (ComputerPermissionStatusSubjectsItemPermissionsItem) RequiredFields() []string {
	return []string{"id", "state", "prompt", "relaunch_required"}
}

// ComputerPermissionStatusSubjectsItem mirrors the ComputerPermissionStatusSubjectsItem schema shape.
type ComputerPermissionStatusSubjectsItem struct {
	Subject     string                                                `json:"subject"`
	Permissions []ComputerPermissionStatusSubjectsItemPermissionsItem `json:"permissions"`
}

// FixedFields lists the keys whose value the schema fixes for a ComputerPermissionStatusSubjectsItem.
func (ComputerPermissionStatusSubjectsItem) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a ComputerPermissionStatusSubjectsItem must carry.
func (ComputerPermissionStatusSubjectsItem) RequiredFields() []string {
	return []string{"subject", "permissions"}
}

// ComputerPermissionStatus mirrors the ComputerPermissionStatus schema shape.
type ComputerPermissionStatus struct {
	Platform string                                 `json:"platform"`
	Host     string                                 `json:"host"`
	Subjects []ComputerPermissionStatusSubjectsItem `json:"subjects"`
}

// FixedFields lists the keys whose value the schema fixes for a ComputerPermissionStatus.
func (ComputerPermissionStatus) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a ComputerPermissionStatus must carry.
func (ComputerPermissionStatus) RequiredFields() []string {
	return []string{"platform", "host", "subjects"}
}

// CapabilityComputerPermission mirrors the CapabilityComputerPermission schema shape.
type CapabilityComputerPermission struct {
	ProtocolVersion string `json:"protocol_version"`
	CommandID       string `json:"command_id"`
	RunnerID        string `json:"runner_id"`
	TenantID        string `json:"tenant_id"`
	OwnerActorID    string `json:"owner_actor_id"`
	ConnectionEpoch uint64 `json:"connection_epoch"`
	ExpiresAt       string `json:"expires_at"`
	Type            string `json:"type"`
	Action          string `json:"action"`
	Subject         string `json:"subject,omitempty"`
	Permission      string `json:"permission,omitempty"`
	Kind            string `json:"kind"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityComputerPermission.
func (CapabilityComputerPermission) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "execute", "kind": "computer_permission"}
}

// RequiredFields lists the keys a CapabilityComputerPermission must carry.
func (CapabilityComputerPermission) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "action", "kind"}
}

// CapabilityComputerPermissionSucceeded mirrors the CapabilityComputerPermissionSucceeded schema shape.
type CapabilityComputerPermissionSucceeded struct {
	ProtocolVersion string                   `json:"protocol_version"`
	CommandID       string                   `json:"command_id"`
	RunnerID        string                   `json:"runner_id"`
	TenantID        string                   `json:"tenant_id"`
	OwnerActorID    string                   `json:"owner_actor_id"`
	ConnectionEpoch uint64                   `json:"connection_epoch"`
	ExpiresAt       string                   `json:"expires_at"`
	Type            string                   `json:"type"`
	Action          string                   `json:"action"`
	Status          ComputerPermissionStatus `json:"status"`
	Kind            string                   `json:"kind"`
	Outcome         string                   `json:"outcome"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityComputerPermissionSucceeded.
func (CapabilityComputerPermissionSucceeded) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "executed", "kind": "computer_permission", "outcome": "succeeded"}
}

// RequiredFields lists the keys a CapabilityComputerPermissionSucceeded must carry.
func (CapabilityComputerPermissionSucceeded) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "action", "status", "kind", "outcome"}
}

// CapabilityComputerPermissionFailed mirrors the CapabilityComputerPermissionFailed schema shape.
type CapabilityComputerPermissionFailed struct {
	ProtocolVersion string           `json:"protocol_version"`
	CommandID       string           `json:"command_id"`
	RunnerID        string           `json:"runner_id"`
	TenantID        string           `json:"tenant_id"`
	OwnerActorID    string           `json:"owner_actor_id"`
	ConnectionEpoch uint64           `json:"connection_epoch"`
	ExpiresAt       string           `json:"expires_at"`
	Type            string           `json:"type"`
	Action          string           `json:"action"`
	Error           AgentRunnerError `json:"error"`
	Kind            string           `json:"kind"`
	Outcome         string           `json:"outcome"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityComputerPermissionFailed.
func (CapabilityComputerPermissionFailed) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "executed", "kind": "computer_permission", "outcome": "failed"}
}

// RequiredFields lists the keys a CapabilityComputerPermissionFailed must carry.
func (CapabilityComputerPermissionFailed) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "action", "error", "kind", "outcome"}
}

// CapabilitySkillsFailed mirrors the CapabilitySkillsFailed schema shape.
type CapabilitySkillsFailed struct {
	ProtocolVersion string           `json:"protocol_version"`
	CommandID       string           `json:"command_id"`
	RunnerID        string           `json:"runner_id"`
	TenantID        string           `json:"tenant_id"`
	OwnerActorID    string           `json:"owner_actor_id"`
	ConnectionEpoch uint64           `json:"connection_epoch"`
	ExpiresAt       string           `json:"expires_at"`
	Type            string           `json:"type"`
	Stage           string           `json:"stage"`
	ScanID          string           `json:"scan_id,omitempty"`
	Error           AgentRunnerError `json:"error"`
	Kind            string           `json:"kind"`
	Outcome         string           `json:"outcome"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilitySkillsFailed.
func (CapabilitySkillsFailed) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "executed", "kind": "skills_scan", "outcome": "failed"}
}

// RequiredFields lists the keys a CapabilitySkillsFailed must carry.
func (CapabilitySkillsFailed) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "stage", "error", "kind", "outcome"}
}

// CapabilitySkillsPackageFailed mirrors the CapabilitySkillsPackageFailed schema shape.
type CapabilitySkillsPackageFailed struct {
	ProtocolVersion string           `json:"protocol_version"`
	CommandID       string           `json:"command_id"`
	RunnerID        string           `json:"runner_id"`
	TenantID        string           `json:"tenant_id"`
	OwnerActorID    string           `json:"owner_actor_id"`
	ConnectionEpoch uint64           `json:"connection_epoch"`
	ExpiresAt       string           `json:"expires_at"`
	Type            string           `json:"type"`
	Stage           string           `json:"stage"`
	SkillName       string           `json:"skill_name,omitempty"`
	Error           AgentRunnerError `json:"error"`
	Kind            string           `json:"kind"`
	Outcome         string           `json:"outcome"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilitySkillsPackageFailed.
func (CapabilitySkillsPackageFailed) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "executed", "kind": "skills_package", "outcome": "failed"}
}

// RequiredFields lists the keys a CapabilitySkillsPackageFailed must carry.
func (CapabilitySkillsPackageFailed) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "stage", "error", "kind", "outcome"}
}

// LocalModelGpu mirrors the LocalModelGpu schema shape.
type LocalModelGpu struct {
	Index      uint64 `json:"index"`
	Uuid       string `json:"uuid,omitempty"`
	Name       string `json:"name"`
	TotalBytes uint64 `json:"total_bytes"`
	FreeBytes  uint64 `json:"free_bytes"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalModelGpu.
func (LocalModelGpu) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalModelGpu must carry.
func (LocalModelGpu) RequiredFields() []string {
	return []string{"index", "name", "total_bytes", "free_bytes"}
}

// LocalModelHost mirrors the LocalModelHost schema shape.
type LocalModelHost struct {
	Platform        string          `json:"platform"`
	Arch            string          `json:"arch"`
	OsLabel         string          `json:"os_label"`
	EngineLabel     string          `json:"engine_label"`
	RamTotalBytes   uint64          `json:"ram_total_bytes"`
	DiskFreeBytes   uint64          `json:"disk_free_bytes"`
	ModelsDir       string          `json:"models_dir,omitempty"`
	ModelsDirExists *bool           `json:"models_dir_exists,omitempty"`
	Gpus            []LocalModelGpu `json:"gpus"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalModelHost.
func (LocalModelHost) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalModelHost must carry.
func (LocalModelHost) RequiredFields() []string {
	return []string{"platform", "arch", "os_label", "engine_label", "ram_total_bytes", "disk_free_bytes", "gpus"}
}

// LocalModelPoolHolder mirrors the LocalModelPoolHolder schema shape.
type LocalModelPoolHolder struct {
	Kind  string `json:"kind"`
	ID    string `json:"id"`
	Name  string `json:"name"`
	Bytes uint64 `json:"bytes"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalModelPoolHolder.
func (LocalModelPoolHolder) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalModelPoolHolder must carry.
func (LocalModelPoolHolder) RequiredFields() []string { return []string{"kind", "id", "name", "bytes"} }

// LocalModelPoolExternalHolder mirrors the LocalModelPoolExternalHolder schema shape.
type LocalModelPoolExternalHolder struct {
	Name  string `json:"name"`
	Bytes uint64 `json:"bytes"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalModelPoolExternalHolder.
func (LocalModelPoolExternalHolder) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalModelPoolExternalHolder must carry.
func (LocalModelPoolExternalHolder) RequiredFields() []string { return []string{"name", "bytes"} }

// LocalModelPool mirrors the LocalModelPool schema shape.
type LocalModelPool struct {
	ID              string                         `json:"id"`
	Kind            string                         `json:"kind"`
	GpuIndex        *uint64                        `json:"gpu_index,omitempty"`
	TotalBytes      uint64                         `json:"total_bytes"`
	UsedBytes       uint64                         `json:"used_bytes"`
	Holders         []LocalModelPoolHolder         `json:"holders"`
	ExternalHolders []LocalModelPoolExternalHolder `json:"external_holders,omitzero"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalModelPool.
func (LocalModelPool) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalModelPool must carry.
func (LocalModelPool) RequiredFields() []string {
	return []string{"id", "kind", "total_bytes", "used_bytes", "holders"}
}

// LocalModelAvailabilityReason mirrors the LocalModelAvailabilityReason schema shape.
type LocalModelAvailabilityReason struct {
	Code             string   `json:"code"`
	NeedBytes        *uint64  `json:"need_bytes,omitempty"`
	HaveBytes        *uint64  `json:"have_bytes,omitempty"`
	MemoryKind       string   `json:"memory_kind,omitempty"`
	GpuVendor        string   `json:"gpu_vendor,omitempty"`
	RequiredCuda     string   `json:"required_cuda,omitempty"`
	DetectedCuda     string   `json:"detected_cuda,omitempty"`
	DriverVersion    string   `json:"driver_version,omitempty"`
	MissingLibraries []string `json:"missing_libraries,omitempty"`
	RequiredGlibc    string   `json:"required_glibc,omitempty"`
	DetectedGlibc    string   `json:"detected_glibc,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalModelAvailabilityReason.
func (LocalModelAvailabilityReason) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalModelAvailabilityReason must carry.
func (LocalModelAvailabilityReason) RequiredFields() []string { return []string{"code"} }

// LocalModelsDebugInfo mirrors the LocalModelsDebugInfo schema shape.
type LocalModelsDebugInfo struct {
	Mode       string `json:"mode"`
	Source     string `json:"source"`
	ConfigPath string `json:"config_path,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalModelsDebugInfo.
func (LocalModelsDebugInfo) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalModelsDebugInfo must carry.
func (LocalModelsDebugInfo) RequiredFields() []string { return []string{"mode", "source"} }

// LocalModelAvailability mirrors the LocalModelAvailability schema shape.
type LocalModelAvailability struct {
	Downloadable bool                          `json:"downloadable"`
	Reason       *LocalModelAvailabilityReason `json:"reason,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalModelAvailability.
func (LocalModelAvailability) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalModelAvailability must carry.
func (LocalModelAvailability) RequiredFields() []string { return []string{"downloadable"} }

// LocalModelDownloadProgress mirrors the LocalModelDownloadProgress schema shape.
type LocalModelDownloadProgress struct {
	Step           string  `json:"step"`
	DoneBytes      uint64  `json:"done_bytes"`
	TotalBytes     uint64  `json:"total_bytes"`
	BytesPerSecond *uint64 `json:"bytes_per_second,omitempty"`
	Source         string  `json:"source,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalModelDownloadProgress.
func (LocalModelDownloadProgress) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalModelDownloadProgress must carry.
func (LocalModelDownloadProgress) RequiredFields() []string {
	return []string{"step", "done_bytes", "total_bytes"}
}

// LocalModelEndpoint mirrors the LocalModelEndpoint schema shape.
type LocalModelEndpoint struct {
	BaseURL string `json:"base_url"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalModelEndpoint.
func (LocalModelEndpoint) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalModelEndpoint must carry.
func (LocalModelEndpoint) RequiredFields() []string { return []string{"base_url"} }

// LocalModelError mirrors the LocalModelError schema shape.
type LocalModelError struct {
	Code           string  `json:"code"`
	Detail         string  `json:"detail,omitempty"`
	Cause          string  `json:"cause,omitempty"`
	Path           string  `json:"path,omitempty"`
	Pool           string  `json:"pool,omitempty"`
	NeedBytes      *uint64 `json:"need_bytes,omitempty"`
	FreeBytes      *uint64 `json:"free_bytes,omitempty"`
	ShortfallBytes *uint64 `json:"shortfall_bytes,omitempty"`
	CanForce       *bool   `json:"can_force,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalModelError.
func (LocalModelError) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalModelError must carry.
func (LocalModelError) RequiredFields() []string { return []string{"code"} }

// LocalModelNote mirrors the LocalModelNote schema shape.
type LocalModelNote struct {
	Code string `json:"code"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalModelNote.
func (LocalModelNote) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalModelNote must carry.
func (LocalModelNote) RequiredFields() []string { return []string{"code"} }

// LocalModelBaselineComparison mirrors the LocalModelBaselineComparison schema shape.
type LocalModelBaselineComparison struct {
	ReferenceQuant     string `json:"reference_quant"`
	DownloadSavedBytes uint64 `json:"download_saved_bytes"`
	MemorySavedBytes   uint64 `json:"memory_saved_bytes"`
	ContextDeltaTokens int64  `json:"context_delta_tokens"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalModelBaselineComparison.
func (LocalModelBaselineComparison) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalModelBaselineComparison must carry.
func (LocalModelBaselineComparison) RequiredFields() []string {
	return []string{"reference_quant", "download_saved_bytes", "memory_saved_bytes", "context_delta_tokens"}
}

// LocalModelStorageFile mirrors the LocalModelStorageFile schema shape.
type LocalModelStorageFile struct {
	Path      string `json:"path"`
	Role      string `json:"role"`
	SizeBytes uint64 `json:"size_bytes"`
	Present   bool   `json:"present"`
	Shared    bool   `json:"shared"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalModelStorageFile.
func (LocalModelStorageFile) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalModelStorageFile must carry.
func (LocalModelStorageFile) RequiredFields() []string {
	return []string{"path", "role", "size_bytes", "present", "shared"}
}

// LocalModelStorage mirrors the LocalModelStorage schema shape.
type LocalModelStorage struct {
	Dir          string                  `json:"dir"`
	PrimaryPath  string                  `json:"primary_path"`
	DedicatedDir bool                    `json:"dedicated_dir"`
	DiskBytes    uint64                  `json:"disk_bytes"`
	FilesPresent bool                    `json:"files_present"`
	Files        []LocalModelStorageFile `json:"files"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalModelStorage.
func (LocalModelStorage) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalModelStorage must carry.
func (LocalModelStorage) RequiredFields() []string {
	return []string{"dir", "primary_path", "dedicated_dir", "disk_bytes", "files_present", "files"}
}

// LocalModelPosture mirrors the LocalModelPosture schema shape.
type LocalModelPosture struct {
	ContextTokens uint64 `json:"context_tokens"`
	Slots         uint64 `json:"slots"`
	KvCacheQuant  string `json:"kv_cache_quant,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalModelPosture.
func (LocalModelPosture) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalModelPosture must carry.
func (LocalModelPosture) RequiredFields() []string { return []string{"context_tokens", "slots"} }

// LocalModelPressureWarning mirrors the LocalModelPressureWarning schema shape.
type LocalModelPressureWarning struct {
	Level       string  `json:"level"`
	Pool        string  `json:"pool,omitempty"`
	FreeBytes   *uint64 `json:"free_bytes,omitempty"`
	BudgetBytes *uint64 `json:"budget_bytes,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalModelPressureWarning.
func (LocalModelPressureWarning) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalModelPressureWarning must carry.
func (LocalModelPressureWarning) RequiredFields() []string { return []string{"level"} }

// LocalModelEngineUpdate mirrors the LocalModelEngineUpdate schema shape.
type LocalModelEngineUpdate struct {
	Available        bool                        `json:"available"`
	Upgradeable      bool                        `json:"upgradeable"`
	InstalledVersion string                      `json:"installed_version,omitempty"`
	TargetVersion    string                      `json:"target_version,omitempty"`
	InstalledLabel   string                      `json:"installed_label,omitempty"`
	TargetLabel      string                      `json:"target_label,omitempty"`
	BlockedReason    string                      `json:"blocked_reason,omitempty"`
	DownloadBytes    *uint64                     `json:"download_bytes,omitempty"`
	DiskDeltaBytes   *int64                      `json:"disk_delta_bytes,omitempty"`
	ReusesWeights    *bool                       `json:"reuses_weights,omitempty"`
	RequiresRestart  *bool                       `json:"requires_restart,omitempty"`
	ReleaseNotes     string                      `json:"release_notes,omitempty"`
	UpgradeState     string                      `json:"upgrade_state,omitempty"`
	Progress         *LocalModelDownloadProgress `json:"progress,omitempty"`
	Error            *LocalModelError            `json:"error,omitempty"`
	Deferred         *bool                       `json:"deferred,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalModelEngineUpdate.
func (LocalModelEngineUpdate) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalModelEngineUpdate must carry.
func (LocalModelEngineUpdate) RequiredFields() []string { return []string{"available", "upgradeable"} }

// LocalModel mirrors the LocalModel schema shape.
type LocalModel struct {
	ID                       string                        `json:"id"`
	Name                     string                        `json:"name"`
	Description              string                        `json:"description"`
	Quant                    string                        `json:"quant"`
	ContextTokens            uint64                        `json:"context_tokens"`
	Vision                   bool                          `json:"vision"`
	DownloadBytes            uint64                        `json:"download_bytes"`
	MemoryBytes              uint64                        `json:"memory_bytes"`
	Fit                      string                        `json:"fit"`
	Recommended              bool                          `json:"recommended"`
	Availability             LocalModelAvailability        `json:"availability"`
	Pool                     string                        `json:"pool,omitempty"`
	State                    string                        `json:"state"`
	Download                 *LocalModelDownloadProgress   `json:"download,omitempty"`
	Endpoint                 *LocalModelEndpoint           `json:"endpoint,omitempty"`
	PiModel                  string                        `json:"pi_model,omitempty"`
	TokensPerSecond          *float64                      `json:"tokens_per_second,omitempty"`
	Error                    *LocalModelError              `json:"error,omitempty"`
	Note                     *LocalModelNote               `json:"note,omitempty"`
	Family                   string                        `json:"family,omitempty"`
	Publisher                string                        `json:"publisher,omitempty"`
	Architecture             string                        `json:"architecture,omitempty"`
	Parameters               string                        `json:"parameters,omitempty"`
	ActiveParameters         string                        `json:"active_parameters,omitempty"`
	Capabilities             []string                      `json:"capabilities,omitempty"`
	License                  string                        `json:"license,omitempty"`
	SourceURL                string                        `json:"source_url,omitempty"`
	PromptTokensPerSecond    *float64                      `json:"prompt_tokens_per_second,omitempty"`
	Engine                   string                        `json:"engine,omitempty"`
	EngineLabel              string                        `json:"engine_label,omitempty"`
	Concurrency              *uint64                       `json:"concurrency,omitempty"`
	ConcurrencyProbing       *bool                         `json:"concurrency_probing,omitempty"`
	HostRamBytes             *uint64                       `json:"host_ram_bytes,omitempty"`
	Storage                  *LocalModelStorage            `json:"storage,omitempty"`
	MinimumMemoryBytes       *uint64                       `json:"minimum_memory_bytes,omitempty"`
	Degraded                 *bool                         `json:"degraded,omitempty"`
	RequestedPosture         *LocalModelPosture            `json:"requested_posture,omitempty"`
	EffectivePosture         *LocalModelPosture            `json:"effective_posture,omitempty"`
	DegradationReason        string                        `json:"degradation_reason,omitempty"`
	MemoryPressureWarning    *LocalModelPressureWarning    `json:"memory_pressure_warning,omitempty"`
	OomRetries               *uint64                       `json:"oom_retries,omitempty"`
	Forced                   *bool                         `json:"forced,omitempty"`
	FitsNow                  *bool                         `json:"fits_now,omitempty"`
	GroupID                  string                        `json:"group_id,omitempty"`
	DisplayName              string                        `json:"display_name,omitempty"`
	SuitabilityRank          *uint64                       `json:"suitability_rank,omitempty"`
	BestForHost              *bool                         `json:"best_for_host,omitempty"`
	BestForTier              *bool                         `json:"best_for_tier,omitempty"`
	QuantMethod              string                        `json:"quant_method,omitempty"`
	BitsPerWeight            *float64                      `json:"bits_per_weight,omitempty"`
	QuantFidelity            string                        `json:"quant_fidelity,omitempty"`
	EngineDisplayName        string                        `json:"engine_display_name,omitempty"`
	OffloadMode              string                        `json:"offload_mode,omitempty"`
	RecommendationReasons    []string                      `json:"recommendation_reasons,omitempty"`
	BaselineComparison       *LocalModelBaselineComparison `json:"baseline_comparison,omitempty"`
	QualityScore             *uint64                       `json:"quality_score,omitempty"`
	EstimatedTokensPerSecond *float64                      `json:"estimated_tokens_per_second,omitempty"`
	EngineUpdate             *LocalModelEngineUpdate       `json:"engine_update,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalModel.
func (LocalModel) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalModel must carry.
func (LocalModel) RequiredFields() []string {
	return []string{"id", "name", "description", "quant", "context_tokens", "vision", "download_bytes", "memory_bytes", "fit", "recommended", "availability", "state"}
}

// LocalModelsUnavailableReason mirrors the LocalModelsUnavailableReason schema shape.
type LocalModelsUnavailableReason struct {
	Code   string `json:"code"`
	Detail string `json:"detail,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalModelsUnavailableReason.
func (LocalModelsUnavailableReason) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalModelsUnavailableReason must carry.
func (LocalModelsUnavailableReason) RequiredFields() []string { return []string{"code"} }

// LocalModelsSnapshot mirrors the LocalModelsSnapshot schema shape.
type LocalModelsSnapshot struct {
	Available         bool                          `json:"available"`
	Reason            *LocalModelsUnavailableReason `json:"reason,omitempty"`
	ObservedAt        string                        `json:"observed_at"`
	ToolVersion       string                        `json:"tool_version,omitempty"`
	Host              *LocalModelHost               `json:"host,omitempty"`
	Pools             []LocalModelPool              `json:"pools"`
	Models            []LocalModel                  `json:"models"`
	ForegroundQuietMs *uint64                       `json:"foreground_quiet_ms,omitempty"`
	StandbyPolicy     string                        `json:"standby_policy,omitempty"`
	Debug             *LocalModelsDebugInfo         `json:"debug,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalModelsSnapshot.
func (LocalModelsSnapshot) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalModelsSnapshot must carry.
func (LocalModelsSnapshot) RequiredFields() []string {
	return []string{"available", "observed_at", "pools", "models"}
}

// CapabilityLocalModelsExecute mirrors the CapabilityLocalModelsExecute schema shape.
type CapabilityLocalModelsExecute struct {
	ProtocolVersion string   `json:"protocol_version"`
	CommandID       string   `json:"command_id"`
	RunnerID        string   `json:"runner_id"`
	TenantID        string   `json:"tenant_id"`
	OwnerActorID    string   `json:"owner_actor_id"`
	ConnectionEpoch uint64   `json:"connection_epoch"`
	ExpiresAt       string   `json:"expires_at"`
	Type            string   `json:"type"`
	Kind            string   `json:"kind"`
	Action          string   `json:"action"`
	ModelID         string   `json:"model_id,omitempty"`
	SelectedFiles   []string `json:"selected_files,omitempty"`
	UnloadFirst     []string `json:"unload_first,omitempty"`
	Force           *bool    `json:"force,omitempty"`
	DeferUntilIdle  *bool    `json:"defer_until_idle,omitempty"`
	ForceTerminate  *bool    `json:"force_terminate,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityLocalModelsExecute.
func (CapabilityLocalModelsExecute) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "execute", "kind": "local_models"}
}

// RequiredFields lists the keys a CapabilityLocalModelsExecute must carry.
func (CapabilityLocalModelsExecute) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "action"}
}

// CapabilityLocalModelsAccepted mirrors the CapabilityLocalModelsAccepted schema shape.
type CapabilityLocalModelsAccepted struct {
	ProtocolVersion string `json:"protocol_version"`
	CommandID       string `json:"command_id"`
	RunnerID        string `json:"runner_id"`
	TenantID        string `json:"tenant_id"`
	OwnerActorID    string `json:"owner_actor_id"`
	ConnectionEpoch uint64 `json:"connection_epoch"`
	ExpiresAt       string `json:"expires_at"`
	Type            string `json:"type"`
	Kind            string `json:"kind"`
	Action          string `json:"action"`
	ModelID         string `json:"model_id,omitempty"`
	Outcome         string `json:"outcome"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityLocalModelsAccepted.
func (CapabilityLocalModelsAccepted) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "executed", "kind": "local_models", "outcome": "accepted"}
}

// RequiredFields lists the keys a CapabilityLocalModelsAccepted must carry.
func (CapabilityLocalModelsAccepted) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "action", "outcome"}
}

// LocalModelActionRefusal mirrors the LocalModelActionRefusal schema shape.
type LocalModelActionRefusal struct {
	Code           string  `json:"code"`
	Detail         string  `json:"detail,omitempty"`
	Pool           string  `json:"pool,omitempty"`
	NeedBytes      *uint64 `json:"need_bytes,omitempty"`
	FreeBytes      *uint64 `json:"free_bytes,omitempty"`
	ShortfallBytes *uint64 `json:"shortfall_bytes,omitempty"`
	CanForce       *bool   `json:"can_force,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalModelActionRefusal.
func (LocalModelActionRefusal) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalModelActionRefusal must carry.
func (LocalModelActionRefusal) RequiredFields() []string { return []string{"code"} }

// CapabilityLocalModelsRefused mirrors the CapabilityLocalModelsRefused schema shape.
type CapabilityLocalModelsRefused struct {
	ProtocolVersion string                  `json:"protocol_version"`
	CommandID       string                  `json:"command_id"`
	RunnerID        string                  `json:"runner_id"`
	TenantID        string                  `json:"tenant_id"`
	OwnerActorID    string                  `json:"owner_actor_id"`
	ConnectionEpoch uint64                  `json:"connection_epoch"`
	ExpiresAt       string                  `json:"expires_at"`
	Type            string                  `json:"type"`
	Kind            string                  `json:"kind"`
	Action          string                  `json:"action"`
	ModelID         string                  `json:"model_id,omitempty"`
	Refusal         LocalModelActionRefusal `json:"refusal"`
	Outcome         string                  `json:"outcome"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityLocalModelsRefused.
func (CapabilityLocalModelsRefused) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "executed", "kind": "local_models", "outcome": "refused"}
}

// RequiredFields lists the keys a CapabilityLocalModelsRefused must carry.
func (CapabilityLocalModelsRefused) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "action", "refusal", "outcome"}
}

// RunnerLocalModels mirrors the RunnerLocalModels schema shape.
type RunnerLocalModels struct {
	Type            string              `json:"type"`
	ProtocolVersion string              `json:"protocol_version"`
	RunnerID        string              `json:"runner_id"`
	SentAt          string              `json:"sent_at"`
	Revision        uint64              `json:"revision"`
	LocalModels     LocalModelsSnapshot `json:"local_models"`
}

// FixedFields lists the keys whose value the schema fixes for a RunnerLocalModels.
func (RunnerLocalModels) FixedFields() map[string]string {
	return map[string]string{"type": "runner.local_models", "protocol_version": "2"}
}

// RequiredFields lists the keys a RunnerLocalModels must carry.
func (RunnerLocalModels) RequiredFields() []string {
	return []string{"type", "protocol_version", "runner_id", "sent_at", "revision", "local_models"}
}

// LocalModelsKitActionRefusal mirrors the LocalModelsKitActionRefusal schema shape.
type LocalModelsKitActionRefusal struct {
	Code   string `json:"code"`
	Detail string `json:"detail,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalModelsKitActionRefusal.
func (LocalModelsKitActionRefusal) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalModelsKitActionRefusal must carry.
func (LocalModelsKitActionRefusal) RequiredFields() []string { return []string{"code"} }

// LocalModelsKitUpdateStatus mirrors the LocalModelsKitUpdateStatus schema shape.
type LocalModelsKitUpdateStatus struct {
	State                string          `json:"state"`
	Channel              string          `json:"channel,omitempty"`
	CurrentVersion       string          `json:"current_version,omitempty"`
	CurrentOrigin        string          `json:"current_origin,omitempty"`
	CurrentEngines       json.RawMessage `json:"current_engines,omitempty"`
	AvailableVersion     string          `json:"available_version,omitempty"`
	AvailableEngines     json.RawMessage `json:"available_engines,omitempty"`
	ReleaseNotes         json.RawMessage `json:"release_notes,omitempty"`
	DownloadBytes        *uint64         `json:"download_bytes,omitempty"`
	DownloadedBytes      *uint64         `json:"downloaded_bytes,omitempty"`
	SpeedBps             *uint64         `json:"speed_bps,omitempty"`
	CheckedAt            string          `json:"checked_at,omitempty"`
	IncompatibleReason   string          `json:"incompatible_reason,omitempty"`
	MinLingerVersion     string          `json:"min_linger_version,omitempty"`
	ErrorCode            string          `json:"error_code,omitempty"`
	ErrorMessage         string          `json:"error_message,omitempty"`
	RolledBackFrom       string          `json:"rolled_back_from,omitempty"`
	RolledBackTo         string          `json:"rolled_back_to,omitempty"`
	LastAppliedAt        string          `json:"last_applied_at,omitempty"`
	AutoCheckEnabled     bool            `json:"auto_check_enabled"`
	AutoUpdateEnabled    *bool           `json:"auto_update_enabled,omitempty"`
	AutoUpdateEnvForced  *bool           `json:"auto_update_env_forced,omitempty"`
	AutoUpdated          *bool           `json:"auto_updated,omitempty"`
	AutoUpdatedAt        string          `json:"auto_updated_at,omitempty"`
	PreviousVersion      string          `json:"previous_version,omitempty"`
	RollbackAvailable    *bool           `json:"rollback_available,omitempty"`
	ReleaseNotesURL      string          `json:"release_notes_url,omitempty"`
	AutoUpdateSkipReason string          `json:"auto_update_skip_reason,omitempty"`
	AutoUpdateLastError  string          `json:"auto_update_last_error,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalModelsKitUpdateStatus.
func (LocalModelsKitUpdateStatus) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalModelsKitUpdateStatus must carry.
func (LocalModelsKitUpdateStatus) RequiredFields() []string {
	return []string{"state", "auto_check_enabled"}
}

// CapabilityLocalModelsKitExecute mirrors the CapabilityLocalModelsKitExecute schema shape.
type CapabilityLocalModelsKitExecute struct {
	ProtocolVersion   string `json:"protocol_version"`
	CommandID         string `json:"command_id"`
	RunnerID          string `json:"runner_id"`
	TenantID          string `json:"tenant_id"`
	OwnerActorID      string `json:"owner_actor_id"`
	ConnectionEpoch   uint64 `json:"connection_epoch"`
	ExpiresAt         string `json:"expires_at"`
	Type              string `json:"type"`
	Kind              string `json:"kind"`
	Action            string `json:"action"`
	ForceRetry        *bool  `json:"force_retry,omitempty"`
	Channel           string `json:"channel,omitempty"`
	AutoUpdateEnabled *bool  `json:"auto_update_enabled,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityLocalModelsKitExecute.
func (CapabilityLocalModelsKitExecute) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "execute", "kind": "local_models_kit"}
}

// RequiredFields lists the keys a CapabilityLocalModelsKitExecute must carry.
func (CapabilityLocalModelsKitExecute) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "action"}
}

// CapabilityLocalModelsKitAccepted mirrors the CapabilityLocalModelsKitAccepted schema shape.
type CapabilityLocalModelsKitAccepted struct {
	ProtocolVersion string                      `json:"protocol_version"`
	CommandID       string                      `json:"command_id"`
	RunnerID        string                      `json:"runner_id"`
	TenantID        string                      `json:"tenant_id"`
	OwnerActorID    string                      `json:"owner_actor_id"`
	ConnectionEpoch uint64                      `json:"connection_epoch"`
	ExpiresAt       string                      `json:"expires_at"`
	Type            string                      `json:"type"`
	Kind            string                      `json:"kind"`
	Action          string                      `json:"action"`
	Outcome         string                      `json:"outcome"`
	Status          *LocalModelsKitUpdateStatus `json:"status,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityLocalModelsKitAccepted.
func (CapabilityLocalModelsKitAccepted) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "executed", "kind": "local_models_kit", "outcome": "accepted"}
}

// RequiredFields lists the keys a CapabilityLocalModelsKitAccepted must carry.
func (CapabilityLocalModelsKitAccepted) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "action", "outcome"}
}

// CapabilityLocalModelsKitRefused mirrors the CapabilityLocalModelsKitRefused schema shape.
type CapabilityLocalModelsKitRefused struct {
	ProtocolVersion string                      `json:"protocol_version"`
	CommandID       string                      `json:"command_id"`
	RunnerID        string                      `json:"runner_id"`
	TenantID        string                      `json:"tenant_id"`
	OwnerActorID    string                      `json:"owner_actor_id"`
	ConnectionEpoch uint64                      `json:"connection_epoch"`
	ExpiresAt       string                      `json:"expires_at"`
	Type            string                      `json:"type"`
	Kind            string                      `json:"kind"`
	Action          string                      `json:"action"`
	Outcome         string                      `json:"outcome"`
	Refusal         LocalModelsKitActionRefusal `json:"refusal"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityLocalModelsKitRefused.
func (CapabilityLocalModelsKitRefused) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "executed", "kind": "local_models_kit", "outcome": "refused"}
}

// RequiredFields lists the keys a CapabilityLocalModelsKitRefused must carry.
func (CapabilityLocalModelsKitRefused) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "action", "outcome", "refusal"}
}

// RunnerLocalModelsKit mirrors the RunnerLocalModelsKit schema shape.
type RunnerLocalModelsKit struct {
	Type            string                     `json:"type"`
	ProtocolVersion string                     `json:"protocol_version"`
	RunnerID        string                     `json:"runner_id"`
	SentAt          string                     `json:"sent_at"`
	Revision        uint64                     `json:"revision"`
	ObservedAt      string                     `json:"observed_at"`
	Status          LocalModelsKitUpdateStatus `json:"status"`
}

// FixedFields lists the keys whose value the schema fixes for a RunnerLocalModelsKit.
func (RunnerLocalModelsKit) FixedFields() map[string]string {
	return map[string]string{"type": "runner.local_models_kit", "protocol_version": "2"}
}

// RequiredFields lists the keys a RunnerLocalModelsKit must carry.
func (RunnerLocalModelsKit) RequiredFields() []string {
	return []string{"type", "protocol_version", "runner_id", "sent_at", "revision", "observed_at", "status"}
}

// LocalSpeechDownloadProgress mirrors the LocalSpeechDownloadProgress schema shape.
type LocalSpeechDownloadProgress struct {
	Step           string  `json:"step"`
	DoneBytes      uint64  `json:"done_bytes"`
	TotalBytes     uint64  `json:"total_bytes"`
	BytesPerSecond uint64  `json:"bytes_per_second"`
	Source         string  `json:"source,omitempty"`
	Connections    *uint64 `json:"connections,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalSpeechDownloadProgress.
func (LocalSpeechDownloadProgress) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalSpeechDownloadProgress must carry.
func (LocalSpeechDownloadProgress) RequiredFields() []string {
	return []string{"step", "done_bytes", "total_bytes", "bytes_per_second"}
}

// LocalSpeechError mirrors the LocalSpeechError schema shape.
type LocalSpeechError struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalSpeechError.
func (LocalSpeechError) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalSpeechError must carry.
func (LocalSpeechError) RequiredFields() []string { return []string{"code", "message"} }

// LocalSpeechConfig mirrors the LocalSpeechConfig schema shape.
type LocalSpeechConfig struct {
	ModelID           string `json:"model_id,omitempty"`
	UseGpu            bool   `json:"use_gpu"`
	KeepLoadedSeconds int64  `json:"keep_loaded_seconds"`
	Language          string `json:"language"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalSpeechConfig.
func (LocalSpeechConfig) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalSpeechConfig must carry.
func (LocalSpeechConfig) RequiredFields() []string {
	return []string{"use_gpu", "keep_loaded_seconds", "language"}
}

// LocalSpeechModel mirrors the LocalSpeechModel schema shape.
type LocalSpeechModel struct {
	ID                string                       `json:"id"`
	Name              string                       `json:"name"`
	Engine            string                       `json:"engine"`
	Languages         []string                     `json:"languages"`
	LanguageCount     uint64                       `json:"language_count"`
	QualityRating     string                       `json:"quality_rating"`
	License           string                       `json:"license"`
	LicenseURL        string                       `json:"license_url"`
	CommercialNotice  string                       `json:"commercial_notice,omitempty"`
	DiskSizeBytes     uint64                       `json:"disk_size_bytes"`
	VramEstimateBytes uint64                       `json:"vram_estimate_bytes"`
	RamEstimateBytes  uint64                       `json:"ram_estimate_bytes"`
	GpuSupported      bool                         `json:"gpu_supported"`
	State             string                       `json:"state"`
	Active            bool                         `json:"active"`
	Download          *LocalSpeechDownloadProgress `json:"download,omitempty"`
	Error             *LocalSpeechError            `json:"error,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalSpeechModel.
func (LocalSpeechModel) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalSpeechModel must carry.
func (LocalSpeechModel) RequiredFields() []string {
	return []string{"id", "name", "engine", "languages", "language_count", "quality_rating", "license", "license_url", "disk_size_bytes", "vram_estimate_bytes", "ram_estimate_bytes", "gpu_supported", "state", "active"}
}

// LocalSpeechRuntime mirrors the LocalSpeechRuntime schema shape.
type LocalSpeechRuntime struct {
	Running              bool    `json:"running"`
	State                string  `json:"state"`
	ActiveModel          string  `json:"active_model,omitempty"`
	Engine               string  `json:"engine,omitempty"`
	RequestedDevice      string  `json:"requested_device"`
	EffectiveDevice      string  `json:"effective_device,omitempty"`
	FallbackReason       string  `json:"fallback_reason,omitempty"`
	FallbackDetail       string  `json:"fallback_detail,omitempty"`
	VramUsedBytes        uint64  `json:"vram_used_bytes"`
	RamUsedBytes         uint64  `json:"ram_used_bytes"`
	KeepLoadedSeconds    int64   `json:"keep_loaded_seconds"`
	IdleRemainingSeconds *uint64 `json:"idle_remaining_seconds,omitempty"`
	ActiveSessions       uint64  `json:"active_sessions"`
	VadDetector          string  `json:"vad_detector,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalSpeechRuntime.
func (LocalSpeechRuntime) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalSpeechRuntime must carry.
func (LocalSpeechRuntime) RequiredFields() []string {
	return []string{"running", "state", "requested_device", "vram_used_bytes", "ram_used_bytes", "keep_loaded_seconds", "active_sessions"}
}

// LocalSpeechUnavailableReason mirrors the LocalSpeechUnavailableReason schema shape.
type LocalSpeechUnavailableReason struct {
	Code   string `json:"code"`
	Detail string `json:"detail,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalSpeechUnavailableReason.
func (LocalSpeechUnavailableReason) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalSpeechUnavailableReason must carry.
func (LocalSpeechUnavailableReason) RequiredFields() []string { return []string{"code"} }

// LocalSpeechSnapshot mirrors the LocalSpeechSnapshot schema shape.
type LocalSpeechSnapshot struct {
	Remote      *bool                         `json:"remote,omitempty"`
	Available   bool                          `json:"available"`
	Reason      *LocalSpeechUnavailableReason `json:"reason,omitempty"`
	ObservedAt  string                        `json:"observed_at"`
	ToolVersion string                        `json:"tool_version,omitempty"`
	Config      *LocalSpeechConfig            `json:"config,omitempty"`
	Runtime     *LocalSpeechRuntime           `json:"runtime,omitempty"`
	Models      []LocalSpeechModel            `json:"models"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalSpeechSnapshot.
func (LocalSpeechSnapshot) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalSpeechSnapshot must carry.
func (LocalSpeechSnapshot) RequiredFields() []string {
	return []string{"available", "observed_at", "models"}
}

// LocalSpeechActionRefusal mirrors the LocalSpeechActionRefusal schema shape.
type LocalSpeechActionRefusal struct {
	Code   string `json:"code"`
	Detail string `json:"detail,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalSpeechActionRefusal.
func (LocalSpeechActionRefusal) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalSpeechActionRefusal must carry.
func (LocalSpeechActionRefusal) RequiredFields() []string { return []string{"code"} }

// LocalAsrTranscribeSegment mirrors the LocalAsrTranscribeSegment schema shape.
type LocalAsrTranscribeSegment struct {
	Start float64 `json:"start"`
	End   float64 `json:"end"`
	Text  string  `json:"text"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalAsrTranscribeSegment.
func (LocalAsrTranscribeSegment) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalAsrTranscribeSegment must carry.
func (LocalAsrTranscribeSegment) RequiredFields() []string { return []string{"start", "end", "text"} }

// RunnerLocalSpeech mirrors the RunnerLocalSpeech schema shape.
type RunnerLocalSpeech struct {
	Type            string              `json:"type"`
	ProtocolVersion string              `json:"protocol_version"`
	RunnerID        string              `json:"runner_id"`
	SentAt          string              `json:"sent_at"`
	Revision        uint64              `json:"revision"`
	LocalSpeech     LocalSpeechSnapshot `json:"local_speech"`
}

// FixedFields lists the keys whose value the schema fixes for a RunnerLocalSpeech.
func (RunnerLocalSpeech) FixedFields() map[string]string {
	return map[string]string{"type": "runner.local_speech", "protocol_version": "2"}
}

// RequiredFields lists the keys a RunnerLocalSpeech must carry.
func (RunnerLocalSpeech) RequiredFields() []string {
	return []string{"type", "protocol_version", "runner_id", "sent_at", "revision", "local_speech"}
}

// CapabilityLocalSpeechActionExecute mirrors the CapabilityLocalSpeechActionExecute schema shape.
type CapabilityLocalSpeechActionExecute struct {
	ProtocolVersion   string `json:"protocol_version"`
	CommandID         string `json:"command_id"`
	RunnerID          string `json:"runner_id"`
	TenantID          string `json:"tenant_id"`
	OwnerActorID      string `json:"owner_actor_id"`
	ConnectionEpoch   uint64 `json:"connection_epoch"`
	ExpiresAt         string `json:"expires_at"`
	Type              string `json:"type"`
	Kind              string `json:"kind"`
	Action            string `json:"action"`
	ModelID           string `json:"model_id,omitempty"`
	UseGpu            *bool  `json:"use_gpu,omitempty"`
	KeepLoadedSeconds *int64 `json:"keep_loaded_seconds,omitempty"`
	Language          string `json:"language,omitempty"`
	IncludeGpuEngine  *bool  `json:"include_gpu_engine,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityLocalSpeechActionExecute.
func (CapabilityLocalSpeechActionExecute) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "execute", "kind": "local_speech_action"}
}

// RequiredFields lists the keys a CapabilityLocalSpeechActionExecute must carry.
func (CapabilityLocalSpeechActionExecute) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "action"}
}

// CapabilityLocalSpeechActionAccepted mirrors the CapabilityLocalSpeechActionAccepted schema shape.
type CapabilityLocalSpeechActionAccepted struct {
	ProtocolVersion string `json:"protocol_version"`
	CommandID       string `json:"command_id"`
	RunnerID        string `json:"runner_id"`
	TenantID        string `json:"tenant_id"`
	OwnerActorID    string `json:"owner_actor_id"`
	ConnectionEpoch uint64 `json:"connection_epoch"`
	ExpiresAt       string `json:"expires_at"`
	Type            string `json:"type"`
	Kind            string `json:"kind"`
	Action          string `json:"action"`
	ModelID         string `json:"model_id,omitempty"`
	Outcome         string `json:"outcome"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityLocalSpeechActionAccepted.
func (CapabilityLocalSpeechActionAccepted) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "executed", "kind": "local_speech_action", "outcome": "accepted"}
}

// RequiredFields lists the keys a CapabilityLocalSpeechActionAccepted must carry.
func (CapabilityLocalSpeechActionAccepted) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "action", "outcome"}
}

// CapabilityLocalSpeechActionRefused mirrors the CapabilityLocalSpeechActionRefused schema shape.
type CapabilityLocalSpeechActionRefused struct {
	ProtocolVersion string                   `json:"protocol_version"`
	CommandID       string                   `json:"command_id"`
	RunnerID        string                   `json:"runner_id"`
	TenantID        string                   `json:"tenant_id"`
	OwnerActorID    string                   `json:"owner_actor_id"`
	ConnectionEpoch uint64                   `json:"connection_epoch"`
	ExpiresAt       string                   `json:"expires_at"`
	Type            string                   `json:"type"`
	Kind            string                   `json:"kind"`
	Action          string                   `json:"action"`
	ModelID         string                   `json:"model_id,omitempty"`
	Refusal         LocalSpeechActionRefusal `json:"refusal"`
	Outcome         string                   `json:"outcome"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityLocalSpeechActionRefused.
func (CapabilityLocalSpeechActionRefused) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "executed", "kind": "local_speech_action", "outcome": "refused"}
}

// RequiredFields lists the keys a CapabilityLocalSpeechActionRefused must carry.
func (CapabilityLocalSpeechActionRefused) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "action", "refusal", "outcome"}
}

// CapabilityLocalAsrTranscribeExecute mirrors the CapabilityLocalAsrTranscribeExecute schema shape.
type CapabilityLocalAsrTranscribeExecute struct {
	ProtocolVersion   string   `json:"protocol_version"`
	CommandID         string   `json:"command_id"`
	RunnerID          string   `json:"runner_id"`
	TenantID          string   `json:"tenant_id"`
	OwnerActorID      string   `json:"owner_actor_id"`
	ConnectionEpoch   uint64   `json:"connection_epoch"`
	ExpiresAt         string   `json:"expires_at"`
	Type              string   `json:"type"`
	Kind              string   `json:"kind"`
	ModelID           string   `json:"model_id,omitempty"`
	Language          string   `json:"language,omitempty"`
	SpokenLanguages   []string `json:"spoken_languages,omitempty"`
	CustomVocabulary  []string `json:"custom_vocabulary,omitempty"`
	UseGpu            *bool    `json:"use_gpu,omitempty"`
	KeepLoadedSeconds *int64   `json:"keep_loaded_seconds,omitempty"`
	IsFinal           *bool    `json:"is_final,omitempty"`
	AudioWavBase64    string   `json:"audio_wav_base64"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityLocalAsrTranscribeExecute.
func (CapabilityLocalAsrTranscribeExecute) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "execute", "kind": "local_asr_transcribe"}
}

// RequiredFields lists the keys a CapabilityLocalAsrTranscribeExecute must carry.
func (CapabilityLocalAsrTranscribeExecute) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "audio_wav_base64"}
}

// CapabilityLocalAsrTranscribeSucceeded mirrors the CapabilityLocalAsrTranscribeSucceeded schema shape.
type CapabilityLocalAsrTranscribeSucceeded struct {
	ProtocolVersion string                      `json:"protocol_version"`
	CommandID       string                      `json:"command_id"`
	RunnerID        string                      `json:"runner_id"`
	TenantID        string                      `json:"tenant_id"`
	OwnerActorID    string                      `json:"owner_actor_id"`
	ConnectionEpoch uint64                      `json:"connection_epoch"`
	ExpiresAt       string                      `json:"expires_at"`
	Type            string                      `json:"type"`
	Kind            string                      `json:"kind"`
	Outcome         string                      `json:"outcome"`
	Text            string                      `json:"text"`
	LoopDetected    *bool                       `json:"loop_detected,omitempty"`
	Language        string                      `json:"language,omitempty"`
	Duration        *float64                    `json:"duration,omitempty"`
	Model           string                      `json:"model"`
	RequestedDevice string                      `json:"requested_device"`
	EffectiveDevice string                      `json:"effective_device,omitempty"`
	FallbackReason  string                      `json:"fallback_reason,omitempty"`
	Segments        []LocalAsrTranscribeSegment `json:"segments,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityLocalAsrTranscribeSucceeded.
func (CapabilityLocalAsrTranscribeSucceeded) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "executed", "kind": "local_asr_transcribe", "outcome": "succeeded"}
}

// RequiredFields lists the keys a CapabilityLocalAsrTranscribeSucceeded must carry.
func (CapabilityLocalAsrTranscribeSucceeded) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "outcome", "text", "model", "requested_device"}
}

// CapabilityLocalAsrTranscribeFailed mirrors the CapabilityLocalAsrTranscribeFailed schema shape.
type CapabilityLocalAsrTranscribeFailed struct {
	ProtocolVersion string `json:"protocol_version"`
	CommandID       string `json:"command_id"`
	RunnerID        string `json:"runner_id"`
	TenantID        string `json:"tenant_id"`
	OwnerActorID    string `json:"owner_actor_id"`
	ConnectionEpoch uint64 `json:"connection_epoch"`
	ExpiresAt       string `json:"expires_at"`
	Type            string `json:"type"`
	Kind            string `json:"kind"`
	Outcome         string `json:"outcome"`
	ErrorCode       string `json:"error_code"`
	ErrorMessage    string `json:"error_message,omitempty"`
	Retryable       *bool  `json:"retryable,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityLocalAsrTranscribeFailed.
func (CapabilityLocalAsrTranscribeFailed) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "executed", "kind": "local_asr_transcribe", "outcome": "failed"}
}

// RequiredFields lists the keys a CapabilityLocalAsrTranscribeFailed must carry.
func (CapabilityLocalAsrTranscribeFailed) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "outcome", "error_code"}
}

// LocalTtsVoice mirrors the LocalTtsVoice schema shape.
type LocalTtsVoice struct {
	ID       string `json:"id"`
	Name     string `json:"name"`
	Language string `json:"language,omitempty"`
	Gender   string `json:"gender,omitempty"`
	IsClone  *bool  `json:"is_clone,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalTtsVoice.
func (LocalTtsVoice) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalTtsVoice must carry.
func (LocalTtsVoice) RequiredFields() []string { return []string{"id", "name"} }

// LocalTtsConfig mirrors the LocalTtsConfig schema shape.
type LocalTtsConfig struct {
	ModelID           string  `json:"model_id,omitempty"`
	Voice             string  `json:"voice,omitempty"`
	Speed             float64 `json:"speed"`
	ResponseFormat    string  `json:"response_format"`
	UseGpu            bool    `json:"use_gpu"`
	KeepLoadedSeconds int64   `json:"keep_loaded_seconds"`
	Language          string  `json:"language"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalTtsConfig.
func (LocalTtsConfig) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalTtsConfig must carry.
func (LocalTtsConfig) RequiredFields() []string {
	return []string{"speed", "response_format", "use_gpu", "keep_loaded_seconds", "language"}
}

// LocalTtsModel mirrors the LocalTtsModel schema shape.
type LocalTtsModel struct {
	ID                string                       `json:"id"`
	Name              string                       `json:"name"`
	Engine            string                       `json:"engine"`
	Languages         []string                     `json:"languages"`
	LanguageCount     uint64                       `json:"language_count"`
	License           string                       `json:"license"`
	LicenseURL        string                       `json:"license_url"`
	CommercialNotice  string                       `json:"commercial_notice,omitempty"`
	OptInOnly         *bool                        `json:"opt_in_only,omitempty"`
	DiskSizeBytes     uint64                       `json:"disk_size_bytes"`
	VramEstimateBytes uint64                       `json:"vram_estimate_bytes"`
	RamEstimateBytes  uint64                       `json:"ram_estimate_bytes"`
	GpuSupported      bool                         `json:"gpu_supported"`
	Streaming         *bool                        `json:"streaming,omitempty"`
	SampleRate        *uint64                      `json:"sample_rate,omitempty"`
	SupportsClone     *bool                        `json:"supports_clone,omitempty"`
	DefaultVoice      string                       `json:"default_voice,omitempty"`
	VoiceCount        *uint64                      `json:"voice_count,omitempty"`
	Voices            []LocalTtsVoice              `json:"voices,omitempty"`
	State             string                       `json:"state"`
	Active            bool                         `json:"active"`
	Download          *LocalSpeechDownloadProgress `json:"download,omitempty"`
	Error             *LocalSpeechError            `json:"error,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalTtsModel.
func (LocalTtsModel) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalTtsModel must carry.
func (LocalTtsModel) RequiredFields() []string {
	return []string{"id", "name", "engine", "languages", "language_count", "license", "license_url", "disk_size_bytes", "vram_estimate_bytes", "ram_estimate_bytes", "gpu_supported", "state", "active"}
}

// LocalTtsRuntime mirrors the LocalTtsRuntime schema shape.
type LocalTtsRuntime struct {
	Running              bool    `json:"running"`
	State                string  `json:"state"`
	ActiveModel          string  `json:"active_model,omitempty"`
	DefaultVoice         string  `json:"default_voice,omitempty"`
	Engine               string  `json:"engine,omitempty"`
	RequestedDevice      string  `json:"requested_device"`
	EffectiveDevice      string  `json:"effective_device,omitempty"`
	FallbackReason       string  `json:"fallback_reason,omitempty"`
	FallbackDetail       string  `json:"fallback_detail,omitempty"`
	VramUsedBytes        uint64  `json:"vram_used_bytes"`
	RamUsedBytes         uint64  `json:"ram_used_bytes"`
	KeepLoadedSeconds    int64   `json:"keep_loaded_seconds"`
	IdleRemainingSeconds *uint64 `json:"idle_remaining_seconds,omitempty"`
	ActiveSessions       uint64  `json:"active_sessions"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalTtsRuntime.
func (LocalTtsRuntime) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalTtsRuntime must carry.
func (LocalTtsRuntime) RequiredFields() []string {
	return []string{"running", "state", "requested_device", "vram_used_bytes", "ram_used_bytes", "keep_loaded_seconds", "active_sessions"}
}

// LocalTtsUnavailableReason mirrors the LocalTtsUnavailableReason schema shape.
type LocalTtsUnavailableReason struct {
	Code   string `json:"code"`
	Detail string `json:"detail,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalTtsUnavailableReason.
func (LocalTtsUnavailableReason) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalTtsUnavailableReason must carry.
func (LocalTtsUnavailableReason) RequiredFields() []string { return []string{"code"} }

// LocalTtsSnapshot mirrors the LocalTtsSnapshot schema shape.
type LocalTtsSnapshot struct {
	Remote      *bool                      `json:"remote,omitempty"`
	Available   bool                       `json:"available"`
	Reason      *LocalTtsUnavailableReason `json:"reason,omitempty"`
	ObservedAt  string                     `json:"observed_at"`
	ToolVersion string                     `json:"tool_version,omitempty"`
	Config      *LocalTtsConfig            `json:"config,omitempty"`
	Runtime     *LocalTtsRuntime           `json:"runtime,omitempty"`
	Models      []LocalTtsModel            `json:"models"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalTtsSnapshot.
func (LocalTtsSnapshot) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalTtsSnapshot must carry.
func (LocalTtsSnapshot) RequiredFields() []string {
	return []string{"available", "observed_at", "models"}
}

// LocalTtsActionRefusal mirrors the LocalTtsActionRefusal schema shape.
type LocalTtsActionRefusal struct {
	Code   string `json:"code"`
	Detail string `json:"detail,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalTtsActionRefusal.
func (LocalTtsActionRefusal) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a LocalTtsActionRefusal must carry.
func (LocalTtsActionRefusal) RequiredFields() []string { return []string{"code"} }

// RunnerLocalTts mirrors the RunnerLocalTts schema shape.
type RunnerLocalTts struct {
	Type            string           `json:"type"`
	ProtocolVersion string           `json:"protocol_version"`
	RunnerID        string           `json:"runner_id"`
	SentAt          string           `json:"sent_at"`
	Revision        uint64           `json:"revision"`
	LocalTts        LocalTtsSnapshot `json:"local_tts"`
}

// FixedFields lists the keys whose value the schema fixes for a RunnerLocalTts.
func (RunnerLocalTts) FixedFields() map[string]string {
	return map[string]string{"type": "runner.local_tts", "protocol_version": "2"}
}

// RequiredFields lists the keys a RunnerLocalTts must carry.
func (RunnerLocalTts) RequiredFields() []string {
	return []string{"type", "protocol_version", "runner_id", "sent_at", "revision", "local_tts"}
}

// CapabilityLocalTtsActionExecute mirrors the CapabilityLocalTtsActionExecute schema shape.
type CapabilityLocalTtsActionExecute struct {
	ProtocolVersion   string   `json:"protocol_version"`
	CommandID         string   `json:"command_id"`
	RunnerID          string   `json:"runner_id"`
	TenantID          string   `json:"tenant_id"`
	OwnerActorID      string   `json:"owner_actor_id"`
	ConnectionEpoch   uint64   `json:"connection_epoch"`
	ExpiresAt         string   `json:"expires_at"`
	Type              string   `json:"type"`
	Kind              string   `json:"kind"`
	Action            string   `json:"action"`
	ModelID           string   `json:"model_id,omitempty"`
	Voice             string   `json:"voice,omitempty"`
	Speed             *float64 `json:"speed,omitempty"`
	ResponseFormat    string   `json:"response_format,omitempty"`
	UseGpu            *bool    `json:"use_gpu,omitempty"`
	KeepLoadedSeconds *int64   `json:"keep_loaded_seconds,omitempty"`
	Language          string   `json:"language,omitempty"`
	IncludeGpuEngine  *bool    `json:"include_gpu_engine,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityLocalTtsActionExecute.
func (CapabilityLocalTtsActionExecute) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "execute", "kind": "local_tts_action"}
}

// RequiredFields lists the keys a CapabilityLocalTtsActionExecute must carry.
func (CapabilityLocalTtsActionExecute) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "action"}
}

// CapabilityLocalTtsActionAccepted mirrors the CapabilityLocalTtsActionAccepted schema shape.
type CapabilityLocalTtsActionAccepted struct {
	ProtocolVersion string `json:"protocol_version"`
	CommandID       string `json:"command_id"`
	RunnerID        string `json:"runner_id"`
	TenantID        string `json:"tenant_id"`
	OwnerActorID    string `json:"owner_actor_id"`
	ConnectionEpoch uint64 `json:"connection_epoch"`
	ExpiresAt       string `json:"expires_at"`
	Type            string `json:"type"`
	Kind            string `json:"kind"`
	Action          string `json:"action"`
	ModelID         string `json:"model_id,omitempty"`
	Outcome         string `json:"outcome"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityLocalTtsActionAccepted.
func (CapabilityLocalTtsActionAccepted) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "executed", "kind": "local_tts_action", "outcome": "accepted"}
}

// RequiredFields lists the keys a CapabilityLocalTtsActionAccepted must carry.
func (CapabilityLocalTtsActionAccepted) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "action", "outcome"}
}

// CapabilityLocalTtsActionRefused mirrors the CapabilityLocalTtsActionRefused schema shape.
type CapabilityLocalTtsActionRefused struct {
	ProtocolVersion string                `json:"protocol_version"`
	CommandID       string                `json:"command_id"`
	RunnerID        string                `json:"runner_id"`
	TenantID        string                `json:"tenant_id"`
	OwnerActorID    string                `json:"owner_actor_id"`
	ConnectionEpoch uint64                `json:"connection_epoch"`
	ExpiresAt       string                `json:"expires_at"`
	Type            string                `json:"type"`
	Kind            string                `json:"kind"`
	Action          string                `json:"action"`
	ModelID         string                `json:"model_id,omitempty"`
	Refusal         LocalTtsActionRefusal `json:"refusal"`
	Outcome         string                `json:"outcome"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityLocalTtsActionRefused.
func (CapabilityLocalTtsActionRefused) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "executed", "kind": "local_tts_action", "outcome": "refused"}
}

// RequiredFields lists the keys a CapabilityLocalTtsActionRefused must carry.
func (CapabilityLocalTtsActionRefused) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "action", "refusal", "outcome"}
}

// CapabilityLocalTtsSynthesizeExecute mirrors the CapabilityLocalTtsSynthesizeExecute schema shape.
type CapabilityLocalTtsSynthesizeExecute struct {
	ProtocolVersion    string   `json:"protocol_version"`
	CommandID          string   `json:"command_id"`
	RunnerID           string   `json:"runner_id"`
	TenantID           string   `json:"tenant_id"`
	OwnerActorID       string   `json:"owner_actor_id"`
	ConnectionEpoch    uint64   `json:"connection_epoch"`
	ExpiresAt          string   `json:"expires_at"`
	Type               string   `json:"type"`
	Kind               string   `json:"kind"`
	Input              string   `json:"input"`
	ModelID            string   `json:"model_id,omitempty"`
	Voice              string   `json:"voice,omitempty"`
	ReferenceAudioPath string   `json:"reference_audio_path,omitempty"`
	Speed              *float64 `json:"speed,omitempty"`
	ResponseFormat     string   `json:"response_format,omitempty"`
	UseGpu             *bool    `json:"use_gpu,omitempty"`
	KeepLoadedSeconds  *int64   `json:"keep_loaded_seconds,omitempty"`
	Instructions       string   `json:"instructions,omitempty"`
	ContextID          string   `json:"context_id,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityLocalTtsSynthesizeExecute.
func (CapabilityLocalTtsSynthesizeExecute) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "execute", "kind": "local_tts_synthesize"}
}

// RequiredFields lists the keys a CapabilityLocalTtsSynthesizeExecute must carry.
func (CapabilityLocalTtsSynthesizeExecute) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "input"}
}

// CapabilityLocalTtsSynthesizeSucceeded mirrors the CapabilityLocalTtsSynthesizeSucceeded schema shape.
type CapabilityLocalTtsSynthesizeSucceeded struct {
	ProtocolVersion string  `json:"protocol_version"`
	CommandID       string  `json:"command_id"`
	RunnerID        string  `json:"runner_id"`
	TenantID        string  `json:"tenant_id"`
	OwnerActorID    string  `json:"owner_actor_id"`
	ConnectionEpoch uint64  `json:"connection_epoch"`
	ExpiresAt       string  `json:"expires_at"`
	Type            string  `json:"type"`
	Kind            string  `json:"kind"`
	Outcome         string  `json:"outcome"`
	AudioWavBase64  string  `json:"audio_wav_base64"`
	ContentType     string  `json:"content_type"`
	SampleRate      uint64  `json:"sample_rate"`
	DurationSeconds float64 `json:"duration_seconds"`
	Model           string  `json:"model"`
	Voice           string  `json:"voice"`
	RequestedDevice string  `json:"requested_device"`
	EffectiveDevice string  `json:"effective_device,omitempty"`
	FallbackReason  string  `json:"fallback_reason,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityLocalTtsSynthesizeSucceeded.
func (CapabilityLocalTtsSynthesizeSucceeded) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "executed", "kind": "local_tts_synthesize", "outcome": "succeeded"}
}

// RequiredFields lists the keys a CapabilityLocalTtsSynthesizeSucceeded must carry.
func (CapabilityLocalTtsSynthesizeSucceeded) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "outcome", "audio_wav_base64", "content_type", "sample_rate", "duration_seconds", "model", "voice", "requested_device"}
}

// CapabilityLocalTtsSynthesizeFailed mirrors the CapabilityLocalTtsSynthesizeFailed schema shape.
type CapabilityLocalTtsSynthesizeFailed struct {
	ProtocolVersion string `json:"protocol_version"`
	CommandID       string `json:"command_id"`
	RunnerID        string `json:"runner_id"`
	TenantID        string `json:"tenant_id"`
	OwnerActorID    string `json:"owner_actor_id"`
	ConnectionEpoch uint64 `json:"connection_epoch"`
	ExpiresAt       string `json:"expires_at"`
	Type            string `json:"type"`
	Kind            string `json:"kind"`
	Outcome         string `json:"outcome"`
	ErrorCode       string `json:"error_code"`
	ErrorMessage    string `json:"error_message,omitempty"`
	Retryable       *bool  `json:"retryable,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityLocalTtsSynthesizeFailed.
func (CapabilityLocalTtsSynthesizeFailed) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "executed", "kind": "local_tts_synthesize", "outcome": "failed"}
}

// RequiredFields lists the keys a CapabilityLocalTtsSynthesizeFailed must carry.
func (CapabilityLocalTtsSynthesizeFailed) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "outcome", "error_code"}
}

// CapabilityLocalTtsStreamExecute mirrors the CapabilityLocalTtsStreamExecute schema shape.
type CapabilityLocalTtsStreamExecute struct {
	ProtocolVersion   string   `json:"protocol_version"`
	CommandID         string   `json:"command_id"`
	RunnerID          string   `json:"runner_id"`
	TenantID          string   `json:"tenant_id"`
	OwnerActorID      string   `json:"owner_actor_id"`
	ConnectionEpoch   uint64   `json:"connection_epoch"`
	ExpiresAt         string   `json:"expires_at"`
	Type              string   `json:"type"`
	Kind              string   `json:"kind"`
	Input             string   `json:"input"`
	ModelID           string   `json:"model_id,omitempty"`
	Voice             string   `json:"voice,omitempty"`
	Speed             *float64 `json:"speed,omitempty"`
	UseGpu            *bool    `json:"use_gpu,omitempty"`
	KeepLoadedSeconds *int64   `json:"keep_loaded_seconds,omitempty"`
	Instructions      string   `json:"instructions,omitempty"`
	ContextID         string   `json:"context_id,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityLocalTtsStreamExecute.
func (CapabilityLocalTtsStreamExecute) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "execute", "kind": "local_tts_stream"}
}

// RequiredFields lists the keys a CapabilityLocalTtsStreamExecute must carry.
func (CapabilityLocalTtsStreamExecute) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "input"}
}

// CapabilityLocalTtsStreamChunk mirrors the CapabilityLocalTtsStreamChunk schema shape.
type CapabilityLocalTtsStreamChunk struct {
	ProtocolVersion string `json:"protocol_version"`
	CommandID       string `json:"command_id"`
	RunnerID        string `json:"runner_id"`
	TenantID        string `json:"tenant_id"`
	OwnerActorID    string `json:"owner_actor_id"`
	ConnectionEpoch uint64 `json:"connection_epoch"`
	ExpiresAt       string `json:"expires_at"`
	Type            string `json:"type"`
	Seq             uint64 `json:"seq"`
	SampleRate      uint64 `json:"sample_rate"`
	PcmBase64       string `json:"pcm_base64"`
	Model           string `json:"model,omitempty"`
	Voice           string `json:"voice,omitempty"`
	RequestedDevice string `json:"requested_device,omitempty"`
	EffectiveDevice string `json:"effective_device,omitempty"`
	FallbackReason  string `json:"fallback_reason,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityLocalTtsStreamChunk.
func (CapabilityLocalTtsStreamChunk) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "local_tts.stream_chunk"}
}

// RequiredFields lists the keys a CapabilityLocalTtsStreamChunk must carry.
func (CapabilityLocalTtsStreamChunk) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "seq", "sample_rate", "pcm_base64"}
}

// CapabilityLocalTtsStreamSucceeded mirrors the CapabilityLocalTtsStreamSucceeded schema shape.
type CapabilityLocalTtsStreamSucceeded struct {
	ProtocolVersion string  `json:"protocol_version"`
	CommandID       string  `json:"command_id"`
	RunnerID        string  `json:"runner_id"`
	TenantID        string  `json:"tenant_id"`
	OwnerActorID    string  `json:"owner_actor_id"`
	ConnectionEpoch uint64  `json:"connection_epoch"`
	ExpiresAt       string  `json:"expires_at"`
	Type            string  `json:"type"`
	Kind            string  `json:"kind"`
	Outcome         string  `json:"outcome"`
	SampleRate      uint64  `json:"sample_rate"`
	TotalBytes      uint64  `json:"total_bytes"`
	ChunkCount      uint64  `json:"chunk_count"`
	DurationSeconds float64 `json:"duration_seconds"`
	Model           string  `json:"model"`
	Voice           string  `json:"voice"`
	RequestedDevice string  `json:"requested_device"`
	EffectiveDevice string  `json:"effective_device,omitempty"`
	FallbackReason  string  `json:"fallback_reason,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityLocalTtsStreamSucceeded.
func (CapabilityLocalTtsStreamSucceeded) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "executed", "kind": "local_tts_stream", "outcome": "succeeded"}
}

// RequiredFields lists the keys a CapabilityLocalTtsStreamSucceeded must carry.
func (CapabilityLocalTtsStreamSucceeded) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "outcome", "sample_rate", "total_bytes", "chunk_count", "duration_seconds", "model", "voice", "requested_device"}
}

// CapabilityLocalTtsStreamFailed mirrors the CapabilityLocalTtsStreamFailed schema shape.
type CapabilityLocalTtsStreamFailed struct {
	ProtocolVersion string `json:"protocol_version"`
	CommandID       string `json:"command_id"`
	RunnerID        string `json:"runner_id"`
	TenantID        string `json:"tenant_id"`
	OwnerActorID    string `json:"owner_actor_id"`
	ConnectionEpoch uint64 `json:"connection_epoch"`
	ExpiresAt       string `json:"expires_at"`
	Type            string `json:"type"`
	Kind            string `json:"kind"`
	Outcome         string `json:"outcome"`
	ErrorCode       string `json:"error_code"`
	ErrorMessage    string `json:"error_message,omitempty"`
	Retryable       *bool  `json:"retryable,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityLocalTtsStreamFailed.
func (CapabilityLocalTtsStreamFailed) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "executed", "kind": "local_tts_stream", "outcome": "failed"}
}

// RequiredFields lists the keys a CapabilityLocalTtsStreamFailed must carry.
func (CapabilityLocalTtsStreamFailed) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "outcome", "error_code"}
}

// RunnerHelloDaemonIdentity mirrors the RunnerHelloDaemonIdentity schema shape.
type RunnerHelloDaemonIdentity struct {
	DaemonID        string `json:"daemon_id"`
	PublicKey       string `json:"public_key"`
	IdentityVersion uint64 `json:"identity_version"`
	Proof           string `json:"proof"`
}

// FixedFields lists the keys whose value the schema fixes for a RunnerHelloDaemonIdentity.
func (RunnerHelloDaemonIdentity) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a RunnerHelloDaemonIdentity must carry.
func (RunnerHelloDaemonIdentity) RequiredFields() []string {
	return []string{"daemon_id", "public_key", "identity_version", "proof"}
}

// RunnerHello mirrors the RunnerHello schema shape.
type RunnerHello struct {
	Type                 string                           `json:"type"`
	ProtocolVersion      string                           `json:"protocol_version"`
	DaemonVersion        string                           `json:"daemon_version"`
	Platform             string                           `json:"platform"`
	RunnerID             string                           `json:"runner_id"`
	DisplayName          string                           `json:"display_name,omitempty"`
	ConnectionNonce      string                           `json:"connection_nonce"`
	DaemonIdentity       RunnerHelloDaemonIdentity        `json:"daemon_identity"`
	RuntimeRegistrations []RuntimeRegistrationObservation `json:"runtime_registrations"`
	SentAt               string                           `json:"sent_at"`
	Capacity             *uint64                          `json:"capacity,omitempty"`
	Runtimes             []string                         `json:"runtimes"`
	RuntimeDiagnostics   []RuntimeDiagnostic              `json:"runtime_diagnostics"`
	Capabilities         []string                         `json:"capabilities"`
	WorkspaceGrants      []WorkspaceGrant                 `json:"workspace_grants"`
	AgentRunners         []json.RawMessage                `json:"agent_runners"`
	ActiveOperations     []ActiveOperation                `json:"active_operations"`
}

// FixedFields lists the keys whose value the schema fixes for a RunnerHello.
func (RunnerHello) FixedFields() map[string]string {
	return map[string]string{"type": "runner.hello", "protocol_version": "2"}
}

// RequiredFields lists the keys a RunnerHello must carry.
func (RunnerHello) RequiredFields() []string {
	return []string{"type", "protocol_version", "daemon_version", "platform", "runner_id", "connection_nonce", "daemon_identity", "runtime_registrations", "sent_at", "runtimes", "runtime_diagnostics", "capabilities", "workspace_grants", "agent_runners", "active_operations"}
}

// RuntimeRegistrationSnapshot mirrors the RuntimeRegistrationSnapshot schema shape.
type RuntimeRegistrationSnapshot struct {
	Type            string                `json:"type"`
	ProtocolVersion string                `json:"protocol_version"`
	CommandID       string                `json:"command_id"`
	RunnerID        string                `json:"runner_id"`
	ConnectionEpoch uint64                `json:"connection_epoch"`
	Registrations   []RuntimeRegistration `json:"registrations"`
}

// FixedFields lists the keys whose value the schema fixes for a RuntimeRegistrationSnapshot.
func (RuntimeRegistrationSnapshot) FixedFields() map[string]string {
	return map[string]string{"type": "runtime.registration.snapshot", "protocol_version": "2"}
}

// RequiredFields lists the keys a RuntimeRegistrationSnapshot must carry.
func (RuntimeRegistrationSnapshot) RequiredFields() []string {
	return []string{"type", "protocol_version", "command_id", "runner_id", "connection_epoch", "registrations"}
}

// RuntimeRegistrationObserved mirrors the RuntimeRegistrationObserved schema shape.
type RuntimeRegistrationObserved struct {
	Type            string `json:"type"`
	ProtocolVersion string `json:"protocol_version"`
	CommandID       string `json:"command_id"`
	RunnerID        string `json:"runner_id"`
	ConnectionEpoch uint64 `json:"connection_epoch"`
	ObservedCount   uint64 `json:"observed_count"`
}

// FixedFields lists the keys whose value the schema fixes for a RuntimeRegistrationObserved.
func (RuntimeRegistrationObserved) FixedFields() map[string]string {
	return map[string]string{"type": "runtime.registration.observed", "protocol_version": "2"}
}

// RequiredFields lists the keys a RuntimeRegistrationObserved must carry.
func (RuntimeRegistrationObserved) RequiredFields() []string {
	return []string{"type", "protocol_version", "command_id", "runner_id", "connection_epoch", "observed_count"}
}

// RunnerHeartbeat mirrors the RunnerHeartbeat schema shape.
type RunnerHeartbeat struct {
	Type                      string                    `json:"type"`
	ProtocolVersion           string                    `json:"protocol_version"`
	RunnerID                  string                    `json:"runner_id"`
	SentAt                    string                    `json:"sent_at"`
	ActiveOperationIDs        []string                  `json:"active_operation_ids"`
	ManagedServices           []ManagedService          `json:"managed_services,omitempty"`
	Draining                  *bool                     `json:"draining,omitempty"`
	HostMemoryPressure        string                    `json:"host_memory_pressure,omitempty"`
	HostSwapUsedBytes         *uint64                   `json:"host_swap_used_bytes,omitempty"`
	HostRamTotalBytes         *uint64                   `json:"host_ram_total_bytes,omitempty"`
	HostRamAvailableBytes     *uint64                   `json:"host_ram_available_bytes,omitempty"`
	HostMemoryPressurePolicy  *HostMemoryPressurePolicy `json:"host_memory_pressure_policy,omitempty"`
	CLIToolsSupported         *bool                     `json:"cli_tools_supported,omitempty"`
	DshExtensionsSupported    *bool                     `json:"dsh_extensions_supported,omitempty"`
	MCPToolsBaselineSupported *bool                     `json:"mcp_tools_baseline_supported,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a RunnerHeartbeat.
func (RunnerHeartbeat) FixedFields() map[string]string {
	return map[string]string{"type": "runner.heartbeat", "protocol_version": "2"}
}

// RequiredFields lists the keys a RunnerHeartbeat must carry.
func (RunnerHeartbeat) RequiredFields() []string {
	return []string{"type", "protocol_version", "runner_id", "sent_at", "active_operation_ids"}
}

// PluginInstall mirrors the PluginInstall schema shape.
type PluginInstall struct {
	State    string                `json:"state"`
	Packages []string              `json:"packages"`
	Progress *RuntimeSetupProgress `json:"progress,omitempty"`
	Message  string                `json:"message,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a PluginInstall.
func (PluginInstall) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a PluginInstall must carry.
func (PluginInstall) RequiredFields() []string { return []string{"state", "packages"} }

// PluginEnvKeySpec mirrors the PluginEnvKeySpec schema shape.
type PluginEnvKeySpec struct {
	Key         string `json:"key"`
	Label       string `json:"label"`
	Secret      bool   `json:"secret"`
	Required    *bool  `json:"required,omitempty"`
	Placeholder string `json:"placeholder,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a PluginEnvKeySpec.
func (PluginEnvKeySpec) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a PluginEnvKeySpec must carry.
func (PluginEnvKeySpec) RequiredFields() []string { return []string{"key", "label", "secret"} }

// PluginChannel mirrors the PluginChannel schema shape.
type PluginChannel struct {
	ID           string   `json:"id"`
	Name         string   `json:"name"`
	Status       string   `json:"status,omitempty"`
	Capabilities []string `json:"capabilities,omitempty"`
	MaxTextChars *uint64  `json:"max_text_chars,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a PluginChannel.
func (PluginChannel) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a PluginChannel must carry.
func (PluginChannel) RequiredFields() []string { return []string{"id", "name"} }

// PluginSkill mirrors the PluginSkill schema shape.
type PluginSkill struct {
	Name        string `json:"name"`
	Description string `json:"description"`
	HasScripts  *bool  `json:"has_scripts,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a PluginSkill.
func (PluginSkill) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a PluginSkill must carry.
func (PluginSkill) RequiredFields() []string { return []string{"name", "description"} }

// PluginConnector mirrors the PluginConnector schema shape.
type PluginConnector struct {
	ID                   string `json:"id"`
	Name                 string `json:"name"`
	Description          string `json:"description,omitempty"`
	Transport            string `json:"transport"`
	Status               string `json:"status"`
	Authorization        string `json:"authorization,omitempty"`
	AuthorizationAttempt string `json:"authorization_attempt,omitempty"`
	HasSavedGrant        *bool  `json:"has_saved_grant,omitempty"`
	ToolCount            uint64 `json:"tool_count"`
	Message              string `json:"message,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a PluginConnector.
func (PluginConnector) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a PluginConnector must carry.
func (PluginConnector) RequiredFields() []string {
	return []string{"id", "name", "transport", "status", "tool_count"}
}

// PluginDiagnosticError mirrors the PluginDiagnosticError schema shape.
type PluginDiagnosticError struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

// FixedFields lists the keys whose value the schema fixes for a PluginDiagnosticError.
func (PluginDiagnosticError) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a PluginDiagnosticError must carry.
func (PluginDiagnosticError) RequiredFields() []string { return []string{"code", "message"} }

// PluginDiagnostic mirrors the PluginDiagnostic schema shape.
type PluginDiagnostic struct {
	ID                   string                 `json:"id"`
	Name                 string                 `json:"name"`
	Description          string                 `json:"description,omitempty"`
	Source               string                 `json:"source"`
	Enabled              bool                   `json:"enabled"`
	Installed            bool                   `json:"installed"`
	Status               string                 `json:"status"`
	Version              string                 `json:"version,omitempty"`
	Fingerprint          string                 `json:"fingerprint,omitempty"`
	PluginVersion        string                 `json:"plugin_version,omitempty"`
	IconSvg              string                 `json:"icon_svg,omitempty"`
	Uninstalled          *bool                  `json:"uninstalled,omitempty"`
	AllowUnverified      *bool                  `json:"allow_unverified,omitempty"`
	InstallHint          string                 `json:"install_hint,omitempty"`
	AuthorizationOrigins []string               `json:"authorization_origins,omitempty"`
	SubscriptionURL      string                 `json:"subscription_url,omitempty"`
	SignIn               string                 `json:"sign_in,omitempty"`
	Install              *PluginInstall         `json:"install,omitempty"`
	DocsURL              string                 `json:"docs_url,omitempty"`
	AllowedEnv           []PluginEnvKeySpec     `json:"allowed_env"`
	ConfiguredEnvKeys    []string               `json:"configured_env_keys"`
	Models               []RuntimeModel         `json:"models"`
	Capabilities         []string               `json:"capabilities,omitempty"`
	Channels             []PluginChannel        `json:"channels,omitempty"`
	Skills               []PluginSkill          `json:"skills,omitempty"`
	Connectors           []PluginConnector      `json:"connectors,omitempty"`
	Error                *PluginDiagnosticError `json:"error,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a PluginDiagnostic.
func (PluginDiagnostic) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a PluginDiagnostic must carry.
func (PluginDiagnostic) RequiredFields() []string {
	return []string{"id", "name", "source", "enabled", "installed", "status", "allowed_env", "configured_env_keys", "models"}
}

// PluginInventory mirrors the PluginInventory schema shape.
type PluginInventory struct {
	Plugins         []PluginDiagnostic `json:"plugins"`
	MediaDownload   *bool              `json:"media_download,omitempty"`
	AllowUnverified bool               `json:"allow_unverified"`
}

// FixedFields lists the keys whose value the schema fixes for a PluginInventory.
func (PluginInventory) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a PluginInventory must carry.
func (PluginInventory) RequiredFields() []string { return []string{"plugins", "allow_unverified"} }

// RunnerRuntimeDiagnostics mirrors the RunnerRuntimeDiagnostics schema shape.
type RunnerRuntimeDiagnostics struct {
	Type                      string              `json:"type"`
	ProtocolVersion           string              `json:"protocol_version"`
	RunnerID                  string              `json:"runner_id"`
	SentAt                    string              `json:"sent_at"`
	Revision                  uint64              `json:"revision"`
	RuntimeDiagnostics        []RuntimeDiagnostic `json:"runtime_diagnostics"`
	RuntimeDiagnosticsPending *bool               `json:"runtime_diagnostics_pending,omitempty"`
	WindowsGitBash            *bool               `json:"windows_git_bash,omitempty"`
	ActiveOperations          []ActiveOperation   `json:"active_operations,omitempty"`
	AgentRunners              []json.RawMessage   `json:"agent_runners,omitempty"`
	CLIToolsSupported         *bool               `json:"cli_tools_supported,omitempty"`
	DshExtensionsSupported    *bool               `json:"dsh_extensions_supported,omitempty"`
	MCPToolsBaselineSupported *bool               `json:"mcp_tools_baseline_supported,omitempty"`
	ByokDisplayName           *bool               `json:"byok_display_name,omitempty"`
	PluginInventory           *PluginInventory    `json:"plugin_inventory,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a RunnerRuntimeDiagnostics.
func (RunnerRuntimeDiagnostics) FixedFields() map[string]string {
	return map[string]string{"type": "runner.runtime_diagnostics", "protocol_version": "2"}
}

// RequiredFields lists the keys a RunnerRuntimeDiagnostics must carry.
func (RunnerRuntimeDiagnostics) RequiredFields() []string {
	return []string{"type", "protocol_version", "runner_id", "sent_at", "revision", "runtime_diagnostics"}
}

// HerdrAgentEvent mirrors the HerdrAgentEvent schema shape.
type HerdrAgentEvent struct {
	Kind           string `json:"kind"`
	PaneID         string `json:"pane_id"`
	StateChangeSeq uint64 `json:"state_change_seq"`
	Agent          string `json:"agent,omitempty"`
	Name           string `json:"name,omitempty"`
	Cwd            string `json:"cwd,omitempty"`
	Title          string `json:"title,omitempty"`
	Tail           string `json:"tail,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a HerdrAgentEvent.
func (HerdrAgentEvent) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a HerdrAgentEvent must carry.
func (HerdrAgentEvent) RequiredFields() []string {
	return []string{"kind", "pane_id", "state_change_seq"}
}

// RunnerHerdrEvent mirrors the RunnerHerdrEvent schema shape.
type RunnerHerdrEvent struct {
	Type            string          `json:"type"`
	ProtocolVersion string          `json:"protocol_version"`
	RunnerID        string          `json:"runner_id"`
	SentAt          string          `json:"sent_at"`
	Event           HerdrAgentEvent `json:"event"`
}

// FixedFields lists the keys whose value the schema fixes for a RunnerHerdrEvent.
func (RunnerHerdrEvent) FixedFields() map[string]string {
	return map[string]string{"type": "runner.herdr_event", "protocol_version": "2"}
}

// RequiredFields lists the keys a RunnerHerdrEvent must carry.
func (RunnerHerdrEvent) RequiredFields() []string {
	return []string{"type", "protocol_version", "runner_id", "sent_at", "event"}
}

// HerdrCoreTerminalStatus mirrors the HerdrCoreTerminalStatus schema shape.
type HerdrCoreTerminalStatus struct {
	State    string   `json:"state"`
	Kind     string   `json:"kind,omitempty"`
	App      string   `json:"app,omitempty"`
	Msg      string   `json:"msg,omitempty"`
	Progress *float64 `json:"progress,omitempty"`
	Title    string   `json:"title,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a HerdrCoreTerminalStatus.
func (HerdrCoreTerminalStatus) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a HerdrCoreTerminalStatus must carry.
func (HerdrCoreTerminalStatus) RequiredFields() []string { return []string{"state"} }

// HerdrCoreEvent mirrors the HerdrCoreEvent schema shape.
type HerdrCoreEvent struct {
	Kind              string                   `json:"kind"`
	Address           string                   `json:"address"`
	Machine           string                   `json:"machine,omitempty"`
	Turn              uint64                   `json:"turn"`
	StatusMs          uint64                   `json:"status_ms"`
	Status            *HerdrCoreTerminalStatus `json:"status,omitempty"`
	Name              string                   `json:"name,omitempty"`
	Cwd               string                   `json:"cwd,omitempty"`
	Title             string                   `json:"title,omitempty"`
	Template          string                   `json:"template,omitempty"`
	Parent            string                   `json:"parent,omitempty"`
	Labels            json.RawMessage          `json:"labels,omitempty"`
	Tail              string                   `json:"tail,omitempty"`
	SuppressPhonePush *bool                    `json:"suppress_phone_push,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a HerdrCoreEvent.
func (HerdrCoreEvent) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a HerdrCoreEvent must carry.
func (HerdrCoreEvent) RequiredFields() []string {
	return []string{"kind", "address", "turn", "status_ms"}
}

// RunnerHerdrCoreEvent mirrors the RunnerHerdrCoreEvent schema shape.
type RunnerHerdrCoreEvent struct {
	Type            string         `json:"type"`
	ProtocolVersion string         `json:"protocol_version"`
	RunnerID        string         `json:"runner_id"`
	SentAt          string         `json:"sent_at"`
	Event           HerdrCoreEvent `json:"event"`
}

// FixedFields lists the keys whose value the schema fixes for a RunnerHerdrCoreEvent.
func (RunnerHerdrCoreEvent) FixedFields() map[string]string {
	return map[string]string{"type": "runner.herdr_core_event", "protocol_version": "2"}
}

// RequiredFields lists the keys a RunnerHerdrCoreEvent must carry.
func (RunnerHerdrCoreEvent) RequiredFields() []string {
	return []string{"type", "protocol_version", "runner_id", "sent_at", "event"}
}

// RunnerReconciled mirrors the RunnerReconciled schema shape.
type RunnerReconciled struct {
	Type            string `json:"type"`
	ProtocolVersion string `json:"protocol_version"`
	RunnerID        string `json:"runner_id"`
	ConnectionEpoch uint64 `json:"connection_epoch"`
}

// FixedFields lists the keys whose value the schema fixes for a RunnerReconciled.
func (RunnerReconciled) FixedFields() map[string]string {
	return map[string]string{"type": "runner.reconciled", "protocol_version": "2"}
}

// RequiredFields lists the keys a RunnerReconciled must carry.
func (RunnerReconciled) RequiredFields() []string {
	return []string{"type", "protocol_version", "runner_id", "connection_epoch"}
}

// ComputerReleaseArchive mirrors the ComputerReleaseArchive schema shape.
type ComputerReleaseArchive struct {
	SHA256 string `json:"sha256"`
	Size   uint64 `json:"size"`
}

// FixedFields lists the keys whose value the schema fixes for a ComputerReleaseArchive.
func (ComputerReleaseArchive) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a ComputerReleaseArchive must carry.
func (ComputerReleaseArchive) RequiredFields() []string { return []string{"sha256", "size"} }

// ComputerTargetReleaseTargetsValue mirrors the ComputerTargetReleaseTargetsValue schema shape.
type ComputerTargetReleaseTargetsValue struct {
	App  ComputerReleaseArchive `json:"app"`
	Deps ComputerReleaseArchive `json:"deps"`
}

// FixedFields lists the keys whose value the schema fixes for a ComputerTargetReleaseTargetsValue.
func (ComputerTargetReleaseTargetsValue) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a ComputerTargetReleaseTargetsValue must carry.
func (ComputerTargetReleaseTargetsValue) RequiredFields() []string { return []string{"app", "deps"} }

// ComputerTargetRelease mirrors the ComputerTargetRelease schema shape.
type ComputerTargetRelease struct {
	Targets map[string]ComputerTargetReleaseTargetsValue `json:"targets"`
}

// FixedFields lists the keys whose value the schema fixes for a ComputerTargetRelease.
func (ComputerTargetRelease) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a ComputerTargetRelease must carry.
func (ComputerTargetRelease) RequiredFields() []string { return []string{"targets"} }

// RunnerWelcome mirrors the RunnerWelcome schema shape.
type RunnerWelcome struct {
	Type                  string                 `json:"type"`
	ProtocolVersion       string                 `json:"protocol_version"`
	RunnerID              string                 `json:"runner_id"`
	ConnectionID          string                 `json:"connection_id"`
	ConnectionEpoch       uint64                 `json:"connection_epoch"`
	HeartbeatIntervalMs   uint64                 `json:"heartbeat_interval_ms"`
	ReconcileOperationIDs []string               `json:"reconcile_operation_ids"`
	TargetRelease         *ComputerTargetRelease `json:"target_release,omitempty"`
	ContextContentURL     string                 `json:"context_content_url,omitempty"`
	ServiceFeatures       []string               `json:"service_features,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a RunnerWelcome.
func (RunnerWelcome) FixedFields() map[string]string {
	return map[string]string{"type": "runner.welcome", "protocol_version": "2"}
}

// RequiredFields lists the keys a RunnerWelcome must carry.
func (RunnerWelcome) RequiredFields() []string {
	return []string{"type", "protocol_version", "runner_id", "connection_id", "connection_epoch", "heartbeat_interval_ms", "reconcile_operation_ids"}
}

// AgentRunnerWireIdentity mirrors the AgentRunnerWireIdentity schema shape.
type AgentRunnerWireIdentity struct {
	ProtocolVersion    string  `json:"protocol_version"`
	CommandID          string  `json:"command_id"`
	RunnerID           string  `json:"runner_id"`
	TenantID           string  `json:"tenant_id"`
	RegistrationID     string  `json:"registration_id,omitempty"`
	AssignmentRevision *uint64 `json:"assignment_revision,omitempty"`
	AgentID            string  `json:"agent_id"`
	ConnectionEpoch    uint64  `json:"connection_epoch"`
	RunnerRevision     uint64  `json:"runner_revision"`
}

// FixedFields lists the keys whose value the schema fixes for a AgentRunnerWireIdentity.
func (AgentRunnerWireIdentity) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2"}
}

// RequiredFields lists the keys a AgentRunnerWireIdentity must carry.
func (AgentRunnerWireIdentity) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "agent_id", "connection_epoch", "runner_revision"}
}

// AgentRunnerEnsure mirrors the AgentRunnerEnsure schema shape.
type AgentRunnerEnsure struct {
	ProtocolVersion    string        `json:"protocol_version"`
	CommandID          string        `json:"command_id"`
	RunnerID           string        `json:"runner_id"`
	TenantID           string        `json:"tenant_id"`
	RegistrationID     string        `json:"registration_id"`
	AssignmentRevision uint64        `json:"assignment_revision"`
	AgentID            string        `json:"agent_id"`
	ConnectionEpoch    uint64        `json:"connection_epoch"`
	RunnerRevision     uint64        `json:"runner_revision"`
	Type               string        `json:"type"`
	Runtime            RuntimeConfig `json:"runtime"`
	WorkspaceGrantID   string        `json:"workspace_grant_id"`
}

// FixedFields lists the keys whose value the schema fixes for a AgentRunnerEnsure.
func (AgentRunnerEnsure) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "agent_runner.ensure"}
}

// RequiredFields lists the keys a AgentRunnerEnsure must carry.
func (AgentRunnerEnsure) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "registration_id", "assignment_revision", "agent_id", "connection_epoch", "runner_revision", "type", "runtime", "workspace_grant_id"}
}

// AgentRunnerRemove mirrors the AgentRunnerRemove schema shape.
type AgentRunnerRemove struct {
	ProtocolVersion    string  `json:"protocol_version"`
	CommandID          string  `json:"command_id"`
	RunnerID           string  `json:"runner_id"`
	TenantID           string  `json:"tenant_id"`
	RegistrationID     string  `json:"registration_id,omitempty"`
	AssignmentRevision *uint64 `json:"assignment_revision,omitempty"`
	AgentID            string  `json:"agent_id"`
	ConnectionEpoch    uint64  `json:"connection_epoch"`
	RunnerRevision     uint64  `json:"runner_revision"`
	Type               string  `json:"type"`
}

// FixedFields lists the keys whose value the schema fixes for a AgentRunnerRemove.
func (AgentRunnerRemove) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "agent_runner.remove"}
}

// RequiredFields lists the keys a AgentRunnerRemove must carry.
func (AgentRunnerRemove) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "agent_id", "connection_epoch", "runner_revision", "type"}
}

// AgentCliProfile mirrors the AgentCliProfile schema shape.
type AgentCliProfile struct {
	URL      string `json:"url"`
	TenantID string `json:"tenant_id"`
	AgentID  string `json:"agent_id"`
}

// FixedFields lists the keys whose value the schema fixes for a AgentCliProfile.
func (AgentCliProfile) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a AgentCliProfile must carry.
func (AgentCliProfile) RequiredFields() []string { return []string{"url", "tenant_id", "agent_id"} }

// AgentCliCredentialReport mirrors the AgentCliCredentialReport schema shape.
type AgentCliCredentialReport struct {
	SHA256             string          `json:"sha256"`
	AssignmentRevision uint64          `json:"assignment_revision"`
	Profile            AgentCliProfile `json:"profile"`
}

// FixedFields lists the keys whose value the schema fixes for a AgentCliCredentialReport.
func (AgentCliCredentialReport) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a AgentCliCredentialReport must carry.
func (AgentCliCredentialReport) RequiredFields() []string {
	return []string{"sha256", "assignment_revision", "profile"}
}

// AgentRunnerReady mirrors the AgentRunnerReady schema shape.
type AgentRunnerReady struct {
	ProtocolVersion    string                    `json:"protocol_version"`
	CommandID          string                    `json:"command_id"`
	RunnerID           string                    `json:"runner_id"`
	TenantID           string                    `json:"tenant_id"`
	RegistrationID     string                    `json:"registration_id"`
	AssignmentRevision uint64                    `json:"assignment_revision"`
	AgentID            string                    `json:"agent_id"`
	ConnectionEpoch    uint64                    `json:"connection_epoch"`
	RunnerRevision     uint64                    `json:"runner_revision"`
	Type               string                    `json:"type"`
	RunnerPID          uint64                    `json:"runner_pid"`
	CLICredential      *AgentCliCredentialReport `json:"cli_credential,omitempty"`
	State              string                    `json:"state"`
}

// FixedFields lists the keys whose value the schema fixes for a AgentRunnerReady.
func (AgentRunnerReady) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "agent_runner.state", "state": "ready"}
}

// RequiredFields lists the keys a AgentRunnerReady must carry.
func (AgentRunnerReady) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "registration_id", "assignment_revision", "agent_id", "connection_epoch", "runner_revision", "type", "runner_pid", "state"}
}

// AgentRunnerRemoved mirrors the AgentRunnerRemoved schema shape.
type AgentRunnerRemoved struct {
	ProtocolVersion    string  `json:"protocol_version"`
	CommandID          string  `json:"command_id"`
	RunnerID           string  `json:"runner_id"`
	TenantID           string  `json:"tenant_id"`
	RegistrationID     string  `json:"registration_id,omitempty"`
	AssignmentRevision *uint64 `json:"assignment_revision,omitempty"`
	AgentID            string  `json:"agent_id"`
	ConnectionEpoch    uint64  `json:"connection_epoch"`
	RunnerRevision     uint64  `json:"runner_revision"`
	Type               string  `json:"type"`
	State              string  `json:"state"`
}

// FixedFields lists the keys whose value the schema fixes for a AgentRunnerRemoved.
func (AgentRunnerRemoved) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "agent_runner.state", "state": "removed"}
}

// RequiredFields lists the keys a AgentRunnerRemoved must carry.
func (AgentRunnerRemoved) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "agent_id", "connection_epoch", "runner_revision", "type", "state"}
}

// AgentRunnerFailed mirrors the AgentRunnerFailed schema shape.
type AgentRunnerFailed struct {
	ProtocolVersion    string           `json:"protocol_version"`
	CommandID          string           `json:"command_id"`
	RunnerID           string           `json:"runner_id"`
	TenantID           string           `json:"tenant_id"`
	RegistrationID     string           `json:"registration_id,omitempty"`
	AssignmentRevision *uint64          `json:"assignment_revision,omitempty"`
	AgentID            string           `json:"agent_id"`
	ConnectionEpoch    uint64           `json:"connection_epoch"`
	RunnerRevision     uint64           `json:"runner_revision"`
	Type               string           `json:"type"`
	Error              AgentRunnerError `json:"error"`
	State              string           `json:"state"`
}

// FixedFields lists the keys whose value the schema fixes for a AgentRunnerFailed.
func (AgentRunnerFailed) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "agent_runner.state", "state": "failed"}
}

// RequiredFields lists the keys a AgentRunnerFailed must carry.
func (AgentRunnerFailed) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "agent_id", "connection_epoch", "runner_revision", "type", "error", "state"}
}

// AgentCliCredentialPut mirrors the AgentCliCredentialPut schema shape.
type AgentCliCredentialPut struct {
	ProtocolVersion    string          `json:"protocol_version"`
	CommandID          string          `json:"command_id"`
	RunnerID           string          `json:"runner_id"`
	TenantID           string          `json:"tenant_id"`
	RegistrationID     string          `json:"registration_id"`
	AssignmentRevision uint64          `json:"assignment_revision"`
	AgentID            string          `json:"agent_id"`
	ConnectionEpoch    uint64          `json:"connection_epoch"`
	RunnerRevision     uint64          `json:"runner_revision"`
	Type               string          `json:"type"`
	Profile            AgentCliProfile `json:"profile"`
	AccessToken        string          `json:"access_token"`
	Kind               string          `json:"kind"`
}

// FixedFields lists the keys whose value the schema fixes for a AgentCliCredentialPut.
func (AgentCliCredentialPut) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "execute", "kind": "cli_credential"}
}

// RequiredFields lists the keys a AgentCliCredentialPut must carry.
func (AgentCliCredentialPut) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "registration_id", "assignment_revision", "agent_id", "connection_epoch", "runner_revision", "type", "profile", "access_token", "kind"}
}

// AgentCliCredentialStored mirrors the AgentCliCredentialStored schema shape.
type AgentCliCredentialStored struct {
	ProtocolVersion    string `json:"protocol_version"`
	CommandID          string `json:"command_id"`
	RunnerID           string `json:"runner_id"`
	TenantID           string `json:"tenant_id"`
	RegistrationID     string `json:"registration_id"`
	AssignmentRevision uint64 `json:"assignment_revision"`
	AgentID            string `json:"agent_id"`
	ConnectionEpoch    uint64 `json:"connection_epoch"`
	RunnerRevision     uint64 `json:"runner_revision"`
	Type               string `json:"type"`
	SHA256             string `json:"sha256"`
	Kind               string `json:"kind"`
	Outcome            string `json:"outcome"`
}

// FixedFields lists the keys whose value the schema fixes for a AgentCliCredentialStored.
func (AgentCliCredentialStored) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "executed", "kind": "cli_credential", "outcome": "succeeded"}
}

// RequiredFields lists the keys a AgentCliCredentialStored must carry.
func (AgentCliCredentialStored) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "registration_id", "assignment_revision", "agent_id", "connection_epoch", "runner_revision", "type", "sha256", "kind", "outcome"}
}

// AgentCliCredentialFailed mirrors the AgentCliCredentialFailed schema shape.
type AgentCliCredentialFailed struct {
	ProtocolVersion    string           `json:"protocol_version"`
	CommandID          string           `json:"command_id"`
	RunnerID           string           `json:"runner_id"`
	TenantID           string           `json:"tenant_id"`
	RegistrationID     string           `json:"registration_id"`
	AssignmentRevision uint64           `json:"assignment_revision"`
	AgentID            string           `json:"agent_id"`
	ConnectionEpoch    uint64           `json:"connection_epoch"`
	RunnerRevision     uint64           `json:"runner_revision"`
	Type               string           `json:"type"`
	Error              AgentRunnerError `json:"error"`
	Kind               string           `json:"kind"`
	Outcome            string           `json:"outcome"`
}

// FixedFields lists the keys whose value the schema fixes for a AgentCliCredentialFailed.
func (AgentCliCredentialFailed) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "executed", "kind": "cli_credential", "outcome": "failed"}
}

// RequiredFields lists the keys a AgentCliCredentialFailed must carry.
func (AgentCliCredentialFailed) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "registration_id", "assignment_revision", "agent_id", "connection_epoch", "runner_revision", "type", "error", "kind", "outcome"}
}

// SessionOptions mirrors the SessionOptions schema shape.
type SessionOptions struct {
	ThreadName            string `json:"thread_name"`
	BaseInstructions      string `json:"base_instructions,omitempty"`
	DeveloperInstructions string `json:"developer_instructions,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a SessionOptions.
func (SessionOptions) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a SessionOptions must carry.
func (SessionOptions) RequiredFields() []string { return []string{"thread_name"} }

// AgentInputRuntimeResponse mirrors the AgentInputRuntimeResponse schema shape.
type AgentInputRuntimeResponse struct {
	RequestID string          `json:"request_id"`
	Payload   json.RawMessage `json:"payload"`
}

// FixedFields lists the keys whose value the schema fixes for a AgentInputRuntimeResponse.
func (AgentInputRuntimeResponse) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a AgentInputRuntimeResponse must carry.
func (AgentInputRuntimeResponse) RequiredFields() []string { return []string{"request_id", "payload"} }

// AgentInput mirrors the AgentInput schema shape.
type AgentInput struct {
	Type            string                     `json:"type"`
	Text            string                     `json:"text"`
	RuntimeResponse *AgentInputRuntimeResponse `json:"runtime_response,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a AgentInput.
func (AgentInput) FixedFields() map[string]string { return map[string]string{"type": "text"} }

// RequiredFields lists the keys a AgentInput must carry.
func (AgentInput) RequiredFields() []string { return []string{"type", "text"} }

// WorktreeIsolation mirrors the WorktreeIsolation schema shape.
type WorktreeIsolation struct {
	Enabled    bool   `json:"enabled"`
	TaskID     string `json:"task_id"`
	BaseBranch string `json:"base_branch,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a WorktreeIsolation.
func (WorktreeIsolation) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a WorktreeIsolation must carry.
func (WorktreeIsolation) RequiredFields() []string { return []string{"enabled", "task_id"} }

// WorktreeSummary mirrors the WorktreeSummary schema shape.
type WorktreeSummary struct {
	Branch            string `json:"branch"`
	HeadSha           string `json:"head_sha"`
	ChangedFilesCount uint64 `json:"changed_files_count"`
	DiffStat          string `json:"diff_stat,omitempty"`
	Dirty             *bool  `json:"dirty,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a WorktreeSummary.
func (WorktreeSummary) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a WorktreeSummary must carry.
func (WorktreeSummary) RequiredFields() []string {
	return []string{"branch", "head_sha", "changed_files_count"}
}

// ContextRunContext mirrors the ContextRunContext schema shape.
type ContextRunContext struct {
	HumanInteractions *bool              `json:"human_interactions,omitempty"`
	PermissionReview  *bool              `json:"permission_review,omitempty"`
	StopHook          *bool              `json:"stop_hook,omitempty"`
	ResumeAfterYield  *bool              `json:"resume_after_yield,omitempty"`
	PolicyMode        string             `json:"policy_mode,omitempty"`
	WorktreeIsolation *WorktreeIsolation `json:"worktree_isolation,omitempty"`
	ExecutionRunRef   string             `json:"execution_run_ref"`
	SourceInboxIDs    []string           `json:"source_inbox_ids"`
}

// FixedFields lists the keys whose value the schema fixes for a ContextRunContext.
func (ContextRunContext) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a ContextRunContext must carry.
func (ContextRunContext) RequiredFields() []string {
	return []string{"execution_run_ref", "source_inbox_ids"}
}

// CliRunContextScope mirrors the CliRunContextScope schema shape.
type CliRunContextScope struct {
	Kind string `json:"kind"`
	ID   string `json:"id"`
}

// FixedFields lists the keys whose value the schema fixes for a CliRunContextScope.
func (CliRunContextScope) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a CliRunContextScope must carry.
func (CliRunContextScope) RequiredFields() []string { return []string{"kind", "id"} }

// CliRunContext mirrors the CliRunContext schema shape.
type CliRunContext struct {
	RunID string              `json:"run_id,omitempty"`
	Scope *CliRunContextScope `json:"scope,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a CliRunContext.
func (CliRunContext) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a CliRunContext must carry.
func (CliRunContext) RequiredFields() []string { return nil }

// PreviousRuntimeSession mirrors the PreviousRuntimeSession schema shape.
type PreviousRuntimeSession struct {
	ProviderType string `json:"provider_type"`
	SessionID    string `json:"session_id"`
}

// FixedFields lists the keys whose value the schema fixes for a PreviousRuntimeSession.
func (PreviousRuntimeSession) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a PreviousRuntimeSession must carry.
func (PreviousRuntimeSession) RequiredFields() []string {
	return []string{"provider_type", "session_id"}
}

// ContextRunStartRequest mirrors the ContextRunStartRequest schema shape.
type ContextRunStartRequest struct {
	Kind              string                  `json:"kind"`
	Runtime           RuntimeConfig           `json:"runtime"`
	SessionOptions    SessionOptions          `json:"session_options"`
	Session           json.RawMessage         `json:"session"`
	PreviousSession   *PreviousRuntimeSession `json:"previous_session,omitempty"`
	Input             AgentInput              `json:"input"`
	RuntimeDirectives *RuntimeDirectives      `json:"runtime_directives,omitempty"`
	RunContext        ContextRunContext       `json:"run_context"`
	CLIRunContext     *CliRunContext          `json:"cli_run_context,omitempty"`
	RunResources      LocalRunResources       `json:"run_resources"`
	QueueWaitMs       *uint64                 `json:"queue_wait_ms,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a ContextRunStartRequest.
func (ContextRunStartRequest) FixedFields() map[string]string {
	return map[string]string{"kind": "run.start"}
}

// RequiredFields lists the keys a ContextRunStartRequest must carry.
func (ContextRunStartRequest) RequiredFields() []string {
	return []string{"kind", "runtime", "session_options", "session", "input", "run_context", "run_resources"}
}

// OperationStart mirrors the OperationStart schema shape.
type OperationStart struct {
	ProtocolVersion     string          `json:"protocol_version"`
	HostAccess          string          `json:"host_access"`
	ExecutionContextKey string          `json:"execution_context_key"`
	RuntimeInstanceID   string          `json:"runtime_instance_id"`
	ContextViewRef      ContextViewRef  `json:"context_view_ref"`
	Type                string          `json:"type"`
	CommandID           string          `json:"command_id"`
	TenantID            string          `json:"tenant_id"`
	RegistrationID      string          `json:"registration_id"`
	AssignmentRevision  uint64          `json:"assignment_revision"`
	RunnerID            string          `json:"runner_id"`
	AgentID             string          `json:"agent_id"`
	OperationID         string          `json:"operation_id"`
	ConnectionEpoch     uint64          `json:"connection_epoch"`
	RunnerRevision      uint64          `json:"runner_revision"`
	Generation          uint64          `json:"generation"`
	ExecutionLeaseID    string          `json:"execution_lease_id"`
	WorkspaceGrantID    string          `json:"workspace_grant_id"`
	RuntimeType         string          `json:"runtime_type"`
	Request             json.RawMessage `json:"request"`
}

// FixedFields lists the keys whose value the schema fixes for a OperationStart.
func (OperationStart) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "host_access": "trusted", "type": "operation.start"}
}

// RequiredFields lists the keys a OperationStart must carry.
func (OperationStart) RequiredFields() []string {
	return []string{"protocol_version", "host_access", "execution_context_key", "runtime_instance_id", "context_view_ref", "type", "command_id", "tenant_id", "registration_id", "assignment_revision", "runner_id", "agent_id", "operation_id", "connection_epoch", "runner_revision", "generation", "execution_lease_id", "workspace_grant_id", "runtime_type", "request"}
}

// OperationPrepare mirrors the OperationPrepare schema shape.
type OperationPrepare struct {
	ProtocolVersion     string                    `json:"protocol_version"`
	HostAccess          string                    `json:"host_access"`
	ExecutionContextKey string                    `json:"execution_context_key"`
	RuntimeInstanceID   string                    `json:"runtime_instance_id"`
	ContextViewRef      ContextViewRef            `json:"context_view_ref"`
	TenantID            string                    `json:"tenant_id"`
	RegistrationID      string                    `json:"registration_id"`
	AssignmentRevision  uint64                    `json:"assignment_revision"`
	RunnerID            string                    `json:"runner_id"`
	AgentID             string                    `json:"agent_id"`
	OperationID         string                    `json:"operation_id"`
	ConnectionEpoch     uint64                    `json:"connection_epoch"`
	RunnerRevision      uint64                    `json:"runner_revision"`
	Generation          uint64                    `json:"generation"`
	ExecutionLeaseID    string                    `json:"execution_lease_id"`
	WorkspaceGrantID    string                    `json:"workspace_grant_id"`
	RuntimeType         string                    `json:"runtime_type"`
	Type                string                    `json:"type"`
	CommandID           string                    `json:"command_id"`
	Runtime             RuntimeConfig             `json:"runtime"`
	SessionOptions      SessionOptions            `json:"session_options"`
	Session             json.RawMessage           `json:"session"`
	PermissionReview    *bool                     `json:"permission_review,omitempty"`
	StopHook            *bool                     `json:"stop_hook,omitempty"`
	MCPRelays           []LocalMcpRelayDescriptor `json:"mcp_relays"`
	Target              string                    `json:"target"`
}

// FixedFields lists the keys whose value the schema fixes for a OperationPrepare.
func (OperationPrepare) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "host_access": "trusted", "type": "prepare", "target": "operation"}
}

// RequiredFields lists the keys a OperationPrepare must carry.
func (OperationPrepare) RequiredFields() []string {
	return []string{"protocol_version", "host_access", "execution_context_key", "runtime_instance_id", "context_view_ref", "tenant_id", "registration_id", "assignment_revision", "runner_id", "agent_id", "operation_id", "connection_epoch", "runner_revision", "generation", "execution_lease_id", "workspace_grant_id", "runtime_type", "type", "command_id", "runtime", "session_options", "session", "mcp_relays", "target"}
}

// OperationIdentity mirrors the OperationIdentity schema shape.
type OperationIdentity struct {
	ProtocolVersion     string         `json:"protocol_version"`
	HostAccess          string         `json:"host_access"`
	ExecutionContextKey string         `json:"execution_context_key"`
	RuntimeInstanceID   string         `json:"runtime_instance_id"`
	ContextViewRef      ContextViewRef `json:"context_view_ref"`
	TenantID            string         `json:"tenant_id"`
	RegistrationID      string         `json:"registration_id"`
	AssignmentRevision  uint64         `json:"assignment_revision"`
	RunnerID            string         `json:"runner_id"`
	AgentID             string         `json:"agent_id"`
	OperationID         string         `json:"operation_id"`
	ConnectionEpoch     uint64         `json:"connection_epoch"`
	RunnerRevision      uint64         `json:"runner_revision"`
	Generation          uint64         `json:"generation"`
	ExecutionLeaseID    string         `json:"execution_lease_id"`
	WorkspaceGrantID    string         `json:"workspace_grant_id"`
	RuntimeType         string         `json:"runtime_type"`
}

// FixedFields lists the keys whose value the schema fixes for a OperationIdentity.
func (OperationIdentity) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "host_access": "trusted"}
}

// RequiredFields lists the keys a OperationIdentity must carry.
func (OperationIdentity) RequiredFields() []string {
	return []string{"protocol_version", "host_access", "execution_context_key", "runtime_instance_id", "context_view_ref", "tenant_id", "registration_id", "assignment_revision", "runner_id", "agent_id", "operation_id", "connection_epoch", "runner_revision", "generation", "execution_lease_id", "workspace_grant_id", "runtime_type"}
}

// OperationInput mirrors the OperationInput schema shape.
type OperationInput struct {
	ProtocolVersion     string         `json:"protocol_version"`
	HostAccess          string         `json:"host_access"`
	ExecutionContextKey string         `json:"execution_context_key"`
	RuntimeInstanceID   string         `json:"runtime_instance_id"`
	ContextViewRef      ContextViewRef `json:"context_view_ref"`
	TenantID            string         `json:"tenant_id"`
	RegistrationID      string         `json:"registration_id"`
	AssignmentRevision  uint64         `json:"assignment_revision"`
	RunnerID            string         `json:"runner_id"`
	AgentID             string         `json:"agent_id"`
	OperationID         string         `json:"operation_id"`
	ConnectionEpoch     uint64         `json:"connection_epoch"`
	RunnerRevision      uint64         `json:"runner_revision"`
	Generation          uint64         `json:"generation"`
	ExecutionLeaseID    string         `json:"execution_lease_id"`
	WorkspaceGrantID    string         `json:"workspace_grant_id"`
	RuntimeType         string         `json:"runtime_type"`
	Type                string         `json:"type"`
	CommandID           string         `json:"command_id"`
	ExpectedTurnID      string         `json:"expected_turn_id"`
	InputContextViewRef ContextViewRef `json:"input_context_view_ref"`
	Input               AgentInput     `json:"input"`
}

// FixedFields lists the keys whose value the schema fixes for a OperationInput.
func (OperationInput) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "host_access": "trusted", "type": "operation.input"}
}

// RequiredFields lists the keys a OperationInput must carry.
func (OperationInput) RequiredFields() []string {
	return []string{"protocol_version", "host_access", "execution_context_key", "runtime_instance_id", "context_view_ref", "tenant_id", "registration_id", "assignment_revision", "runner_id", "agent_id", "operation_id", "connection_epoch", "runner_revision", "generation", "execution_lease_id", "workspace_grant_id", "runtime_type", "type", "command_id", "expected_turn_id", "input_context_view_ref", "input"}
}

// OperationCancel mirrors the OperationCancel schema shape.
type OperationCancel struct {
	ProtocolVersion     string         `json:"protocol_version"`
	HostAccess          string         `json:"host_access"`
	ExecutionContextKey string         `json:"execution_context_key"`
	RuntimeInstanceID   string         `json:"runtime_instance_id"`
	ContextViewRef      ContextViewRef `json:"context_view_ref"`
	TenantID            string         `json:"tenant_id"`
	RegistrationID      string         `json:"registration_id"`
	AssignmentRevision  uint64         `json:"assignment_revision"`
	RunnerID            string         `json:"runner_id"`
	AgentID             string         `json:"agent_id"`
	OperationID         string         `json:"operation_id"`
	ConnectionEpoch     uint64         `json:"connection_epoch"`
	RunnerRevision      uint64         `json:"runner_revision"`
	Generation          uint64         `json:"generation"`
	ExecutionLeaseID    string         `json:"execution_lease_id"`
	WorkspaceGrantID    string         `json:"workspace_grant_id"`
	RuntimeType         string         `json:"runtime_type"`
	Type                string         `json:"type"`
	CommandID           string         `json:"command_id"`
	Reason              string         `json:"reason"`
	Target              string         `json:"target"`
}

// FixedFields lists the keys whose value the schema fixes for a OperationCancel.
func (OperationCancel) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "host_access": "trusted", "type": "cancel", "target": "operation"}
}

// RequiredFields lists the keys a OperationCancel must carry.
func (OperationCancel) RequiredFields() []string {
	return []string{"protocol_version", "host_access", "execution_context_key", "runtime_instance_id", "context_view_ref", "tenant_id", "registration_id", "assignment_revision", "runner_id", "agent_id", "operation_id", "connection_epoch", "runner_revision", "generation", "execution_lease_id", "workspace_grant_id", "runtime_type", "type", "command_id", "reason", "target"}
}

// ModelInvokeCancel mirrors the ModelInvokeCancel schema shape.
type ModelInvokeCancel struct {
	Type            string `json:"type"`
	Target          string `json:"target"`
	CommandID       string `json:"command_id"`
	InvokeID        string `json:"invoke_id"`
	ProtocolVersion string `json:"protocol_version"`
	RunnerID        string `json:"runner_id"`
	ConnectionEpoch uint64 `json:"connection_epoch"`
	Reason          string `json:"reason"`
}

// FixedFields lists the keys whose value the schema fixes for a ModelInvokeCancel.
func (ModelInvokeCancel) FixedFields() map[string]string {
	return map[string]string{"type": "cancel", "target": "model_invoke", "protocol_version": "2"}
}

// RequiredFields lists the keys a ModelInvokeCancel must carry.
func (ModelInvokeCancel) RequiredFields() []string {
	return []string{"type", "target", "command_id", "invoke_id", "protocol_version", "runner_id", "connection_epoch", "reason"}
}

// LocalTtsStreamCancel mirrors the LocalTtsStreamCancel schema shape.
type LocalTtsStreamCancel struct {
	Type            string `json:"type"`
	Target          string `json:"target"`
	CommandID       string `json:"command_id"`
	StreamCommandID string `json:"stream_command_id"`
	ProtocolVersion string `json:"protocol_version"`
	RunnerID        string `json:"runner_id"`
	ConnectionEpoch uint64 `json:"connection_epoch"`
}

// FixedFields lists the keys whose value the schema fixes for a LocalTtsStreamCancel.
func (LocalTtsStreamCancel) FixedFields() map[string]string {
	return map[string]string{"type": "cancel", "target": "local_tts_stream", "protocol_version": "2"}
}

// RequiredFields lists the keys a LocalTtsStreamCancel must carry.
func (LocalTtsStreamCancel) RequiredFields() []string {
	return []string{"type", "target", "command_id", "stream_command_id", "protocol_version", "runner_id", "connection_epoch"}
}

// OperationAck mirrors the OperationAck schema shape.
type OperationAck struct {
	ProtocolVersion     string         `json:"protocol_version"`
	HostAccess          string         `json:"host_access"`
	ExecutionContextKey string         `json:"execution_context_key"`
	RuntimeInstanceID   string         `json:"runtime_instance_id"`
	ContextViewRef      ContextViewRef `json:"context_view_ref"`
	TenantID            string         `json:"tenant_id"`
	RegistrationID      string         `json:"registration_id"`
	AssignmentRevision  uint64         `json:"assignment_revision"`
	RunnerID            string         `json:"runner_id"`
	AgentID             string         `json:"agent_id"`
	OperationID         string         `json:"operation_id"`
	ConnectionEpoch     uint64         `json:"connection_epoch"`
	RunnerRevision      uint64         `json:"runner_revision"`
	Generation          uint64         `json:"generation"`
	ExecutionLeaseID    string         `json:"execution_lease_id"`
	WorkspaceGrantID    string         `json:"workspace_grant_id"`
	RuntimeType         string         `json:"runtime_type"`
	Type                string         `json:"type"`
	CommandID           string         `json:"command_id"`
	ThroughSeq          uint64         `json:"through_seq"`
}

// FixedFields lists the keys whose value the schema fixes for a OperationAck.
func (OperationAck) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "host_access": "trusted", "type": "operation.ack"}
}

// RequiredFields lists the keys a OperationAck must carry.
func (OperationAck) RequiredFields() []string {
	return []string{"protocol_version", "host_access", "execution_context_key", "runtime_instance_id", "context_view_ref", "tenant_id", "registration_id", "assignment_revision", "runner_id", "agent_id", "operation_id", "connection_epoch", "runner_revision", "generation", "execution_lease_id", "workspace_grant_id", "runtime_type", "type", "command_id", "through_seq"}
}

// OperationAccepted mirrors the OperationAccepted schema shape.
type OperationAccepted struct {
	ProtocolVersion     string          `json:"protocol_version"`
	HostAccess          string          `json:"host_access"`
	ExecutionContextKey string          `json:"execution_context_key"`
	RuntimeInstanceID   string          `json:"runtime_instance_id"`
	ContextViewRef      ContextViewRef  `json:"context_view_ref"`
	TenantID            string          `json:"tenant_id"`
	RegistrationID      string          `json:"registration_id"`
	AssignmentRevision  uint64          `json:"assignment_revision"`
	RunnerID            string          `json:"runner_id"`
	AgentID             string          `json:"agent_id"`
	OperationID         string          `json:"operation_id"`
	ConnectionEpoch     uint64          `json:"connection_epoch"`
	RunnerRevision      uint64          `json:"runner_revision"`
	Generation          uint64          `json:"generation"`
	ExecutionLeaseID    string          `json:"execution_lease_id"`
	WorkspaceGrantID    string          `json:"workspace_grant_id"`
	RuntimeType         string          `json:"runtime_type"`
	Type                string          `json:"type"`
	Seq                 uint64          `json:"seq"`
	CommandID           string          `json:"command_id"`
	RunnerPID           uint64          `json:"runner_pid"`
	RuntimePID          *uint64         `json:"runtime_pid,omitempty"`
	Session             json.RawMessage `json:"session,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a OperationAccepted.
func (OperationAccepted) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "host_access": "trusted", "type": "operation.accepted"}
}

// RequiredFields lists the keys a OperationAccepted must carry.
func (OperationAccepted) RequiredFields() []string {
	return []string{"protocol_version", "host_access", "execution_context_key", "runtime_instance_id", "context_view_ref", "tenant_id", "registration_id", "assignment_revision", "runner_id", "agent_id", "operation_id", "connection_epoch", "runner_revision", "generation", "execution_lease_id", "workspace_grant_id", "runtime_type", "type", "seq", "command_id", "runner_pid"}
}

// NativeResumeMeasurement mirrors the NativeResumeMeasurement schema shape.
type NativeResumeMeasurement struct {
	DurationMs uint64 `json:"duration_ms"`
	Result     string `json:"result"`
}

// FixedFields lists the keys whose value the schema fixes for a NativeResumeMeasurement.
func (NativeResumeMeasurement) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a NativeResumeMeasurement must carry.
func (NativeResumeMeasurement) RequiredFields() []string { return []string{"duration_ms", "result"} }

// OperationPrepared mirrors the OperationPrepared schema shape.
type OperationPrepared struct {
	ProtocolVersion     string                   `json:"protocol_version"`
	HostAccess          string                   `json:"host_access"`
	ExecutionContextKey string                   `json:"execution_context_key"`
	RuntimeInstanceID   string                   `json:"runtime_instance_id"`
	ContextViewRef      ContextViewRef           `json:"context_view_ref"`
	TenantID            string                   `json:"tenant_id"`
	RegistrationID      string                   `json:"registration_id"`
	AssignmentRevision  uint64                   `json:"assignment_revision"`
	RunnerID            string                   `json:"runner_id"`
	AgentID             string                   `json:"agent_id"`
	OperationID         string                   `json:"operation_id"`
	ConnectionEpoch     uint64                   `json:"connection_epoch"`
	RunnerRevision      uint64                   `json:"runner_revision"`
	Generation          uint64                   `json:"generation"`
	ExecutionLeaseID    string                   `json:"execution_lease_id"`
	WorkspaceGrantID    string                   `json:"workspace_grant_id"`
	RuntimeType         string                   `json:"runtime_type"`
	Type                string                   `json:"type"`
	CommandID           string                   `json:"command_id"`
	PrepareCommandID    string                   `json:"prepare_command_id"`
	Prepared            bool                     `json:"prepared"`
	PrepareNativeResume *NativeResumeMeasurement `json:"prepare_native_resume,omitempty"`
	Outcome             string                   `json:"outcome"`
	DurationMs          uint64                   `json:"duration_ms"`
	Error               *AgentRunnerError        `json:"error,omitempty"`
	Reason              string                   `json:"reason,omitempty"`
	Target              string                   `json:"target"`
}

// FixedFields lists the keys whose value the schema fixes for a OperationPrepared.
func (OperationPrepared) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "host_access": "trusted", "type": "prepared", "target": "operation"}
}

// RequiredFields lists the keys a OperationPrepared must carry.
func (OperationPrepared) RequiredFields() []string {
	return []string{"protocol_version", "host_access", "execution_context_key", "runtime_instance_id", "context_view_ref", "tenant_id", "registration_id", "assignment_revision", "runner_id", "agent_id", "operation_id", "connection_epoch", "runner_revision", "generation", "execution_lease_id", "workspace_grant_id", "runtime_type", "type", "command_id", "prepare_command_id", "prepared", "outcome", "duration_ms", "target"}
}

// ProviderPrepareRunContext mirrors the ProviderPrepareRunContext schema shape.
type ProviderPrepareRunContext struct {
	HumanInteractions *bool `json:"human_interactions,omitempty"`
	PermissionReview  *bool `json:"permission_review,omitempty"`
	StopHook          *bool `json:"stop_hook,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a ProviderPrepareRunContext.
func (ProviderPrepareRunContext) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a ProviderPrepareRunContext must carry.
func (ProviderPrepareRunContext) RequiredFields() []string { return nil }

// ProviderPrepare mirrors the ProviderPrepare schema shape.
type ProviderPrepare struct {
	Type                string                     `json:"type"`
	CommandID           string                     `json:"command_id"`
	PrepareID           string                     `json:"prepare_id"`
	ProtocolVersion     string                     `json:"protocol_version"`
	HostAccess          string                     `json:"host_access"`
	TenantID            string                     `json:"tenant_id"`
	RegistrationID      string                     `json:"registration_id"`
	AssignmentRevision  uint64                     `json:"assignment_revision"`
	RunnerID            string                     `json:"runner_id"`
	RunnerRevision      uint64                     `json:"runner_revision"`
	ConnectionEpoch     uint64                     `json:"connection_epoch"`
	AgentID             string                     `json:"agent_id"`
	WorkspaceGrantID    string                     `json:"workspace_grant_id"`
	RuntimeType         string                     `json:"runtime_type"`
	ExecutionContextKey string                     `json:"execution_context_key"`
	RuntimeInstanceID   string                     `json:"runtime_instance_id"`
	ContextViewRef      ContextViewRef             `json:"context_view_ref"`
	Runtime             RuntimeConfig              `json:"runtime"`
	SessionOptions      SessionOptions             `json:"session_options"`
	Session             json.RawMessage            `json:"session"`
	RunContext          *ProviderPrepareRunContext `json:"run_context,omitempty"`
	WarmPrefix          *bool                      `json:"warm_prefix,omitempty"`
	Target              string                     `json:"target"`
}

// FixedFields lists the keys whose value the schema fixes for a ProviderPrepare.
func (ProviderPrepare) FixedFields() map[string]string {
	return map[string]string{"type": "prepare", "protocol_version": "2", "host_access": "trusted", "target": "provider"}
}

// RequiredFields lists the keys a ProviderPrepare must carry.
func (ProviderPrepare) RequiredFields() []string {
	return []string{"type", "command_id", "prepare_id", "protocol_version", "host_access", "tenant_id", "registration_id", "assignment_revision", "runner_id", "runner_revision", "connection_epoch", "agent_id", "workspace_grant_id", "runtime_type", "execution_context_key", "runtime_instance_id", "context_view_ref", "runtime", "session_options", "session", "target"}
}

// SessionCompact mirrors the SessionCompact schema shape.
type SessionCompact struct {
	Type                string `json:"type"`
	CommandID           string `json:"command_id"`
	CompactID           string `json:"compact_id"`
	ProtocolVersion     string `json:"protocol_version"`
	RunnerID            string `json:"runner_id"`
	ConnectionEpoch     uint64 `json:"connection_epoch"`
	AgentID             string `json:"agent_id"`
	RuntimeType         string `json:"runtime_type"`
	ExecutionContextKey string `json:"execution_context_key"`
	Instructions        string `json:"instructions,omitempty"`
	Kind                string `json:"kind"`
}

// FixedFields lists the keys whose value the schema fixes for a SessionCompact.
func (SessionCompact) FixedFields() map[string]string {
	return map[string]string{"type": "execute", "protocol_version": "2", "kind": "session_compact"}
}

// RequiredFields lists the keys a SessionCompact must carry.
func (SessionCompact) RequiredFields() []string {
	return []string{"type", "command_id", "compact_id", "protocol_version", "runner_id", "connection_epoch", "agent_id", "runtime_type", "execution_context_key", "kind"}
}

// ModelInvokeFile mirrors the ModelInvokeFile schema shape.
type ModelInvokeFile struct {
	Path          string `json:"path"`
	ContentBase64 string `json:"content_base64"`
}

// FixedFields lists the keys whose value the schema fixes for a ModelInvokeFile.
func (ModelInvokeFile) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a ModelInvokeFile must carry.
func (ModelInvokeFile) RequiredFields() []string { return []string{"path", "content_base64"} }

// ModelInvoke mirrors the ModelInvoke schema shape.
type ModelInvoke struct {
	Type                      string            `json:"type"`
	CommandID                 string            `json:"command_id"`
	InvokeID                  string            `json:"invoke_id"`
	ProtocolVersion           string            `json:"protocol_version"`
	RunnerID                  string            `json:"runner_id"`
	ConnectionEpoch           uint64            `json:"connection_epoch"`
	TenantID                  string            `json:"tenant_id"`
	OwnerActorID              string            `json:"owner_actor_id"`
	AgentID                   string            `json:"agent_id"`
	RuntimeType               string            `json:"runtime_type"`
	Model                     string            `json:"model,omitempty"`
	Mode                      string            `json:"mode"`
	ReasoningEffort           string            `json:"reasoning_effort"`
	Instructions              string            `json:"instructions,omitempty"`
	Input                     string            `json:"input"`
	OutputSchema              json.RawMessage   `json:"output_schema,omitempty"`
	WorkspaceFiles            []ModelInvokeFile `json:"workspace_files,omitempty"`
	TimeoutMs                 uint64            `json:"timeout_ms"`
	Kind                      string            `json:"kind"`
	MaxOutputChars            *uint64           `json:"max_output_chars,omitempty"`
	SessionKey                string            `json:"session_key,omitempty"`
	WakeLocalModel            *bool             `json:"wake_local_model,omitempty"`
	StreamDeltas              *bool             `json:"stream_deltas,omitempty"`
	ExpectedSessionInstanceID string            `json:"expected_session_instance_id,omitempty"`
	QueueWaitMs               *uint64           `json:"queue_wait_ms,omitempty"`
	Temperature               *float64          `json:"temperature,omitempty"`
	MaxTokens                 *uint64           `json:"max_tokens,omitempty"`
	Warmup                    *bool             `json:"warmup,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a ModelInvoke.
func (ModelInvoke) FixedFields() map[string]string {
	return map[string]string{"type": "execute", "protocol_version": "2", "kind": "model_invoke"}
}

// RequiredFields lists the keys a ModelInvoke must carry.
func (ModelInvoke) RequiredFields() []string {
	return []string{"type", "command_id", "invoke_id", "protocol_version", "runner_id", "connection_epoch", "tenant_id", "owner_actor_id", "agent_id", "runtime_type", "mode", "reasoning_effort", "input", "timeout_ms", "kind"}
}

// ModelInvokeDelta mirrors the ModelInvokeDelta schema shape.
type ModelInvokeDelta struct {
	Type      string `json:"type"`
	CommandID string `json:"command_id"`
	RunnerID  string `json:"runner_id"`
	InvokeID  string `json:"invoke_id"`
	Seq       uint64 `json:"seq"`
	Delta     string `json:"delta"`
}

// FixedFields lists the keys whose value the schema fixes for a ModelInvokeDelta.
func (ModelInvokeDelta) FixedFields() map[string]string {
	return map[string]string{"type": "model_invoke.delta"}
}

// RequiredFields lists the keys a ModelInvokeDelta must carry.
func (ModelInvokeDelta) RequiredFields() []string {
	return []string{"type", "command_id", "runner_id", "invoke_id", "seq", "delta"}
}

// ModelInvokedUsage mirrors the ModelInvokedUsage schema shape.
type ModelInvokedUsage struct {
	InputTokens           uint64  `json:"input_tokens"`
	CachedInputTokens     uint64  `json:"cached_input_tokens"`
	CacheWriteInputTokens *uint64 `json:"cache_write_input_tokens,omitempty"`
	InputIncludesCached   *bool   `json:"input_includes_cached,omitempty"`
	OutputTokens          uint64  `json:"output_tokens"`
	ReasoningTokens       *uint64 `json:"reasoning_tokens,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a ModelInvokedUsage.
func (ModelInvokedUsage) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a ModelInvokedUsage must carry.
func (ModelInvokedUsage) RequiredFields() []string {
	return []string{"input_tokens", "cached_input_tokens", "output_tokens"}
}

// ModelInvoked mirrors the ModelInvoked schema shape.
type ModelInvoked struct {
	Type              string             `json:"type"`
	CommandID         string             `json:"command_id"`
	RunnerID          string             `json:"runner_id"`
	InvokeID          string             `json:"invoke_id"`
	Outcome           string             `json:"outcome"`
	FailureCode       string             `json:"failure_code,omitempty"`
	Text              string             `json:"text,omitempty"`
	WorkspaceFiles    []ModelInvokeFile  `json:"workspace_files,omitempty"`
	Model             string             `json:"model,omitempty"`
	RuntimeVersion    string             `json:"runtime_version,omitempty"`
	StatefulSession   *bool              `json:"stateful_session,omitempty"`
	SessionInstanceID string             `json:"session_instance_id,omitempty"`
	SessionMismatch   *bool              `json:"session_mismatch,omitempty"`
	Usage             *ModelInvokedUsage `json:"usage,omitempty"`
	Reason            string             `json:"reason,omitempty"`
	DurationMs        uint64             `json:"duration_ms"`
	Kind              string             `json:"kind"`
}

// FixedFields lists the keys whose value the schema fixes for a ModelInvoked.
func (ModelInvoked) FixedFields() map[string]string {
	return map[string]string{"type": "executed", "kind": "model_invoke"}
}

// RequiredFields lists the keys a ModelInvoked must carry.
func (ModelInvoked) RequiredFields() []string {
	return []string{"type", "command_id", "runner_id", "invoke_id", "outcome", "duration_ms", "kind"}
}

// RunTokenCounts mirrors the RunTokenCounts schema shape.
type RunTokenCounts struct {
	Input      uint64  `json:"input"`
	CacheRead  uint64  `json:"cache_read"`
	CacheWrite uint64  `json:"cache_write"`
	Output     uint64  `json:"output"`
	Reasoning  *uint64 `json:"reasoning,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a RunTokenCounts.
func (RunTokenCounts) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a RunTokenCounts must carry.
func (RunTokenCounts) RequiredFields() []string {
	return []string{"input", "cache_read", "cache_write", "output"}
}

// SessionCompactedUsageEntry mirrors the SessionCompactedUsageEntry schema shape.
type SessionCompactedUsageEntry struct {
	Model      string  `json:"model"`
	Input      uint64  `json:"input"`
	CacheRead  uint64  `json:"cache_read"`
	CacheWrite uint64  `json:"cache_write"`
	Output     uint64  `json:"output"`
	Reasoning  *uint64 `json:"reasoning,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a SessionCompactedUsageEntry.
func (SessionCompactedUsageEntry) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a SessionCompactedUsageEntry must carry.
func (SessionCompactedUsageEntry) RequiredFields() []string {
	return []string{"model", "input", "cache_read", "cache_write", "output"}
}

// SessionCompacted mirrors the SessionCompacted schema shape.
type SessionCompacted struct {
	Type                string                       `json:"type"`
	CommandID           string                       `json:"command_id"`
	RunnerID            string                       `json:"runner_id"`
	CompactID           string                       `json:"compact_id"`
	ExecutionContextKey string                       `json:"execution_context_key"`
	Outcome             string                       `json:"outcome"`
	PreTokens           *uint64                      `json:"pre_tokens,omitempty"`
	PostTokens          *uint64                      `json:"post_tokens,omitempty"`
	Model               string                       `json:"model,omitempty"`
	Usage               *RunTokenCounts              `json:"usage,omitempty"`
	UsageEntries        []SessionCompactedUsageEntry `json:"usage_entries,omitempty"`
	Reason              string                       `json:"reason,omitempty"`
	DurationMs          uint64                       `json:"duration_ms"`
	Kind                string                       `json:"kind"`
}

// FixedFields lists the keys whose value the schema fixes for a SessionCompacted.
func (SessionCompacted) FixedFields() map[string]string {
	return map[string]string{"type": "executed", "kind": "session_compact"}
}

// RequiredFields lists the keys a SessionCompacted must carry.
func (SessionCompacted) RequiredFields() []string {
	return []string{"type", "command_id", "runner_id", "compact_id", "execution_context_key", "outcome", "duration_ms", "kind"}
}

// ProviderPrepared mirrors the ProviderPrepared schema shape.
type ProviderPrepared struct {
	Type                string `json:"type"`
	CommandID           string `json:"command_id"`
	RunnerID            string `json:"runner_id"`
	PrepareID           string `json:"prepare_id"`
	ExecutionContextKey string `json:"execution_context_key"`
	Outcome             string `json:"outcome"`
	Reason              string `json:"reason,omitempty"`
	DurationMs          uint64 `json:"duration_ms"`
	Target              string `json:"target"`
}

// FixedFields lists the keys whose value the schema fixes for a ProviderPrepared.
func (ProviderPrepared) FixedFields() map[string]string {
	return map[string]string{"type": "prepared", "target": "provider"}
}

// RequiredFields lists the keys a ProviderPrepared must carry.
func (ProviderPrepared) RequiredFields() []string {
	return []string{"type", "command_id", "runner_id", "prepare_id", "execution_context_key", "outcome", "duration_ms", "target"}
}

// RunPlanStep mirrors the RunPlanStep schema shape.
type RunPlanStep struct {
	Content string `json:"content"`
	Status  string `json:"status"`
}

// FixedFields lists the keys whose value the schema fixes for a RunPlanStep.
func (RunPlanStep) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a RunPlanStep must carry.
func (RunPlanStep) RequiredFields() []string { return []string{"content", "status"} }

// RunActivityProgress mirrors the RunActivityProgress schema shape.
type RunActivityProgress struct {
	Done    *uint64 `json:"done,omitempty"`
	Total   *uint64 `json:"total,omitempty"`
	Cached  *uint64 `json:"cached,omitempty"`
	Percent *uint64 `json:"percent,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a RunActivityProgress.
func (RunActivityProgress) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a RunActivityProgress must carry.
func (RunActivityProgress) RequiredFields() []string { return nil }

// RunActivityContentBlock mirrors the RunActivityContentBlock schema shape.
type RunActivityContentBlock struct {
	Format  string `json:"format"`
	Label   string `json:"label,omitempty"`
	Content string `json:"content"`
}

// FixedFields lists the keys whose value the schema fixes for a RunActivityContentBlock.
func (RunActivityContentBlock) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a RunActivityContentBlock must carry.
func (RunActivityContentBlock) RequiredFields() []string { return []string{"format", "content"} }

// OperationEvent mirrors the OperationEvent schema shape.
type OperationEvent struct {
	ProtocolVersion     string          `json:"protocol_version"`
	HostAccess          string          `json:"host_access"`
	ExecutionContextKey string          `json:"execution_context_key"`
	RuntimeInstanceID   string          `json:"runtime_instance_id"`
	ContextViewRef      ContextViewRef  `json:"context_view_ref"`
	TenantID            string          `json:"tenant_id"`
	RegistrationID      string          `json:"registration_id"`
	AssignmentRevision  uint64          `json:"assignment_revision"`
	RunnerID            string          `json:"runner_id"`
	AgentID             string          `json:"agent_id"`
	OperationID         string          `json:"operation_id"`
	ConnectionEpoch     uint64          `json:"connection_epoch"`
	RunnerRevision      uint64          `json:"runner_revision"`
	Generation          uint64          `json:"generation"`
	ExecutionLeaseID    string          `json:"execution_lease_id"`
	WorkspaceGrantID    string          `json:"workspace_grant_id"`
	RuntimeType         string          `json:"runtime_type"`
	Type                string          `json:"type"`
	Seq                 uint64          `json:"seq"`
	Event               json.RawMessage `json:"event"`
}

// FixedFields lists the keys whose value the schema fixes for a OperationEvent.
func (OperationEvent) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "host_access": "trusted", "type": "operation.event"}
}

// RequiredFields lists the keys a OperationEvent must carry.
func (OperationEvent) RequiredFields() []string {
	return []string{"protocol_version", "host_access", "execution_context_key", "runtime_instance_id", "context_view_ref", "tenant_id", "registration_id", "assignment_revision", "runner_id", "agent_id", "operation_id", "connection_epoch", "runner_revision", "generation", "execution_lease_id", "workspace_grant_id", "runtime_type", "type", "seq", "event"}
}

// OperationInputAck mirrors the OperationInputAck schema shape.
type OperationInputAck struct {
	ProtocolVersion     string         `json:"protocol_version"`
	HostAccess          string         `json:"host_access"`
	ExecutionContextKey string         `json:"execution_context_key"`
	RuntimeInstanceID   string         `json:"runtime_instance_id"`
	ContextViewRef      ContextViewRef `json:"context_view_ref"`
	TenantID            string         `json:"tenant_id"`
	RegistrationID      string         `json:"registration_id"`
	AssignmentRevision  uint64         `json:"assignment_revision"`
	RunnerID            string         `json:"runner_id"`
	AgentID             string         `json:"agent_id"`
	OperationID         string         `json:"operation_id"`
	ConnectionEpoch     uint64         `json:"connection_epoch"`
	RunnerRevision      uint64         `json:"runner_revision"`
	Generation          uint64         `json:"generation"`
	ExecutionLeaseID    string         `json:"execution_lease_id"`
	WorkspaceGrantID    string         `json:"workspace_grant_id"`
	RuntimeType         string         `json:"runtime_type"`
	Type                string         `json:"type"`
	Seq                 uint64         `json:"seq"`
	CommandID           string         `json:"command_id"`
	TurnID              string         `json:"turn_id"`
	Outcome             string         `json:"outcome"`
}

// FixedFields lists the keys whose value the schema fixes for a OperationInputAck.
func (OperationInputAck) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "host_access": "trusted", "type": "operation.input_result", "outcome": "accepted"}
}

// RequiredFields lists the keys a OperationInputAck must carry.
func (OperationInputAck) RequiredFields() []string {
	return []string{"protocol_version", "host_access", "execution_context_key", "runtime_instance_id", "context_view_ref", "tenant_id", "registration_id", "assignment_revision", "runner_id", "agent_id", "operation_id", "connection_epoch", "runner_revision", "generation", "execution_lease_id", "workspace_grant_id", "runtime_type", "type", "seq", "command_id", "turn_id", "outcome"}
}

// OperationInputClosed mirrors the OperationInputClosed schema shape.
type OperationInputClosed struct {
	ProtocolVersion     string         `json:"protocol_version"`
	HostAccess          string         `json:"host_access"`
	ExecutionContextKey string         `json:"execution_context_key"`
	RuntimeInstanceID   string         `json:"runtime_instance_id"`
	ContextViewRef      ContextViewRef `json:"context_view_ref"`
	TenantID            string         `json:"tenant_id"`
	RegistrationID      string         `json:"registration_id"`
	AssignmentRevision  uint64         `json:"assignment_revision"`
	RunnerID            string         `json:"runner_id"`
	AgentID             string         `json:"agent_id"`
	OperationID         string         `json:"operation_id"`
	ConnectionEpoch     uint64         `json:"connection_epoch"`
	RunnerRevision      uint64         `json:"runner_revision"`
	Generation          uint64         `json:"generation"`
	ExecutionLeaseID    string         `json:"execution_lease_id"`
	WorkspaceGrantID    string         `json:"workspace_grant_id"`
	RuntimeType         string         `json:"runtime_type"`
	Type                string         `json:"type"`
	CommandID           string         `json:"command_id"`
	ExpectedTurnID      string         `json:"expected_turn_id"`
	Effect              string         `json:"effect"`
	Outcome             string         `json:"outcome"`
}

// FixedFields lists the keys whose value the schema fixes for a OperationInputClosed.
func (OperationInputClosed) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "host_access": "trusted", "type": "operation.input_result", "outcome": "closed"}
}

// RequiredFields lists the keys a OperationInputClosed must carry.
func (OperationInputClosed) RequiredFields() []string {
	return []string{"protocol_version", "host_access", "execution_context_key", "runtime_instance_id", "context_view_ref", "tenant_id", "registration_id", "assignment_revision", "runner_id", "agent_id", "operation_id", "connection_epoch", "runner_revision", "generation", "execution_lease_id", "workspace_grant_id", "runtime_type", "type", "command_id", "expected_turn_id", "effect", "outcome"}
}

// OperationInputRejected mirrors the OperationInputRejected schema shape.
type OperationInputRejected struct {
	ProtocolVersion     string         `json:"protocol_version"`
	HostAccess          string         `json:"host_access"`
	ExecutionContextKey string         `json:"execution_context_key"`
	RuntimeInstanceID   string         `json:"runtime_instance_id"`
	ContextViewRef      ContextViewRef `json:"context_view_ref"`
	TenantID            string         `json:"tenant_id"`
	RegistrationID      string         `json:"registration_id"`
	AssignmentRevision  uint64         `json:"assignment_revision"`
	RunnerID            string         `json:"runner_id"`
	AgentID             string         `json:"agent_id"`
	OperationID         string         `json:"operation_id"`
	ConnectionEpoch     uint64         `json:"connection_epoch"`
	RunnerRevision      uint64         `json:"runner_revision"`
	Generation          uint64         `json:"generation"`
	ExecutionLeaseID    string         `json:"execution_lease_id"`
	WorkspaceGrantID    string         `json:"workspace_grant_id"`
	RuntimeType         string         `json:"runtime_type"`
	Type                string         `json:"type"`
	Seq                 uint64         `json:"seq"`
	CommandID           string         `json:"command_id"`
	ExpectedTurnID      string         `json:"expected_turn_id"`
	ActualTurnID        string         `json:"actual_turn_id,omitempty"`
	Effect              string         `json:"effect"`
	Reason              string         `json:"reason"`
	Message             string         `json:"message"`
	Outcome             string         `json:"outcome"`
}

// FixedFields lists the keys whose value the schema fixes for a OperationInputRejected.
func (OperationInputRejected) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "host_access": "trusted", "type": "operation.input_result", "outcome": "rejected"}
}

// RequiredFields lists the keys a OperationInputRejected must carry.
func (OperationInputRejected) RequiredFields() []string {
	return []string{"protocol_version", "host_access", "execution_context_key", "runtime_instance_id", "context_view_ref", "tenant_id", "registration_id", "assignment_revision", "runner_id", "agent_id", "operation_id", "connection_epoch", "runner_revision", "generation", "execution_lease_id", "workspace_grant_id", "runtime_type", "type", "seq", "command_id", "expected_turn_id", "effect", "reason", "message", "outcome"}
}

// RunUsageItem mirrors the RunUsageItem schema shape.
type RunUsageItem struct {
	Input                   uint64          `json:"input"`
	CacheRead               uint64          `json:"cache_read"`
	CacheWrite              uint64          `json:"cache_write"`
	Output                  uint64          `json:"output"`
	Reasoning               *uint64         `json:"reasoning,omitempty"`
	Model                   string          `json:"model"`
	Provider                string          `json:"provider"`
	Last                    *RunTokenCounts `json:"last,omitempty"`
	CompactionCount         *uint64         `json:"compaction_count,omitempty"`
	CompactionPreTokens     *uint64         `json:"compaction_pre_tokens,omitempty"`
	CompactionPostTokens    *uint64         `json:"compaction_post_tokens,omitempty"`
	CompactionFallbackModel string          `json:"compaction_fallback_model,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a RunUsageItem.
func (RunUsageItem) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a RunUsageItem must carry.
func (RunUsageItem) RequiredFields() []string {
	return []string{"input", "cache_read", "cache_write", "output", "model", "provider"}
}

// RunResult mirrors the RunResult schema shape.
type RunResult struct {
	Type                string                   `json:"type"`
	FinalResponse       string                   `json:"final_response"`
	Session             json.RawMessage          `json:"session"`
	NativeResume        *NativeResumeMeasurement `json:"native_resume,omitempty"`
	PrepareNativeResume *NativeResumeMeasurement `json:"prepare_native_resume,omitempty"`
	Usage               []RunUsageItem           `json:"usage,omitempty"`
	WorktreeSummary     *WorktreeSummary         `json:"worktree_summary,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a RunResult.
func (RunResult) FixedFields() map[string]string { return map[string]string{"type": "run"} }

// RequiredFields lists the keys a RunResult must carry.
func (RunResult) RequiredFields() []string { return []string{"type", "final_response", "session"} }

// OperationCompleted mirrors the OperationCompleted schema shape.
type OperationCompleted struct {
	ProtocolVersion     string          `json:"protocol_version"`
	HostAccess          string          `json:"host_access"`
	ExecutionContextKey string          `json:"execution_context_key"`
	RuntimeInstanceID   string          `json:"runtime_instance_id"`
	ContextViewRef      ContextViewRef  `json:"context_view_ref"`
	TenantID            string          `json:"tenant_id"`
	RegistrationID      string          `json:"registration_id"`
	AssignmentRevision  uint64          `json:"assignment_revision"`
	RunnerID            string          `json:"runner_id"`
	AgentID             string          `json:"agent_id"`
	OperationID         string          `json:"operation_id"`
	ConnectionEpoch     uint64          `json:"connection_epoch"`
	RunnerRevision      uint64          `json:"runner_revision"`
	Generation          uint64          `json:"generation"`
	ExecutionLeaseID    string          `json:"execution_lease_id"`
	WorkspaceGrantID    string          `json:"workspace_grant_id"`
	RuntimeType         string          `json:"runtime_type"`
	Type                string          `json:"type"`
	Seq                 uint64          `json:"seq"`
	Result              json.RawMessage `json:"result"`
}

// FixedFields lists the keys whose value the schema fixes for a OperationCompleted.
func (OperationCompleted) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "host_access": "trusted", "type": "operation.completed"}
}

// RequiredFields lists the keys a OperationCompleted must carry.
func (OperationCompleted) RequiredFields() []string {
	return []string{"protocol_version", "host_access", "execution_context_key", "runtime_instance_id", "context_view_ref", "tenant_id", "registration_id", "assignment_revision", "runner_id", "agent_id", "operation_id", "connection_epoch", "runner_revision", "generation", "execution_lease_id", "workspace_grant_id", "runtime_type", "type", "seq", "result"}
}

// RuntimeExecutionFailure mirrors the RuntimeExecutionFailure schema shape.
type RuntimeExecutionFailure struct {
	Code                     string `json:"code"`
	RuntimeType              string `json:"runtime_type"`
	RuntimeVersion           string `json:"runtime_version,omitempty"`
	Detail                   string `json:"detail,omitempty"`
	QuotaResetsAt            string `json:"quota_resets_at,omitempty"`
	ProfileID                string `json:"profile_id,omitempty"`
	AccountEmail             string `json:"account_email,omitempty"`
	ExecutableOverride       string `json:"executable_override,omitempty"`
	ExecutableOverrideSource string `json:"executable_override_source,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a RuntimeExecutionFailure.
func (RuntimeExecutionFailure) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a RuntimeExecutionFailure must carry.
func (RuntimeExecutionFailure) RequiredFields() []string { return []string{"code", "runtime_type"} }

// RuntimeFailureDiagnostics mirrors the RuntimeFailureDiagnostics schema shape.
type RuntimeFailureDiagnostics struct {
	ExitCode   *int64  `json:"exitCode,omitempty"`
	Signal     string  `json:"signal,omitempty"`
	Code       string  `json:"code,omitempty"`
	StatusCode *uint64 `json:"statusCode,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a RuntimeFailureDiagnostics.
func (RuntimeFailureDiagnostics) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a RuntimeFailureDiagnostics must carry.
func (RuntimeFailureDiagnostics) RequiredFields() []string { return nil }

// OperationFailedError mirrors the OperationFailedError schema shape.
type OperationFailedError struct {
	Code        string                     `json:"code"`
	Message     string                     `json:"message"`
	Retryable   bool                       `json:"retryable"`
	Failure     *RuntimeExecutionFailure   `json:"failure,omitempty"`
	Diagnostics *RuntimeFailureDiagnostics `json:"diagnostics,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a OperationFailedError.
func (OperationFailedError) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a OperationFailedError must carry.
func (OperationFailedError) RequiredFields() []string {
	return []string{"code", "message", "retryable"}
}

// OperationFailed mirrors the OperationFailed schema shape.
type OperationFailed struct {
	ProtocolVersion     string                   `json:"protocol_version"`
	HostAccess          string                   `json:"host_access"`
	ExecutionContextKey string                   `json:"execution_context_key"`
	RuntimeInstanceID   string                   `json:"runtime_instance_id"`
	ContextViewRef      ContextViewRef           `json:"context_view_ref"`
	TenantID            string                   `json:"tenant_id"`
	RegistrationID      string                   `json:"registration_id"`
	AssignmentRevision  uint64                   `json:"assignment_revision"`
	RunnerID            string                   `json:"runner_id"`
	AgentID             string                   `json:"agent_id"`
	OperationID         string                   `json:"operation_id"`
	ConnectionEpoch     uint64                   `json:"connection_epoch"`
	RunnerRevision      uint64                   `json:"runner_revision"`
	Generation          uint64                   `json:"generation"`
	ExecutionLeaseID    string                   `json:"execution_lease_id"`
	WorkspaceGrantID    string                   `json:"workspace_grant_id"`
	RuntimeType         string                   `json:"runtime_type"`
	NativeResume        *NativeResumeMeasurement `json:"native_resume,omitempty"`
	PrepareNativeResume *NativeResumeMeasurement `json:"prepare_native_resume,omitempty"`
	Usage               []RunUsageItem           `json:"usage,omitempty"`
	Type                string                   `json:"type"`
	Seq                 uint64                   `json:"seq"`
	Stage               string                   `json:"stage,omitempty"`
	Error               OperationFailedError     `json:"error"`
}

// FixedFields lists the keys whose value the schema fixes for a OperationFailed.
func (OperationFailed) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "host_access": "trusted", "type": "operation.failed"}
}

// RequiredFields lists the keys a OperationFailed must carry.
func (OperationFailed) RequiredFields() []string {
	return []string{"protocol_version", "host_access", "execution_context_key", "runtime_instance_id", "context_view_ref", "tenant_id", "registration_id", "assignment_revision", "runner_id", "agent_id", "operation_id", "connection_epoch", "runner_revision", "generation", "execution_lease_id", "workspace_grant_id", "runtime_type", "type", "seq", "error"}
}

// OperationCancelled mirrors the OperationCancelled schema shape.
type OperationCancelled struct {
	ProtocolVersion     string                   `json:"protocol_version"`
	HostAccess          string                   `json:"host_access"`
	ExecutionContextKey string                   `json:"execution_context_key"`
	RuntimeInstanceID   string                   `json:"runtime_instance_id"`
	ContextViewRef      ContextViewRef           `json:"context_view_ref"`
	TenantID            string                   `json:"tenant_id"`
	RegistrationID      string                   `json:"registration_id"`
	AssignmentRevision  uint64                   `json:"assignment_revision"`
	RunnerID            string                   `json:"runner_id"`
	AgentID             string                   `json:"agent_id"`
	OperationID         string                   `json:"operation_id"`
	ConnectionEpoch     uint64                   `json:"connection_epoch"`
	RunnerRevision      uint64                   `json:"runner_revision"`
	Generation          uint64                   `json:"generation"`
	ExecutionLeaseID    string                   `json:"execution_lease_id"`
	WorkspaceGrantID    string                   `json:"workspace_grant_id"`
	RuntimeType         string                   `json:"runtime_type"`
	NativeResume        *NativeResumeMeasurement `json:"native_resume,omitempty"`
	PrepareNativeResume *NativeResumeMeasurement `json:"prepare_native_resume,omitempty"`
	Usage               []RunUsageItem           `json:"usage,omitempty"`
	Type                string                   `json:"type"`
	Seq                 uint64                   `json:"seq"`
	Reason              string                   `json:"reason"`
}

// FixedFields lists the keys whose value the schema fixes for a OperationCancelled.
func (OperationCancelled) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "host_access": "trusted", "type": "operation.cancelled"}
}

// RequiredFields lists the keys a OperationCancelled must carry.
func (OperationCancelled) RequiredFields() []string {
	return []string{"protocol_version", "host_access", "execution_context_key", "runtime_instance_id", "context_view_ref", "tenant_id", "registration_id", "assignment_revision", "runner_id", "agent_id", "operation_id", "connection_epoch", "runner_revision", "generation", "execution_lease_id", "workspace_grant_id", "runtime_type", "type", "seq", "reason"}
}

// ComputerToolCall mirrors the ComputerToolCall schema shape.
type ComputerToolCall struct {
	Type            string          `json:"type"`
	ProtocolVersion string          `json:"protocol_version"`
	CommandID       string          `json:"command_id"`
	RunnerID        string          `json:"runner_id"`
	ConnectionEpoch uint64          `json:"connection_epoch"`
	TenantID        string          `json:"tenant_id"`
	OwnerActorID    string          `json:"owner_actor_id"`
	AgentID         string          `json:"agent_id"`
	ToolSessionID   string          `json:"tool_session_id"`
	Server          string          `json:"server"`
	ToolName        string          `json:"tool_name"`
	Arguments       json.RawMessage `json:"arguments"`
	DeadlineMs      uint64          `json:"deadline_ms"`
	Kind            string          `json:"kind"`
}

// FixedFields lists the keys whose value the schema fixes for a ComputerToolCall.
func (ComputerToolCall) FixedFields() map[string]string {
	return map[string]string{"type": "execute", "protocol_version": "2", "kind": "computer_tool"}
}

// RequiredFields lists the keys a ComputerToolCall must carry.
func (ComputerToolCall) RequiredFields() []string {
	return []string{"type", "protocol_version", "command_id", "runner_id", "connection_epoch", "tenant_id", "owner_actor_id", "agent_id", "tool_session_id", "server", "tool_name", "arguments", "deadline_ms", "kind"}
}

// ComputerToolResult mirrors the ComputerToolResult schema shape.
type ComputerToolResult struct {
	Type            string          `json:"type"`
	ProtocolVersion string          `json:"protocol_version"`
	CommandID       string          `json:"command_id"`
	RunnerID        string          `json:"runner_id"`
	ConnectionEpoch uint64          `json:"connection_epoch"`
	TenantID        string          `json:"tenant_id"`
	OwnerActorID    string          `json:"owner_actor_id"`
	AgentID         string          `json:"agent_id"`
	Result          json.RawMessage `json:"result"`
	Kind            string          `json:"kind"`
}

// FixedFields lists the keys whose value the schema fixes for a ComputerToolResult.
func (ComputerToolResult) FixedFields() map[string]string {
	return map[string]string{"type": "executed", "protocol_version": "2", "kind": "computer_tool"}
}

// RequiredFields lists the keys a ComputerToolResult must carry.
func (ComputerToolResult) RequiredFields() []string {
	return []string{"type", "protocol_version", "command_id", "runner_id", "connection_epoch", "tenant_id", "owner_actor_id", "agent_id", "result", "kind"}
}

// PluginChannelRequest mirrors the PluginChannelRequest schema shape.
type PluginChannelRequest struct {
	ChannelID  string `json:"channel_id"`
	Method     string `json:"method"`
	Session    string `json:"session"`
	Peer       string `json:"peer,omitempty"`
	Cursor     string `json:"cursor,omitempty"`
	Text       string `json:"text,omitempty"`
	DeliveryID string `json:"delivery_id,omitempty"`
	VerifyCode string `json:"verify_code,omitempty"`
	Language   string `json:"language,omitempty"`
	Filename   string `json:"filename,omitempty"`
	MediaType  string `json:"media_type,omitempty"`
	DataBase64 string `json:"data_base64,omitempty"`
	DataSHA256 string `json:"data_sha256,omitempty"`
	Active     *bool  `json:"active,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a PluginChannelRequest.
func (PluginChannelRequest) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a PluginChannelRequest must carry.
func (PluginChannelRequest) RequiredFields() []string {
	return []string{"channel_id", "method", "session"}
}

// PluginEnvEntry mirrors the PluginEnvEntry schema shape.
type PluginEnvEntry struct {
	Key   string `json:"key"`
	Value string `json:"value"`
}

// FixedFields lists the keys whose value the schema fixes for a PluginEnvEntry.
func (PluginEnvEntry) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a PluginEnvEntry must carry.
func (PluginEnvEntry) RequiredFields() []string { return []string{"key", "value"} }

// CapabilityPlugin mirrors the CapabilityPlugin schema shape.
type CapabilityPlugin struct {
	ProtocolVersion     string                `json:"protocol_version"`
	CommandID           string                `json:"command_id"`
	RunnerID            string                `json:"runner_id"`
	TenantID            string                `json:"tenant_id"`
	OwnerActorID        string                `json:"owner_actor_id"`
	ConnectionEpoch     uint64                `json:"connection_epoch"`
	ExpiresAt           string                `json:"expires_at"`
	Type                string                `json:"type"`
	Kind                string                `json:"kind"`
	Action              string                `json:"action"`
	Fingerprint         string                `json:"fingerprint,omitempty"`
	ChannelRequest      *PluginChannelRequest `json:"channel_request,omitempty"`
	PluginID            string                `json:"plugin_id"`
	DisconnectConnector string                `json:"disconnect_connector,omitempty"`
	AuthorizeConnector  string                `json:"authorize_connector,omitempty"`
	SignIn              *bool                 `json:"sign_in,omitempty"`
	Install             *bool                 `json:"install,omitempty"`
	Enabled             *bool                 `json:"enabled,omitempty"`
	AllowUnverified     *bool                 `json:"allow_unverified,omitempty"`
	Uninstall           *bool                 `json:"uninstall,omitempty"`
	EnvEntries          []PluginEnvEntry      `json:"env_entries,omitempty"`
	ClearEnvKeys        []string              `json:"clear_env_keys,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityPlugin.
func (CapabilityPlugin) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "execute", "kind": "local_plugin"}
}

// RequiredFields lists the keys a CapabilityPlugin must carry.
func (CapabilityPlugin) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "action", "plugin_id"}
}

// CapabilityPluginFailed mirrors the CapabilityPluginFailed schema shape.
type CapabilityPluginFailed struct {
	ProtocolVersion string           `json:"protocol_version"`
	CommandID       string           `json:"command_id"`
	RunnerID        string           `json:"runner_id"`
	TenantID        string           `json:"tenant_id"`
	OwnerActorID    string           `json:"owner_actor_id"`
	ConnectionEpoch uint64           `json:"connection_epoch"`
	ExpiresAt       string           `json:"expires_at"`
	Type            string           `json:"type"`
	Kind            string           `json:"kind"`
	Action          string           `json:"action"`
	Error           AgentRunnerError `json:"error"`
	Outcome         string           `json:"outcome"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityPluginFailed.
func (CapabilityPluginFailed) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "executed", "kind": "local_plugin", "outcome": "failed"}
}

// RequiredFields lists the keys a CapabilityPluginFailed must carry.
func (CapabilityPluginFailed) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "action", "error", "outcome"}
}

// PluginPairingOption mirrors the PluginPairingOption schema shape.
type PluginPairingOption struct {
	Value        string          `json:"value"`
	Label        string          `json:"label"`
	Translations json.RawMessage `json:"translations,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a PluginPairingOption.
func (PluginPairingOption) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a PluginPairingOption must carry.
func (PluginPairingOption) RequiredFields() []string { return []string{"value", "label"} }

// PluginPairingComponent mirrors the PluginPairingComponent schema shape.
type PluginPairingComponent struct {
	Type         string                `json:"type"`
	Value        string                `json:"value,omitempty"`
	Label        string                `json:"label,omitempty"`
	Translations json.RawMessage       `json:"translations,omitempty"`
	Tone         string                `json:"tone,omitempty"`
	Secret       *bool                 `json:"secret,omitempty"`
	Options      []PluginPairingOption `json:"options,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a PluginPairingComponent.
func (PluginPairingComponent) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a PluginPairingComponent must carry.
func (PluginPairingComponent) RequiredFields() []string { return []string{"type"} }

// PluginChannelChallenge mirrors the PluginChannelChallenge schema shape.
type PluginChannelChallenge struct {
	Type       string                   `json:"type"`
	Value      string                   `json:"value,omitempty"`
	Components []PluginPairingComponent `json:"components,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a PluginChannelChallenge.
func (PluginChannelChallenge) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a PluginChannelChallenge must carry.
func (PluginChannelChallenge) RequiredFields() []string { return []string{"type"} }

// PluginChannelResult mirrors the PluginChannelResult schema shape.
type PluginChannelResult struct {
	State      string                  `json:"state"`
	Qr         string                  `json:"qr,omitempty"`
	Peer       string                  `json:"peer,omitempty"`
	Account    string                  `json:"account,omitempty"`
	Cursor     string                  `json:"cursor,omitempty"`
	ExternalID string                  `json:"external_id,omitempty"`
	Text       string                  `json:"text,omitempty"`
	Filename   string                  `json:"filename,omitempty"`
	MediaType  string                  `json:"media_type,omitempty"`
	DataBase64 string                  `json:"data_base64,omitempty"`
	Challenge  *PluginChannelChallenge `json:"challenge,omitempty"`
}

// FixedFields lists the keys whose value the schema fixes for a PluginChannelResult.
func (PluginChannelResult) FixedFields() map[string]string { return nil }

// RequiredFields lists the keys a PluginChannelResult must carry.
func (PluginChannelResult) RequiredFields() []string { return []string{"state"} }

// CapabilityPluginSucceeded mirrors the CapabilityPluginSucceeded schema shape.
type CapabilityPluginSucceeded struct {
	ProtocolVersion string               `json:"protocol_version"`
	CommandID       string               `json:"command_id"`
	RunnerID        string               `json:"runner_id"`
	TenantID        string               `json:"tenant_id"`
	OwnerActorID    string               `json:"owner_actor_id"`
	ConnectionEpoch uint64               `json:"connection_epoch"`
	ExpiresAt       string               `json:"expires_at"`
	Type            string               `json:"type"`
	Kind            string               `json:"kind"`
	Action          string               `json:"action"`
	Outcome         string               `json:"outcome"`
	ChannelResult   *PluginChannelResult `json:"channel_result,omitempty"`
	Plugin          PluginDiagnostic     `json:"plugin"`
}

// FixedFields lists the keys whose value the schema fixes for a CapabilityPluginSucceeded.
func (CapabilityPluginSucceeded) FixedFields() map[string]string {
	return map[string]string{"protocol_version": "2", "type": "executed", "kind": "local_plugin", "outcome": "succeeded"}
}

// RequiredFields lists the keys a CapabilityPluginSucceeded must carry.
func (CapabilityPluginSucceeded) RequiredFields() []string {
	return []string{"protocol_version", "command_id", "runner_id", "tenant_id", "owner_actor_id", "connection_epoch", "expires_at", "type", "kind", "action", "outcome", "plugin"}
}

// Shape is a generated message shape.
type Shape interface {
	RequiredFields() []string
	FixedFields() map[string]string
}

// Decode reads data into value, rejecting unknown and missing top-level keys
// and top-level values other than the ones the schema fixes.
func Decode(data []byte, value Shape) error {
	var keys map[string]json.RawMessage
	if err := json.Unmarshal(data, &keys); err != nil {
		return err
	}
	for _, key := range value.RequiredFields() {
		if raw, ok := keys[key]; !ok || string(raw) == "null" {
			return fmt.Errorf("%T requires %s", value, key)
		}
	}
	for key, want := range value.FixedFields() {
		var got string
		if raw, ok := keys[key]; ok && (json.Unmarshal(raw, &got) != nil || got != want) {
			return fmt.Errorf("%T requires %s %q", value, key, want)
		}
	}
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	return decoder.Decode(value)
}

// Discriminate names the shape of a frame among messages.
func Discriminate(data []byte, messages []Message) (Message, error) {
	var head map[string]json.RawMessage
	if err := json.Unmarshal(data, &head); err != nil {
		return Message{}, err
	}
	var frameType string
	if err := json.Unmarshal(head["type"], &frameType); err != nil {
		return Message{}, fmt.Errorf("frame type: %w", err)
	}
	for _, message := range messages {
		if message.Type != frameType {
			continue
		}
		matched := true
		for key, want := range message.Match {
			var value string
			if json.Unmarshal(head[key], &value) != nil || value != want {
				matched = false
			}
		}
		if matched {
			return message, nil
		}
	}
	return Message{}, fmt.Errorf("unknown Runner Gateway frame type %q", frameType)
}
