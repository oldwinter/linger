package app

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentregistry"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/policy"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	"github.com/simplexai-labs/linger/contracts-go/nodeservicesinternal"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

// modelSourceRunStopLifetime bounds the best-effort requests that stop the
// live processes of Runs a switch ended.
const modelSourceRunStopLifetime = 10 * time.Second

// modelSourceApplyLifetime bounds an in-flight model-source switch and the
// Agent registration reconciliation that follows it. Detached from the client
// request so navigating away mid-switch cannot leave the Computer switched
// while TeamHub Agents remain stuck on the old Runtime model.
const modelSourceApplyLifetime = 190 * time.Second

// modelSourceRefusalCodes maps the Computer's and Agent Service's refusals a
// Human can act on to their public code; any other is MODEL_SOURCE_FAILED.
var modelSourceRefusalCodes = map[string]httpapi.ModelSourceErrorCode{
	"TOOL_NOT_INSTALLED":       httpapi.ModelSourceErrorCodeModelSourceUnavailable,
	"MODEL_SOURCE_UNAVAILABLE": httpapi.ModelSourceErrorCodeModelSourceUnavailable,
	"MODEL_SOURCE_UNSUPPORTED": httpapi.ModelSourceErrorCodeModelSourceUnavailable,
	"RUNTIME_NOT_ENABLED":      httpapi.ModelSourceErrorCodeRuntimeNotEnabled,
	"LOAD_NO_ROOM":             httpapi.ModelSourceErrorCodeLocalModelNoRoom,
	"MEMORY_INSUFFICIENT":      httpapi.ModelSourceErrorCodeLocalModelNoRoom,
	"MODEL_UNKNOWN":            httpapi.ModelSourceErrorCodeLocalModelUnknown,
	"BYOK_INVALID_CONFIG":      httpapi.ModelSourceErrorCodeByokInvalidConfig,
	"BYOK_AUTH_FAILED":         httpapi.ModelSourceErrorCodeByokAuthFailed,
	"BYOK_NOT_FOUND":           httpapi.ModelSourceErrorCodeByokNotFound,
	"BYOK_UNREACHABLE":         httpapi.ModelSourceErrorCodeByokUnreachable,
	"BYOK_UPSTREAM_REJECTED":   httpapi.ModelSourceErrorCodeByokUpstreamRejected,
	"BYOK_GATEWAY_FAILED":      httpapi.ModelSourceErrorCodeByokGatewayFailed,
	"MODEL_SOURCE_TIMEOUT":     httpapi.ModelSourceErrorCodeModelSourceUnconfirmed,
	"MODEL_SOURCE_EXPIRED":     httpapi.ModelSourceErrorCodeModelSourceUnconfirmed,
	"BYOK_CHECK_TIMEOUT":       httpapi.ModelSourceErrorCodeModelSourceUnconfirmed,
}

var modelSourceErrorMessages = map[httpapi.ModelSourceErrorCode]string{
	httpapi.ModelSourceErrorCodeLocalComputerOffline:          "Local Computer is offline",
	httpapi.ModelSourceErrorCodeModelSourceForbidden:          "Only the Computer's owner can change its model source",
	httpapi.ModelSourceErrorCodeModelSourceUnavailable:        "This Computer cannot switch model sources",
	httpapi.ModelSourceErrorCodeAgentHasActiveRuns:            "Agents on this Computer are working on tasks",
	httpapi.ModelSourceErrorCodeRuntimeNotEnabled:             "The selected AI runtime is not enabled on this Computer",
	httpapi.ModelSourceErrorCodeLocalModelNoRoom:              "There is not enough free memory on the Computer to load this model",
	httpapi.ModelSourceErrorCodeLocalModelUnknown:             "The Computer does not know this model",
	httpapi.ModelSourceErrorCodeByokInvalidConfig:             "The Computer rejected this endpoint configuration",
	httpapi.ModelSourceErrorCodeByokAuthFailed:                "The endpoint rejected the API key",
	httpapi.ModelSourceErrorCodeByokNotFound:                  "Nothing answered at the endpoint address, or it does not serve this model",
	httpapi.ModelSourceErrorCodeByokUnreachable:               "The Computer could not reach the endpoint",
	httpapi.ModelSourceErrorCodeByokUpstreamRejected:          "The endpoint rejected the test request",
	httpapi.ModelSourceErrorCodeByokGatewayFailed:             "The Computer could not configure its local BYOK gateway",
	httpapi.ModelSourceErrorCodeModelSourceFailed:             "The Computer could not change its model source",
	httpapi.ModelSourceErrorCodeModelSourceServiceUnavailable: "Model sources are unavailable",
	httpapi.ModelSourceErrorCodeModelSourceUnconfirmed:        "The Computer did not answer in time",
}

// For these refusals the Computer's own message carries actionable detail
// (the address and HTTP status for endpoint refusals, or the local gateway
// failure reason for BYOK_GATEWAY_FAILED). It never holds the key, and only
// the Computer's owner can send a BYOK request.
var modelSourceComputerMessageCodes = map[httpapi.ModelSourceErrorCode]bool{
	httpapi.ModelSourceErrorCodeByokAuthFailed:       true,
	httpapi.ModelSourceErrorCodeByokNotFound:         true,
	httpapi.ModelSourceErrorCodeByokUnreachable:      true,
	httpapi.ModelSourceErrorCodeByokUpstreamRejected: true,
	httpapi.ModelSourceErrorCodeByokGatewayFailed:    true,
}

const maxComputerMessageLength = 1024

var modelSourceErrorStatuses = map[httpapi.ModelSourceErrorCode]int{
	httpapi.ModelSourceErrorCodeLocalComputerOffline:          http.StatusServiceUnavailable,
	httpapi.ModelSourceErrorCodeModelSourceForbidden:          http.StatusForbidden,
	httpapi.ModelSourceErrorCodeByokGatewayFailed:             http.StatusBadGateway,
	httpapi.ModelSourceErrorCodeModelSourceFailed:             http.StatusBadGateway,
	httpapi.ModelSourceErrorCodeModelSourceServiceUnavailable: http.StatusServiceUnavailable,
	httpapi.ModelSourceErrorCodeModelSourceUnconfirmed:        http.StatusGatewayTimeout,
}

// getLocalComputerModelSource shows any member of the Tenant whether the
// Computer is online; only its owner sees the model source, because the BYOK
// endpoint is theirs.
func (a *App) getLocalComputerModelSource(c *gin.Context) {
	computer, viewerID, ok := a.modelSourceComputer(c)
	if !ok {
		return
	}
	view := httpapi.ModelSourceView{
		ComputerId: computer.ComputerID, ViewerIsOwner: computer.Owner.OwnerActorID == viewerID,
		Online: localComputerOnline(computer.Status, computer.LastSeenAt, time.Now()),
	}
	if !view.ViewerIsOwner || !view.Online {
		c.Header("Cache-Control", "no-store")
		c.JSON(http.StatusOK, view)
		return
	}
	management, ok := a.modelSourceManagement(c)
	if !ok {
		return
	}
	status, err := management.LocalComputerModelSource(c.Request.Context(), modelSourceTarget(computer))
	var refusal *roomagent.ModelSourceError
	switch {
	case errors.Is(err, roomagent.ErrLocalComputerOffline):
		view.Online = false
	case errors.As(err, &refusal) && modelSourceRefusalCodes[refusal.Code] == httpapi.ModelSourceErrorCodeModelSourceUnavailable:
		// A Computer without model sources still shows as online.
	case err != nil:
		a.writeModelSourceFailure(c, computer.ComputerID, "status", err)
		return
	default:
		public, err := publicModelSourceStatus(status)
		if err != nil {
			a.internalError(c, "project Local Computer model source", err)
			return
		}
		public = resolveDefaultSubscriptionRuntime(public, computer)
		view.Status = &public
	}
	if view.Online && a.agents != nil {
		if agents, err := a.listPublicComputerModelAgents(c.Request.Context(), computer.Owner.TenantID, viewerID, computer.ComputerID); err == nil {
			view.Agents = &agents
			if view.Status != nil {
				hydrated := hydrateSubscriptionStatusFromAgents(*view.Status, agents)
				view.Status = &hydrated
			}
		}
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, view)
}

type modelSourceSwitchLock struct {
	ch   chan struct{}
	refs int
}

