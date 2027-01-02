package pairedphone

import (
	"context"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/mobilegateway"
)

const (
	// InactivityAutoRevokeDays is the number of consecutive inactive days after
	// which a paired device is automatically revoked and its session invalidated.
	InactivityAutoRevokeDays = 90
	// InactivityWarningLeadDays is how many days before the 90-day cutoff the UI
	// displays a pre-expiry inactivity warning (starting at day 83).
	InactivityWarningLeadDays = 7
	// InactivityWarningThresholdDays is the inclusive inactive-day threshold at
	// which the pre-expiry warning activates (83 days).
	InactivityWarningThresholdDays = InactivityAutoRevokeDays - InactivityWarningLeadDays
	// DefaultInactivitySweepInterval bounds periodic background enforcement of
	// 90-day paired-device inactivity revocation.
	DefaultInactivitySweepInterval = time.Hour

	dayDuration = 24 * time.Hour
)

// InactivityStatus describes one active paired device's deterministic inactivity
// state against the 90-day auto-revocation policy and 7-day pre-expiry window.
type InactivityStatus struct {
	DeviceID            string    `json:"device_id"`
	DeviceName          string    `json:"device_name"`
	LastActiveAt        time.Time `json:"last_active_at"`
	InactiveDays        int       `json:"inactive_days"`
	Warning             bool      `json:"warning"`
	DaysUntilAutoRevoke int       `json:"days_until_auto_revoke"`
	Expired             bool      `json:"expired"`
}

// ActivePhoneRecord represents an active, approved paired device used for
// inactivity evaluation and relay offline-impact checks.
type ActivePhoneRecord struct {
	ID         string
	AccountID  string
	Name       string
	Platform   string
	PairedAt   time.Time
	LastSeenAt time.Time
}

// RevokedInactivePhone captures one paired device transitioned from active to
// revoked by the 90-day inactivity policy.
type RevokedInactivePhone struct {
	AccountID    string
	PhoneID      string
	DeviceName   string
	InactiveDays int
	RevokedAt    time.Time
}

// InactivityBackend abstracts active-device listing and race-safe row-locked
// revocation so both PostgreSQL and deterministic unit tests share the exact
// same enforcement logic.
type InactivityBackend interface {
	ListActiveApprovedPhones(ctx context.Context, accountID string) ([]ActivePhoneRecord, error)
	RevokeIfStillInactive(ctx context.Context, phoneID string, now time.Time) (RevokedInactivePhone, bool, error)
	RevokeByKeyIfInactive(ctx context.Context, publicKey []byte, now time.Time) (RevokedInactivePhone, bool, error)
}

// EffectiveLastActiveAt returns the device's effective last activity timestamp,
// falling back to pairedAt when lastSeenAt is unset or precedes pairing.
func EffectiveLastActiveAt(lastSeenAt, pairedAt time.Time) time.Time {
	if !lastSeenAt.IsZero() && (pairedAt.IsZero() || !lastSeenAt.Before(pairedAt)) {
		return lastSeenAt.UTC()
	}
	if !pairedAt.IsZero() {
		return pairedAt.UTC()
	}
	return time.Time{}
}

