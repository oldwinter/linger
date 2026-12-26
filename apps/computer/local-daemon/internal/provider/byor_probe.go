package provider

import (
	"context"
	"errors"
	"path/filepath"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

// probeBYORAuthentication returns a runtimeDetectionPolicy authentication probe
// for a BYOR ACP CLI. It opens an empty ACP session via the real CLI binary so
// readiness is never guessed or faked.
func probeBYORAuthentication(kind string) func(context.Context, string, map[string]string, time.Duration, probeOptions) runtimeProbeOutcome {
	return func(ctx context.Context, executable string, environment map[string]string, timeout time.Duration, options probeOptions) runtimeProbeOutcome {
		spec, ok := native.LookupBYORSpec(kind)
		if !ok {
			return runtimeProbeOutcome{
				Status:  "error",
				Code:    "RUNTIME_DIAGNOSTIC_FAILED",
				Message: "Unsupported Runtime type",
			}
		}
		effectiveTimeout := boundedAuthTimeout(timeout)
		started := time.Now()
		probeCtx, cancel := context.WithTimeout(ctx, effectiveTimeout)
		defer cancel()
		scoped := scrubBYORUnrelatedSecrets(kind, environment)
		var (
			probe native.BYORProbeResult
			err   error
		)
		if kind == "dsh" {
			probe, err = native.ProbeDSHACPWithVersion(probeCtx, native.NewInvocation(executable, nil).WithEnvironment(scoped), options.tempBase, options.runtimeVersion)
		} else {
			probe, err = native.ProbeBYORACP(probeCtx, kind, native.NewInvocation(executable, nil).WithEnvironment(scoped))
		}
		if err != nil {
			timedOut := errors.Is(err, context.DeadlineExceeded) || errors.Is(probeCtx.Err(), context.DeadlineExceeded)
			canceled := !timedOut && (errors.Is(err, context.Canceled) || errors.Is(probeCtx.Err(), context.Canceled))
			failureKind := runtimeProbeFailureACP
			message := redactedRuntimeProbeError(err)
			if message == "" {
				message = spec.DisplayName + " ACP probe failed"
			}
			if timedOut {
				failureKind = runtimeProbeFailureTimeout
				message = spec.DisplayName + " authentication check timed out"
			} else if canceled {
				failureKind = runtimeProbeFailureCanceled
				message = spec.DisplayName + " authentication check was canceled"
			}
			logAuthProbeFailure(kind, options.attempt, time.Since(started), effectiveTimeout, timedOut, canceled, failureKind, err)
			return runtimeProbeOutcome{
				Status:      "error",
				Code:        "RUNTIME_DIAGNOSTIC_FAILED",
				Message:     message,
				timedOut:    timedOut,
				failureKind: failureKind,
			}
		}
		if probe.AuthenticationRequired {
			return runtimeProbeOutcome{
				Status:  "authentication_required",
				Code:    "RUNTIME_AUTHENTICATION_REQUIRED",
				Message: spec.SignInHint,
			}
		}
		return runtimeProbeOutcome{
			Status:            "ready",
			catalog:           &probe.Models,
			availableCommands: newRuntimeCommandList(probe.AvailableCommands),
		}
	}
}

// byorLiveReply runs the live-check prompt through a BYOR ACP runtime.
// For DeepSeek Harness (dsh), it prepares an ephemeral isolated DSH_HOME and
// probe --patch so live checks never pollute the user's real ~/.dsh/sessions.
func byorLiveReply(ctx context.Context, kind, executable string, environment map[string]string, tempBase string, timeout time.Duration) (string, error) {
	return byorLiveReplyWithVersion(ctx, kind, executable, "", environment, tempBase, timeout)
}

func byorLiveReplyWithVersion(ctx context.Context, kind, executable, runtimeVersion string, environment map[string]string, tempBase string, timeout time.Duration) (string, error) {
	scoped := scrubBYORUnrelatedSecrets(kind, environment)
	workDir := environment["HOME"]
	resolvedExecutable := strings.TrimSpace(executable)
	if kind == "dsh" {
		resolved, err := native.ResolveBYORProgram("dsh", resolvedExecutable, scoped)
		if err != nil {
			if resolvedExecutable != "" {
				localworkspace.RevokeDSHBridgeVerification(resolvedExecutable, runtimeVersion, "DeepSeek Harness executable could not be resolved")
			}
			return "", err
		}
		resolvedExecutable = resolved
	}
	profile := native.Profile{Program: resolvedExecutable, RuntimeVersion: strings.TrimSpace(runtimeVersion), Env: scoped}
	if kind == "dsh" {
		overlay, err := native.PrepareDSHProbeOverlay(tempBase, scoped)
		if err != nil {
			localworkspace.RevokeDSHBridgeVerification(resolvedExecutable, runtimeVersion, "failed to prepare DeepSeek Harness live check overlay")
			return "", err
		}
		defer overlay.Release()
		if strings.TrimSpace(overlay.BridgeModulePath) == "" || strings.TrimSpace(overlay.BridgeNonce) == "" {
			localworkspace.RevokeDSHBridgeVerification(resolvedExecutable, runtimeVersion, "DeepSeek Harness live check overlay missing read-only bridge")
			return "", errors.New("LOOK_AROUND_RUNTIME_UNSUPPORTED: DeepSeek Harness live check requires @lingerx/dsh-bridge hard read-only overlay")
		}
		parentEnv := make(map[string]string, len(overlay.ChildEnv)+4)
		for k, v := range overlay.ChildEnv {
			parentEnv[k] = v
		}
		parentEnv[permission.EnvPolicyMode] = string(permission.PolicyModeReadOnlySweep)
		parentEnv[localworkspace.DSHOverlayPatchEnvKey] = overlay.PatchPath
		parentEnv[localworkspace.DSHBridgeModuleEnvKey] = overlay.BridgeModulePath
		parentEnv[localworkspace.DSHBridgeReadOnlyEnvKey] = "1"
		profile.Env = parentEnv
		profile.DSHBridgeNonce = overlay.BridgeNonce
		workDir = filepath.Dir(overlay.PatchPath)
	}
	backend, err := native.Open(kind, profile)
	if err != nil {
		if kind == "dsh" {
			localworkspace.RevokeDSHBridgeVerification(resolvedExecutable, runtimeVersion, "DeepSeek Harness live check failed to open runtime")
		}
		return "", err
	}
	run, err := backend.Start(ctx, liveCheckPrompt, native.RunSpec{Dir: workDir, Budget: timeout})
	if err != nil {
		if kind == "dsh" {
			localworkspace.RevokeDSHBridgeVerification(resolvedExecutable, runtimeVersion, "DeepSeek Harness live check failed to start")
		}
		return "", err
	}
	for range run.Events {
	}
	outcome, ok := <-run.Outcome
	if !ok {
		if kind == "dsh" {
			localworkspace.RevokeDSHBridgeVerification(resolvedExecutable, runtimeVersion, "DeepSeek Harness live check ended without a result")
		}
		return "", errors.New("Runtime live check ended without a result")
	}
	if outcome.Status != "completed" {
		if kind == "dsh" {
			localworkspace.RevokeDSHBridgeVerification(resolvedExecutable, runtimeVersion, "DeepSeek Harness live check did not complete")
		}
		return "", errors.New(outcome.Error)
	}
	return outcome.Output, nil
}