// acquireModelSourceSwitchLock serializes model-source switches for the same
// Computer across the busy-agent check, the Computer apply call, and Postgres
// Agent runtime reconciliation so concurrent requests cannot interleave and
// leave the Computer and TeamHub out of sync.
func (a *App) acquireModelSourceSwitchLock(ctx context.Context, computerID string) (func(), error) {
	a.modelSourceSwitchMu.Lock()
	if a.modelSourceSwitchLocks == nil {
		a.modelSourceSwitchLocks = make(map[string]*modelSourceSwitchLock)
	}
	entry := a.modelSourceSwitchLocks[computerID]
	if entry == nil {
		entry = &modelSourceSwitchLock{ch: make(chan struct{}, 1)}
		entry.ch <- struct{}{}
		a.modelSourceSwitchLocks[computerID] = entry
	}
	entry.refs++
	a.modelSourceSwitchMu.Unlock()

	var releaseOnce sync.Once
	release := func() {
		releaseOnce.Do(func() {
			a.modelSourceSwitchMu.Lock()
			entry.refs--
			if entry.refs == 0 && a.modelSourceSwitchLocks[computerID] == entry {
				delete(a.modelSourceSwitchLocks, computerID)
			}
			entry.ch <- struct{}{}
			a.modelSourceSwitchMu.Unlock()
		})
	}

	select {
	case <-entry.ch:
		if err := ctx.Err(); err != nil {
			release()
			return nil, err
		}
		return release, nil
	case <-ctx.Done():
		a.modelSourceSwitchMu.Lock()
		entry.refs--
		if entry.refs == 0 && a.modelSourceSwitchLocks[computerID] == entry {
			delete(a.modelSourceSwitchLocks, computerID)
		}
		a.modelSourceSwitchMu.Unlock()
		return nil, ctx.Err()
	}
}

// switchLocalComputerModelSource switches the owner's Computer to another
// model source, then updates the affected Agents on it to the model it now
// serves. BYOK and local model switches apply only to Pi Agents so external
// subscription Runtimes (Codex, Claude, Antigravity) stay untouched. Running
// work on targeted Agents blocks the switch unless the owner chose to end it;
// work that starts while the Computer switches keeps its Agent where it is,
// and the owner is asked about it again.
func (a *App) switchLocalComputerModelSource(c *gin.Context) {
	var request httpapi.ModelSourceSwitchRequest
	if err := decodeJSON(c, &request); err != nil || !validModelSourceSwitch(request) {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Model source switch is invalid")
		return
	}
	if a.cfg.Enterprise.Mode && a.enterprise != nil {
		sourceKind, endpointURL := classifyModelSourceSwitch(request)
		if err := a.enterprise.EnforceModelSourcePolicy(c.Request.Context(), c.Param("tenantId"), sourceKind, endpointURL, enterpriseActorFromContext(c)); err != nil {
			a.writeEnterpriseError(c, "enforce enterprise model source policy", err)
			return
		}
	}
	computer, viewerID, ok := a.ownedOnlineModelSourceComputer(c)
	if !ok {
		return
	}
	management, ok := a.modelSourceManagement(c)
	if !ok {
		return
	}
	releaseSwitch, err := a.acquireModelSourceSwitchLock(c.Request.Context(), computer.ComputerID)
	if err != nil {
		a.writeModelSourceFailure(c, computer.ComputerID, "apply", err)
		return
	}
	defer releaseSwitch()
	directPi := false
	if request.Mode == httpapi.ModelSourceModeByok || request.Mode == httpapi.ModelSourceModeLocal {
		currentStatus, err := management.LocalComputerModelSource(c.Request.Context(), modelSourceTarget(computer))
		if err != nil {
			a.writeModelSourceFailure(c, computer.ComputerID, "status", err)
			return
		}
		directPi = currentStatus.DirectPi != nil && *currentStatus.DirectPi
		if (request.SelfHosted != nil || request.ForgetSelfHosted != nil) && (!directPi || currentStatus.SelfHosted == nil) {
			a.writeModelSourceError(c, httpapi.ModelSourceErrorCodeModelSourceUnavailable)
			return
		}
	}
	onlyRuntime := modelSourceSwitchOnlyRuntime(request.Mode, directPi)
	policy := modelSourceBusyPolicy(request)
	agentScope, agentIDs := modelSourceAgentScope(request)
	requestedModel := strings.TrimSpace(derefString(request.Model))
	var (
		preModel  string
		preEffort string
	)
	if request.Mode == httpapi.ModelSourceModeSubscription && request.Runtime != nil {
		preModel, preEffort, err = agentregistry.ResolveSubscriptionModelTarget(
			computer.RuntimeDiagnostics,
			string(*request.Runtime),
			requestedModel,
			"",
			request.ReasoningEffort,
		)
		if err != nil {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", err.Error())
			return
		}
	}
	tenantID := computer.Owner.TenantID
	if policy == agentregistry.BusyAgentPolicyReject && request.ForgetSelfHosted == nil {
		busy, err := a.agents.BusyComputerAgentsInScope(c.Request.Context(), tenantID, viewerID, computer.ComputerID, onlyRuntime, agentScope, agentIDs)
		if err != nil {
			a.internalError(c, "read busy Agents on a Local Computer", err)
			return
		}
		if len(busy) > 0 {
			a.writeAgentsBusy(c, busy)
			return
		}
	}
	skipHostApply := false
	var preSkippedAgents []agentregistry.AffectedComputerAgent
	if request.Mode == httpapi.ModelSourceModeSubscription && request.Runtime != nil && agentScope != agentregistry.ComputerAgentScopeAll {
		if ready, known := subscriptionRuntimeReadyOnComputer(computer.RuntimeDiagnostics, computer.Runtimes, string(*request.Runtime)); known && !ready {
			a.writeModelSourceError(c, httpapi.ModelSourceErrorCodeRuntimeNotEnabled)
			return
		}
		// Partial/scoped subscription switches must not overwrite global host
		// model-source.json or tear down BYOK proxies / local models used by
		// out-of-scope Pi Agents on the same Computer.
		skipHostApply = true
	}
	if !skipHostApply && request.ForgetSelfHosted == nil && a.agents != nil && (policy == agentregistry.BusyAgentPolicySkip || agentScope == agentregistry.ComputerAgentScopeSelected) {
		matched, allBusy, skipped, inspectErr := inspectModelSourceSwitchTargets(
			c.Request.Context(), a.agents, tenantID, viewerID, computer.ComputerID, onlyRuntime, agentScope, agentIDs,
		)
		if inspectErr != nil {
			a.internalError(c, "inspect Agents on a Local Computer", inspectErr)
			return
		}
		if (agentScope == agentregistry.ComputerAgentScopeSelected && matched == 0) ||
			(policy == agentregistry.BusyAgentPolicySkip && allBusy) {
			skipHostApply = true
			preSkippedAgents = skipped
		}
	}

	applyCtx, cancelApply := context.WithTimeout(context.WithoutCancel(c.Request.Context()), modelSourceApplyLifetime)
	defer cancelApply()

	var (
		public            httpapi.ModelSourceStatus
		targetRuntime     string
		targetModel       string
		effort            string
		effectiveDirectPi bool
		runAgentSwitch    = true
	)
	if skipHostApply {
		currentRaw, statusErr := management.LocalComputerModelSource(applyCtx, modelSourceTarget(computer))
		if statusErr != nil {
			a.writeModelSourceFailure(c, computer.ComputerID, "status", statusErr)
			return
		}
		public, err = publicModelSourceStatus(currentRaw)
		if err != nil {
			a.internalError(c, "project Local Computer model source", err)
			return
		}
		public = resolveDefaultSubscriptionRuntime(public, computer)
		effectiveDirectPi = directPi || (currentRaw.DirectPi != nil && *currentRaw.DirectPi)
		if request.Mode == httpapi.ModelSourceModeSubscription && request.Runtime != nil {
			targetRuntime = string(*request.Runtime)
			targetModel = preModel
			if targetModel == "" {
				if public.Mode == httpapi.ModelSourceModeSubscription && string(public.Runtime) == targetRuntime && strings.TrimSpace(public.RuntimeModel) != "" {
					targetModel = strings.TrimSpace(public.RuntimeModel)
				} else {
					targetModel = targetRuntime + "-default"
				}
			}
			effort = preEffort
			if request.ReasoningEffort != nil {
				effort = strings.TrimSpace(*request.ReasoningEffort)
			}
		} else {
			// Local/BYOK switch with zero switchable agents (all targeted busy
			// under on_busy=skip or empty selected target set): preserve host
			// model source and report skipped agents without mutating state.
			runAgentSwitch = false
		}
	} else {
		commandRuntime := modelSourceCommandRuntime(request, directPi)
		command, err := convertJSON[nodeservicesinternal.ModelSourceApplyCommand](httpapi.ModelSourceSwitchRequest{
			Mode: request.Mode, Runtime: commandRuntime, LocalModelId: request.LocalModelId, Byok: request.Byok,
			SelfHosted: request.SelfHosted, KitAudio: request.KitAudio, ForgetSelfHosted: request.ForgetSelfHosted,
		})
		if err != nil {
			a.internalError(c, "encode model source switch", err)
			return
		}
		status, err := management.ApplyLocalComputerModelSource(applyCtx, modelSourceTarget(computer), command)
		if err != nil {
			a.writeModelSourceFailure(c, computer.ComputerID, "apply", err)
			return
		}
		public, err = publicModelSourceStatus(status)
		if err == nil && request.ForgetSelfHosted != nil {
			if public.SelfHosted == nil || public.SelfHosted.Active || public.SelfHosted.Endpoint.Configured {
				a.writeModelSourceError(c, httpapi.ModelSourceErrorCodeModelSourceFailed)
				return
			}
			view := httpapi.ModelSourceView{ComputerId: computer.ComputerID, ViewerIsOwner: true, Online: true, Status: &public}
			if agents, listErr := a.listPublicComputerModelAgents(applyCtx, tenantID, viewerID, computer.ComputerID); listErr == nil {
				view.Agents = &agents
			}
			c.JSON(http.StatusOK, view)
			return
		}
		if err != nil || status.RuntimeModel == "" || len(status.RuntimeModel) > maxRuntimeModelSelectorLen || !modelSourceAppliedMatchesRequest(request, public) || !matchesHostedSelection(request, status) {
			a.logger.Warn("model_source.status_invalid", "computer_id", computer.ComputerID, "requested_mode", request.Mode, "returned_mode", public.Mode, "runtime", status.Runtime)
			a.writeModelSourceError(c, httpapi.ModelSourceErrorCodeModelSourceFailed)
			return
		}
		targetRuntime = string(status.Runtime)
		targetModel = status.RuntimeModel
		if status.ReasoningEffort != nil {
			effort = *status.ReasoningEffort
		}
		if request.Mode == httpapi.ModelSourceModeSubscription {
			diagnostics := computer.RuntimeDiagnostics
			if refreshed, getErr := a.agentRuntimeState.GetLocalComputer(applyCtx, computer.ComputerID); getErr == nil && len(refreshed.RuntimeDiagnostics) > 0 {
				diagnostics = refreshed.RuntimeDiagnostics
			}
			resolvedModel, resolvedEffort, resolveErr := resolvePostApplySubscriptionTarget(
				diagnostics,
				computer.RuntimeDiagnostics,
				string(status.Runtime),
				requestedModel,
				status.RuntimeModel,
				preModel,
				request.ReasoningEffort,
			)
			if resolveErr != nil {
				a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", resolveErr.Error())
				return
			}
			if resolvedModel != "" {
				if len(resolvedModel) > maxRuntimeModelSelectorLen {
					a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Selected model exceeds the supported length")
					return
				}
				targetModel = resolvedModel
			}
			if request.ReasoningEffort != nil || resolvedEffort != "" {
				effort = resolvedEffort
			}
			public.RuntimeModel = targetModel
			if effort != "" {
				effortCopy := effort
				public.ReasoningEffort = &effortCopy
			} else {
				public.ReasoningEffort = nil
			}
		} else if request.ReasoningEffort != nil {
			effort = strings.TrimSpace(*request.ReasoningEffort)
		}
		effectiveDirectPi = directPi || (status.DirectPi != nil && *status.DirectPi)
	}

	var result agentregistry.ComputerRuntimeSwitchResult
	if runAgentSwitch {
		result, err = a.agents.SwitchComputerRuntime(applyCtx, agentregistry.ComputerRuntimeSwitch{
			TenantID: tenantID, OwnerActorID: viewerID, ComputerID: computer.ComputerID,
			OnlyRuntimeType: modelSourceSwitchOnlyRuntime(request.Mode, effectiveDirectPi),
			RuntimeType:     targetRuntime, Model: targetModel, ReasoningEffort: effort,
			TerminateWork: policy == agentregistry.BusyAgentPolicyTerminate,
			BusyPolicy:    policy,
			Scope:         agentScope,
			AgentIDs:      agentIDs,
		})
		if err != nil {
			a.internalError(c, "switch Agents to a Local Computer's model source", err)
			return
		}
		a.stopTerminatedRuns(c.Request.Context(), result.TerminatedRuns)
		if len(result.BusyAgents) > 0 {
			// Work started after the first check. The Computer has switched and
			// the idle Agents moved; a retry that ends that work moves the rest.
			a.writeAgentsBusy(c, result.BusyAgents)
			return
		}
	} else {
		result.SkippedAgents = preSkippedAgents
	}
	updated, terminated := result.UpdatedAgents, len(result.TerminatedRuns)
	deferredCount, skippedCount := len(result.DeferredAgents), len(result.SkippedAgents)
	deferredAgents := publicAffectedModelAgents(result.DeferredAgents)
	skippedAgents := publicAffectedModelAgents(result.SkippedAgents)
	response := httpapi.ModelSourceView{
		ComputerId:         computer.ComputerID,
		ViewerIsOwner:      true,
		Online:             true,
		Status:             &public,
		UpdatedAgentCount:  &updated,
		DeferredAgentCount: &deferredCount,
		SkippedAgentCount:  &skippedCount,
		TerminatedRunCount: &terminated,
	}
	if len(deferredAgents) > 0 {
		response.DeferredAgents = &deferredAgents
	}
	if len(skippedAgents) > 0 {
		response.SkippedAgents = &skippedAgents
	}
	if agents, listErr := a.listPublicComputerModelAgents(applyCtx, tenantID, viewerID, computer.ComputerID); listErr == nil {
		response.Agents = &agents
	}
	c.JSON(http.StatusOK, response)
}

