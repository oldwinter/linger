package provider

import (
	"cmp"
	"context"
	"fmt"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/netaddr"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

func airgapBlockedExecution(spec OperationSpec) *Execution {
	return airgapBlockedExecutionForEnvironment(spec, spec.Environment)
}

func airgapBlockedExecutionForEnvironment(spec OperationSpec, environment map[string]string) *Execution {
	if !airgap.Enabled() {
		return nil
	}
	effectiveModel := cmp.Or(spec.Model, spec.DefaultModel)
	isRemoteKit := strings.HasPrefix(strings.TrimSpace(effectiveModel), "localmodels-lib-remote.")
	isVerifiedLocalEngine := !isRemoteKit && spec.ExternalGateway == nil &&
		(strings.TrimSpace(spec.LocalEngine) != "" ||
			(spec.Provider == "pi" && spec.IsLocalPiProxy != nil && spec.IsLocalPiProxy(effectiveModel)))
	if isVerifiedLocalEngine && spec.Provider == "pi" {
		// Verify any concrete endpoints resolved in Pi's models.json are strictly
		// loopback even when LocalEngine was populated from cached capabilities.
		for _, ep := range modelEndpoints("pi", environment, effectiveModel) {
			if netaddr.ValidateLoopbackHostSyntax(ep.Hostname()) != nil {
				isVerifiedLocalEngine = false
				break
			}
		}
	}
	if isVerifiedLocalEngine {
		return nil
	}
	err := CheckAirgapModelPreflight(
		spec.Provider,
		environment,
		effectiveModel,
		spec.ExternalGateway != nil,
		networkactivity.RoomScope(spec.ScopeID, spec.AgentID, spec.ExecutionRunRef),
	)
	if err == nil {
		return nil
	}
	resultCh := make(chan Result, 1)
	execution := &Execution{
		Result: resultCh,
		ready:  make(chan struct{}),
		done:   true,
	}
	execution.markReady()
	resultCh <- Result{
		Status:       "failed",
		FailureCode:  airgap.FailureCodeCloudModelBlocked,
		Error:        err.Error(),
		PublicDetail: err.Error(),
	}
	close(resultCh)
	return execution
}

func invokeWithAirgapGuard(
	ctx context.Context,
	m ModelInvoker,
	request ModelInvokeRequest,
	installed ModelInvokeRuntime,
) ModelInvokeResult {
	if airgapErr := CheckAirgapModelPreflight(
		request.RuntimeType,
		installed.Environment,
		cmp.Or(request.Model, installed.DefaultModel),
		false,
		networkactivity.Scope{},
	); airgapErr != nil {
		return ModelInvokeResult{
			Outcome:        ModelInvokeFailed,
			Reason:         airgap.ErrorCodeCloudModelBlocked + ": " + airgapErr.Error(),
			RuntimeVersion: installed.Version,
		}
	}
	result := m.invoke(ctx, request, installed)
	result.RuntimeVersion = installed.Version
	return result
}

// CheckAirgapModelPreflight enforces Air-Gapped Mode before spawning or
// invoking any provider runtime or cloud model gateway. Only verified strict
// loopback local model endpoints (excluding external cloud gateways like
// Magpie) are permitted; cloud models fail fast with AIRGAP_CLOUD_MODEL_BLOCKED
// and record a 0-byte blocked_by_airgap event.
func CheckAirgapModelPreflight(
	runtimeType string,
	environment map[string]string,
	model string,
	usesExternalGateway bool,
	scope networkactivity.Scope,
) error {
	if !airgap.Enabled() {
		return nil
	}
	if usesExternalGateway {
		airgap.RecordBlocked(&networkactivity.Device, scope, "gateway", "prompt", "localhost")
		return airgap.NewCloudModelBlockedError(
			"Air-Gapped Mode is active: external cloud gateways (Magpie) are blocked. Switch to a local model to continue.",
		)
	}
	normalizedRuntime := strings.ToLower(strings.TrimSpace(runtimeType))
	switch normalizedRuntime {
	case "antigravity":
		airgap.RecordBlocked(&networkactivity.Device, scope, "model", "prompt", "antigravity")
		return airgap.NewCloudModelBlockedError(
			"Air-Gapped Mode is active: Antigravity cloud models are blocked. Switch to a local model to continue.",
		)
	case "codex", "claude":
		endpoints := modelEndpoints(normalizedRuntime, environment, model)
		if len(endpoints) == 0 {
			airgap.RecordBlocked(&networkactivity.Device, scope, "model", "prompt", normalizedRuntime)
			return airgap.NewCloudModelBlockedError(
				fmt.Sprintf("Air-Gapped Mode is active: %s targets a cloud provider. Switch to a local model to continue.", normalizedRuntime),
			)
		}
		for _, ep := range endpoints {
			if err := netaddr.ValidateLoopbackHostSyntax(ep.Hostname()); err != nil {
				airgap.RecordBlocked(&networkactivity.Device, scope, "model", "prompt", ep.Hostname())
				return airgap.NewCloudModelBlockedError(
					fmt.Sprintf("Air-Gapped Mode is active: %s model endpoint (%s) is not local loopback. Switch to a local model to continue.", normalizedRuntime, ep.Hostname()),
				)
			}
		}
		return nil
	case "pi":
		// Pi is allowed under Air-Gapped Mode ONLY when the selected model
		// resolves to a custom local loopback provider in models.json (such as
		// localmodels/llama.cpp/oMLX/Ollama on 127.0.0.1/localhost/::1).
		endpoints := modelEndpoints("pi", environment, model)
		if len(endpoints) == 0 {
			host := "pi-cloud"
			if prov, _, ok := strings.Cut(strings.TrimSpace(model), "/"); ok && prov != "" {
				host = prov
			}
			airgap.RecordBlocked(&networkactivity.Device, scope, "model", "prompt", host)
			return airgap.NewCloudModelBlockedError(
				"Air-Gapped Mode is active: built-in cloud Pi providers are blocked. Switch to a local model to continue.",
			)
		}
		for _, ep := range endpoints {
			if err := netaddr.ValidateLoopbackHostSyntax(ep.Hostname()); err != nil {
				airgap.RecordBlocked(&networkactivity.Device, scope, "model", "prompt", ep.Hostname())
				return airgap.NewCloudModelBlockedError(
					fmt.Sprintf("Air-Gapped Mode is active: model endpoint (%s) is not local loopback. Switch to a local model to continue.", ep.Hostname()),
				)
			}
		}
		return nil
	case "dsh":
		// DeepSeek Harness is allowed under Air-Gapped Mode ONLY when the active
		// route is a custom llm-pi-ai provider pointing to a strictly validated
		// loopback address (such as a local model server). Built-in
		// deepseek-official and all non-loopback llm-pi-ai routes fail fast with
		// AIRGAP_CLOUD_MODEL_BLOCKED and a 0-byte blocked_by_airgap audit event.
		providerID := dshAirgapProviderID(environment, model)
		if providerID == "" || strings.EqualFold(providerID, "deepseek-official") {
			airgap.RecordBlocked(&networkactivity.Device, scope, "model", "prompt", "deepseek-official")
			return airgap.NewCloudModelBlockedError(
				"Air-Gapped Mode is active: DeepSeek Harness cloud models are blocked. Switch to a local model to continue.",
			)
		}
		endpoints := modelEndpoints("dsh", environment, model)
		if len(endpoints) == 0 {
			airgap.RecordBlocked(&networkactivity.Device, scope, "model", "prompt", providerID)
			return airgap.NewCloudModelBlockedError(
				fmt.Sprintf("Air-Gapped Mode is active: DeepSeek Harness provider (%s) does not resolve to a verified local loopback endpoint. Switch to a local model to continue.", providerID),
			)
		}
		for _, ep := range endpoints {
			if err := netaddr.ValidateLoopbackHostSyntax(ep.Hostname()); err != nil {
				airgap.RecordBlocked(&networkactivity.Device, scope, "model", "prompt", ep.Hostname())
				return airgap.NewCloudModelBlockedError(
					fmt.Sprintf("Air-Gapped Mode is active: DeepSeek Harness model endpoint (%s) is not local loopback. Switch to a local model to continue.", ep.Hostname()),
				)
			}
		}
		return nil
	default:
		return nil
	}
}

func dshAirgapProviderID(environment map[string]string, model string) string {
	trimmed := strings.TrimSpace(model)
	if trimmed != "" && !strings.EqualFold(trimmed, "dsh-default") {
		if _, prov, _, ok := native.DecodeDSHModelOptionValue(trimmed); ok {
			return prov
		}
	}
	hostHome := localworkspace.EnvLookup(environment, "HOME")
	if hostHome == "" {
		hostHome = localworkspace.EnvLookup(environment, "USERPROFILE")
	}
	dshHome := localworkspace.ResolveHostDSHHome(environment, hostHome)
	overlayPatch := localworkspace.EnvLookup(environment, localworkspace.DSHOverlayPatchEnvKey)
	if prov, _, ok := native.ReadDSHDefaultModelFromPatches(dshHome, overlayPatch); ok {
		return prov
	}
	return "deepseek-official"
}