// EvaluateInactivity computes the deterministic inactivity status for one active
// paired device at time now:
//   - 0..82 days inactive: healthy (Warning=false, Expired=false)
//   - 83..89 days inactive: Warning=true, DaysUntilAutoRevoke in 1..7, Expired=false
//   - >= 90 days inactive: Expired=true, Warning=false, DaysUntilAutoRevoke=0
func EvaluateInactivity(deviceID, deviceName string, lastSeenAt, pairedAt, now time.Time) InactivityStatus {
	if now.IsZero() {
		now = time.Now().UTC()
	}
	nowUTC := now.UTC()
	effective := EffectiveLastActiveAt(lastSeenAt, pairedAt)
	if effective.IsZero() || !nowUTC.After(effective) {
		return InactivityStatus{
			DeviceID:            deviceID,
			DeviceName:          deviceName,
			LastActiveAt:        effective,
			InactiveDays:        0,
			Warning:             false,
			DaysUntilAutoRevoke: InactivityAutoRevokeDays,
			Expired:             false,
		}
	}
	inactiveDays := int(nowUTC.Sub(effective) / dayDuration)
	if inactiveDays >= InactivityAutoRevokeDays {
		return InactivityStatus{
			DeviceID:            deviceID,
			DeviceName:          deviceName,
			LastActiveAt:        effective,
			InactiveDays:        inactiveDays,
			Warning:             false,
			DaysUntilAutoRevoke: 0,
			Expired:             true,
		}
	}
	remaining := InactivityAutoRevokeDays - inactiveDays
	return InactivityStatus{
		DeviceID:            deviceID,
		DeviceName:          deviceName,
		LastActiveAt:        effective,
		InactiveDays:        inactiveDays,
		Warning:             inactiveDays >= InactivityWarningThresholdDays,
		DaysUntilAutoRevoke: remaining,
		Expired:             false,
	}
}

// InactivityMonitor coordinates periodic and lazy 90-day inactivity sweeps plus
// pre-resume connect enforcement without mutating the core Service struct layout.
type InactivityMonitor struct {
	service       *Service
	mu            sync.RWMutex
	now           func() time.Time
	onAutoRevoked func(RevokedInactivePhone)
	backend       InactivityBackend
}

// NewInactivityMonitor creates a 90-day inactivity monitor bound to service.
func NewInactivityMonitor(service *Service) *InactivityMonitor {
	return &InactivityMonitor{
		service: service,
		now:     time.Now,
	}
}

// Now returns the monitor's current UTC time (injectable for tests).
func (m *InactivityMonitor) Now() time.Time {
	if m == nil {
		return time.Now().UTC()
	}
	m.mu.RLock()
	clock := m.now
	m.mu.RUnlock()
	if clock != nil {
		return clock().UTC()
	}
	return time.Now().UTC()
}

// SetClock overrides the monitor clock for deterministic inactivity tests.
func (m *InactivityMonitor) SetClock(fn func() time.Time) {
	if m == nil {
		return
	}
	m.mu.Lock()
	if fn == nil {
		m.now = time.Now
	} else {
		m.now = fn
	}
	m.mu.Unlock()
}

// SetAutoRevokeHook registers a callback invoked once whenever a paired device
// is automatically revoked for 90-day inactivity (via sweep or connect auth).
func (m *InactivityMonitor) SetAutoRevokeHook(fn func(RevokedInactivePhone)) {
	if m == nil {
		return
	}
	m.mu.Lock()
	m.onAutoRevoked = fn
	m.mu.Unlock()
}

// SetBackend overrides the persistence backend (primarily for deterministic
// unit tests without PostgreSQL).
func (m *InactivityMonitor) SetBackend(backend InactivityBackend) {
	if m == nil {
		return
	}
	m.mu.Lock()
	m.backend = backend
	m.mu.Unlock()
}

func (m *InactivityMonitor) notifyAutoRevoked(ev RevokedInactivePhone) {
	m.mu.RLock()
	hook := m.onAutoRevoked
	m.mu.RUnlock()
	if hook != nil {
		hook(ev)
	}
}

func (m *InactivityMonitor) resolveBackend() InactivityBackend {
	if m == nil {
		return nil
	}
	m.mu.RLock()
	backend := m.backend
	m.mu.RUnlock()
	if backend != nil {
		return backend
	}
	if m.service == nil || m.service.pool == nil {
		return nil
	}
	return &postgresInactivityBackend{pool: m.service.pool}
}

