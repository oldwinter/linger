package provider

import (
	"log/slog"
	"strings"
	"time"

	ws "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

func resolveRuntimeAccountEmail(runtimeType, probedEmail string, environment map[string]string) string {
	accountEmail := SanitizePublicAccountEmail(probedEmail)
	if accountEmail == "" && runtimeType == "antigravity" {
		if identity, ok := ws.ReadAntigravityLocalPublicIdentity(environment); ok {
			accountEmail = SanitizePublicAccountEmail(identity.Email)
		}
	}
	return accountEmail
}

func resolveEffectiveOperationAccountEmail(spec OperationSpec, runtimeHomePath, cachedEmail string) string {
	if strings.EqualFold(strings.TrimSpace(spec.Provider), "antigravity") {
		if runtimeHomePath != "" {
			if identity, ok := ws.ReadAntigravityRuntimeHomePublicIdentity(runtimeHomePath); ok {
				if email := SanitizePublicAccountEmail(identity.Email); email != "" {
					return email
				}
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
