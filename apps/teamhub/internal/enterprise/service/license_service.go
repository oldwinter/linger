package service

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/license"
	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
)

// EvaluateLicense resolves the active offline license using strict precedence
// (installed DB envelope > TEAMHUB_ENTERPRISE_LICENSE_FILE > 5-seat community
// fallback), evaluates 4-state graceful degradation against the persisted
// monotonic high-water mark, updates enterprise_license_state, and records an
// audit warning whenever backward clock rollback exceeds the configured threshold.
func (s *Service) EvaluateLicense(ctx context.Context, org Organization) (license.Decision, error) {
	ring, err := license.NewKeyRing(s.cfg.Enterprise.LicensePublicKey)
	if err != nil {
		return license.Decision{}, fmt.Errorf("%w: %w", ErrInvalidLicense, err)
	}
	expectedFP := strings.TrimSpace(org.DeploymentFingerprint)
	if expectedFP == "" {
		expectedFP = strings.TrimSpace(s.cfg.Enterprise.DeploymentFingerprint)
	}

	var (
		verified        *license.VerifiedLicense
		activeLicenseID string
	)

	// 1. Prefer an installed license stored in PostgreSQL.
	if dbRec, dbErr := s.repo.GetLatestActiveLicense(ctx, org.ID); dbErr == nil {
		v, vErr := license.VerifyEnvelope(dbRec.EnvelopeJSON, ring, expectedFP)
		if vErr != nil {
			return license.Decision{}, fmt.Errorf("%w: %w", ErrInvalidLicense, vErr)
		}
		verified = &v
		activeLicenseID = dbRec.ID
	} else if !errors.Is(dbErr, ErrNotFound) {
		return license.Decision{}, dbErr
	} else if filePath := strings.TrimSpace(s.cfg.Enterprise.LicenseFile); filePath != "" {
		// 2. Fall back to TEAMHUB_ENTERPRISE_LICENSE_FILE on local disk.
		v, vErr := license.VerifyEnvelopeFile(filePath, ring, expectedFP)
		if vErr != nil {
			return license.Decision{}, fmt.Errorf("%w: %w", ErrInvalidLicense, vErr)
		}
		verified = &v
	}

	// Load prior monotonic clock watermark if persisted.
	var (
		priorHWM     time.Time
		hadRollback  bool
		priorRollSec int64
	)
	if prevState, stErr := s.repo.GetLicenseState(ctx, org.ID); stErr == nil {
		priorHWM = prevState.HighWaterMarkAt
		hadRollback = prevState.ClockRollbackDetectedAt != nil
		priorRollSec = prevState.ClockRollbackSeconds
	} else if !errors.Is(stErr, ErrNotFound) {
		return license.Decision{}, stErr
	}

	decision, err := license.Evaluate(verified, license.EvaluateOptions{
		Now:                    s.now().UTC(),
		HighWaterMark:          priorHWM,
		CommunitySeatCap:       s.cfg.Enterprise.CommunitySeatCap,
		ClockRollbackThreshold: s.cfg.Enterprise.ClockRollbackThreshold,
	})
	if err != nil {
		return license.Decision{}, fmt.Errorf("%w: %w", ErrInvalidLicense, err)
	}

	var rollbackAt *time.Time
	if decision.ClockRollbackDetected {
		obs := decision.ObservedAt.UTC()
		rollbackAt = &obs
	}
	if _, err := s.repo.UpsertLicenseState(ctx, LicenseState{
		OrgID:                      org.ID,
		ActiveLicenseID:            activeLicenseID,
		Status:                     string(decision.State),
		EffectiveEdition:           string(decision.Edition),
		EffectiveSeatCap:           decision.EffectiveSeatCap,
		EffectiveMaxInferenceNodes: decision.EffectiveMaxNodes,
		EffectiveModules:           decision.EffectiveModules,
		HighWaterMarkAt:            decision.NextHighWaterMark,
		ClockRollbackDetectedAt:    rollbackAt,
		ClockRollbackSeconds:       decision.ClockRollbackSeconds,
		LastEvaluatedAt:            decision.ObservedAt,
	}); err != nil {
		return license.Decision{}, err
	}

	// Emit a high-severity audit warning when a new or larger clock rollback is detected.
	if decision.ClockRollbackDetected && (!hadRollback || decision.ClockRollbackSeconds > priorRollSec) {
		s.RecordEventBestEffort(ctx, AppendAuditInput{
			OrgID:      org.ID,
			TenantID:   org.TenantID,
			Category:   "license",
			Action:     "license.clock_rollback_detected",
			Outcome:    "warning",
			Severity:   "high",
			TargetType: "enterprise_license_state",
			TargetID:   org.ID,
			Metadata: map[string]any{
				"clock_rollback_seconds": decision.ClockRollbackSeconds,
				"license_state":          string(decision.State),
			},
		})
	}

	return decision, nil
}

