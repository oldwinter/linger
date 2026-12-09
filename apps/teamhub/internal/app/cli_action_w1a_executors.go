package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentregistry"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/localailab"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
	"github.com/simplexai-labs/linger/contracts-go/nodeservicesinternal"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type privacyPolicyDowngradeParams struct {
	Mode                   string   `json:"mode"`
	BlockCategories        []string `json:"block_categories"`
	MaxHighRiskBeforeBlock int      `json:"max_high_risk_before_block"`
	LocalClassifierEnabled bool     `json:"local_classifier_enabled"`
}

type privacyRoutingDowngradeParams struct {
	TaskKind                     string  `json:"task_kind"`
	Tier                         string  `json:"tier"`
	LatencyBudgetMs              int     `json:"latency_budget_ms"`
	MinConfidence                float64 `json:"min_confidence"`
	MaxConsecutiveToolErrors     int     `json:"max_consecutive_tool_errors"`
	MaxSchemaRetries             int     `json:"max_schema_retries"`
	RequirePrivacyAirlockOnCloud bool    `json:"require_privacy_airlock_on_cloud"`
}

type privacyGlossaryMutateParams struct {
	Mode string `json:"mode"` // "remove" or "clear"
	Term string `json:"term,omitempty"`
}

type privacyVaultClearParams struct {
	SessionID string `json:"session_id"`
}

type modelsActionConfirmParams struct {
	Action      string   `json:"action"`
	ModelID     string   `json:"model_id"`
	UnloadFirst []string `json:"unload_first,omitempty"`
	Force       bool     `json:"force,omitempty"`
}

type modelsKitApplyParams struct {
	Channel    string `json:"channel,omitempty"`
	ForceRetry bool   `json:"force_retry,omitempty"`
}

type modelsSourceSwitchParams struct {
	Mode            string   `json:"mode"`
	Runtime         string   `json:"runtime,omitempty"`
	LocalModelID    string   `json:"local_model_id,omitempty"`
	ModelID         string   `json:"model_id,omitempty"`
	Model           string   `json:"model,omitempty"`
	ReasoningEffort string   `json:"reasoning_effort,omitempty"`
	AgentScope      string   `json:"agent_scope,omitempty"`
	AgentIDs        []string `json:"agent_ids,omitempty"`
	OnBusy          string   `json:"on_busy,omitempty"`
	ForceTerminate  bool     `json:"force_terminate,omitempty"`
}

type modelsMagpieTakeoverParams struct {
	Runtimes       []string `json:"runtimes,omitempty"`
	Port           *int     `json:"port,omitempty"`
	FallbackPolicy string   `json:"fallback_policy,omitempty"`
	DefaultModelID string   `json:"default_model_id,omitempty"`
	SetPiDefault   *bool    `json:"set_pi_default,omitempty"`
}

type cliActionHandlerFunc struct {
	checkTOCTOU func(ctx context.Context, req typedcard.CliActionConfirmationRequest) error
	execute     func(ctx context.Context, decision typedcard.ClaimedDecision, req typedcard.CliActionConfirmationRequest) (typedcard.DecisionResult, error)
}

func (h cliActionHandlerFunc) CheckTOCTOU(ctx context.Context, req typedcard.CliActionConfirmationRequest) error {
	if h.checkTOCTOU == nil {
		return nil
	}
	return h.checkTOCTOU(ctx, req)
}

func (h cliActionHandlerFunc) Execute(ctx context.Context, decision typedcard.ClaimedDecision, req typedcard.CliActionConfirmationRequest) (typedcard.DecisionResult, error) {
	return h.execute(ctx, decision, req)
}

// cliActionFailed settles a confirmed CLI action card in the terminal "failed"
// state with a sanitized human-readable outcome without triggering runner retries.
func cliActionFailed(outcome string) (typedcard.DecisionResult, error) {
	return typedcard.DecisionResult{Status: "failed", Outcome: outcome}, nil
}

