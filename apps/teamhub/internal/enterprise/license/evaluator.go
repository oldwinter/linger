package license

import (
	"fmt"
	"math"
	"time"
)

// Warning codes surfaced in Decision.Warnings for operators and audit logs.
const (
	WarningGracePeriod           = "license_in_grace_period"
	WarningExpiredReadOnly       = "license_expired_readonly"
	WarningClockRollbackDetected = "clock_rollback_detected"
)

// Evaluate computes the 4-state graceful-degradation runtime Decision for an
// optional verified commercial license, incorporating monotonic high-water-mark
// clock rollback detection.
//
// When verified is nil, the deployment operates in StateUnlicensed (community
// tier with CommunitySeatCap, defaulting to 5 seats).
//
// When a verified license has not_before in the future relative to the effective
// monotonic clock, Evaluate returns ErrLicenseNotYetValid.
func Evaluate(verified *VerifiedLicense, opts EvaluateOptions) (Decision, error) {
	observed := opts.Now.UTC()
	if observed.IsZero() {
		observed = time.Now().UTC()
	}
	communityCap := opts.CommunitySeatCap
	if communityCap < 1 {
		communityCap = DefaultCommunitySeatCap
	}
	rollbackThreshold := opts.ClockRollbackThreshold
	if rollbackThreshold <= 0 {
		rollbackThreshold = DefaultClockRollbackThreshold
	}

	nextHWM := observed
	var rollbackDetected bool
	var rollbackSeconds int64
	warnings := make([]string, 0, 2)

	if !opts.HighWaterMark.IsZero() {
		hwm := opts.HighWaterMark.UTC()
		if hwm.After(observed) {
			nextHWM = hwm
			diff := hwm.Sub(observed)
			if diff > rollbackThreshold {
				rollbackDetected = true
				rollbackSeconds = int64(diff.Seconds())
				warnings = append(warnings, WarningClockRollbackDetected)
			}
		}
	}

	if verified == nil {
		return Decision{
			State:                     StateUnlicensed,
			Edition:                   EditionCommunity,
			EffectiveSeatCap:          communityCap,
			EffectiveMaxNodes:         0,
			EffectiveModules:          Modules{},
			AllowHistoricalRead:       true,
			AllowAdminWrite:           true,
			AllowSharedInference:      false,
			AllowAuditExport:          false,
			EnforceSecurityPolicyLock: false,
			AllowLicenseInstall:       true,
			ObservedAt:                observed,
			NextHighWaterMark:         nextHWM,
			ClockRollbackDetected:     rollbackDetected,
			ClockRollbackSeconds:      rollbackSeconds,
			Warnings:                  warnings,
		}, nil
	}

	p := verified.Payload
	if err := p.Validate(); err != nil {
		return Decision{}, err
	}

	// Evaluate validity against the monotonic clock (nextHWM) so rolling a server
	// clock backwards cannot extend an expired license, while an air-gapped server
	// whose clock drifts backwards during an active window continues operating
	// with an audit warning instead of locking out users.
	effectiveNow := nextHWM
	notBefore := p.NotBefore.UTC()
	expiresAt := p.ExpiresAt.UTC()
	graceEndsAt := expiresAt.Add(time.Duration(p.GracePeriodDays) * 24 * time.Hour)

	if effectiveNow.Before(notBefore) {
		return Decision{}, fmt.Errorf("%w: effective time %s precedes not_before %s", ErrLicenseNotYetValid, effectiveNow.Format(time.RFC3339), notBefore.Format(time.RFC3339))
	}

	decision := Decision{
		Edition:               p.Edition,
		EffectiveSeatCap:      p.SeatCap,
		EffectiveMaxNodes:     p.MaxInferenceNodes,
		EffectiveModules:      p.Modules,
		LicenseID:             p.LicenseID,
		CustomerName:          p.CustomerName,
		CustomerOrgID:         p.CustomerOrgID,
		KeyID:                 verified.Envelope.KeyID,
		NotBefore:             &notBefore,
		ExpiresAt:             &expiresAt,
		GraceEndsAt:           &graceEndsAt,
		AllowHistoricalRead:   true,
		AllowLicenseInstall:   true,
		ObservedAt:            observed,
		NextHighWaterMark:     nextHWM,
		ClockRollbackDetected: rollbackDetected,
		ClockRollbackSeconds:  rollbackSeconds,
		Warnings:              warnings,
	}

	if effectiveNow.Before(expiresAt) {
		decision.State = StateActive
		decision.AllowAdminWrite = true
		decision.AllowSharedInference = p.Modules.SharedInferencePool
		decision.AllowAuditExport = p.Modules.AuditExport
		decision.EnforceSecurityPolicyLock = p.Modules.PolicyLock
		return decision, nil
	}

	if effectiveNow.Before(graceEndsAt) {
		decision.State = StateGrace
		decision.GraceDaysRemaining = int(math.Ceil(graceEndsAt.Sub(effectiveNow).Hours() / 24))
		decision.AllowAdminWrite = true
		decision.AllowSharedInference = p.Modules.SharedInferencePool
		decision.AllowAuditExport = p.Modules.AuditExport
		decision.EnforceSecurityPolicyLock = p.Modules.PolicyLock
		decision.Warnings = append(decision.Warnings, WarningGracePeriod)
		return decision, nil
	}

	// Expired beyond grace period: enter graceful expired_readonly degradation.
	// Historical data stays readable, security policy locks keep enforcing,
	// compliance audit exports remain permanently available, and license renewal
	// remains open; only new admin mutations and new shared inference calls fail.
	decision.State = StateExpiredReadOnly
	decision.GraceDaysRemaining = 0
	decision.AllowHistoricalRead = true
	decision.AllowAdminWrite = false
	decision.AllowSharedInference = false
	decision.AllowAuditExport = true
	decision.EnforceSecurityPolicyLock = true
	decision.AllowLicenseInstall = true
	decision.Warnings = append(decision.Warnings, WarningExpiredReadOnly)
	return decision, nil
}