// GetLicenseStatus evaluates the current license decision and occupied seat count for tenantID.
func (s *Service) GetLicenseStatus(ctx context.Context, tenantID string) (LicenseStatus, error) {
	org, err := s.EnsureOrganization(ctx, tenantID)
	if err != nil {
		return LicenseStatus{}, err
	}
	decision, err := s.EvaluateLicense(ctx, org)
	if err != nil {
		return LicenseStatus{}, err
	}
	occupied, err := s.repo.CountOccupiedSeats(ctx, org.ID)
	if err != nil {
		return LicenseStatus{}, err
	}
	return LicenseStatus{
		Organization:  org,
		OccupiedSeats: occupied,
		Decision:      decision,
	}, nil
}

// InstallLicense offline-verifies and installs a signed lingerx.license/v1
// envelope into enterprise_licenses. Renewal remains permanently allowed in
// unlicensed, grace, and expired_readonly states.
func (s *Service) InstallLicense(ctx context.Context, tenantID string, env license.Envelope, actor AuditActor) (LicenseStatus, error) {
	org, err := s.EnsureOrganization(ctx, tenantID)
	if err != nil {
		return LicenseStatus{}, err
	}
	ring, err := license.NewKeyRing(s.cfg.Enterprise.LicensePublicKey)
	if err != nil {
		return LicenseStatus{}, fmt.Errorf("%w: %w", ErrInvalidLicense, err)
	}
	rawEnvelope, err := json.Marshal(env)
	if err != nil {
		return LicenseStatus{}, fmt.Errorf("%w: %w", ErrInvalidLicense, err)
	}
	expectedFP := strings.TrimSpace(org.DeploymentFingerprint)
	if expectedFP == "" {
		expectedFP = strings.TrimSpace(s.cfg.Enterprise.DeploymentFingerprint)
	}
	verified, err := license.VerifyEnvelope(rawEnvelope, ring, expectedFP)
	if err != nil {
		return LicenseStatus{}, fmt.Errorf("%w: %w", ErrInvalidLicense, err)
	}

	// Validate that the license is not future-dated before persisting.
	var priorHWM time.Time
	if prevState, stErr := s.repo.GetLicenseState(ctx, org.ID); stErr == nil {
		priorHWM = prevState.HighWaterMarkAt
	}
	if _, err := license.Evaluate(&verified, license.EvaluateOptions{
		Now:                    s.now().UTC(),
		HighWaterMark:          priorHWM,
		CommunitySeatCap:       s.cfg.Enterprise.CommunitySeatCap,
		ClockRollbackThreshold: s.cfg.Enterprise.ClockRollbackThreshold,
	}); err != nil {
		return LicenseStatus{}, fmt.Errorf("%w: %w", ErrInvalidLicense, err)
	}

	p := verified.Payload
	rec := LicenseRecord{
		ID:                    idgen.New("lic"),
		OrgID:                 org.ID,
		LicenseID:             p.LicenseID,
		EnvelopeVersion:       verified.Envelope.EnvelopeVersion,
		KeyID:                 verified.Envelope.KeyID,
		CustomerName:          p.CustomerName,
		CustomerOrgID:         p.CustomerOrgID,
		Edition:               string(p.Edition),
		SeatCap:               p.SeatCap,
		MaxInferenceNodes:     p.MaxInferenceNodes,
		IssuedAt:              p.IssuedAt.UTC(),
		NotBefore:             p.NotBefore.UTC(),
		ExpiresAt:             p.ExpiresAt.UTC(),
		GracePeriodDays:       p.GracePeriodDays,
		Modules:               p.Modules,
		DeploymentFingerprint: p.DeploymentFingerprint,
		EnvelopeJSON:          rawEnvelope,
		PayloadSHA256:         verified.PayloadSHA256,
		InstalledByAccountID:  actor.AccountID,
		InstalledAt:           s.now().UTC(),
	}
	if _, err := s.repo.InsertLicense(ctx, rec); err != nil {
		return LicenseStatus{}, err
	}

	status, err := s.GetLicenseStatus(ctx, tenantID)
	if err != nil {
		return LicenseStatus{}, err
	}

	s.RecordEventBestEffort(ctx, AppendAuditInput{
		OrgID:      org.ID,
		TenantID:   tenantID,
		Category:   "license",
		Action:     "license.installed",
		Outcome:    "success",
		Severity:   "info",
		Actor:      actor,
		TargetType: "enterprise_license",
		TargetID:   p.LicenseID,
		Metadata: map[string]any{
			"edition":        string(p.Edition),
			"seat_cap":       p.SeatCap,
			"license_state":  string(status.Decision.State),
			"payload_sha256": verified.PayloadSHA256,
		},
	})
	return status, nil
}

