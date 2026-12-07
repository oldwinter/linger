package provider

import (
	"context"
	"errors"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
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
		probe, err := native.ProbeBYORACP(probeCtx, kind, native.NewInvocation(executable, nil).WithEnvironment(scoped))
		if err != nil {
			timedOut := errors.Is(err, context.DeadlineExceeded) || errors.Is(probeCtx.Err(), context.DeadlineExceeded)
			canceled := !timedOut && (errors.Is(err, context.Canceled) || errors.Is(probeCtx.Err(), context.Canceled))
			logAuthProbeFailure(kind, options.attempt, time.Since(started), effectiveTimeout, timedOut, canceled, err)
			message := spec.DisplayName + " authentication could not be verified"
			if timedOut {
				message = spec.DisplayName + " authentication check timed out"
			}
			return runtimeProbeOutcome{
				Status:   "error",
				Code:     "RUNTIME_DIAGNOSTIC_FAILED",
				Message:  message,
				timedOut: timedOut,
			}
		}
		if probe.AuthenticationRequired {
			return runtimeProbeOutcome{
				Status:  "authentication_required",
				Code:    "RUNTIME_AUTHENTICATION_REQUIRED",
				Message: spec.SignInHint,
			}
		}
		return runtimeProbeOutcome{Status: "ready", catalog: &probe.Models}
	}
}

// byorLiveReply runs the live-check prompt through a BYOR ACP runtime in HOME.
func byorLiveReply(ctx context.Context, kind, executable string, environment map[string]string, timeout time.Duration) (string, error) {
	scoped := scrubBYORUnrelatedSecrets(kind, environment)
	backend, err := native.Open(kind, native.Profile{Program: executable, Env: scoped})
	if err != nil {
		return "", err
	}
	run, err := backend.Start(ctx, liveCheckPrompt, native.RunSpec{Dir: environment["HOME"], Budget: timeout})
	if err != nil {
		return "", err
	}
	for range run.Events {
	}
	outcome, ok := <-run.Outcome
	if !ok {
		return "", errors.New("Runtime live check ended without a result")
	}
	if outcome.Status != "completed" {
		return "", errors.New(outcome.Error)
	}
	return outcome.Output, nil
}
