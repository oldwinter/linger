package daemon

import (
	"context"
	"errors"
	"log/slog"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/mcpproxy"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
)

func (d *Daemon) operationMCPProxies(ctx context.Context, command protocol.Command, spec provider.OperationSpec, prepared *preparedOperation) (*mcpproxy.Set, error) {
	if isReadOnlySweepOperation(spec) {
		return nil, nil
	}
	proxies, err := d.claimPreparedOperation(ctx, command, spec, prepared)
	if err != nil || proxies != nil || (spec.MCPRelays == nil && d.localTools == nil && (d.localVaults == nil || len(spec.LocalVaultIDs) == 0) && !d.hasActivePluginConnectors()) {
		return proxies, err
	}
	return d.openOperationMCP(ctx, spec, mcpproxy.OperationIdentity{
		OperationID: command.OperationID, ExecutionLeaseID: command.ExecutionLeaseID, RuntimeType: spec.Provider, ContextWindow: spec.ContextWindow,
		BeforeRequest: func(requestCtx context.Context) error {
			if d.Reconciled() {
				return requestCtx.Err()
			}
			ticker := time.NewTicker(100 * time.Millisecond)
			defer ticker.Stop()
			for !d.Reconciled() {
				select {
				case <-requestCtx.Done():
					return requestCtx.Err()
				case <-ticker.C:
				}
			}
			return requestCtx.Err()
		},
	})
}

func (d *Daemon) attachUIAdvisor(spec *provider.OperationSpec) {
	if spec == nil || spec.UIAdvisor != nil {
		return
	}
	baseSpec := *spec
	spec.UIAdvisor = func(advCtx context.Context, instructions, input string) (string, error) {
		return d.invokeUIAdvisor(advCtx, baseSpec, instructions, input)
	}
}

func (d *Daemon) openOperationMCP(ctx context.Context, spec provider.OperationSpec, identity mcpproxy.OperationIdentity) (*mcpproxy.Set, error) {
	if identity.OutputSpillDir == "" {
		identity.OutputSpillDir = mcpproxy.OperationSpillDir(
			spec.ContextWorkspaceDir(),
			".mcp-outputs",
			identity.OperationID+":"+identity.ExecutionLeaseID,
		)
	}
	if identity.BaselineStore == nil && d.mcpToolsBaseline != nil {
		identity.BaselineStore = d.mcpToolsBaseline
	}
	proxies, err := d.openMCPProxies(ctx, d.rewriteLoopbackMCPRelays(spec.MCPRelays), identity)
	if err != nil {
		return nil, err
	}
	if d.localTools != nil {
		d.attachUIAdvisor(&spec)
		if err := d.localTools.Bind(ctx, spec, identity, proxies); err != nil {
			return nil, errors.Join(err, proxies.Close())
		}
		if err := d.localTools.BindUI(ctx, spec, identity, proxies); err != nil {
			return nil, errors.Join(err, proxies.Close())
		}
	}
	if d.localVaults != nil && len(spec.LocalVaultIDs) > 0 {
		if err := d.localVaults.BindOperation(ctx, spec.TenantID, spec.OwnerActorID, spec.LocalVaultIDs, proxies); err != nil {
			return nil, errors.Join(err, proxies.Close())
		}
	}
	if binder, ok := d.localPlugin.(pluginConnectorBinder); ok && binder.HasActiveConnectors() {
		if err := binder.BindMCPConnectors(ctx, identity, proxies); err != nil {
			return nil, errors.Join(err, proxies.Close())
		}
	}
	return proxies, nil
}