// testLocalComputerModelSource probes a BYOK endpoint from the owner's
// Computer without saving it anywhere.
func (a *App) testLocalComputerModelSource(c *gin.Context) {
	var request httpapi.ByokTestRequest
	if err := decodeJSON(c, &request); err != nil || !validByokInput(request.Byok) {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "BYOK configuration is invalid")
		return
	}
	if a.cfg.Enterprise.Mode && a.enterprise != nil {
		if err := a.enterprise.EnforceModelSourcePolicy(c.Request.Context(), c.Param("tenantId"), policy.ModelSourceKindCloud, request.Byok.BaseUrl, enterpriseActorFromContext(c)); err != nil {
			a.writeEnterpriseError(c, "enforce enterprise BYOK test policy", err)
			return
		}
	}
	computer, _, ok := a.ownedOnlineModelSourceComputer(c)
	if !ok {
		return
	}
	management, ok := a.modelSourceManagement(c)
	if !ok {
		return
	}
	input, err := convertJSON[nodeservicesinternal.ByokTestRequest](request)
	if err != nil {
		a.internalError(c, "encode BYOK test", err)
		return
	}
	result, err := management.TestLocalComputerByok(c.Request.Context(), modelSourceTarget(computer), input)
	if err != nil {
		a.writeModelSourceFailure(c, computer.ComputerID, "test", err)
		return
	}
	public, err := convertJSON[httpapi.ByokTestResult](result)
	if err != nil {
		a.internalError(c, "project BYOK test", err)
		return
	}
	c.JSON(http.StatusOK, public)
}