// registerW1ACliActionHandlers binds all 11 Wave 1A Tier C confirmation
// executors on the App's CliActionRegistry so approved cards execute cleanly.
func (a *App) registerW1ACliActionHandlers() {
	if a == nil || a.cliActions == nil {
		return
	}
	registrations := map[string]CliActionHandler{
		cliActionCodePrivacyPolicyDowngrade:  a.privacyPolicyDowngradeExecutor(),
		cliActionCodePrivacyRoutingDowngrade: a.privacyRoutingDowngradeExecutor(),
		cliActionCodePrivacyGlossaryMutate:   a.privacyGlossaryMutateExecutor(),
		cliActionCodePrivacyVaultClear:       a.privacyVaultClearExecutor(),
		cliActionCodeModelsDownload:          a.modelsConfirmActionExecutor("download"),
		cliActionCodeModelsRemove:            a.modelsConfirmActionExecutor("remove"),
		cliActionCodeModelsLoadForce:         a.modelsConfirmActionExecutor("load"),
		cliActionCodeModelsKitApply:          a.modelsKitApplyExecutor(),
		cliActionCodeModelsSourceSwitch:      a.modelsSourceSwitchExecutor(),
		cliActionCodeModelsMagpieTakeover:    a.modelsMagpieTakeoverExecutor(),
		cliActionCodeModelsMagpieRestore:     a.modelsMagpieRestoreExecutor(),
	}
	for code, handler := range registrations {
		if _, exists := a.cliActions.Lookup(code); exists {
			continue
		}
		_ = a.cliActions.Register(code, handler)
	}
}

func (a *App) privacyPolicyDowngradeExecutor() CliActionHandler {
	return cliActionHandlerFunc{
		checkTOCTOU: func(ctx context.Context, req typedcard.CliActionConfirmationRequest) error {
			if req.ExpectedStateVersion == "" {
				return nil
			}
			computer, err := a.lookupLocalComputer(ctx, req.ComputerID)
			if err != nil {
				return err
			}
			cfg, err := a.localAiLabService().GetPrivacyRouterConfig(ctx, computer.Owner.TenantID, computer.ComputerID)
			if err != nil {
				return err
			}
			if privacyPolicyFingerprint(cfg.Policy) != req.ExpectedStateVersion {
				return errors.New("privacy policy changed before approval")
			}
			return nil
		},
		execute: func(ctx context.Context, _ typedcard.ClaimedDecision, req typedcard.CliActionConfirmationRequest) (typedcard.DecisionResult, error) {
			var params privacyPolicyDowngradeParams
			if err := json.Unmarshal(req.Params, &params); err != nil {
				return cliActionFailed("invalid policy parameters")
			}
			computer, err := a.lookupLocalComputer(ctx, req.ComputerID)
			if err != nil {
				return cliActionFailed("local computer unavailable")
			}
			saved, err := a.applyPrivacyPolicyUpdate(ctx, computer, localailab.PrivacyPolicyState{
				Mode:                   params.Mode,
				BlockCategories:        params.BlockCategories,
				MaxHighRiskBeforeBlock: params.MaxHighRiskBeforeBlock,
				LocalClassifierEnabled: params.LocalClassifierEnabled,
			})
			if err != nil {
				return cliActionFailed("could not apply privacy policy")
			}
			return typedcard.DecisionResult{
				Status: "succeeded",
				Data:   map[string]any{"computer_id": computer.ComputerID, "mode": saved.Mode},
			}, nil
		},
	}
}

func (a *App) privacyRoutingDowngradeExecutor() CliActionHandler {
	return cliActionHandlerFunc{
		checkTOCTOU: func(ctx context.Context, req typedcard.CliActionConfirmationRequest) error {
			if req.ExpectedStateVersion == "" {
				return nil
			}
			var params privacyRoutingDowngradeParams
			if err := json.Unmarshal(req.Params, &params); err != nil {
				return errors.New("invalid routing parameters")
			}
			computer, err := a.lookupLocalComputer(ctx, req.ComputerID)
			if err != nil {
				return err
			}
			cfg, err := a.localAiLabService().GetPrivacyRouterConfig(ctx, computer.Owner.TenantID, computer.ComputerID)
			if err != nil {
				return err
			}
			current, ok := cfg.RoutingPolicies[params.TaskKind]
			if !ok || privacyRoutingFingerprint(current) != req.ExpectedStateVersion {
				return errors.New("routing policy changed before approval")
			}
			return nil
		},
		execute: func(ctx context.Context, _ typedcard.ClaimedDecision, req typedcard.CliActionConfirmationRequest) (typedcard.DecisionResult, error) {
			var params privacyRoutingDowngradeParams
			if err := json.Unmarshal(req.Params, &params); err != nil {
				return cliActionFailed("invalid routing parameters")
			}
			computer, err := a.lookupLocalComputer(ctx, req.ComputerID)
			if err != nil {
				return cliActionFailed("local computer unavailable")
			}
			saved, err := a.applyPrivacyRoutingUpdate(ctx, computer, localailab.TaskRoutingPolicy{
				TaskKind:                     params.TaskKind,
				Tier:                         params.Tier,
				LatencyBudgetMs:              params.LatencyBudgetMs,
				MinConfidence:                params.MinConfidence,
				MaxConsecutiveToolErrors:     params.MaxConsecutiveToolErrors,
				MaxSchemaRetries:             params.MaxSchemaRetries,
				RequirePrivacyAirlockOnCloud: params.RequirePrivacyAirlockOnCloud,
			})
			if err != nil {
				return cliActionFailed("could not apply routing policy")
			}
			return typedcard.DecisionResult{
				Status: "succeeded",
				Data:   map[string]any{"computer_id": computer.ComputerID, "task_kind": saved.TaskKind, "tier": saved.Tier},
			}, nil
		},
	}
}