// An accepted Operation owns its preparation and Context slot even before the
// provider starts. MCP preparation runs here, off the admission lock, so a slow
// tool catalog cannot delay accepted or other Contexts' admissions.
func (d *Daemon) startAcceptedOperation(ctx context.Context, command protocol.Command, spec provider.OperationSpec, prepared *preparedOperation, acceptedRevision uint64, modelGatewayUnavailable, operationBackgroundWait bool, emit func(context.Context, protocol.Event) error) {
	// A compaction of this Context holds its process. It is canceled now, so
	// its retirement overlaps MCP preparation, and awaited before the start.
	compactions := d.cancelSessionCompacts(sessionCompactForContext(command.ExecutionContextKey), "run_start")
	mcpProxiesStartedAt := time.Now()
	proxies, err := d.operationMCPProxies(ctx, command, spec, prepared)
	mcpProxiesFailed := err != nil
	mcpProxiesMs := time.Since(mcpProxiesStartedAt).Milliseconds()
	if prepared != nil {
		spec.PrepareNativeResume = prepared.resumeMeasurement()
	}
	var gatewayMs, localModelMs, compactWaitMs, providerJoinMs, startMs int64
	var failureCode, publicDetail string
	var modelLoadFailed, retryableFailure bool
	if err == nil {
		// Off the admission lock: a gateway that must be mounted again
		// probes the endpoint first.
		gatewayStartedAt := time.Now()
		failureCode, err = d.ensureModelGateway(ctx, spec.Provider, spec.Model, modelGatewayUnavailable)
		gatewayMs = time.Since(gatewayStartedAt).Milliseconds()
	}
	var pinnedLocalModel string
	if err == nil {
		if d.localModelLoadingStatus.Load() && d.willLoadLocalModel(spec.Provider, spec.Model) {
			_ = emit(ctx, protocol.Event{
				Type:    protocol.EventOperationEvent,
				SentAt:  time.Now().UTC(),
				Payload: mustJSON(map[string]any{"type": "status.changed", "status": "queued", "stage": "loading_local_model"}),
			})
		}
		localModelStartedAt := time.Now()
		var releaseLocalModel func()
		pinnedLocalModel, releaseLocalModel, failureCode, err = d.ensureAndAcquireLocalModelUse(ctx, spec.Provider, spec.Model)
		modelLoadFailed = err != nil && failureCode != ""
		if err != nil {
			if arbCode, retryable, isArb := localmodels.IsMemoryArbiterError(err); isArb {
				retryableFailure = retryable
				publicDetail = localmodels.MemoryArbiterSafeMessage(arbCode)
			}
		}
		localModelMs = time.Since(localModelStartedAt).Milliseconds()
		if err == nil {
			d.activeMu.Lock()
			if active := d.activeOperations[command.OperationID]; active != nil {
				active.releaseLocalModel = releaseLocalModel
			} else {
				releaseLocalModel()
			}
			d.activeMu.Unlock()
		}
	}
	joinProvider := func() {
		joinStartedAt := time.Now()
		d.joinProviderPrepare(ctx, command)
		providerJoinMs += time.Since(joinStartedAt).Milliseconds()
	}
	logTiming := func(outcome string) {
		slog.Info("runner.operation.start_timing", "operation_id", command.OperationID, "kind", command.OperationKind,
			"prepared", prepared != nil, "mcp_proxies_ms", mcpProxiesMs, "model_gateway_ms", gatewayMs, "local_model_ms", localModelMs, "compact_wait_ms", compactWaitMs,
			"provider_join_ms", providerJoinMs, "start_ms", startMs, "outcome", outcome)
	}
	if err == nil {
		waitStartedAt := time.Now()
		waitSessionCompacts(ctx, compactions)
		compactWaitMs = time.Since(waitStartedAt).Milliseconds()
		joinProvider()
		compactionSpec := spec
		if pinnedLocalModel != "" {
			compactionSpec.Model = pinnedLocalModel
		}
		d.applyLocalModelPiProfile(&compactionSpec)
		prePinnedSystemPrompt := compactionSpec.SystemPrompt
		prePinnedStaticPrefixBytes := compactionSpec.StaticPrefixBytes
		d.applyPinnedMinimalSkills(&compactionSpec)
		d.executor.SyncPiCompactionSettings(compactionSpec)
		markWarm, coldPromptTokens := d.inspectPiSessionCache(ctx, compactionSpec)
		// Admission authority may have changed while MCP was preparing. Serialize
		// the final check with local stop and Context/Registration publication.
		// A provider prepare admitted meanwhile holds the Codex home claim, so
		// wait for it and recheck under the same lock that Start runs under.
		for {
			d.admissionMu.Lock()
			if ctx.Err() != nil || !d.providerPrepareInFlight(command.ExecutionContextKey) {
				break
			}
			d.admissionMu.Unlock()
			joinProvider()
		}
		if err = ctx.Err(); err == nil && prepared != nil {
			// Only prepared starts were admitted against a local assignment record.
			err = d.validatePendingAssignment(ctx, command)
		}
		// A prepared start rechecks its preparation-time authority. Any other
		// start was resolved at acceptance; it resolves again only when a
		// Registration or Agent Runner command ran since then.
		var binding localmodels.PiModelBinding
		resolved := false
		if err == nil && (prepared != nil || d.authorityRevision != acceptedRevision) {
			currentCommand := command
			var current provider.OperationSpec
			current, err = d.operationResolver.Resolve(ctx, currentCommand, currentCommand.Payload)
			if err == nil {
				// Apply local-model Pi profile normalization symmetrically on both
				// sides so waking a standby local model never trips authority drift
				// regardless of whether async runtime discovery finished first.
				wantSpec := spec
				binding = d.resolvePiModel(spec.Provider, spec.Model)
				resolved = true
				applyPiBinding(&wantSpec, binding)
				gotSpec := bindOperationSpec(currentCommand, current)
				if current.Provider == spec.Provider && current.Model == spec.Model {
					applyPiBinding(&gotSpec, binding)
				} else {
					d.applyLocalModelPiProfile(&gotSpec)
				}
				want, fingerprintErr := operationPreparationFingerprint(wantSpec)
				got, currentErr := operationPreparationFingerprint(gotSpec)
				err = errors.Join(fingerprintErr, currentErr)
				if err == nil && want != got {
					err = errors.New("Operation authority changed while MCP preparation was pending")
				}
			}
		}
		var execution *provider.Execution
		if err == nil {
			err = ctx.Err()
		}
		if err == nil && d.runtimeCleanupUnconfirmed(command.RuntimeType) {
			err = errors.New(cleanupUnconfirmedMessage)
		}
		if err == nil {
			if pinnedLocalModel != "" {
				spec.Model = pinnedLocalModel
				resolved = false
			}
			if !resolved {
				binding = d.resolvePiModel(spec.Provider, spec.Model)
			}
			applyPiBinding(&spec, binding)
			d.applyLocalModelPiProfileExtras(&spec)
			spec.OnSessionStarted = markWarm
			if coldPromptTokens > coldCacheRotatePromptTokens {
				d.recordColdCacheRotatedSession(spec.ResumeSessionID)
				slog.Info("local_models.cold_cache_session_rotate", "model", spec.Model, "session_id", spec.ResumeSessionID,
					"estimated_tokens", coldPromptTokens, "threshold_tokens", coldCacheRotatePromptTokens)
				failureCode = "context_too_long"
				publicDetail = "The resumed Pi prompt exceeds 6,144 tokens with no conversation cache. Retry in a fresh session to avoid a long local model prefill."
				err = errors.New(publicDetail)
			} else if markWarm != nil && spec.ResumeSessionID == "" && spec.PreviousSession != nil {
				spec.ColdCachePreviousContext = d.consumeColdCacheRotatedSession(spec.PreviousSession.ProviderType, spec.PreviousSession.SessionID)
			}
		}
		if err == nil {
			d.reuseOrApplyPinnedMinimalSkills(&spec, compactionSpec, prePinnedSystemPrompt, prePinnedStaticPrefixBytes)
			readOnlySweep := isReadOnlySweepOperation(spec)
			if readOnlySweep {
				spec.PermissionReview = true
				spec.MCPRelays = nil
				spec.MCPConfig = nil
				spec.WithoutNativeWebTools = true
				spec.TrustedLocalMCPTools = nil
				spec.LocalEvidence = nil
				spec.LocalAllowed = nil
				spec.WaitingForHuman = nil
				spec.ResolveComputerTarget = nil
				spec.RegisterToolReviewer = wrapToolReviewerForPolicyMode(spec, nil)
			} else {
				spec.MCPConfig = proxies.Config()
				spec.TrustedLocalMCPTools = proxies.LocalToolNames()
				if proxies != nil && proxies.LocalToolsPending && spec.OperationKind == "run.start" {
					spec.Prompt = provider.WithSystemReminder(spec.Prompt, "Some local connector tools are still loading. If a required tool is missing, ask the user to retry shortly.")
				}
				spec.LocalEvidence = proxies.LocalEvidence
				spec.LocalAllowed = proxies.LocalAllowed
				spec.WaitingForHuman = proxies.WaitingForHuman
				if proxies.HasComputerTargetResolver() {
					spec.ResolveComputerTarget = proxies.ResolveComputerTarget
				}
				spec.RegisterToolReviewer = d.wrapToolReviewerForAutoReview(wrapToolReviewerForPolicyMode(spec, proxies.RegisterToolReviewer))
			}
			spec.SupportsBackgroundWait = operationBackgroundWait
			if releaser, ok := d.localTools.(backgroundWaitComputerUseReleaser); ok {
				opIdentity := mcpproxy.OperationIdentity{
					OperationID:      command.OperationID,
					ExecutionLeaseID: command.ExecutionLeaseID,
					RuntimeType:      spec.Provider,
				}
				spec.OnBackgroundWaiting = func() {
					releaser.ReleaseOperationComputerUse(opIdentity)
				}
			}
			var gwFailureCode string
			gwFailureCode, err = d.bindExternalGatewayForOperation(&spec)
			if err != nil {
				failureCode = gwFailureCode
			} else if spec.OperationKind == "run.start" && spec.Provider != "dsh" {
				spec.GitGateway, err = d.gitGateway.BindOperation(command.OperationID, command.AgentID, readOnlySweep)
				if err != nil {
					publicDetail = "Could not prepare the scoped Git gateway."
				} else if spec.GitGateway != nil {
					// Revoke even if provider teardown stalls after cancellation.
					// Executor also releases the lease on startup failure and exit.
					defer context.AfterFunc(ctx, spec.GitGateway.Release)()
				}
			}
			if err == nil {
				startedAt := time.Now()
				execution, err = d.executor.Start(ctx, spec, emit)
				startMs = time.Since(startedAt).Milliseconds()
				if errors.Is(err, provider.ErrReadOnlySweepRuntimeUnsupported) {
					failureCode = provider.ErrCodeReadOnlySweepRuntimeUnsupported
				}
			}
			if err != nil && spec.ExternalGateway != nil && spec.ExternalGateway.Release != nil {
				spec.ExternalGateway.Release()
			}
		}
		if err == nil {
			d.activeMu.Lock()
			active := d.activeOperations[command.OperationID]
			active.execution, active.mcpProxies = execution, proxies
			if spec.ExternalGateway != nil {
				active.airlockSessionID = spec.ExternalGateway.VaultSessionID
			}
			d.activeMu.Unlock()
		}
		d.admissionMu.Unlock()
		if err == nil {
			logTiming("started")
			d.awaitOperation(ctx, command, spec, proxies, emit, execution.Result)
			return
		}
	}
	logTiming("failed")
	if arbCode, retryable, isArb := localmodels.IsMemoryArbiterError(err); isArb {
		retryableFailure = retryable
		publicDetail = localmodels.MemoryArbiterSafeMessage(arbCode)
	}
	if publicDetail == "" {
		publicDetail = err.Error()
	}
	// Collect and emit any degraded MCP preflight diagnosis BEFORE closing
	// proxies and committing the terminal operation.failed event.
	d.emitPreflightMCPDiagnosis(ctx, proxies, prepared, mcpProxiesFailed, err, emit)
	err = errors.Join(err, proxies.Close())
	d.finishOperation(ctx, command, spec, provider.Result{
		Status: "failed", Error: err.Error(), FailureCode: failureCode, PublicDetail: publicDetail, ModelLoadFailed: modelLoadFailed, Retryable: retryableFailure,
		CleanupUnconfirmed: errors.Is(err, provider.ErrPreparationCleanupUnconfirmed) || errors.Is(err, mcpproxy.ErrCleanupUnconfirmed),
	})
}