// listLocalComputerByokModels lists the models a BYOK endpoint serves, asked
// from the owner's Computer.
func (a *App) listLocalComputerByokModels(c *gin.Context) {
	var endpoint httpapi.ByokEndpointInput
	if err := decodeJSON(c, &endpoint); err != nil ||
		!validByokAddress(endpoint.BaseUrl, endpoint.Path, endpoint.Endpoint, endpoint.Protocol) ||
		(endpoint.ApiKey != nil && len(*endpoint.ApiKey) > 4096) {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "BYOK endpoint is invalid")
		return
	}
	if a.cfg.Enterprise.Mode && a.enterprise != nil {
		if err := a.enterprise.EnforceModelSourcePolicy(c.Request.Context(), c.Param("tenantId"), policy.ModelSourceKindCloud, endpoint.BaseUrl, enterpriseActorFromContext(c)); err != nil {
			a.writeEnterpriseError(c, "enforce enterprise BYOK model list policy", err)
			return
		}
	}
	computer, _, ok := a.ownedOnlineModelSourceComputer(c)
	if !ok {
		return
	}
	management, ok := a.modelSourceManagement(c)
	if !ok {
		return
	}
	input, err := convertJSON[nodeservicesinternal.ByokEndpointInput](endpoint)
	if err != nil {
		a.internalError(c, "encode BYOK endpoint", err)
		return
	}
	list, err := management.ListLocalComputerByokModels(c.Request.Context(), modelSourceTarget(computer), input)
	if err != nil {
		a.writeModelSourceFailure(c, computer.ComputerID, "models", err)
		return
	}
	public, err := convertJSON[httpapi.ByokModelList](list)
	if err != nil {
		a.internalError(c, "project BYOK models", err)
		return
	}
	c.JSON(http.StatusOK, public)
}

func classifyModelSourceSwitch(req httpapi.ModelSourceSwitchRequest) (policy.ModelSourceKind, string) {
	switch req.Mode {
	case httpapi.ModelSourceModeLocal:
		if req.SelfHosted != nil {
			return policy.ModelSourceKindLocal, req.SelfHosted.BaseUrl
		}
		return policy.ModelSourceKindLocal, ""
	case httpapi.ModelSourceModeByok:
		var baseURL string
		if req.Byok != nil {
			baseURL = req.Byok.BaseUrl
		} else if req.SelfHosted != nil {
			baseURL = req.SelfHosted.BaseUrl
		}
		return policy.ModelSourceKindCloud, baseURL
	default:
		return policy.ModelSourceKindCloud, ""
	}
}

func (a *App) modelSourceComputer(c *gin.Context) (agentruntimestate.LocalComputer, string, bool) {
	tenantID, computerID := c.Param("tenantId"), c.Param("computerId")
	viewerID, ok := a.spaceHuman(c, tenantID)
	if !ok {
		return agentruntimestate.LocalComputer{}, "", false
	}
	if a.agentRuntimeState == nil {
		a.writeModelSourceError(c, httpapi.ModelSourceErrorCodeModelSourceServiceUnavailable)
		return agentruntimestate.LocalComputer{}, "", false
	}
	computer, err := a.agentRuntimeState.GetLocalComputer(c.Request.Context(), computerID)
	switch {
	case errors.Is(err, agentruntimestate.ErrNotFound), errors.Is(err, agentruntimestate.ErrInvalid),
		err == nil && (computer.Owner.TenantID != tenantID || computer.Status == "removed"):
		a.writeError(c, http.StatusNotFound, "LOCAL_COMPUTER_NOT_FOUND", "Local Computer was not found")
		return agentruntimestate.LocalComputer{}, "", false
	case err != nil:
		a.internalError(c, "read Local Computer for its model source", err)
		return agentruntimestate.LocalComputer{}, "", false
	}
	return computer, viewerID, true
}

func (a *App) ownedOnlineModelSourceComputer(c *gin.Context) (agentruntimestate.LocalComputer, string, bool) {
	computer, viewerID, ok := a.modelSourceComputer(c)
	switch {
	case !ok:
		return agentruntimestate.LocalComputer{}, "", false
	case computer.Owner.OwnerActorID != viewerID:
		a.writeModelSourceError(c, httpapi.ModelSourceErrorCodeModelSourceForbidden)
		return agentruntimestate.LocalComputer{}, "", false
	case !localComputerOnline(computer.Status, computer.LastSeenAt, time.Now()):
		a.writeModelSourceError(c, httpapi.ModelSourceErrorCodeLocalComputerOffline)
		return agentruntimestate.LocalComputer{}, "", false
	}
	return computer, viewerID, true
}

func (a *App) modelSourceManagement(c *gin.Context) (roomagent.ModelSourceManagement, bool) {
	management, ok := a.localComputers.(roomagent.ModelSourceManagement)
	if !ok || a.agents == nil {
		a.writeModelSourceError(c, httpapi.ModelSourceErrorCodeModelSourceServiceUnavailable)
		return nil, false
	}
	return management, true
}

func modelSourceTarget(computer agentruntimestate.LocalComputer) roomagent.ModelSourceTarget {
	return roomagent.ModelSourceTarget{
		TenantID: computer.Owner.TenantID, OwnerActorID: computer.Owner.OwnerActorID, ComputerID: computer.ComputerID,
	}
}

// stopTerminatedRuns asks Agent Service to stop the live processes of the
// Runs a switch ended. TeamHub already ended them; a failure only leaves a
// process running until its next exchange with TeamHub fences it.
func (a *App) stopTerminatedRuns(ctx context.Context, runs []agentruntimestate.TerminatedLocalRun) {
	gateway, ok := a.agentManagement.(roomagent.RunManagement)
	if !ok || len(runs) == 0 {
		return
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), modelSourceRunStopLifetime)
	defer cancel()
	for _, run := range runs {
		if run.RoomID == "" {
			continue
		}
		if _, err := gateway.CancelRun(ctx, roomagent.RunCancelCommand{
			RequestID: ids.New("model_source_stop"), RunID: run.RunID, AgentID: run.AgentManagementID, RoomID: run.RoomID,
		}); err != nil {
			a.logger.Warn("model_source.run_stop_failed", "run_id", run.RunID, "error", err)
		}
	}
}

func (a *App) writeAgentsBusy(c *gin.Context, agents []agentregistry.BusyComputerAgent) {
	code := string(httpapi.ModelSourceErrorCodeAgentHasActiveRuns)
	details := make([]httpapi.ErrorDetail, len(agents))
	for index, agent := range agents {
		details[index] = httpapi.ErrorDetail{Code: &code, Field: "agent", Reason: agent.Name}
	}
	a.writeErrorWithDetails(c, http.StatusConflict, code, modelSourceErrorMessages[httpapi.ModelSourceErrorCodeAgentHasActiveRuns], details)
}

func (a *App) writeModelSourceFailure(c *gin.Context, computerID, action string, err error) {
	var refusal *roomagent.ModelSourceError
	switch {
	case errors.Is(err, roomagent.ErrLocalComputerNotFound):
		a.writeError(c, http.StatusNotFound, "LOCAL_COMPUTER_NOT_FOUND", "Local Computer was not found")
	case errors.Is(err, roomagent.ErrLocalComputerOffline):
		a.writeModelSourceError(c, httpapi.ModelSourceErrorCodeLocalComputerOffline)
	case errors.Is(err, context.DeadlineExceeded):
		a.logger.Warn("model_source.timeout", "computer_id", computerID, "action", action)
		a.writeModelSourceError(c, httpapi.ModelSourceErrorCodeModelSourceUnconfirmed)
	case errors.Is(err, context.Canceled) && c.Request != nil && c.Request.Context().Err() != nil:
		a.logger.Info("model_source.canceled", "computer_id", computerID, "action", action)
		a.writeModelSourceError(c, httpapi.ModelSourceErrorCodeModelSourceUnconfirmed)
	case errors.As(err, &refusal):
		code, known := modelSourceRefusalCodes[refusal.Code]
		if !known {
			a.logger.Warn("model_source.refused", "computer_id", computerID, "action", action, "refusal_code", refusal.Code)
			code = httpapi.ModelSourceErrorCodeModelSourceFailed
		} else if code == httpapi.ModelSourceErrorCodeByokGatewayFailed {
			a.logger.Warn("model_source.gateway_failed", "computer_id", computerID, "action", action, "refusal_code", refusal.Code)
		}
		message := modelSourceErrorMessages[code]
		var details []httpapi.ErrorDetail
		safeMessage := safeComputerMessage(refusal.Message)
		if modelSourceComputerMessageCodes[code] && safeMessage != "" {
			message = safeMessage
			if code == httpapi.ModelSourceErrorCodeByokGatewayFailed {
				details = []httpapi.ErrorDetail{{Field: "gateway", Reason: safeMessage}}
			}
		}
		a.writeModelSourceErrorDetails(c, code, message, details)
	default:
		a.logger.Error("model_source.failed", "computer_id", computerID, "action", action, "error", err)
		a.writeModelSourceError(c, httpapi.ModelSourceErrorCodeModelSourceServiceUnavailable)
	}
}

