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
	Mode           string `json:"mode"`
	Runtime        string `json:"runtime,omitempty"`
	LocalModelID   string `json:"local_model_id,omitempty"`
	ModelID        string `json:"model_id,omitempty"`
	ForceTerminate bool   `json:"force_terminate,omitempty"`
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
				return typedcard.DecisionResult{Status: "failed", Outcome: "invalid policy parameters"}, nil
			}
			computer, err := a.lookupLocalComputer(ctx, req.ComputerID)
			if err != nil {
				return typedcard.DecisionResult{Status: "failed", Outcome: "local computer unavailable"}, nil
			}
			saved, err := a.applyPrivacyPolicyUpdate(ctx, computer, localailab.PrivacyPolicyState{
				Mode:                   params.Mode,
				BlockCategories:        params.BlockCategories,
				MaxHighRiskBeforeBlock: params.MaxHighRiskBeforeBlock,
				LocalClassifierEnabled: params.LocalClassifierEnabled,
			})
			if err != nil {
				return typedcard.DecisionResult{Status: "failed", Outcome: "could not apply privacy policy"}, nil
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
				return typedcard.DecisionResult{Status: "failed", Outcome: "invalid routing parameters"}, nil
			}
			computer, err := a.lookupLocalComputer(ctx, req.ComputerID)
			if err != nil {
				return typedcard.DecisionResult{Status: "failed", Outcome: "local computer unavailable"}, nil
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
				return typedcard.DecisionResult{Status: "failed", Outcome: "could not apply routing policy"}, nil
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
				return typedcard.DecisionResult{Status: "failed", Outcome: "invalid glossary parameters"}, nil
			}
			computer, err := a.lookupLocalComputer(ctx, req.ComputerID)
			if err != nil {
				return typedcard.DecisionResult{Status: "failed", Outcome: "local computer unavailable"}, nil
			}
			cfg, err := a.localAiLabService().GetPrivacyRouterConfig(ctx, computer.Owner.TenantID, computer.ComputerID)
			if err != nil {
				return typedcard.DecisionResult{Status: "failed", Outcome: "privacy config unavailable"}, nil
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
					return typedcard.DecisionResult{Status: "failed", Outcome: "glossary term no longer exists"}, nil
				}
				cfg.Glossary = filtered
			default:
				return typedcard.DecisionResult{Status: "failed", Outcome: "unsupported glossary mutation mode"}, nil
			}
			saved, err := a.localAiLabService().SavePrivacyRouterConfig(ctx, cfg)
			if err != nil {
				return typedcard.DecisionResult{Status: "failed", Outcome: "could not save updated glossary"}, nil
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
				return typedcard.DecisionResult{Status: "failed", Outcome: "invalid session_id"}, nil
			}
			computer, err := a.lookupLocalComputer(ctx, req.ComputerID)
			if err != nil {
				return typedcard.DecisionResult{Status: "failed", Outcome: "local computer unavailable"}, nil
			}
			if localComputerOnline(computer.Status, computer.LastSeenAt, time.Now()) {
				if _, err := a.dispatchDaemonLocalAiControl(ctx, computer, "purge_vault", map[string]any{"session_id": params.SessionID}); err != nil {
					return typedcard.DecisionResult{Status: "failed", Outcome: "could not purge session vault"}, nil
				}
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
				return typedcard.DecisionResult{Status: "failed", Outcome: "invalid model action parameters"}, nil
			}
			if a.localComputers == nil {
				return typedcard.DecisionResult{Status: "failed", Outcome: "local computers service unavailable"}, nil
			}
			computer, err := a.lookupLocalComputer(ctx, req.ComputerID)
			if err != nil {
				return typedcard.DecisionResult{Status: "failed", Outcome: "local computer unavailable"}, nil
			}
			if !localComputerOnline(computer.Status, computer.LastSeenAt, time.Now()) {
				return typedcard.DecisionResult{Status: "failed", Outcome: "local computer is offline"}, nil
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
				return typedcard.DecisionResult{Status: "failed", Outcome: "local model action failed"}, nil
			}
			if refusal != nil {
				return typedcard.DecisionResult{Status: "failed", Outcome: "refused: " + refusal.Code}, nil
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
				return typedcard.DecisionResult{Status: "failed", Outcome: "invalid kit apply parameters"}, nil
			}
			management, ok := a.localComputers.(roomagent.LocalModelsKitManagement)
			if !ok || management == nil {
				return typedcard.DecisionResult{Status: "failed", Outcome: "kit update service unavailable"}, nil
			}
			computer, err := a.lookupLocalComputer(ctx, req.ComputerID)
			if err != nil {
				return typedcard.DecisionResult{Status: "failed", Outcome: "local computer unavailable"}, nil
			}
			if !localComputerOnline(computer.Status, computer.LastSeenAt, time.Now()) {
				return typedcard.DecisionResult{Status: "failed", Outcome: "local computer is offline"}, nil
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
				return typedcard.DecisionResult{Status: "failed", Outcome: "kit update failed"}, nil
			}
			if !result.Accepted {
				code := "kit update refused"
				if result.Refusal != nil && result.Refusal.Code != "" {
					code = "refused: " + result.Refusal.Code
				}
				return typedcard.DecisionResult{Status: "failed", Outcome: code}, nil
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
				return typedcard.DecisionResult{Status: "failed", Outcome: "invalid switch parameters"}, nil
			}
			management, ok := a.localComputers.(roomagent.ModelSourceManagement)
			if !ok || management == nil {
				return typedcard.DecisionResult{Status: "failed", Outcome: "model source service unavailable"}, nil
			}
			computer, err := a.lookupLocalComputer(ctx, req.ComputerID)
			if err != nil {
				return typedcard.DecisionResult{Status: "failed", Outcome: "local computer unavailable"}, nil
			}
			if !localComputerOnline(computer.Status, computer.LastSeenAt, time.Now()) {
				return typedcard.DecisionResult{Status: "failed", Outcome: "local computer is offline"}, nil
			}
			currentRaw, err := management.LocalComputerModelSource(ctx, modelSourceTarget(computer))
			if err != nil {
				return typedcard.DecisionResult{Status: "failed", Outcome: "could not inspect model source"}, nil
			}
			currentPub, err := publicModelSourceStatus(currentRaw)
			if err != nil {
				return typedcard.DecisionResult{Status: "failed", Outcome: "invalid current model source"}, nil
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
				id := httpapi.LocalModelId(params.LocalModelID)
				switchReq.LocalModelId = &id
			}
			if switchReq.Mode == httpapi.ModelSourceModeByok {
				if !currentPub.Byok.Configured || !currentPub.Byok.KeySaved || currentPub.Byok.BaseUrl == nil || currentPub.Byok.Protocol == nil {
					return typedcard.DecisionResult{Status: "failed", Outcome: "saved BYOK configuration is missing"}, nil
				}
				if err := validateByokProbeBaseURL(ctx, *currentPub.Byok.BaseUrl); err != nil {
					return typedcard.DecisionResult{Status: "failed", Outcome: "saved BYOK URL blocked by SSRF policy"}, nil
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
				return typedcard.DecisionResult{Status: "failed", Outcome: "could not encode switch command"}, nil
			}
			applyCtx, cancelApply := context.WithTimeout(ctx, modelSourceApplyLifetime)
			defer cancelApply()
			status, err := management.ApplyLocalComputerModelSource(applyCtx, modelSourceTarget(computer), command)
			if err != nil {
				return typedcard.DecisionResult{Status: "failed", Outcome: "model source switch refused or failed"}, nil
			}
			if a.agents != nil {
				effort := ""
				if status.ReasoningEffort != nil {
					effort = *status.ReasoningEffort
				}
				effectiveDirectPi := directPi || (status.DirectPi != nil && *status.DirectPi)
				result, switchErr := a.agents.SwitchComputerRuntime(applyCtx, agentregistry.ComputerRuntimeSwitch{
					TenantID:        computer.Owner.TenantID,
					OwnerActorID:    req.SponsorActorID,
					ComputerID:      computer.ComputerID,
					OnlyRuntimeType: modelSourceSwitchOnlyRuntime(switchReq.Mode, effectiveDirectPi),
					RuntimeType:     string(status.Runtime),
					Model:           status.RuntimeModel,
					ReasoningEffort: effort,
					TerminateWork:   params.ForceTerminate,
				})
				if switchErr == nil && len(result.TerminatedRuns) > 0 {
					a.stopTerminatedRuns(ctx, result.TerminatedRuns)
				}
			}
			return typedcard.DecisionResult{
				Status: "succeeded",
				Data: map[string]any{
					"computer_id":   computer.ComputerID,
					"mode":          string(status.Mode),
					"runtime":       string(status.Runtime),
					"runtime_model": status.RuntimeModel,
				},
			}, nil
		},
	}
}

