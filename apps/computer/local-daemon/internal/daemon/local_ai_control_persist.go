package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/privacy"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
)

const (
	errorCodeAirlockPersistFailed = "AIRLOCK_PERSIST_FAILED"
	maxAirlockPersistMessageLen   = 240
)

var homeRelativePathPattern = regexp.MustCompile(`~[/\\][^\s:'"<>)}\]]*`)

// AirlockPersistError reports a fail-closed disk persistence failure for
// security-critical Privacy Airlock or organization policy state. Callers must
// treat the mutation as aborted and not committed.
type AirlockPersistError struct {
	Code    string
	Message string
	Err     error
}

// Error implements error.
func (e *AirlockPersistError) Error() string {
	if e == nil {
		return errorCodeAirlockPersistFailed
	}
	if e.Message != "" {
		return e.Message
	}
	return errorCodeAirlockPersistFailed
}

// Unwrap returns the underlying filesystem or encoding error.
func (e *AirlockPersistError) Unwrap() error {
	if e == nil {
		return nil
	}
	return e.Err
}

// sanitizePersistErrorDetail strips absolute and home-relative host paths
// (including paths containing spaces inside *os.PathError / *os.LinkError)
// before an error summary can leave the host over Runner Gateway or HTTP.
func sanitizePersistErrorDetail(err error) string {
	if err == nil {
		return ""
	}
	raw := err.Error()
	var pathErr *os.PathError
	if errors.As(err, &pathErr) && pathErr.Err != nil {
		if op := strings.TrimSpace(pathErr.Op); op != "" {
			raw = op + ": " + pathErr.Err.Error()
		} else {
			raw = pathErr.Err.Error()
		}
	} else {
		var linkErr *os.LinkError
		if errors.As(err, &linkErr) && linkErr.Err != nil {
			if op := strings.TrimSpace(linkErr.Op); op != "" {
				raw = op + ": " + linkErr.Err.Error()
			} else {
				raw = linkErr.Err.Error()
			}
		}
	}
	cleaned := redact.FailureText(raw)
	cleaned = homeRelativePathPattern.ReplaceAllString(cleaned, "[redacted-path]")
	return strings.TrimSpace(cleaned)
}

func formatAirlockPersistMessage(prefix string, err error) string {
	detail := sanitizePersistErrorDetail(err)
	if detail == "" {
		return prefix
	}
	msg := prefix + ": " + detail
	if len(msg) > maxAirlockPersistMessageLen {
		msg = strings.TrimSpace(msg[:maxAirlockPersistMessageLen-3]) + "..."
	}
	return msg
}

func newAirlockPersistError(prefix string, err error) *AirlockPersistError {
	return &AirlockPersistError{
		Code:    errorCodeAirlockPersistFailed,
		Message: formatAirlockPersistMessage(prefix, err),
		Err:     err,
	}
}

func buildAirlockConfigSnapshot(
	policy LocalAiPolicyState,
	glossary []LocalAiGlossaryEntry,
	regexRules []privacy.OrgRegexRule,
	gameModeEnabled bool,
) storedAirlockConfig {
	policySnap := policy
	if policy.BlockCategories != nil {
		policySnap.BlockCategories = append([]string(nil), policy.BlockCategories...)
	}
	glossarySnap := append([]LocalAiGlossaryEntry{}, glossary...)
	var regexSnap []privacy.OrgRegexRule
	if len(regexRules) > 0 {
		regexSnap = append([]privacy.OrgRegexRule(nil), regexRules...)
	}
	gmEnabled := gameModeEnabled
	return storedAirlockConfig{
		Schema:          airlockConfigSchema,
		Policy:          policySnap,
		Glossary:        glossarySnap,
		RegexRules:      regexSnap,
		GameModeEnabled: &gmEnabled,
	}
}

func (c *LocalAiController) persistAirlockConfigSnapshot(stateDir string, payload storedAirlockConfig) error {
	if strings.TrimSpace(stateDir) == "" {
		return nil
	}
	encoded, err := json.MarshalIndent(payload, "", "  ")
	if err != nil {
		slog.Warn("privacy_airlock.config_marshal_failed", "error", err)
		return newAirlockPersistError("Failed to encode Privacy Airlock configuration", err)
	}
	encoded = append(encoded, '\n')
	if err := privatefs.WriteFile(filepath.Join(stateDir, airlockConfigFileName), encoded, false); err != nil {
		slog.Warn("privacy_airlock.config_persist_failed", "error", err)
		return newAirlockPersistError("Failed to persist Privacy Airlock configuration", err)
	}
	return nil
}

// persistOrgPolicyAndAirlockConfig atomically pre-stages both org-policy.json
// and privacy-airlock.json before publishing either rename. Any non-ENOENT
// backup read error on pre-existing org-policy.json fails closed without
// deleting or overwriting it. If the second rename fails after the first
// succeeds, the prior org-policy.json state is restored and any rollback error
// is surfaced alongside the publish error.
func (c *LocalAiController) persistOrgPolicyAndAirlockConfig(
	stateDir string,
	org privacy.OrgPolicy,
	airlock storedAirlockConfig,
) error {
	return c.persistOrgPolicyAndAirlockConfigWithHook(stateDir, org, airlock, nil)
}