var (
	computerMessageURLQueryPattern     = regexp.MustCompile(`(?i)(\b[a-z][a-z0-9+.-]*://[^\s?#"'\)\]}]+)\?[^\s"'<>)\]}]*`)
	computerMessageURLUserinfoPattern  = regexp.MustCompile(`(?i)(\b[a-z][a-z0-9+.-]*://)[^\s/@"'<>]+:[^\s/@"'<>]*@`)
	computerMessageBearerPattern       = regexp.MustCompile(`(?i)\b(Bearer|Basic)\s+[^\s,;\"'<>)\]}]+`)
	computerMessageTokenPattern        = regexp.MustCompile(`\b(?:(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}|(?:gh[pousr]|glpat)[-_][A-Za-z0-9_-]{16,}|github_pat_[A-Za-z0-9_-]{20,}|AIza[A-Za-z0-9_-]{35}|AKIA[A-Z0-9]{16})\b`)
	computerMessageSecretAssignPattern = regexp.MustCompile(`(?i)\b(api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|secret|password|passwd|authorization)\b(\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;\"'<>)\]}]+)`)
	computerMessageWinHomeSingleQuoted = regexp.MustCompile(`(?i)'(?:\\\\\?\\)?[A-Z]:(?:\\|/)Users(?:\\|/)[^']*'`)
	computerMessageWinHomeDoubleQuoted = regexp.MustCompile(`(?i)"(?:\\\\\?\\)?[A-Z]:(?:\\|/)Users(?:\\|/)[^"]*"`)
	computerMessageWinHomePathPattern  = regexp.MustCompile(`(?i)(^|[\s"'(\[=,:])(?:\\\\\?\\)?[A-Z]:(?:\\|/)Users(?:\\|/)[^\s"'<>)\]},;:]+(?: +[^\s"'<>)\]},;:/\\]+(?:\\|/)[^\s"'<>)\]},;:]+)*`)
	computerMessageUnixHomeSingleQuote = regexp.MustCompile(`'/(?:home|Users|root)/[^']*'`)
	computerMessageUnixHomeDoubleQuote = regexp.MustCompile(`"/(?:home|Users|root)/[^"]*"`)
	computerMessageUnixHomePathPattern = regexp.MustCompile(`(^|[\s"'(\[=,:])/(?:home|Users|root)/[^\s"'<>)\]},;:]+(?: +[^\s"'<>)\]},;:/]+/[^\s"'<>)\]},;:]+)*`)
	computerMessageHomeRelSingleQuoted = regexp.MustCompile(`'~[/\\][^']*'`)
	computerMessageHomeRelDoubleQuoted = regexp.MustCompile(`"~[/\\][^"]*"`)
	computerMessageHomeRelPathPattern  = regexp.MustCompile(`(^|[\s"'(\[=,:])~[/\\][^\s"'<>)\]},;:]+(?: +[^\s"'<>)\]},;:/\\]+[/\\][^\s"'<>)\]},;:]+)*`)
	computerMessageDialSocketPattern   = regexp.MustCompile(`(?i)\b(?:dial|connect|listen)\s+(?:unix|unixpacket|unixgram|tcp[46]?|udp[46]?|ip[46]?)\s+[^\s,;\"'<>)\]}]+`)
	computerMessageSockPathPattern     = regexp.MustCompile(`(?i)(^|[\s"'(\[=,:])(?:[A-Za-z]:)?[^\s"'<>)\]}]*\.sock\b`)
	computerMessageWinPipePattern      = regexp.MustCompile(`(?i)\\\\?[.?]\\pipe\\[^\s"'<>)\]}]+`)
	computerMessageTempPathSingleQuote = regexp.MustCompile(`'/(?:tmp|var|private|run)/[^']*'`)
	computerMessageTempPathDoubleQuote = regexp.MustCompile(`"/(?:tmp|var|private|run)/[^"]*"`)
	computerMessageTempPathPattern     = regexp.MustCompile(`(^|[\s"'(\[=,:])/(?:tmp|var|private|run)/[^\s"'<>)\]},;:]+(?: +[^\s"'<>)\]},;:/]+/[^\s"'<>)\]},;:]+)*`)
	computerMessageSyscallTailPattern  = regexp.MustCompile(`(?i)\b(?:connect|dial|listen|bind|accept|read|write|open):\s+(?:E[A-Z0-9_]+|no such file or directory|connection refused|connection reset by peer|permission denied|broken pipe|network is unreachable|host is down|operation timed out|i/o timeout|not a socket)\b`)
	computerMessageErrnoTokenPattern   = regexp.MustCompile(`\b(?:ECONNREFUSED|ECONNRESET|ECONNABORTED|ENOENT|ENOTSOCK|EPIPE|ETIMEDOUT|EACCES|EPERM|EADDRINUSE|EHOSTUNREACH|ENETUNREACH|EISDIR|ENOTDIR)\b`)
	computerMessageStackTracePattern   = regexp.MustCompile(`(?i)\bgoroutine\s+\d+\b|\b[A-Za-z0-9_.-]+\.go:\d+\b|\bstack\s+at\s+\S+|\bat\s+(?:async\s+)?[A-Za-z0-9_$.]+\s+\([^)\r\n]+:\d+:\d+\)`)
	voiceErrorUnsafePathOrStackPattern = regexp.MustCompile(`(?i)(?:^|[\s"'(\[=,:])(?:(?:/(?:home|Users|root|tmp|var|private|run|etc|opt|proc|dev|Library|Volumes)/|~[/\\]|[A-Za-z]:\\)[^\s"'<>)\]}]+)|\b(?:unix|unixpacket|unixgram|ipc)://`)
)

// scrubComputerMessage removes secrets, URL query strings/userinfo, sockets,
// named pipes, syscall/errno tails, and user-home/temp paths while preserving
// benign system binary paths such as /bin/ps.
func scrubComputerMessage(message string) string {
	scrubbed := computerMessageURLQueryPattern.ReplaceAllString(message, "${1}?[REDACTED]")
	scrubbed = computerMessageURLUserinfoPattern.ReplaceAllString(scrubbed, "${1}[REDACTED]@")
	scrubbed = computerMessageBearerPattern.ReplaceAllString(scrubbed, "${1} [REDACTED]")
	scrubbed = computerMessageSecretAssignPattern.ReplaceAllString(scrubbed, "${1}${2}[REDACTED]")
	scrubbed = computerMessageTokenPattern.ReplaceAllString(scrubbed, "[REDACTED]")
	scrubbed = computerMessageDialSocketPattern.ReplaceAllString(scrubbed, "[REDACTED SOCKET]")
	scrubbed = computerMessageWinPipePattern.ReplaceAllString(scrubbed, "[REDACTED PIPE]")
	scrubbed = computerMessageSockPathPattern.ReplaceAllString(scrubbed, "${1}[REDACTED SOCKET]")
	scrubbed = computerMessageWinHomeSingleQuoted.ReplaceAllString(scrubbed, "'[REDACTED PATH]'")
	scrubbed = computerMessageWinHomeDoubleQuoted.ReplaceAllString(scrubbed, `"[REDACTED PATH]"`)
	scrubbed = computerMessageWinHomePathPattern.ReplaceAllString(scrubbed, "${1}[REDACTED PATH]")
	scrubbed = computerMessageUnixHomeSingleQuote.ReplaceAllString(scrubbed, "'[REDACTED PATH]'")
	scrubbed = computerMessageUnixHomeDoubleQuote.ReplaceAllString(scrubbed, `"[REDACTED PATH]"`)
	scrubbed = computerMessageUnixHomePathPattern.ReplaceAllString(scrubbed, "${1}[REDACTED PATH]")
	scrubbed = computerMessageTempPathSingleQuote.ReplaceAllString(scrubbed, "'[REDACTED PATH]'")
	scrubbed = computerMessageTempPathDoubleQuote.ReplaceAllString(scrubbed, `"[REDACTED PATH]"`)
	scrubbed = computerMessageTempPathPattern.ReplaceAllString(scrubbed, "${1}[REDACTED PATH]")
	scrubbed = computerMessageHomeRelSingleQuoted.ReplaceAllString(scrubbed, "'[REDACTED PATH]'")
	scrubbed = computerMessageHomeRelDoubleQuoted.ReplaceAllString(scrubbed, `"[REDACTED PATH]"`)
	scrubbed = computerMessageHomeRelPathPattern.ReplaceAllString(scrubbed, "${1}[REDACTED PATH]")
	scrubbed = computerMessageSyscallTailPattern.ReplaceAllString(scrubbed, "[REDACTED]")
	scrubbed = computerMessageErrnoTokenPattern.ReplaceAllString(scrubbed, "[REDACTED]")
	return strings.Join(strings.Fields(scrubbed), " ")
}