func (a *App) modelsMagpieTakeoverExecutor() CliActionHandler {
	return cliActionHandlerFunc{
		execute: func(ctx context.Context, _ typedcard.ClaimedDecision, req typedcard.CliActionConfirmationRequest) (typedcard.DecisionResult, error) {
			var params modelsMagpieTakeoverParams
			if err := json.Unmarshal(req.Params, &params); err != nil {
				return typedcard.DecisionResult{Status: "failed", Outcome: "invalid magpie takeover parameters"}, nil
			}
			computer, err := a.lookupLocalComputer(ctx, req.ComputerID)
			if err != nil {
				return typedcard.DecisionResult{Status: "failed", Outcome: "local computer unavailable"}, nil
			}
			if !localComputerOnline(computer.Status, computer.LastSeenAt, time.Now()) {
				return typedcard.DecisionResult{Status: "failed", Outcome: "local computer is offline"}, nil
			}
			payload := map[string]any{}
			if len(params.Runtimes) > 0 {
				payload["runtimes"] = params.Runtimes
			}
			if params.Port != nil {
				payload["port"] = *params.Port
			}
			if params.FallbackPolicy != "" {
				payload["fallback_policy"] = params.FallbackPolicy
			}
			if params.DefaultModelID != "" {
				payload["default_model_id"] = params.DefaultModelID
			}
			if params.SetPiDefault != nil {
				payload["set_pi_default"] = *params.SetPiDefault
			}
			status, err := a.dispatchLocalGatewayControl(ctx, computer, "local_gateway_takeover", payload)
			if err != nil {
				return typedcard.DecisionResult{Status: "failed", Outcome: fmt.Sprintf("magpie takeover failed: %s", err.Error())}, nil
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
				return typedcard.DecisionResult{Status: "failed", Outcome: "local computer unavailable"}, nil
			}
			if !localComputerOnline(computer.Status, computer.LastSeenAt, time.Now()) {
				return typedcard.DecisionResult{Status: "failed", Outcome: "local computer is offline"}, nil
			}
			status, err := a.dispatchLocalGatewayControl(ctx, computer, "local_gateway_restore", nil)
			if err != nil {
				return typedcard.DecisionResult{Status: "failed", Outcome: fmt.Sprintf("magpie restore failed: %s", err.Error())}, nil
			}
			return typedcard.DecisionResult{
				Status: "succeeded",
				Data:   projectAgentMagpieStatus(computer.ComputerID, status),
			}, nil
		},
	}
}