func (a *App) privacyGlossaryMutateExecutor() CliActionHandler {
	return cliActionHandlerFunc{
		checkTOCTOU: func(ctx context.Context, req typedcard.CliActionConfirmationRequest) error {
			if req.ExpectedStateVersion == "" {
				return nil
			}
			computer, err := a.lookupLocalComputer(ctx, req.ComputerID)
			if err != nil {
				return err
			}
			cfg, err := a.localAiLabService().GetPrivacyRouterConfig(ctx, computer.Owner.TenantID, computer.ComputerID)
			if err != nil {
				return err
			}
			if privacyGlossaryFingerprint(cfg.Glossary) != req.ExpectedStateVersion {
				return errors.New("glossary changed before approval")
			}
			return nil
		},
		execute: func(ctx context.Context, _ typedcard.ClaimedDecision, req typedcard.CliActionConfirmationRequest) (typedcard.DecisionResult, error) {
			var params privacyGlossaryMutateParams
			if err := json.Unmarshal(req.Params, &params); err != nil {
				return cliActionFailed("invalid glossary parameters")
			}
			computer, err := a.lookupLocalComputer(ctx, req.ComputerID)
			if err != nil {
				return cliActionFailed("local computer unavailable")
			}
			cfg, err := a.localAiLabService().GetPrivacyRouterConfig(ctx, computer.Owner.TenantID, computer.ComputerID)
			if err != nil {
				return cliActionFailed("privacy config unavailable")
			}
			switch params.Mode {
			case "clear":
				cfg.Glossary = []localailab.GlossaryEntry{}
			case "remove":
				filtered := make([]localailab.GlossaryEntry, 0, len(cfg.Glossary))
				removed := false
				for _, entry := range cfg.Glossary {
					if entry.Term == params.Term {
						removed = true
						continue
					}
					filtered = append(filtered, entry)
				}
				if !removed {
					return cliActionFailed("glossary term no longer exists")
				}
				cfg.Glossary = filtered
			default:
				return cliActionFailed("unsupported glossary mutation mode")
			}
			saved, err := a.localAiLabService().SavePrivacyRouterConfig(ctx, cfg)
			if err != nil {
				return cliActionFailed("could not save updated glossary")
			}
			if localComputerOnline(computer.Status, computer.LastSeenAt, time.Now()) {
				_, _ = a.dispatchDaemonLocalAiControl(ctx, computer, "update_glossary", map[string]any{
					"entries": saved.Glossary,
				})
			}
			return typedcard.DecisionResult{
				Status: "succeeded",
				Data:   map[string]any{"computer_id": computer.ComputerID, "glossary_count": len(saved.Glossary)},
			}, nil
		},
	}
}

func (a *App) privacyVaultClearExecutor() CliActionHandler {
	return cliActionHandlerFunc{
		execute: func(ctx context.Context, _ typedcard.ClaimedDecision, req typedcard.CliActionConfirmationRequest) (typedcard.DecisionResult, error) {
			var params privacyVaultClearParams
			if err := json.Unmarshal(req.Params, &params); err != nil || !isSafeLocalAiPathSegment(params.SessionID) {
				return cliActionFailed("invalid session_id")
			}
			computer, err := a.lookupLocalComputer(ctx, req.ComputerID)
			if err != nil {
				return cliActionFailed("local computer unavailable")
			}
			if !localComputerOnline(computer.Status, computer.LastSeenAt, time.Now()) {
				return cliActionFailed("local computer is offline")
			}
			if _, err := a.dispatchDaemonLocalAiControl(ctx, computer, "purge_vault", map[string]any{"session_id": params.SessionID}); err != nil {
				return cliActionFailed("could not purge session vault")
			}
			return typedcard.DecisionResult{
				Status: "succeeded",
				Data:   map[string]any{"computer_id": computer.ComputerID, "session_id": params.SessionID, "purged": true},
			}, nil
		},
	}
}