func isReadOnlySweepOperation(spec provider.OperationSpec) bool {
	return permission.PolicyModeFromEnv(spec.Environment) == permission.PolicyModeReadOnlySweep
}

const (
	defaultMCPDiagnosisTimeout       = 5 * time.Second
	defaultMCPDiagnosisPostExitGrace = 1500 * time.Millisecond
)

func (d *Daemon) mcpDiagnosisWaitTimeout() time.Duration {
	if d != nil && d.mcpDiagnosisTimeout > 0 {
		return d.mcpDiagnosisTimeout
	}
	return defaultMCPDiagnosisTimeout
}

func (d *Daemon) mcpDiagnosisGracePeriod() time.Duration {
	if d != nil && d.mcpDiagnosisPostExitGrace > 0 {
		return d.mcpDiagnosisPostExitGrace
	}
	return defaultMCPDiagnosisPostExitGrace
}

func emitMCPDiagnosisEvent(ctx context.Context, summary mcpproxy.DiagnosisSummary, emit func(context.Context, protocol.Event) error) {
	if emit == nil {
		return
	}
	_ = emit(context.WithoutCancel(ctx), protocol.Event{
		Type:   protocol.EventOperationEvent,
		SentAt: time.Now().UTC(),
		Payload: mustJSON(map[string]any{
			"type":          "status.changed",
			"status":        "working",
			"mcp_diagnosis": summary,
		}),
	})
}

