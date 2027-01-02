package provider

import (
	"context"
	"errors"
	"log/slog"
	"maps"
	"os"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
	ws "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
)

// Recheck only an unresolved wrapper fallback. Ask for empty sessions in
// discovery order without a key. A second challenge leaves key selection
// to the actual connection. No model request can be replayed here.
func recheckAntigravityLogin(ctx context.Context, tempBase, path string, env map[string]string, login ws.AntigravityFileLogin, retry bool) (native.AntigravityProbe, error) {
	var empty native.AntigravityProbe
	if login.Script == nil && (!retry || !ws.IsCustomAntigravityWrapperPath(path, "")) {
		return empty, nil
	}
	if login.Script != nil {
		info, err := os.Stat(path)
		if err != nil {
			return empty, ws.ErrAntigravityLoginUnavailable
		}
		// A new script must pass full discovery before it can see a saved
		// grant. Native replacements already withhold wrapper credentials.
		if fileInfoChanged(info, login.Script) {
			if ws.IsCustomAntigravityWrapperPath(path, path) {
				return empty, ws.ErrAntigravityLoginUnavailable
			}
			return empty, nil
		}
	}
	if !retry {
		return empty, nil
	}
	if permission.PolicyModeFromEnv(env) == permission.PolicyModeReadOnlySweep {
		return empty, ws.ErrAntigravityLoginUnavailable
	}
	probeCtx, cancel := context.WithTimeout(ctx, boundedAntigravityAuthTimeout(0))
	defer cancel()
	oauth := maps.Clone(env)
	removeAntigravityAPIKeys(oauth)
	probe, err := native.ProbeAntigravityWithOptions(probeCtx, native.NewInvocation(path, nil).WithEnvironment(oauth),
		native.AntigravityProbeOptions{TempBase: tempBase, CustomWrapper: true, SkipModelCatalog: true})
	if err != nil || probe.LoginSource == "" && !probe.AuthenticationRequired {
		return empty, ws.ErrAntigravityLoginUnavailable
	}
	return probe, nil
}

func removeAntigravityAPIKeys(env map[string]string) {
	maps.DeleteFunc(env, func(name, _ string) bool {
		return strings.EqualFold(name, "GEMINI_API_KEY") || strings.EqualFold(name, "GOOGLE_API_KEY")
	})
}

// probeAntigravityAuthentication opens an empty ACP session: Antigravity
// answers session/new with ACP's authentication-required error when neither
// a Google sign-in nor a Gemini API key is available.
func probeAntigravityAuthentication(ctx context.Context, executable string, environment map[string]string, timeout time.Duration, options probeOptions) runtimeProbeOutcome {
	effectiveTimeout := boundedAntigravityAuthTimeout(timeout)
	started := time.Now()
	probeCtx, cancel := context.WithTimeout(ctx, effectiveTimeout)
	defer cancel()
	probe, err := native.ProbeAntigravityWithOptions(
		probeCtx,
		native.NewInvocation(executable, nil).WithEnvironment(environment),
		native.AntigravityProbeOptions{
			TempBase:           options.tempBase,
			SkipModelCatalog:   options.skipModelCatalog,
			SkipContextWindows: options.skipAntigravityContextWindows,
			CustomWrapper:      options.antigravityCustomWrapper,
		},
	)
	return antigravityProbeOutcome(probeCtx, started, probe, err, options.skipModelCatalog)
}