func hasRawSocketOrSyscallDetail(message string) bool {
	return computerMessageDialSocketPattern.MatchString(message) ||
		computerMessageSockPathPattern.MatchString(message) ||
		computerMessageWinPipePattern.MatchString(message) ||
		computerMessageSyscallTailPattern.MatchString(message) ||
		computerMessageErrnoTokenPattern.MatchString(message)
}

// sanitizeVoiceModelErrorMessage strips host paths, Unix sockets, Windows named
// pipes, raw syscall/errno tails, and stack frames from ASR/TTS model errors
// while preserving benign human-readable errors.
func sanitizeVoiceModelErrorMessage(message string) string {
	trimmed := strings.TrimSpace(message)
	if trimmed == "" || hasRawSocketOrSyscallDetail(trimmed) ||
		computerMessageStackTracePattern.MatchString(trimmed) ||
		voiceErrorUnsafePathOrStackPattern.MatchString(trimmed) {
		return ""
	}
	return scrubComputerMessage(trimmed)
}

// safeComputerMessage scrubs secrets/paths, rejects raw socket/errno transport
// diagnostics and stack traces, and drops overlong text.
func safeComputerMessage(message string) string {
	if hasRawSocketOrSyscallDetail(message) || computerMessageStackTracePattern.MatchString(message) {
		return ""
	}
	cleaned := scrubComputerMessage(message)
	if cleaned == "" || len(cleaned) > maxComputerMessageLength {
		return ""
	}
	return cleaned
}

func (a *App) writeModelSourceError(c *gin.Context, code httpapi.ModelSourceErrorCode) {
	a.writeModelSourceErrorDetails(c, code, modelSourceErrorMessages[code], nil)
}

func (a *App) writeModelSourceErrorDetails(c *gin.Context, code httpapi.ModelSourceErrorCode, message string, details []httpapi.ErrorDetail) {
	status, found := modelSourceErrorStatuses[code]
	if !found {
		status = http.StatusConflict
	}
	if len(details) > 0 {
		a.writeErrorWithDetails(c, status, string(code), message, details)
		return
	}
	a.writeError(c, status, string(code), message)
}

func modelSourceSwitchOnlyRuntime(mode httpapi.ModelSourceMode, directPi bool) string {
	if !directPi {
		return ""
	}
	switch mode {
	case httpapi.ModelSourceModeByok, httpapi.ModelSourceModeLocal:
		return string(httpapi.ModelSourceRuntimePi)
	default:
		return ""
	}
}

func modelSourceCommandRuntime(request httpapi.ModelSourceSwitchRequest, directPi bool) *httpapi.ModelSourceRuntime {
	if request.ForgetSelfHosted != nil {
		return nil
	}
	if directPi && (request.Mode == httpapi.ModelSourceModeByok || request.Mode == httpapi.ModelSourceModeLocal) {
		pi := httpapi.ModelSourceRuntimePi
		return &pi
	}
	if !directPi && request.Mode == httpapi.ModelSourceModeByok && request.Runtime == nil && request.Byok != nil {
		var legacy httpapi.ModelSourceRuntime
		switch request.Byok.Protocol {
		case httpapi.ByokProtocolAnthropic:
			legacy = httpapi.ModelSourceRuntimeClaude
		case httpapi.ByokProtocolOpenaiResponses:
			legacy = httpapi.ModelSourceRuntimeCodex
		default:
			legacy = httpapi.ModelSourceRuntimePi
		}
		return &legacy
	}
	return request.Runtime
}

func (a *App) listPublicComputerModelAgents(ctx context.Context, tenantID, ownerActorID, computerID string) ([]httpapi.ModelSourceComputerAgent, error) {
	items, err := a.agents.ListComputerAgentModelStatuses(ctx, tenantID, ownerActorID, computerID)
	if err != nil {
		return nil, err
	}
	result := make([]httpapi.ModelSourceComputerAgent, 0, len(items))
	for _, item := range items {
		runtime := httpapi.ModelSourceRuntime(item.RuntimeType)
		if !runtime.Valid() {
			continue
		}
		agentType := httpapi.ModelSourceComputerAgentTypeGeneral
		if item.AgentType == "anotherme" {
			agentType = httpapi.ModelSourceComputerAgentTypeAnotherme
		}
		entry := httpapi.ModelSourceComputerAgent{
			ActorId:                 item.ActorID,
			AgentId:                 item.AgentID,
			Name:                    item.Name,
			AgentType:               agentType,
			Runtime:                 runtime,
			Model:                   item.Model,
			FollowsAnotherMeRuntime: item.FollowsAnotherMeRuntime,
			Busy:                    item.Busy,
		}
		if item.ReasoningEffort != "" {
			effort := item.ReasoningEffort
			entry.ReasoningEffort = &effort
		}
		if item.PendingSwitch != nil {
			pendingRuntime := httpapi.ModelSourceRuntime(item.PendingSwitch.RuntimeType)
			if pendingRuntime.Valid() {
				pending := httpapi.ModelSourcePendingRuntimeTarget{
					Runtime: pendingRuntime,
					Model:   item.PendingSwitch.Model,
				}
				if item.PendingSwitch.ReasoningEffort != "" {
					effort := item.PendingSwitch.ReasoningEffort
					pending.ReasoningEffort = &effort
				}
				entry.PendingSwitch = &pending
			}
		}
		result = append(result, entry)
	}
	return result, nil
}

func publicAffectedModelAgents(items []agentregistry.AffectedComputerAgent) []httpapi.ModelSourceAffectedAgent {
	if len(items) == 0 {
		return nil
	}
	result := make([]httpapi.ModelSourceAffectedAgent, 0, len(items))
	for _, item := range items {
		entry := httpapi.ModelSourceAffectedAgent{
			ActorId: item.ActorID,
			AgentId: item.AgentID,
			Name:    item.Name,
		}
		if item.PendingSwitch != nil {
			pendingRuntime := httpapi.ModelSourceRuntime(item.PendingSwitch.RuntimeType)
			if pendingRuntime.Valid() {
				pending := httpapi.ModelSourcePendingRuntimeTarget{
					Runtime: pendingRuntime,
					Model:   item.PendingSwitch.Model,
				}
				if item.PendingSwitch.ReasoningEffort != "" {
					effort := item.PendingSwitch.ReasoningEffort
					pending.ReasoningEffort = &effort
				}
				entry.PendingSwitch = &pending
			}
		}
		result = append(result, entry)
	}
	return result
}

func modelSourceBusyPolicy(request httpapi.ModelSourceSwitchRequest) agentregistry.BusyAgentPolicy {
	if request.OnBusy != nil {
		return agentregistry.BusyAgentPolicy(*request.OnBusy)
	}
	if request.ForceTerminate != nil && *request.ForceTerminate {
		return agentregistry.BusyAgentPolicyTerminate
	}
	return agentregistry.BusyAgentPolicyReject
}

func modelSourceAgentScope(request httpapi.ModelSourceSwitchRequest) (agentregistry.ComputerAgentScope, []string) {
	var ids []string
	if request.AgentIds != nil {
		ids = make([]string, 0, len(*request.AgentIds))
		for _, id := range *request.AgentIds {
			if trimmed := strings.TrimSpace(id); trimmed != "" {
				ids = append(ids, trimmed)
			}
		}
	}
	if request.AgentScope != nil {
		switch *request.AgentScope {
		case httpapi.ModelSourceAgentScopeFollowDefault:
			return agentregistry.ComputerAgentScopeFollowDefault, nil
		case httpapi.ModelSourceAgentScopeSelected:
			return agentregistry.ComputerAgentScopeSelected, ids
		default:
			return agentregistry.ComputerAgentScopeAll, nil
		}
	}
	if len(ids) > 0 {
		return agentregistry.ComputerAgentScopeSelected, ids
	}
	return agentregistry.ComputerAgentScopeAll, nil
}