// HasModule reports whether module is actively permitted under this Decision.
// In StateExpiredReadOnly, policy_lock and audit_export stay permitted so
// security controls never weaken and compliance data is never locked.
func (d Decision) HasModule(module ModuleName) bool {
	if d.State == StateExpiredReadOnly {
		switch module {
		case ModulePolicyLock:
			return d.EnforceSecurityPolicyLock
		case ModuleAuditExport:
			return d.AllowAuditExport
		default:
			return false
		}
	}
	return d.EffectiveModules.Enabled(module)
}

// CheckAction enforces whether action is allowed under this Decision.
func (d Decision) CheckAction(action Action) error {
	switch action {
	case ActionHistoricalRead:
		return nil
	case ActionLicenseInstall:
		return nil
	case ActionPolicyLockEnforcement:
		if d.EnforceSecurityPolicyLock {
			return nil
		}
		return fmt.Errorf("%w: %s", ErrModuleNotLicensed, ModulePolicyLock)
	case ActionAuditExport:
		if d.AllowAuditExport {
			return nil
		}
		return fmt.Errorf("%w: %s", ErrModuleNotLicensed, ModuleAuditExport)
	case ActionAdminWrite:
		if !d.AllowAdminWrite {
			return ErrLicenseExpiredReadOnly
		}
		return nil
	case ActionSharedInference:
		if d.State == StateExpiredReadOnly {
			return ErrLicenseExpiredReadOnly
		}
		if !d.AllowSharedInference {
			return fmt.Errorf("%w: %s", ErrModuleNotLicensed, ModuleSharedInferencePool)
		}
		return nil
	default:
		return fmt.Errorf("unknown enterprise action %q", action)
	}
}

// CanAllocateSeats checks whether adding requestedAdditional seats stays within
// EffectiveSeatCap and is permitted by the current license state.
func (d Decision) CanAllocateSeats(currentOccupied, requestedAdditional int) error {
	if requestedAdditional < 0 {
		return fmt.Errorf("requested additional seats must be non-negative")
	}
	if d.State == StateExpiredReadOnly {
		return ErrLicenseExpiredReadOnly
	}
	if currentOccupied+requestedAdditional > d.EffectiveSeatCap {
		return fmt.Errorf("%w: occupied=%d requested=%d cap=%d", ErrSeatCapExceeded, currentOccupied, requestedAdditional, d.EffectiveSeatCap)
	}
	return nil
}

// CanAddInferenceNode checks whether registering another shared inference node
// is permitted by license state, module entitlements, and EffectiveMaxNodes.
func (d Decision) CanAddInferenceNode(currentNodes int) error {
	if err := d.CheckAction(ActionSharedInference); err != nil {
		return err
	}
	if d.EffectiveMaxNodes > 0 && currentNodes+1 > d.EffectiveMaxNodes {
		return fmt.Errorf("%w: current=%d cap=%d", ErrInferenceNodeCapExceeded, currentNodes, d.EffectiveMaxNodes)
	}
	return nil
}