func antigravityProbeOutcome(ctx context.Context, started time.Time, probe native.AntigravityProbe, err error, skipModelCatalog bool) runtimeProbeOutcome {
	logFailure := func(event string) {
		deadline, _ := ctx.Deadline()
		fields := []any{"runtime_type", "antigravity", "stage", probe.Stage,
			"duration_ms", time.Since(started).Milliseconds(), "budget_ms", max(0, deadline.Sub(started).Milliseconds())}
		if err != nil {
			fields = append(fields, "error", redact.Text(err.Error()))
		}
		slog.Warn(event, fields...)
	}
	// A failed process cleanup cannot invalidate an explicit ACP sign-out.
	if probe.AuthenticationRequired {
		if err != nil {
			logFailure("runner.runtime_auth.probe_failed")
		}
		return runtimeProbeOutcome{Status: "authentication_required", Code: "RUNTIME_AUTHENTICATION_REQUIRED", Message: "Open agy and sign in with Google, or set GEMINI_API_KEY, as the Computer user"}
	}
	if err != nil {
		if errors.Is(err, airgap.ErrBlocked) {
			logFailure("runner.runtime_auth.airgap_blocked")
			return runtimeProbeOutcome{
				Status:  "error",
				Code:    RuntimeErrorCodeDiagnosticFailed,
				Message: err.Error(),
			}
		}
		if errors.Is(err, native.ErrAntigravityProbePrepare) {
			logFailure("runner.runtime_auth.prepare_failed")
			return runtimeProbeOutcome{
				Status:  "error",
				Code:    "RUNTIME_DIAGNOSTIC_FAILED",
				Message: "Antigravity diagnostic environment could not be prepared",
			}
		}
		timedOut := errors.Is(err, context.DeadlineExceeded) || errors.Is(ctx.Err(), context.DeadlineExceeded)
		canceled := !timedOut && (errors.Is(err, context.Canceled) || errors.Is(ctx.Err(), context.Canceled))
		failureKind := runtimeProbeFailureNone
		message := "Antigravity authentication could not be verified"
		if timedOut {
			failureKind = runtimeProbeFailureTimeout
			message = "Antigravity authentication check timed out"
		} else if canceled {
			failureKind = runtimeProbeFailureCanceled
			message = "Antigravity authentication check was canceled"
		}
		logFailure("runner.runtime_auth.probe_failed")
		return runtimeProbeOutcome{
			Status:                      "error",
			Code:                        "RUNTIME_DIAGNOSTIC_FAILED",
			Message:                     message,
			timedOut:                    timedOut,
			failureKind:                 failureKind,
			accountEmail:                probe.AccountEmail,
			accountIdentityKnown:        probe.AccountIdentityKnown,
			accountIdentityInconclusive: probe.AccountIdentityInconclusive,
			accountKeyHash:              probe.AccountKeyHash,
			antigravityLoginSource:      probe.LoginSource,
			antigravityFileRetry:        probe.FileRetry,
			antigravityFileLogin:        probe.FileLogin,
		}
	}
	if skipModelCatalog {
		return runtimeProbeOutcome{
			Status:                      "ready",
			accountEmail:                probe.AccountEmail,
			accountIdentityKnown:        probe.AccountIdentityKnown,
			accountIdentityInconclusive: probe.AccountIdentityInconclusive,
			accountKeyHash:              probe.AccountKeyHash,
			antigravityLoginSource:      probe.LoginSource,
			antigravityFileRetry:        probe.FileRetry,
			antigravityFileLogin:        probe.FileLogin,
			availableCommands:           newRuntimeCommandList(probe.AvailableCommands),
		}
	}
	if len(probe.Models.Models) == 0 {
		code, message := antigravityEmptyCatalogOutcome(probe.CatalogFailure)
		deadline, _ := ctx.Deadline()
		fields := []any{
			"runtime_type", "antigravity",
			"stage", probe.Stage,
			"duration_ms", time.Since(started).Milliseconds(),
			"budget_ms", max(0, deadline.Sub(started).Milliseconds()),
			"error_code", code,
		}
		if probe.CatalogFailure != nil {
			fields = append(fields,
				"failure_kind", string(probe.CatalogFailure.Kind),
				"summary", probe.CatalogFailure.Summary,
			)
		}
		slog.Warn("runner.runtime_auth.empty_catalog", fields...)
		return runtimeProbeOutcome{
			Status:                      "error",
			Code:                        code,
			Message:                     message,
			accountEmail:                probe.AccountEmail,
			accountIdentityKnown:        probe.AccountIdentityKnown,
			accountIdentityInconclusive: probe.AccountIdentityInconclusive,
			accountKeyHash:              probe.AccountKeyHash,
			antigravityLoginSource:      probe.LoginSource,
			antigravityFileRetry:        probe.FileRetry,
			antigravityFileLogin:        probe.FileLogin,
			availableCommands:           newRuntimeCommandList(probe.AvailableCommands),
		}
	}
	return runtimeProbeOutcome{
		Status:                      "ready",
		accountEmail:                probe.AccountEmail,
		accountIdentityKnown:        probe.AccountIdentityKnown,
		accountIdentityInconclusive: probe.AccountIdentityInconclusive,
		accountKeyHash:              probe.AccountKeyHash,
		antigravityLoginSource:      probe.LoginSource,
		antigravityFileRetry:        probe.FileRetry,
		antigravityFileLogin:        probe.FileLogin,
		catalog:                     &probe.Models,
		availableCommands:           newRuntimeCommandList(probe.AvailableCommands),
	}
}

func antigravityEmptyCatalogOutcome(failure *native.AntigravityCatalogFailure) (code, message string) {
	code = RuntimeErrorCodeCatalogEmpty
	if failure != nil {
		switch failure.Kind {
		case native.CatalogFailureProxyRefused, native.CatalogFailureProxyError:
			code = RuntimeErrorCodeProxyUnreachable
		case native.CatalogFailureUpstreamNetwork, native.CatalogFailureUpstreamQuotaOrServer:
			code = RuntimeErrorCodeCatalogUpstreamFailed
		case native.CatalogFailureWaitTimeout:
			code = RuntimeErrorCodeCatalogTimeout
		case native.CatalogFailureEmptyResponse:
			code = RuntimeErrorCodeCatalogEmpty
		}
	}
	base := "Antigravity returned no selectable models"
	if failure == nil || failure.Kind == native.CatalogFailureEmptyResponse || strings.TrimSpace(failure.Summary) == "" {
		return code, base
	}
	return code, truncateRunes(base+": "+strings.TrimSpace(failure.Summary), 240)
}

// antigravityLiveReply runs the live-check prompt as one ACP turn in HOME.
func antigravityLiveReply(ctx context.Context, executable string, environment map[string]string, timeout time.Duration) (string, error) {
	backend, err := native.Open("antigravity", native.Profile{Program: executable, Env: environment})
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
		return "", errors.New("Antigravity live check ended without a result")
	}
	if outcome.Status != "completed" {
		return "", errors.New(outcome.Error)
	}
	return outcome.Output, nil
}