// CheckModule verifies that module is entitled for tenantID under its current license state.
func (s *Service) CheckModule(ctx context.Context, tenantID string, mod license.ModuleName) (license.Decision, error) {
	org, err := s.EnsureOrganization(ctx, tenantID)
	if err != nil {
		return license.Decision{}, err
	}
	decision, err := s.EvaluateLicense(ctx, org)
	if err != nil {
		return license.Decision{}, err
	}
	if !decision.HasModule(mod) {
		if decision.State == license.StateExpiredReadOnly {
			return decision, ErrLicenseExpiredReadOnly
		}
		return decision, fmt.Errorf("%w: %s", ErrModuleNotLicensed, mod)
	}
	return decision, nil
}

// CheckAdminWrite verifies that administrative mutations are allowed under the current license.
func (s *Service) CheckAdminWrite(ctx context.Context, tenantID string) (license.Decision, error) {
	org, err := s.EnsureOrganization(ctx, tenantID)
	if err != nil {
		return license.Decision{}, err
	}
	decision, err := s.EvaluateLicense(ctx, org)
	if err != nil {
		return license.Decision{}, err
	}
	if err := decision.CheckAction(license.ActionAdminWrite); err != nil {
		return decision, mapLicenseActionError(err)
	}
	return decision, nil
}

func mapLicenseActionError(err error) error {
	if err == nil {
		return nil
	}
	switch {
	case errors.Is(err, license.ErrLicenseExpiredReadOnly):
		return ErrLicenseExpiredReadOnly
	case errors.Is(err, license.ErrModuleNotLicensed):
		return fmt.Errorf("%w: %s", ErrModuleNotLicensed, err.Error())
	case errors.Is(err, license.ErrSeatCapExceeded):
		return fmt.Errorf("%w: %s", ErrSeatCapExceeded, err.Error())
	case errors.Is(err, license.ErrInferenceNodeCapExceeded):
		return fmt.Errorf("%w: %s", ErrInferenceNodeCapExceeded, err.Error())
	default:
		return err
	}
}
