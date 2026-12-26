package daemon

import (
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/privacy"
)

const errorCodeAirlockPersistFailed = "AIRLOCK_PERSIST_FAILED"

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
	if e.Err != nil {
		return e.Err.Error()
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
		return &AirlockPersistError{
			Code:    errorCodeAirlockPersistFailed,
			Message: "Failed to encode Privacy Airlock configuration.",
			Err:     err,
		}
	}
	encoded = append(encoded, '\n')
	if err := privatefs.WriteFile(filepath.Join(stateDir, airlockConfigFileName), encoded, false); err != nil {
		slog.Warn("privacy_airlock.config_persist_failed", "error", err)
		return &AirlockPersistError{
			Code:    errorCodeAirlockPersistFailed,
			Message: fmt.Sprintf("Failed to persist Privacy Airlock configuration: %v", err),
			Err:     err,
		}
	}
	return nil
}

func (c *LocalAiController) persistOrgPolicySnapshot(stateDir string, org privacy.OrgPolicy) error {
	if strings.TrimSpace(stateDir) == "" {
		return nil
	}
	encoded, err := json.MarshalIndent(storedOrgPolicy{
		Schema:    orgPolicyFileSchema,
		OrgPolicy: org,
	}, "", "  ")
	if err != nil {
		slog.Warn("privacy_airlock.org_policy_marshal_failed", "error", err)
		return &AirlockPersistError{
			Code:    errorCodeAirlockPersistFailed,
			Message: "Failed to encode organization security policy.",
			Err:     err,
		}
	}
	encoded = append(encoded, '\n')
	if err := privatefs.WriteFile(filepath.Join(stateDir, orgPolicyFileName), encoded, false); err != nil {
		slog.Warn("privacy_airlock.org_policy_persist_failed", "error", err)
		return &AirlockPersistError{
			Code:    errorCodeAirlockPersistFailed,
			Message: fmt.Sprintf("Failed to persist organization security policy: %v", err),
			Err:     err,
		}
	}
	return nil
}

// persistOrgPolicyAndAirlockConfig atomically persists org-policy.json and
// privacy-airlock.json before in-memory state is committed. If persisting the
// paired airlock config fails, it restores the previous org-policy.json state
// on disk so on-disk and in-memory policy floors never diverge.
func (c *LocalAiController) persistOrgPolicyAndAirlockConfig(
	stateDir string,
	org privacy.OrgPolicy,
	airlock storedAirlockConfig,
) error {
	trimmed := strings.TrimSpace(stateDir)
	if trimmed == "" {
		return nil
	}
	orgPath := filepath.Join(trimmed, orgPolicyFileName)
	prevOrgRaw, prevOrgErr := privatefs.ReadFile(orgPath, maxAirlockConfigBytes)
	hadPrevOrg := prevOrgErr == nil

	if err := c.persistOrgPolicySnapshot(trimmed, org); err != nil {
		return err
	}
	if err := c.persistAirlockConfigSnapshot(trimmed, airlock); err != nil {
		if hadPrevOrg {
			if rollbackErr := privatefs.WriteFile(orgPath, prevOrgRaw, false); rollbackErr != nil {
				slog.Warn("privacy_airlock.org_policy_rollback_failed", "error", rollbackErr)
			}
		} else if removeErr := os.Remove(orgPath); removeErr != nil && !errors.Is(removeErr, os.ErrNotExist) {
			slog.Warn("privacy_airlock.org_policy_rollback_failed", "error", removeErr)
		}
		return err
	}
	return nil
}

func (c *LocalAiController) removePersistedOrgPolicy(stateDir string) error {
	trimmed := strings.TrimSpace(stateDir)
	if trimmed == "" {
		return nil
	}
	if err := os.Remove(filepath.Join(trimmed, orgPolicyFileName)); err != nil && !errors.Is(err, os.ErrNotExist) {
		slog.Warn("privacy_airlock.org_policy_remove_failed", "error", err)
		return &AirlockPersistError{
			Code:    errorCodeAirlockPersistFailed,
			Message: fmt.Sprintf("Failed to clear persisted organization security policy: %v", err),
			Err:     err,
		}
	}
	return nil
}