func matchesHostedSelection(request httpapi.ModelSourceSwitchRequest, status nodeservicesinternal.ModelSourceStatus) bool {
	if request.SelfHosted == nil {
		return true
	}
	hosted := status.SelfHosted
	if status.Runtime != "pi" || hosted == nil || !hosted.Active || hosted.Kit != (request.Mode == httpapi.ModelSourceModeLocal) ||
		hosted.Endpoint.ModelId == nil || *hosted.Endpoint.ModelId != request.SelfHosted.ModelId {
		return false
	}
	provider, model, ok := strings.Cut(status.RuntimeModel, "/")
	return ok && model == request.SelfHosted.ModelId && (hosted.Kit || strings.HasPrefix(provider, "localmodels-byok-"))
}

func validModelSourceSwitch(request httpapi.ModelSourceSwitchRequest) bool {
	if request.ForgetSelfHosted != nil {
		return *request.ForgetSelfHosted && request.Mode == httpapi.ModelSourceModeByok && request.Runtime == nil && request.SelfHosted == nil &&
			request.LocalModelId == nil && request.Byok == nil && request.KitAudio == nil && request.ForceTerminate == nil &&
			request.OnBusy == nil && request.AgentScope == nil && request.AgentIds == nil && request.Model == nil && request.ReasoningEffort == nil
	}
	if request.Runtime != nil && !request.Runtime.Valid() {
		return false
	}
	if request.OnBusy != nil && !request.OnBusy.Valid() {
		return false
	}
	if request.ForceTerminate != nil && *request.ForceTerminate &&
		request.OnBusy != nil && *request.OnBusy != httpapi.ModelSourceOnBusyTerminate {
		return false
	}
	if request.AgentScope != nil && !request.AgentScope.Valid() {
		return false
	}
	if request.AgentIds != nil {
		if len(*request.AgentIds) == 0 || len(*request.AgentIds) > 200 {
			return false
		}
		if request.AgentScope != nil && *request.AgentScope != httpapi.ModelSourceAgentScopeSelected {
			return false
		}
		for _, id := range *request.AgentIds {
			if strings.TrimSpace(id) == "" || len(id) > 128 {
				return false
			}
		}
	} else if request.AgentScope != nil && *request.AgentScope == httpapi.ModelSourceAgentScopeSelected {
		return false
	}
	if request.Model != nil {
		trimmed := strings.TrimSpace(*request.Model)
		if trimmed == "" || len(trimmed) > 120 {
			return false
		}
	}
	if request.ReasoningEffort != nil {
		if !isValidReasoningEffortInput(*request.ReasoningEffort) {
			return false
		}
	}
	if hosted := request.SelfHosted; hosted != nil {
		kit := request.Mode == httpapi.ModelSourceModeLocal
		return (kit || request.Mode == httpapi.ModelSourceModeByok) &&
			request.Byok == nil && request.LocalModelId == nil && request.Model == nil && (kit || request.KitAudio == nil) &&
			(request.Runtime == nil || *request.Runtime == httpapi.ModelSourceRuntimePi) &&
			validByokInput(*hosted) &&
			validHostedModelSelectorLen(hosted.ModelId, kit) &&
			(!kit || localModelIDPattern.MatchString(hosted.ModelId))
	}
	if request.KitAudio != nil {
		return false
	}
	switch request.Mode {
	case httpapi.ModelSourceModeByok:
		return request.LocalModelId == nil && request.Model == nil && request.Byok != nil && validByokInput(*request.Byok)
	case httpapi.ModelSourceModeSubscription:
		return request.Runtime != nil && *request.Runtime != httpapi.ModelSourceRuntimePi &&
			request.LocalModelId == nil && request.Byok == nil
	case httpapi.ModelSourceModeLocal:
		return (request.Runtime == nil || *request.Runtime == httpapi.ModelSourceRuntimePi) &&
			request.Byok == nil && request.Model == nil &&
			(request.LocalModelId == nil || localModelIDPattern.MatchString(*request.LocalModelId))
	}
	return false
}

// byokURLPathPattern matches a BYOK path or endpoint: empty, or whole
// segments each led by one slash, so it can only extend the base URL's path.
// Keep in sync with BYOK_URL_PATH_PATTERN in packages/service-kit/src/byok-endpoint.ts.
var byokURLPathPattern = regexp.MustCompile(`^(/[^/?#\s\\]+)*$`)

func validByokAddress(baseURL, path, endpoint string, protocol httpapi.ByokProtocol) bool {
	return strings.TrimSpace(baseURL) != "" && len(baseURL) <= 2048 && protocol.Valid() &&
		len(path) <= 256 && byokURLPathPattern.MatchString(path) &&
		len(endpoint) <= 256 && byokURLPathPattern.MatchString(endpoint)
}

func validByokDisplayName(name *string) bool {
	if name == nil {
		return true
	}
	if strings.ContainsAny(*name, "\r\n\x00") {
		return false
	}
	return utf8.RuneCountInString(strings.TrimSpace(*name)) <= 64
}

const (
	// maxRuntimeModelSelectorLen matches agent_registrations.runtime_model and
	// pending_runtime_model CHECK (length(...) <= 120).
	maxRuntimeModelSelectorLen = 120
	byokSelectorPrefixLen      = len("localmodels-byok/")
	hostedSelectorPrefixLen    = len("localmodels-byok-") + 24 + 1
	remoteKitSelectorPrefixLen = len("localmodels-lib-remote.") + 24 + 1
)

func validHostedModelSelectorLen(modelID string, kit bool) bool {
	trimmed := strings.TrimSpace(modelID)
	if trimmed == "" {
		return false
	}
	prefixLen := hostedSelectorPrefixLen
	if kit {
		prefixLen = remoteKitSelectorPrefixLen
	}
	return prefixLen+len(trimmed) <= maxRuntimeModelSelectorLen
}

func validByokInput(input httpapi.ByokInput) bool {
	trimmedModelID := strings.TrimSpace(input.ModelId)
	return validByokAddress(input.BaseUrl, input.Path, input.Endpoint, input.Protocol) &&
		trimmedModelID != "" && byokSelectorPrefixLen+len(trimmedModelID) <= maxRuntimeModelSelectorLen &&
		validByokDisplayName(input.DisplayName) &&
		(input.ApiKey == nil || len(*input.ApiKey) <= 4096) &&
		(input.ContextWindow == nil || *input.ContextWindow >= 1)
}

func modelSourceAppliedMatchesRequest(request httpapi.ModelSourceSwitchRequest, status httpapi.ModelSourceStatus) bool {
	if status.Mode != request.Mode {
		return false
	}
	if request.Mode == httpapi.ModelSourceModeSubscription && request.Runtime != nil && status.Runtime != *request.Runtime {
		return false
	}
	return true
}

func publicModelSourceStatus(status nodeservicesinternal.ModelSourceStatus) (httpapi.ModelSourceStatus, error) {
	public, err := convertJSON[httpapi.ModelSourceStatus](status)
	if err == nil && (!public.Mode.Valid() || !public.Runtime.Valid()) {
		err = errors.New("model source status has an unknown mode or Runtime")
	}
	return public, err
}

var subscriptionRuntimePriority = []httpapi.ModelSourceRuntime{
	httpapi.ModelSourceRuntimeClaude,
	httpapi.ModelSourceRuntimeCodex,
	httpapi.ModelSourceRuntimeAntigravity,
	httpapi.ModelSourceRuntimeGemini,
	httpapi.ModelSourceRuntimeCursor,
	httpapi.ModelSourceRuntimeOpencode,
	httpapi.ModelSourceRuntimeHermes,
	httpapi.ModelSourceRuntimeDsh,
}