func (a *App) modelsConfirmActionExecutor(expectedAction string) CliActionHandler {
	return cliActionHandlerFunc{
		execute: func(ctx context.Context, _ typedcard.ClaimedDecision, req typedcard.CliActionConfirmationRequest) (typedcard.DecisionResult, error) {
			var params modelsActionConfirmParams
			if err := json.Unmarshal(req.Params, &params); err != nil || params.Action != expectedAction || !localModelIDPattern.MatchString(params.ModelID) {
				return cliActionFailed("invalid model action parameters")
			}
			if a.localComputers == nil {
				return cliActionFailed("local computers service unavailable")
			}
			computer, err := a.lookupLocalComputer(ctx, req.ComputerID)
			if err != nil {
				return cliActionFailed("local computer unavailable")
			}
			if !localComputerOnline(computer.Status, computer.LastSeenAt, time.Now()) {
				return cliActionFailed("local computer is offline")
			}
			refusal, err := a.localComputers.ActOnLocalModels(ctx, roomagent.LocalModelActionCommand{
				TenantID:     computer.Owner.TenantID,
				OwnerActorID: req.SponsorActorID,
				ComputerID:   computer.ComputerID,
				RequestID:    ids.New("local_model_action"),
				Action:       params.Action,
				ModelID:      params.ModelID,
				UnloadFirst:  params.UnloadFirst,
				Force:        params.Force,
				ExpiresAt:    time.Now().UTC().Add(localModelActionLifetime),
			})
			if err != nil {
				return cliActionFailed("local model action failed")
			}
			if refusal != nil {
				return cliActionFailed("refused: " + refusal.Code)
			}
			return typedcard.DecisionResult{
				Status: "succeeded",
				Data:   map[string]any{"computer_id": computer.ComputerID, "model_id": params.ModelID, "action": params.Action},
			}, nil
		},
	}
}

func (a *App) modelsKitApplyExecutor() CliActionHandler {
	return cliActionHandlerFunc{
		execute: func(ctx context.Context, _ typedcard.ClaimedDecision, req typedcard.CliActionConfirmationRequest) (typedcard.DecisionResult, error) {
			var params modelsKitApplyParams
			if err := json.Unmarshal(req.Params, &params); err != nil {
				return cliActionFailed("invalid kit apply parameters")
			}
			management, ok := a.localComputers.(roomagent.LocalModelsKitManagement)
			if !ok || management == nil {
				return cliActionFailed("kit update service unavailable")
			}
			computer, err := a.lookupLocalComputer(ctx, req.ComputerID)
			if err != nil {
				return cliActionFailed("local computer unavailable")
			}
			if !localComputerOnline(computer.Status, computer.LastSeenAt, time.Now()) {
				return cliActionFailed("local computer is offline")
			}
			var forceRetry *bool
			if params.ForceRetry {
				v := true
				forceRetry = &v
			}
			result, err := management.ActOnLocalModelsKit(ctx, roomagent.LocalModelsKitActionCommand{
				TenantID:     computer.Owner.TenantID,
				OwnerActorID: req.SponsorActorID,
				ComputerID:   computer.ComputerID,
				RequestID:    ids.New("local_models_kit_action"),
				Action:       "apply",
				ForceRetry:   forceRetry,
				Channel:      params.Channel,
				ExpiresAt:    time.Now().UTC().Add(localModelActionLifetime),
			})
			if err != nil {
				return cliActionFailed("kit update failed")
			}
			if !result.Accepted {
				code := "kit update refused"
				if result.Refusal != nil && result.Refusal.Code != "" {
					code = "refused: " + result.Refusal.Code
				}
				return cliActionFailed(code)
			}
			return typedcard.DecisionResult{
				Status: "succeeded",
				Data:   map[string]any{"computer_id": computer.ComputerID, "action": "apply", "accepted": true},
			}, nil
		},
	}
}