// observeOperationMCPReadiness diagnoses bound MCP servers off the provider
// start critical path and emits a structured, sanitized status.changed event
// so active chat rooms surface degraded MCP servers and automatically clear
// stale banners when servers recover on a healthy turn.
func (d *Daemon) observeOperationMCPReadiness(ctx context.Context, proxies *mcpproxy.Set, emit func(context.Context, protocol.Event) error) {
	if !d.mcpDiagnosis.Load() || proxies == nil || !proxies.HasServers() || emit == nil {
		return
	}
	timeoutCtx, cancel := context.WithTimeout(ctx, d.mcpDiagnosisWaitTimeout())
	defer cancel()
	summary := proxies.DiagnoseReadiness(timeoutCtx)
	if summary.Status != mcpproxy.DiagnosisStatusDegraded && ctx.Err() != nil {
		return
	}
	emitMCPDiagnosisEvent(ctx, summary, emit)
}

// collectPreflightMCPDiagnosis snapshots bounded, closed-template sanitized MCP
// failure details before preflight proxies are closed. When proxies report
// genuinely degraded servers it surfaces those servers; it synthesizes a
// fallback mcp_server diagnosis from causeErr ONLY when mcpPrepareFailed is
// true so unrelated preparation failures never emit false missing-MCP banners.
func (d *Daemon) collectPreflightMCPDiagnosis(proxies *mcpproxy.Set, causeErr error, mcpPrepareFailed bool) *mcpproxy.DiagnosisSummary {
	if proxies != nil && proxies.HasServers() {
		diagCtx, cancel := context.WithTimeout(context.Background(), d.mcpDiagnosisGracePeriod())
		defer cancel()
		summary := proxies.DiagnoseReadiness(diagCtx)
		if summary.Status == mcpproxy.DiagnosisStatusDegraded {
			return &summary
		}
	}
	if !mcpPrepareFailed || causeErr == nil || errors.Is(causeErr, context.Canceled) {
		return nil
	}
	diag := mcpproxy.ClassifyServerError("mcp_server", "MCP Server", causeErr)
	return &mcpproxy.DiagnosisSummary{
		Status:        mcpproxy.DiagnosisStatusDegraded,
		Servers:       []mcpproxy.ServerDiagnosis{diag},
		Retryable:     diag.Retryable,
		SettingsRoute: mcpproxy.DefaultSettingsRoute,
	}
}

