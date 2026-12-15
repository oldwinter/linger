package provider

import (
	"log/slog"
	"strings"
	"time"

	ws "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

type pinnedOperationIdentity struct {
	credFingerprint string
	quotaGeneration uint64
	accountEmail    string
	overridePath    string
	overrideSource  string
	hostIdentity    ws.AntigravityPublicIdentity
	hasHostIdentity bool
}

func resolveRuntimeAccountEmail(runtimeType, probedEmail string, probedIdentityKnown bool, environment map[string]string) string {
	accountEmail := SanitizePublicAccountEmail(probedEmail)
	if accountEmail != "" || probedIdentityKnown {
		return accountEmail
	}
	if runtimeType == "antigravity" {
		if identity, ok := ws.ReadAntigravityLocalPublicIdentity(environment); ok {
			accountEmail = SanitizePublicAccountEmail(identity.Email)
		}
	}
	return accountEmail
}

func resolveEffectiveOperationAccountEmail(spec OperationSpec, runtimeHomePath, cachedEmail string) string {
	if strings.EqualFold(strings.TrimSpace(spec.Provider), "antigravity") {
		if runtimeHomePath != "" {
			if isolated, ok := ws.ReadAntigravityRuntimeHomePublicIdentity(runtimeHomePath); ok {
				if email := SanitizePublicAccountEmail(isolated.Email); email != "" {
					return email
				}
				if host, hostOK := ws.ReadAntigravityLocalPublicIdentity(spec.Environment); hostOK &&
					ws.AntigravitySameAccount(isolated, host) {
					if email := SanitizePublicAccountEmail(host.Email); email != "" {
						return email
					}
				}
				return ""
			}
		}
		if email := SanitizePublicAccountEmail(cachedEmail); email != "" {
			return email
		}
		if email := SanitizePublicAccountEmail(spec.AccountEmail); email != "" {
			return email
		}
		if identity, ok := ws.ReadAntigravityLocalPublicIdentity(spec.Environment); ok {
			if email := SanitizePublicAccountEmail(identity.Email); email != "" {
				return email
			}
		}
		return ""
	}
	if email := SanitizePublicAccountEmail(cachedEmail); email != "" {
		return email
	}
	return SanitizePublicAccountEmail(spec.AccountEmail)
}

func resolveOperationFailureIdentity(spec OperationSpec, runtimeHomePath, cachedEmail string, environment map[string]string) (accountEmail, overridePath, overrideSource string) {
	accountEmail = resolveEffectiveOperationAccountEmail(spec, runtimeHomePath, cachedEmail)
	overridePath = SanitizeExecutableOverride(spec.ExecutableOverride, environment)
	if overridePath != "" {
		overrideSource = NormalizeExecutableOverrideSource(spec.ExecutableOverrideSource)
	}
	return accountEmail, overridePath, overrideSource
}

func resolveCompletedOperationFailureIdentity(spec OperationSpec, runtimeHomePath string, pinned pinnedOperationIdentity) (accountEmail, overridePath, overrideSource string) {
	overridePath = pinned.overridePath
	overrideSource = pinned.overrideSource
	if strings.EqualFold(strings.TrimSpace(spec.Provider), "antigravity") && runtimeHomePath != "" {
		if isolated, ok := ws.ReadAntigravityRuntimeHomePublicIdentity(runtimeHomePath); ok {
			if email := SanitizePublicAccountEmail(isolated.Email); email != "" {
				return email, overridePath, overrideSource
			}
			if pinned.hasHostIdentity && ws.AntigravitySameAccount(isolated, pinned.hostIdentity) {
				if email := SanitizePublicAccountEmail(pinned.hostIdentity.Email); email != "" {
					return email, overridePath, overrideSource
				}
			}
			return "", overridePath, overrideSource
		}
	}
	return pinned.accountEmail, overridePath, overrideSource
}

func sameRuntimeDiagnosticIdentity(left, right RuntimeDiagnostic) bool {
	return left.AccountEmail == right.AccountEmail &&
		left.ExecutableOverride == right.ExecutableOverride &&
		left.ExecutableOverrideSource == right.ExecutableOverrideSource
}

func appendOperationIdentityLogAttrs(attrs []any, accountEmail, overridePath string) []any {
	if accountEmail != "" {
		attrs = append(attrs, "account_email", accountEmail)
	}
	if overridePath != "" {
		attrs = append(attrs, "executable_override", overridePath)
	}
	return attrs
}

func cooldownRetryAfterSeconds(resetsAt, now time.Time) int64 {
	return max(int64(0), int64(resetsAt.Sub(now).Round(time.Second)/time.Second))
}

func buildQuotaCooldownBlockedExecution(e Executor, spec OperationSpec, scopeKey string, active QuotaCooldown) *Execution {
	accountEmail, overridePath, overrideSource := resolveOperationFailureIdentity(spec, "", active.AccountEmail, spec.Environment)
	if blockedCount, shouldLog := e.QuotaCooldown.NoteBlocked(scopeKey); shouldLog {
		logger := e.Logger
		if logger == nil {
			logger = slog.Default()
		}
		logger.Warn("runner.quota_cooldown.active", appendOperationIdentityLogAttrs([]any{
			"provider", spec.Provider, "model_bucket", active.ModelBucket,
			"cooldown_until", active.ResetsAt.UTC().Format(time.RFC3339),
			"retry_after_seconds", cooldownRetryAfterSeconds(active.ResetsAt, e.currentTime()), "blocked_count", blockedCount,
		}, accountEmail, overridePath)...)
	}
	reason := FormatQuotaWaitReason(spec.Provider, active.ResetsAt)
	resultCh := make(chan Result, 1)
	execution := &Execution{Result: resultCh, ready: make(chan struct{}), done: true}
	execution.markReady()
	resultCh <- Result{
		Status: "failed", FailureCode: "rate_limited", Error: reason, PublicDetail: reason, CooldownBlocked: true,
		AccountEmail: accountEmail, ExecutableOverride: overridePath, ExecutableOverrideSource: overrideSource,
		QuotaLimit: &QuotaLimitEvent{
			Runtime: spec.Provider, AccountEmail: accountEmail, ModelBucket: active.ModelBucket,
			ResetsAt: active.ResetsAt, ParsedResetTime: active.ParsedResetTime,
			RawMessage: reason, FallbackAvailable: false,
		},
	}
	close(resultCh)
	return execution
}