func (a *App) modelsSourceSwitchExecutor() CliActionHandler {
	return cliActionHandlerFunc{
		checkTOCTOU: func(ctx context.Context, req typedcard.CliActionConfirmationRequest) error {
			if req.ExpectedStateVersion == "" {
				return nil
			}
			management, ok := a.localComputers.(roomagent.ModelSourceManagement)
			if !ok || management == nil {
				return errors.New("model source service unavailable")
			}
			computer, err := a.lookupLocalComputer(ctx, req.ComputerID)
			if err != nil {
				return err
			}
			currentRaw, err := management.LocalComputerModelSource(ctx, modelSourceTarget(computer))
			if err != nil {
				return err
			}
			currentPub, err := publicModelSourceStatus(currentRaw)
			if err != nil {
				return err
			}
			currentPub = resolveDefaultSubscriptionRuntime(currentPub, computer)
			if modelSourceStateFingerprint(currentPub) != req.ExpectedStateVersion {
				return errors.New("model source changed before approval")
			}
			return nil
		},
		execute: func(ctx context.Context, _ typedcard.ClaimedDecision, req typedcard.CliActionConfirmationRequest) (typedcard.DecisionResult, error) {
			var params modelsSourceSwitchParams
			if err := json.Unmarshal(req.Params, &params); err != nil {
				return cliActionFailed("invalid switch parameters")
			}
			management, ok := a.localComputers.(roomagent.ModelSourceManagement)
			if !ok || management == nil {
				return cliActionFailed("model source service unavailable")
			}
			computer, err := a.lookupLocalComputer(ctx, req.ComputerID)
			if err != nil {
				return cliActionFailed("local computer unavailable")
			}
			if !localComputerOnline(computer.Status, computer.LastSeenAt, time.Now()) {
				return cliActionFailed("local computer is offline")
			}
			releaseSwitch, lockErr := a.acquireModelSourceSwitchLock(ctx, computer.ComputerID)
			if lockErr != nil {
				return cliActionFailed("model source switch canceled while waiting for in-progress switch")
			}
			defer releaseSwitch()
			currentRaw, err := management.LocalComputerModelSource(ctx, modelSourceTarget(computer))
			if err != nil {
				return cliActionFailed("could not inspect model source")
			}
			currentPub, err := publicModelSourceStatus(currentRaw)
			if err != nil {
				return cliActionFailed("invalid current model source")
			}
			directPi := currentPub.DirectPi != nil && *currentPub.DirectPi
			switchReq := httpapi.ModelSourceSwitchRequest{
				Mode: httpapi.ModelSourceMode(params.Mode),
			}
			if params.Runtime != "" {
				rt := httpapi.ModelSourceRuntime(params.Runtime)
				switchReq.Runtime = &rt
			}
			if params.LocalModelID != "" {
				id := params.LocalModelID
				switchReq.LocalModelId = &id
			}
			requestedModel := strings.TrimSpace(params.Model)
			if requestedModel == "" {
				requestedModel = strings.TrimSpace(params.ModelID)
			}
			var effortPtr *string
			if params.ReasoningEffort != "" {
				if !isValidReasoningEffortInput(params.ReasoningEffort) {
					return cliActionFailed("invalid reasoning_effort value")
				}
				trimmedEffort := strings.TrimSpace(params.ReasoningEffort)
				effortPtr = &trimmedEffort
			}
			busyPolicy := agentregistry.BusyAgentPolicyReject
			switch params.OnBusy {
			case string(agentregistry.BusyAgentPolicyDefer):
				busyPolicy = agentregistry.BusyAgentPolicyDefer
			case string(agentregistry.BusyAgentPolicySkip):
				busyPolicy = agentregistry.BusyAgentPolicySkip
			case string(agentregistry.BusyAgentPolicyTerminate):
				busyPolicy = agentregistry.BusyAgentPolicyTerminate
			default:
				if params.ForceTerminate {
					busyPolicy = agentregistry.BusyAgentPolicyTerminate
				}
			}
			agentScope := agentregistry.ComputerAgentScopeAll
			switch params.AgentScope {
			case string(agentregistry.ComputerAgentScopeFollowDefault):
				agentScope = agentregistry.ComputerAgentScopeFollowDefault
			case string(agentregistry.ComputerAgentScopeSelected):
				agentScope = agentregistry.ComputerAgentScopeSelected
			}
			if agentScope == agentregistry.ComputerAgentScopeAll && len(params.AgentIDs) > 0 {
				agentScope = agentregistry.ComputerAgentScopeSelected
			}

			var (
				preModel  string
				preEffort string
			)
			if switchReq.Mode == httpapi.ModelSourceModeSubscription && switchReq.Runtime != nil {
				preModel, preEffort, err = agentregistry.ResolveSubscriptionModelTarget(
					computer.RuntimeDiagnostics,
					string(*switchReq.Runtime),
					requestedModel,
					"",
					effortPtr,
				)
				if err != nil {
					return cliActionFailed("invalid model or reasoning_effort for selected runtime")
				}
			}
			onlyRuntime := modelSourceSwitchOnlyRuntime(switchReq.Mode, directPi)
			if busyPolicy == agentregistry.BusyAgentPolicyReject && a.agents != nil {
				busy, busyErr := a.agents.BusyComputerAgentsInScope(
					ctx,
					computer.Owner.TenantID,
					req.SponsorActorID,
					computer.ComputerID,
					onlyRuntime,
					agentScope,
					params.AgentIDs,
				)
				if busyErr != nil {
					return cliActionFailed("could not inspect busy agents on computer")
				}
				if len(busy) > 0 {
					return cliActionFailed(fmt.Sprintf("%d busy agent(s) on this computer have active runs; retry with --on-busy defer or --force-terminate", len(busy)))
				}
			}

			skipHostApply := false
			var preSkippedAgents []agentregistry.AffectedComputerAgent
			if switchReq.Mode == httpapi.ModelSourceModeSubscription && switchReq.Runtime != nil && agentScope != agentregistry.ComputerAgentScopeAll {
				if ready, known := subscriptionRuntimeReadyOnComputer(computer.RuntimeDiagnostics, computer.Runtimes, string(*switchReq.Runtime)); known && !ready {
					return cliActionFailed("selected subscription runtime is not ready on this computer")
				}
				// Partial/scoped subscription switches must not overwrite global
				// host model-source.json or tear down BYOK/local models used by
				// out-of-scope Pi Agents on the same Computer.
				skipHostApply = true
			}
			if !skipHostApply && a.agents != nil && (busyPolicy == agentregistry.BusyAgentPolicySkip || agentScope == agentregistry.ComputerAgentScopeSelected) {
				matched, allBusy, skipped, inspectErr := inspectModelSourceSwitchTargets(
					ctx,
					a.agents,
					computer.Owner.TenantID,
					req.SponsorActorID,
					computer.ComputerID,
					onlyRuntime,
					agentScope,
					params.AgentIDs,
				)
				if inspectErr != nil {
					return cliActionFailed("could not inspect agents on computer")
				}
				if (agentScope == agentregistry.ComputerAgentScopeSelected && matched == 0) ||
					(busyPolicy == agentregistry.BusyAgentPolicySkip && allBusy) {
					skipHostApply = true
					preSkippedAgents = skipped
				}
			}

			applyCtx, cancelApply := context.WithTimeout(context.WithoutCancel(ctx), modelSourceApplyLifetime)
			defer cancelApply()

			var (
				resultMode        string
				targetRuntime     string
				targetModel       string
				targetEffort      string
				effectiveDirectPi = directPi
				runAgentSwitch    = true
			)
			if skipHostApply {
				if switchReq.Mode == httpapi.ModelSourceModeSubscription && switchReq.Runtime != nil {
					resultMode = string(httpapi.ModelSourceModeSubscription)
					targetRuntime = string(*switchReq.Runtime)
					targetModel = preModel
					if targetModel == "" {
						if currentPub.Mode == httpapi.ModelSourceModeSubscription && string(currentPub.Runtime) == targetRuntime && strings.TrimSpace(currentPub.RuntimeModel) != "" {
							targetModel = strings.TrimSpace(currentPub.RuntimeModel)
						} else {
							targetModel = targetRuntime + "-default"
						}
					}
					targetEffort = preEffort
					if effortPtr != nil {
						targetEffort = *effortPtr
					}
				} else {
					resultMode = string(currentPub.Mode)
					targetRuntime = string(currentPub.Runtime)
					targetModel = currentPub.RuntimeModel
					if currentPub.ReasoningEffort != nil {
						targetEffort = *currentPub.ReasoningEffort
					}
					runAgentSwitch = false
				}
			} else {
				if switchReq.Mode == httpapi.ModelSourceModeByok {
					if !currentPub.Byok.Configured || !currentPub.Byok.KeySaved || currentPub.Byok.BaseUrl == nil || currentPub.Byok.Protocol == nil {
						return cliActionFailed("saved BYOK configuration is missing")
					}
					if err := validateByokProbeBaseURL(ctx, *currentPub.Byok.BaseUrl); err != nil {
						return cliActionFailed("saved BYOK URL blocked by SSRF policy")
					}
					reuse := true
					modelID := strings.TrimSpace(params.ModelID)
					if modelID == "" {
						modelID = strings.TrimSpace(derefString(currentPub.Byok.ModelId))
					}
					switchReq.Byok = &httpapi.ByokInput{
						BaseUrl:       *currentPub.Byok.BaseUrl,
						Path:          derefString(currentPub.Byok.Path),
						Endpoint:      derefString(currentPub.Byok.Endpoint),
						Protocol:      *currentPub.Byok.Protocol,
						ModelId:       modelID,
						ContextWindow: currentPub.Byok.ContextWindow,
						ReuseSavedKey: &reuse,
					}
				}
				commandRuntime := modelSourceCommandRuntime(switchReq, directPi)
				command, err := convertJSON[nodeservicesinternal.ModelSourceApplyCommand](httpapi.ModelSourceSwitchRequest{
					Mode: switchReq.Mode, Runtime: commandRuntime, LocalModelId: switchReq.LocalModelId, Byok: switchReq.Byok,
				})
				if err != nil {
					return cliActionFailed("could not encode switch command")
				}
				status, err := management.ApplyLocalComputerModelSource(applyCtx, modelSourceTarget(computer), command)
				if err != nil {
					return cliActionFailed("model source switch refused or failed")
				}
				publicStatus, pubErr := publicModelSourceStatus(status)
				if pubErr != nil || strings.TrimSpace(status.RuntimeModel) == "" || !modelSourceAppliedMatchesRequest(switchReq, publicStatus) {
					return cliActionFailed("model source apply returned an unexpected or incomplete status")
				}
				resultMode = string(status.Mode)
				targetRuntime = string(status.Runtime)
				targetModel = status.RuntimeModel
				if status.ReasoningEffort != nil {
					targetEffort = *status.ReasoningEffort
				}
				if switchReq.Mode == httpapi.ModelSourceModeSubscription {
					diagnostics := computer.RuntimeDiagnostics
					if a.agentRuntimeState != nil {
						if refreshed, getErr := a.agentRuntimeState.GetLocalComputer(applyCtx, computer.ComputerID); getErr == nil && len(refreshed.RuntimeDiagnostics) > 0 {
							diagnostics = refreshed.RuntimeDiagnostics
						}
					}
					resolvedModel, resolvedEffort, resolveErr := resolvePostApplySubscriptionTarget(
						diagnostics,
						computer.RuntimeDiagnostics,
						string(status.Runtime),
						requestedModel,
						status.RuntimeModel,
						preModel,
						effortPtr,
					)
					if resolveErr != nil {
						return cliActionFailed("invalid model or reasoning_effort for selected runtime")
					}
					if resolvedModel != "" {
						targetModel = resolvedModel
					}
					if effortPtr != nil || resolvedEffort != "" {
						targetEffort = resolvedEffort
					}
				} else if effortPtr != nil {
					targetEffort = *effortPtr
				}
				effectiveDirectPi = directPi || (status.DirectPi != nil && *status.DirectPi)
			}

			updatedAgents := 0
			terminatedRuns := 0
			var (
				deferredAgents []agentregistry.AffectedComputerAgent
				skippedAgents  []agentregistry.AffectedComputerAgent
			)
			if !runAgentSwitch {
				skippedAgents = preSkippedAgents
			} else if a.cliComputerRuntimeSwitcher != nil || a.agents != nil {
				switchInput := agentregistry.ComputerRuntimeSwitch{
					TenantID:        computer.Owner.TenantID,
					OwnerActorID:    req.SponsorActorID,
					ComputerID:      computer.ComputerID,
					OnlyRuntimeType: modelSourceSwitchOnlyRuntime(switchReq.Mode, effectiveDirectPi),
					RuntimeType:     targetRuntime,
					Model:           targetModel,
					ReasoningEffort: targetEffort,
					TerminateWork:   busyPolicy == agentregistry.BusyAgentPolicyTerminate,
					BusyPolicy:      busyPolicy,
					Scope:           agentScope,
					AgentIDs:        params.AgentIDs,
				}
				var (
					result    agentregistry.ComputerRuntimeSwitchResult
					switchErr error
				)
				if a.cliComputerRuntimeSwitcher != nil {
					result, switchErr = a.cliComputerRuntimeSwitcher(applyCtx, switchInput)
				} else {
					result, switchErr = a.agents.SwitchComputerRuntime(applyCtx, switchInput)
				}
				if switchErr != nil {
					if skipHostApply {
						return cliActionFailed("switching agent runtimes failed")
					}
					return cliActionFailed("model source applied on host, but switching agent runtimes failed")
				}
				if len(result.TerminatedRuns) > 0 {
					a.stopTerminatedRuns(ctx, result.TerminatedRuns)
				}
				if len(result.BusyAgents) > 0 {
					if skipHostApply {
						return cliActionFailed(fmt.Sprintf("%d busy agent(s) on this computer have active runs; retry with --on-busy defer or --force-terminate", len(result.BusyAgents)))
					}
					return cliActionFailed(fmt.Sprintf("model source applied on host, but %d busy agent(s) were not switched; retry with --on-busy defer or --force-terminate", len(result.BusyAgents)))
				}
				updatedAgents = result.UpdatedAgents
				terminatedRuns = len(result.TerminatedRuns)
				deferredAgents = result.DeferredAgents
				skippedAgents = result.SkippedAgents
			}
			data := map[string]any{
				"computer_id":          computer.ComputerID,
				"mode":                 resultMode,
				"runtime":              targetRuntime,
				"runtime_model":        targetModel,
				"updated_agent_count":  updatedAgents,
				"deferred_agent_count": len(deferredAgents),
				"skipped_agent_count":  len(skippedAgents),
				"terminated_run_count": terminatedRuns,
			}
			if targetEffort != "" {
				data["reasoning_effort"] = targetEffort
			}
			if busyPolicy != agentregistry.BusyAgentPolicyReject {
				data["on_busy"] = string(busyPolicy)
			}
			if len(deferredAgents) > 0 {
				items := make([]map[string]any, 0, len(deferredAgents))
				for _, item := range deferredAgents {
					items = append(items, map[string]any{
						"actor_id": item.ActorID,
						"agent_id": item.AgentID,
						"name":     item.Name,
					})
				}
				data["deferred_agents"] = items
			}
			if len(skippedAgents) > 0 {
				items := make([]map[string]any, 0, len(skippedAgents))
				for _, item := range skippedAgents {
					items = append(items, map[string]any{
						"actor_id": item.ActorID,
						"agent_id": item.AgentID,
						"name":     item.Name,
					})
				}
				data["skipped_agents"] = items
			}
			return typedcard.DecisionResult{
				Status: "succeeded",
				Data:   data,
			}, nil
		},
	}
}