func (d *Daemon) emitPreflightMCPDiagnosis(
	ctx context.Context,
	proxies *mcpproxy.Set,
	prepared *preparedOperation,
	mcpProxiesFailed bool,
	causeErr error,
	emit func(context.Context, protocol.Event) error,
) {
	if !d.mcpDiagnosis.Load() || emit == nil {
		return
	}
	if proxies != nil && proxies.HasServers() {
		if summary := d.collectPreflightMCPDiagnosis(proxies, nil, false); summary != nil {
			emitMCPDiagnosisEvent(ctx, *summary, emit)
			return
		}
	}
	if prepared != nil {
		if diag := prepared.diagnosis(); diag != nil {
			emitMCPDiagnosisEvent(ctx, *diag, emit)
			return
		}
	}
	if mcpProxiesFailed {
		if summary := d.collectPreflightMCPDiagnosis(nil, causeErr, true); summary != nil {
			emitMCPDiagnosisEvent(ctx, *summary, emit)
		}
	}
}

func wrapToolReviewerForPolicyMode(
	spec provider.OperationSpec,
	base func(*permission.Reviewer) (func(), error),
) func(*permission.Reviewer) (func(), error) {
	if !isReadOnlySweepOperation(spec) {
		return base
	}
	return func(reviewer *permission.Reviewer) (func(), error) {
		if reviewer == nil {
			return nil, errors.New("permission reviewer is required for read_only_sweep mode")
		}
		reviewer.Mode = permission.PolicyModeReadOnlySweep
		reviewer.Environment.PolicyMode = permission.PolicyModeReadOnlySweep
		if base != nil {
			return base(reviewer)
		}
		return func() {}, nil
	}
}