// resolveDefaultSubscriptionRuntime maps the daemon's unconfigured fallback
// subscription runtime (mode="subscription", runtime_model="") onto a ready
// subscription runtime reported by the Computer when the fallback itself is not
// ready, preventing Codex-only or BYOR-only hosts from claiming Claude Code is
// active.
func resolveDefaultSubscriptionRuntime(status httpapi.ModelSourceStatus, computer agentruntimestate.LocalComputer) httpapi.ModelSourceStatus {
	if status.Mode != httpapi.ModelSourceModeSubscription || strings.TrimSpace(status.RuntimeModel) != "" {
		return status
	}
	ready := map[httpapi.ModelSourceRuntime]bool{}
	var preferred httpapi.ModelSourceRuntime
	if len(computer.RuntimeDiagnostics) > 0 {
		if active, err := agentruntimestate.ActiveLocalRuntimeDiagnostics(computer.RuntimeDiagnostics); err == nil {
			var diagnostics []struct {
				Type      string `json:"type"`
				Status    string `json:"status"`
				Preferred bool   `json:"preferred"`
			}
			if json.Unmarshal(active, &diagnostics) == nil {
				for _, diag := range diagnostics {
					if diag.Status != "ready" {
						continue
					}
					rt := httpapi.ModelSourceRuntime(diag.Type)
					if !rt.Valid() || rt == httpapi.ModelSourceRuntimePi {
						continue
					}
					ready[rt] = true
					if diag.Preferred && preferred == "" {
						preferred = rt
					}
				}
			}
		}
	}
	if len(ready) == 0 && len(computer.Runtimes) > 0 {
		var names []string
		if json.Unmarshal(computer.Runtimes, &names) == nil {
			for _, name := range names {
				rt := httpapi.ModelSourceRuntime(name)
				if rt.Valid() && rt != httpapi.ModelSourceRuntimePi {
					ready[rt] = true
				}
			}
		}
	}
	if len(ready) == 0 || ready[status.Runtime] {
		return status
	}
	if preferred != "" {
		status.Runtime = preferred
		return status
	}
	for _, candidate := range subscriptionRuntimePriority {
		if ready[candidate] {
			status.Runtime = candidate
			return status
		}
	}
	return status
}

func isValidReasoningEffortInput(raw string) bool {
	if strings.ContainsAny(raw, "\r\n") {
		return false
	}
	return agentregistry.IsValidReasoningEffortToken(strings.TrimSpace(raw))
}

// subscriptionRuntimeReadyOnComputer inspects a Computer's recorded diagnostics
// (and runtime inventory fallback) to report whether runtimeType is ready.
// known is false when the Computer has not published any runtime inventory yet.
func subscriptionRuntimeReadyOnComputer(diagnostics, runtimes []byte, runtimeType string) (ready bool, known bool) {
	if len(diagnostics) > 0 {
		if active, err := agentruntimestate.ActiveLocalRuntimeDiagnostics(diagnostics); err == nil {
			var entries []struct {
				Type   string `json:"type"`
				Status string `json:"status"`
			}
			if json.Unmarshal(active, &entries) == nil && len(entries) > 0 {
				for _, entry := range entries {
					if entry.Type == runtimeType {
						return entry.Status == "ready", true
					}
				}
				return false, true
			}
		}
	}
	if len(runtimes) > 0 {
		var names []string
		if json.Unmarshal(runtimes, &names) == nil && len(names) > 0 {
			for _, name := range names {
				if name == runtimeType {
					return true, true
				}
			}
			return false, true
		}
	}
	return false, false
}

// resolvePostApplySubscriptionTarget reconciles the post-apply host status with
// the pre-apply validated catalog target. When requestedModel was omitted and
// the host returned a fallback runtime model that does not support the
// requested reasoning_effort, it preserves preModel (already validated pre-apply)
// so a switch never fails with 400 after mutating the host.
func resolvePostApplySubscriptionTarget(
	diagnostics []byte,
	preDiagnostics []byte,
	runtimeType string,
	requestedModel string,
	appliedRuntimeModel string,
	preModel string,
	requestedEffort *string,
) (string, string, error) {
	resolvedModel, resolvedEffort, err := agentregistry.ResolveSubscriptionModelTarget(
		diagnostics,
		runtimeType,
		requestedModel,
		appliedRuntimeModel,
		requestedEffort,
	)
	if err == nil {
		return resolvedModel, resolvedEffort, nil
	}
	if strings.TrimSpace(requestedModel) == "" && strings.TrimSpace(preModel) != "" &&
		strings.TrimSpace(preModel) != strings.TrimSpace(appliedRuntimeModel) {
		if fallbackModel, fallbackEffort, fallbackErr := agentregistry.ResolveSubscriptionModelTarget(
			diagnostics,
			runtimeType,
			preModel,
			preModel,
			requestedEffort,
		); fallbackErr == nil {
			return fallbackModel, fallbackEffort, nil
		}
		if len(preDiagnostics) > 0 {
			if fallbackModel, fallbackEffort, fallbackErr := agentregistry.ResolveSubscriptionModelTarget(
				preDiagnostics,
				runtimeType,
				preModel,
				preModel,
				requestedEffort,
			); fallbackErr == nil {
				return fallbackModel, fallbackEffort, nil
			}
		}
	}
	return "", "", err
}

func inspectModelSourceSwitchTargets(
	ctx context.Context,
	agents *agentregistry.Service,
	tenantID, ownerActorID, computerID, onlyRuntime string,
	scope agentregistry.ComputerAgentScope,
	agentIDs []string,
) (matched int, allBusy bool, skipped []agentregistry.AffectedComputerAgent, err error) {
	if agents == nil {
		return 0, false, nil, nil
	}
	statuses, err := agents.ListComputerAgentModelStatuses(ctx, tenantID, ownerActorID, computerID)
	if err != nil {
		return 0, false, nil, err
	}
	busyCount := 0
	for _, item := range statuses {
		if !agentregistry.MatchesModelSourceSwitchScope(onlyRuntime, item.RuntimeType, item.Model) {
			continue
		}
		if !agentregistry.MatchesComputerAgentScope(scope, agentIDs, item.ActorID, item.AgentID, item.AgentType, item.FollowsAnotherMeRuntime) {
			continue
		}
		matched++
		if item.Busy {
			busyCount++
			skipped = append(skipped, agentregistry.AffectedComputerAgent{
				ActorID: item.ActorID,
				AgentID: item.AgentID,
				Name:    item.Name,
			})
		}
	}
	return matched, matched > 0 && busyCount == matched, skipped, nil
}

// hydrateSubscriptionStatusFromAgents reflects the persisted subscription model
// and reasoning effort stored on Postgres Agents back onto GET /model-source,
// because the daemon's local model-source status only carries the runtime default.
func hydrateSubscriptionStatusFromAgents(status httpapi.ModelSourceStatus, agents []httpapi.ModelSourceComputerAgent) httpapi.ModelSourceStatus {
	if status.Mode != httpapi.ModelSourceModeSubscription || len(agents) == 0 {
		return status
	}
	var matching []httpapi.ModelSourceComputerAgent
	for _, agent := range agents {
		if agent.Runtime == status.Runtime && strings.TrimSpace(agent.Model) != "" {
			matching = append(matching, agent)
		}
	}
	if len(matching) == 0 {
		return status
	}
	var anchor *httpapi.ModelSourceComputerAgent
	for i := range matching {
		if matching[i].AgentType == httpapi.ModelSourceComputerAgentTypeAnotherme {
			anchor = &matching[i]
			break
		}
	}
	if anchor == nil {
		firstModel := strings.TrimSpace(matching[0].Model)
		firstEffort := strings.TrimSpace(derefString(matching[0].ReasoningEffort))
		sameModel := true
		sameEffort := true
		for _, agent := range matching[1:] {
			if strings.TrimSpace(agent.Model) != firstModel {
				sameModel = false
				break
			}
			if strings.TrimSpace(derefString(agent.ReasoningEffort)) != firstEffort {
				sameEffort = false
			}
		}
		if sameModel {
			candidate := matching[0]
			if !sameEffort {
				candidate.ReasoningEffort = nil
			}
			anchor = &candidate
		}
	}
	if anchor == nil {
		return status
	}
	status.RuntimeModel = strings.TrimSpace(anchor.Model)
	if effort := strings.TrimSpace(derefString(anchor.ReasoningEffort)); effort != "" {
		status.ReasoningEffort = &effort
	} else {
		status.ReasoningEffort = nil
	}
	return status
}