func (a *App) modelsMagpieTakeoverExecutor() CliActionHandler {
	return cliActionHandlerFunc{
		execute: func(ctx context.Context, _ typedcard.ClaimedDecision, req typedcard.CliActionConfirmationRequest) (typedcard.DecisionResult, error) {
			var params modelsMagpieTakeoverParams
			if err := json.Unmarshal(req.Params, &params); err != nil {
				return cliActionFailed("invalid magpie takeover parameters")
			}
			computer, err := a.lookupLocalComputer(ctx, req.ComputerID)
			if err != nil {
				return cliActionFailed("local computer unavailable")
			}
			if !localComputerOnline(computer.Status, computer.LastSeenAt, time.Now()) {
				return cliActionFailed("local computer is offline")
			}
			payload := map[string]any{}
			if len(params.Runtimes) > 0 {
				payload["runtimes"] = params.Runtimes
			}
			if params.Port != nil {
				payload["port"] = *params.Port
			}
			if params.FallbackPolicy != "" {
				switch httpapi.LocalGatewayFallbackPolicy(params.FallbackPolicy) {
				case httpapi.LocalGatewayFallbackPolicyFailFast,
					httpapi.LocalGatewayFallbackPolicyLocalOmlx,
					httpapi.LocalGatewayFallbackPolicyDirect:
					payload["fallback_policy"] = params.FallbackPolicy
				default:
					return cliActionFailed("invalid magpie fallback_policy")
				}
			}
			if params.DefaultModelID != "" {
				payload["default_model_id"] = params.DefaultModelID
			}
			if params.SetPiDefault != nil {
				payload["set_pi_default"] = *params.SetPiDefault
			}
			status, err := a.dispatchLocalGatewayControl(ctx, computer, "local_gateway_takeover", payload)
			if err != nil {
				return cliActionFailed("magpie takeover failed")
			}
			return typedcard.DecisionResult{
				Status: "succeeded",
				Data:   projectAgentMagpieStatus(computer.ComputerID, status),
			}, nil
		},
	}
}

func (a *App) modelsMagpieRestoreExecutor() CliActionHandler {
	return cliActionHandlerFunc{
		execute: func(ctx context.Context, _ typedcard.ClaimedDecision, req typedcard.CliActionConfirmationRequest) (typedcard.DecisionResult, error) {
			computer, err := a.lookupLocalComputer(ctx, req.ComputerID)
			if err != nil {
				return cliActionFailed("local computer unavailable")
			}
			if !localComputerOnline(computer.Status, computer.LastSeenAt, time.Now()) {
				return cliActionFailed("local computer is offline")
			}
			status, err := a.dispatchLocalGatewayControl(ctx, computer, "local_gateway_restore", nil)
			if err != nil {
				return cliActionFailed("magpie restore failed")
			}
			return typedcard.DecisionResult{
				Status: "succeeded",
				Data:   projectAgentMagpieStatus(computer.ComputerID, status),
			}, nil
		},
	}
}