func (d *Daemon) wrapToolReviewerForAutoReview(
	base func(*permission.Reviewer) (func(), error),
) func(*permission.Reviewer) (func(), error) {
	if d == nil || d.localAiControl == nil {
		return base
	}
	autoReviewer := d.localAiControl.NewPermissionAutoReviewer()
	blockedApps := d.localAiControl.CuaBlockedAppsStore()
	if autoReviewer == nil && blockedApps == nil {
		return base
	}
	return func(reviewer *permission.Reviewer) (func(), error) {
		if reviewer != nil {
			if reviewer.BlockedComputerApps == nil && blockedApps != nil {
				reviewer.BlockedComputerApps = blockedApps
			}
			if autoReviewer != nil && reviewer.AutoReview == nil && reviewer.PolicyMode() != permission.PolicyModeReadOnlySweep {
				reviewer.AutoReview = autoReviewer
			}
		}
		if base != nil {
			return base(reviewer)
		}
		return func() {}, nil
	}
}

func (d *Daemon) validatePendingAssignment(ctx context.Context, command protocol.Command) error {
	records, err := d.assignments.List(ctx)
	if err != nil {
		return err
	}
	for _, record := range records {
		if record.TenantID != command.TenantID || record.AgentID != command.AgentID {
			continue
		}
		if record.State != "ready" || record.RunnerID != command.RunnerID || record.RegistrationID != command.RegistrationID ||
			record.AssignmentRevision != command.AssignmentRevision || record.RunnerRevision != command.RunnerRevision ||
			record.WorkspaceGrantID != command.WorkspaceGrantID {
			return errors.New("Agent Runner assignment changed while MCP preparation was pending")
		}
		return nil
	}
	return errors.New("Agent Runner assignment is unavailable after MCP preparation")
}

// Preparation remains occupied during adoption and cleanup. Count its active
// Operation only once, and do not treat this command's own future as a conflict.
func (d *Daemon) operationOccupancy(identity OperationIdentity) (count int, contextBusy bool) {
	d.activeMu.Lock()
	defer d.activeMu.Unlock()
	d.preparationMu.Lock()
	defer d.preparationMu.Unlock()
	for _, pending := range d.uncleanOperations {
		count++
		contextBusy = contextBusy || operationContextKey(pending) == operationContextKey(identity)
	}
	for _, active := range d.activeOperations {
		if !active.terminalCommitted {
			count++
			contextBusy = contextBusy || operationContextKey(active.identity) == operationContextKey(identity)
		}
	}
	for operationID, prepared := range d.preparedOperations {
		if operationID == identity.OperationID {
			continue
		}
		if active := d.activeOperations[operationID]; active != nil && !active.terminalCommitted {
			continue
		}
		count++
		contextBusy = contextBusy || operationContextKey(prepared.identity) == operationContextKey(identity)
	}
	return count, contextBusy
}