// ListAllActiveApproved returns all currently approved, non-removed paired
// devices across accounts (or scoped to accountID when non-empty).
func (m *InactivityMonitor) ListAllActiveApproved(ctx context.Context, accountID string) ([]ActivePhoneRecord, error) {
	backend := m.resolveBackend()
	if backend == nil {
		return []ActivePhoneRecord{}, nil
	}
	return backend.ListActiveApprovedPhones(ctx, accountID)
}

// LookupDeviceName resolves a paired phone's current name for audit logging.
func (m *InactivityMonitor) LookupDeviceName(ctx context.Context, accountID, phoneID string) string {
	if m == nil || phoneID == "" {
		return ""
	}
	if m.service != nil && m.service.pool != nil {
		var name string
		err := m.service.pool.QueryRow(
			ctx,
			`SELECT name FROM paired_phones WHERE id = $1 AND account_id = $2`,
			phoneID,
			accountID,
		).Scan(&name)
		if err == nil {
			return name
		}
	}
	records, err := m.ListAllActiveApproved(ctx, accountID)
	if err != nil {
		return ""
	}
	for _, rec := range records {
		if rec.ID == phoneID {
			return rec.Name
		}
	}
	return ""
}

// EnforceBeforeResume blocks connect authentication for any paired device
// inactive >= 90 days by revoking its pairing and device session atomically
// before the gateway can touch last_seen_at.
func (m *InactivityMonitor) EnforceBeforeResume(ctx context.Context, publicKey []byte) error {
	if m == nil || len(publicKey) == 0 {
		return nil
	}
	backend := m.resolveBackend()
	if backend == nil {
		return nil
	}
	ev, didRevoke, err := backend.RevokeByKeyIfInactive(ctx, publicKey, m.Now())
	if err != nil {
		return err
	}
	if didRevoke {
		m.notifyAutoRevoked(ev)
		return mobilegateway.ErrPhoneRevoked
	}
	return nil
}

// SweepInactive scans all active approved paired devices and automatically
// revokes those inactive for >= 90 days. It is idempotent and race-safe under
// concurrent reconnects or manual revocations.
func (m *InactivityMonitor) SweepInactive(ctx context.Context) ([]RevokedInactivePhone, error) {
	return m.SweepInactiveForAccount(ctx, "")
}

// SweepInactiveForAccount scans active approved paired devices for accountID
// (or all accounts when accountID is empty) and revokes devices inactive for
// >= 90 days.
func (m *InactivityMonitor) SweepInactiveForAccount(ctx context.Context, accountID string) ([]RevokedInactivePhone, error) {
	if m == nil {
		return nil, nil
	}
	backend := m.resolveBackend()
	if backend == nil {
		return nil, nil
	}
	records, err := backend.ListActiveApprovedPhones(ctx, accountID)
	if err != nil {
		return nil, err
	}
	now := m.Now()
	var revoked []RevokedInactivePhone
	for _, rec := range records {
		if ctx.Err() != nil {
			return revoked, ctx.Err()
		}
		eval := EvaluateInactivity(rec.ID, rec.Name, rec.LastSeenAt, rec.PairedAt, now)
		if !eval.Expired {
			continue
		}
		ev, didRevoke, revokeErr := backend.RevokeIfStillInactive(ctx, rec.ID, m.Now())
		if revokeErr != nil {
			return revoked, revokeErr
		}
		if didRevoke {
			revoked = append(revoked, ev)
			m.notifyAutoRevoked(ev)
		}
	}
	return revoked, nil
}

// RunSweepLoop runs bounded periodic inactivity sweeps until ctx is cancelled,
// stopping its ticker cleanly so no goroutines leak on shutdown.
func (m *InactivityMonitor) RunSweepLoop(ctx context.Context, interval time.Duration) {
	if m == nil {
		return
	}
	if interval <= 0 {
		interval = DefaultInactivitySweepInterval
	}
	if ctx.Err() != nil {
		return
	}
	_, _ = m.SweepInactive(ctx)
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			_, _ = m.SweepInactive(ctx)
		}
	}
}