func (c *LocalAiController) persistOrgPolicyAndAirlockConfigWithHook(
	stateDir string,
	org privacy.OrgPolicy,
	airlock storedAirlockConfig,
	beforeAirlockPublish func() error,
) error {
	trimmed := strings.TrimSpace(stateDir)
	if trimmed == "" {
		return nil
	}
	orgEncoded, err := json.MarshalIndent(storedOrgPolicy{
		Schema:    orgPolicyFileSchema,
		OrgPolicy: org,
	}, "", "  ")
	if err != nil {
		slog.Warn("privacy_airlock.org_policy_marshal_failed", "error", err)
		return newAirlockPersistError("Failed to encode organization security policy", err)
	}
	orgEncoded = append(orgEncoded, '\n')

	airlockEncoded, err := json.MarshalIndent(airlock, "", "  ")
	if err != nil {
		slog.Warn("privacy_airlock.config_marshal_failed", "error", err)
		return newAirlockPersistError("Failed to encode Privacy Airlock configuration", err)
	}
	airlockEncoded = append(airlockEncoded, '\n')

	orgPath := filepath.Join(trimmed, orgPolicyFileName)
	airlockPath := filepath.Join(trimmed, airlockConfigFileName)

	prevOrgRaw, prevOrgErr := privatefs.ReadFile(orgPath, maxAirlockConfigBytes)
	hadPrevOrg := false
	if prevOrgErr == nil {
		hadPrevOrg = true
	} else if !errors.Is(prevOrgErr, os.ErrNotExist) {
		slog.Warn("privacy_airlock.org_policy_backup_failed", "error", prevOrgErr)
		return newAirlockPersistError("Failed to read existing organization security policy", prevOrgErr)
	}

	ctx := context.Background()
	stagedOrg, err := privatefs.StageFileContext(ctx, orgPath, orgEncoded, false)
	if err != nil {
		slog.Warn("privacy_airlock.org_policy_persist_failed", "error", err)
		return newAirlockPersistError("Failed to persist organization security policy", err)
	}
	defer stagedOrg.Abort()

	stagedAirlock, err := privatefs.StageFileContext(ctx, airlockPath, airlockEncoded, false)
	if err != nil {
		slog.Warn("privacy_airlock.config_persist_failed", "error", err)
		return newAirlockPersistError("Failed to persist Privacy Airlock configuration", err)
	}
	defer stagedAirlock.Abort()

	if err := stagedOrg.Publish(ctx); err != nil {
		slog.Warn("privacy_airlock.org_policy_persist_failed", "error", err)
		return newAirlockPersistError("Failed to persist organization security policy", err)
	}

	var airlockPublishErr error
	if beforeAirlockPublish != nil {
		airlockPublishErr = beforeAirlockPublish()
	}
	if airlockPublishErr == nil {
		airlockPublishErr = stagedAirlock.Publish(ctx)
	}
	if airlockPublishErr != nil {
		slog.Warn("privacy_airlock.config_persist_failed", "error", airlockPublishErr)
		var rollbackErr error
		if hadPrevOrg {
			rollbackErr = privatefs.WriteFile(orgPath, prevOrgRaw, false)
		} else {
			rollbackErr = privatefs.RemoveFile(orgPath)
		}
		if rollbackErr != nil {
			slog.Warn("privacy_airlock.org_policy_rollback_failed", "error", rollbackErr)
			combined := errors.Join(airlockPublishErr, fmt.Errorf("rollback org policy: %w", rollbackErr))
			msg := formatAirlockPersistMessage("Failed to persist Privacy Airlock configuration", airlockPublishErr) +
				"; " + formatAirlockPersistMessage("rollback failed", rollbackErr)
			if len(msg) > maxAirlockPersistMessageLen {
				msg = strings.TrimSpace(msg[:maxAirlockPersistMessageLen-3]) + "..."
			}
			return &AirlockPersistError{
				Code:    errorCodeAirlockPersistFailed,
				Message: msg,
				Err:     combined,
			}
		}
		return newAirlockPersistError("Failed to persist Privacy Airlock configuration", airlockPublishErr)
	}
	return nil
}

func (c *LocalAiController) removePersistedOrgPolicy(stateDir string) error {
	trimmed := strings.TrimSpace(stateDir)
	if trimmed == "" {
		return nil
	}
	if err := privatefs.RemoveFile(filepath.Join(trimmed, orgPolicyFileName)); err != nil {
		slog.Warn("privacy_airlock.org_policy_remove_failed", "error", err)
		return newAirlockPersistError("Failed to clear persisted organization security policy", err)
	}
	return nil
}
