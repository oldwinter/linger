package pairedphone

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/mobilegateway"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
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

type postgresInactivityBackend struct {
	pool *pgxpool.Pool
}

func (b *postgresInactivityBackend) ListActiveApprovedPhones(ctx context.Context, accountID string) ([]ActivePhoneRecord, error) {
	var (
		rows pgx.Rows
		err  error
	)
	if accountID != "" {
		rows, err = b.pool.Query(
			ctx,
			`SELECT id, account_id, name, platform, created_at, last_seen_at
			 FROM paired_phones
			 WHERE account_id = $1 AND removed_at IS NULL AND approved_at IS NOT NULL
			 ORDER BY created_at DESC, id`,
			accountID,
		)
	} else {
		rows, err = b.pool.Query(
			ctx,
			`SELECT id, account_id, name, platform, created_at, last_seen_at
			 FROM paired_phones
			 WHERE removed_at IS NULL AND approved_at IS NOT NULL
			 ORDER BY created_at DESC, id`,
		)
	}
	if err != nil {
		return nil, fmt.Errorf("list active paired phones: %w", err)
	}
	defer rows.Close()
	out := make([]ActivePhoneRecord, 0)
	for rows.Next() {
		var (
			rec        ActivePhoneRecord
			createdAt  pgtype.Timestamptz
			lastSeenAt pgtype.Timestamptz
		)
		if scanErr := rows.Scan(&rec.ID, &rec.AccountID, &rec.Name, &rec.Platform, &createdAt, &lastSeenAt); scanErr != nil {
			return nil, fmt.Errorf("scan active paired phone: %w", scanErr)
		}
		if createdAt.Valid {
			rec.PairedAt = createdAt.Time.UTC()
		}
		if lastSeenAt.Valid {
			rec.LastSeenAt = lastSeenAt.Time.UTC()
		}
		out = append(out, rec)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate active paired phones: %w", err)
	}
	return out, nil
}

func (b *postgresInactivityBackend) revokeLockedRow(
	ctx context.Context,
	tx pgx.Tx,
	phoneID, accountID, name string,
	createdAt, lastSeenAt, approvedAt, removedAt pgtype.Timestamptz,
	now time.Time,
) (RevokedInactivePhone, bool, error) {
	if removedAt.Valid || !approvedAt.Valid {
		return RevokedInactivePhone{}, false, nil
	}
	var pairedAtTime, lastSeenTime time.Time
	if createdAt.Valid {
		pairedAtTime = createdAt.Time.UTC()
	}
	if lastSeenAt.Valid {
		lastSeenTime = lastSeenAt.Time.UTC()
	}
	eval := EvaluateInactivity(phoneID, name, lastSeenTime, pairedAtTime, now)
	if !eval.Expired {
		return RevokedInactivePhone{}, false, nil
	}

	q := store.New(tx)
	sessionID, err := q.RemovePairedPhone(ctx, store.RemovePairedPhoneParams{ID: phoneID, AccountID: accountID})
	if errors.Is(err, pgx.ErrNoRows) {
		return RevokedInactivePhone{}, false, nil
	}
	if err != nil {
		return RevokedInactivePhone{}, false, fmt.Errorf("remove inactive paired phone: %w", err)
	}
	if sessionID.Valid {
		if err := q.RevokePhoneSession(ctx, store.RevokePhoneSessionParams{
			ID:     sessionID.String,
			Reason: "phone_inactive_90d",
		}); err != nil {
			return RevokedInactivePhone{}, false, fmt.Errorf("revoke inactive phone session: %w", err)
		}
	}
	if err := tx.Commit(ctx); err != nil {
		return RevokedInactivePhone{}, false, fmt.Errorf("commit inactive revoke: %w", err)
	}
	return RevokedInactivePhone{
		AccountID:    accountID,
		PhoneID:      phoneID,
		DeviceName:   name,
		InactiveDays: eval.InactiveDays,
		RevokedAt:    now.UTC(),
	}, true, nil
}

func (b *postgresInactivityBackend) RevokeIfStillInactive(ctx context.Context, phoneID string, now time.Time) (RevokedInactivePhone, bool, error) {
	tx, err := b.pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return RevokedInactivePhone{}, false, fmt.Errorf("begin inactive revoke: %w", err)
	}
	defer tx.Rollback(ctx)

	var (
		accountID  string
		name       string
		createdAt  pgtype.Timestamptz
		lastSeenAt pgtype.Timestamptz
		approvedAt pgtype.Timestamptz
		removedAt  pgtype.Timestamptz
	)
	err = tx.QueryRow(
		ctx,
		`SELECT account_id, name, created_at, last_seen_at, approved_at, removed_at
		 FROM paired_phones
		 WHERE id = $1
		 FOR UPDATE`,
		phoneID,
	).Scan(&accountID, &name, &createdAt, &lastSeenAt, &approvedAt, &removedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return RevokedInactivePhone{}, false, nil
	}
	if err != nil {
		return RevokedInactivePhone{}, false, fmt.Errorf("lock paired phone for inactivity check: %w", err)
	}
	return b.revokeLockedRow(ctx, tx, phoneID, accountID, name, createdAt, lastSeenAt, approvedAt, removedAt, now)
}

func (b *postgresInactivityBackend) RevokeByKeyIfInactive(ctx context.Context, publicKey []byte, now time.Time) (RevokedInactivePhone, bool, error) {
	tx, err := b.pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return RevokedInactivePhone{}, false, fmt.Errorf("begin inactive key check: %w", err)
	}
	defer tx.Rollback(ctx)

	var (
		phoneID    string
		accountID  string
		name       string
		createdAt  pgtype.Timestamptz
		lastSeenAt pgtype.Timestamptz
		approvedAt pgtype.Timestamptz
		removedAt  pgtype.Timestamptz
	)
	err = tx.QueryRow(
		ctx,
		`SELECT id, account_id, name, created_at, last_seen_at, approved_at, removed_at
		 FROM paired_phones
		 WHERE public_key = $1
		 FOR UPDATE`,
		publicKey,
	).Scan(&phoneID, &accountID, &name, &createdAt, &lastSeenAt, &approvedAt, &removedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return RevokedInactivePhone{}, false, nil
	}
	if err != nil {
		return RevokedInactivePhone{}, false, fmt.Errorf("lock paired phone by key for inactivity check: %w", err)
	}
	return b.revokeLockedRow(ctx, tx, phoneID, accountID, name, createdAt, lastSeenAt, approvedAt, removedAt, now)
}

// InMemoryPhoneStore is a concurrency-safe in-memory store implementing
// InactivityBackend and mobilegateway.Phones for deterministic unit and race
// testing without requiring a live PostgreSQL database.
type InMemoryPhoneStore struct {
	mu      sync.Mutex
	phones  map[string]*inMemoryPhone
	byKey   map[string]string
	now     func() time.Time
	onEvent func(RevokedInactivePhone)
}

type inMemoryPhone struct {
	id            string
	accountID     string
	name          string
	platform      string
	publicKey     []byte
	pairedAt      time.Time
	lastSeenAt    time.Time
	approved      bool
	removed       bool
	revokedReason string
	sessionDigest []byte
	sessionActive bool
}

// NewInMemoryPhoneStore constructs an in-memory paired-phone store with an
// injectable clock.
func NewInMemoryPhoneStore(now func() time.Time) *InMemoryPhoneStore {
	if now == nil {
		now = time.Now
	}
	return &InMemoryPhoneStore{
		phones: make(map[string]*inMemoryPhone),
		byKey:  make(map[string]string),
		now:    now,
	}
}

// SetAutoRevokeHook sets a callback invoked once when Resume auto-revokes an
// expired device in the in-memory store.
func (m *InMemoryPhoneStore) SetAutoRevokeHook(fn func(RevokedInactivePhone)) {
	m.mu.Lock()
	m.onEvent = fn
	m.mu.Unlock()
}

// AddApproved inserts an approved active paired phone into the in-memory store.
func (m *InMemoryPhoneStore) AddApproved(id, accountID, name, platform string, publicKey []byte, pairedAt, lastSeenAt time.Time) {
	m.mu.Lock()
	defer m.mu.Unlock()
	keyCopy := append([]byte(nil), publicKey...)
	rec := &inMemoryPhone{
		id:            id,
		accountID:     accountID,
		name:          name,
		platform:      platform,
		publicKey:     keyCopy,
		pairedAt:      pairedAt.UTC(),
		lastSeenAt:    lastSeenAt.UTC(),
		approved:      true,
		sessionDigest: []byte("digest-" + id),
		sessionActive: true,
	}
	m.phones[id] = rec
	if len(keyCopy) > 0 {
		m.byKey[string(keyCopy)] = id
	}
}

// ListActiveApprovedPhones returns active approved phones ordered deterministically.
func (m *InMemoryPhoneStore) ListActiveApprovedPhones(_ context.Context, accountID string) ([]ActivePhoneRecord, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]ActivePhoneRecord, 0, len(m.phones))
	for _, p := range m.phones {
		if p.removed || !p.approved {
			continue
		}
		if accountID != "" && p.accountID != accountID {
			continue
		}
		out = append(out, ActivePhoneRecord{
			ID:         p.id,
			AccountID:  p.accountID,
			Name:       p.name,
			Platform:   p.platform,
			PairedAt:   p.pairedAt,
			LastSeenAt: p.lastSeenAt,
		})
	}
	sort.Slice(out, func(i, j int) bool {
		if !out[i].PairedAt.Equal(out[j].PairedAt) {
			return out[i].PairedAt.After(out[j].PairedAt)
		}
		return out[i].ID < out[j].ID
	})
	return out, nil
}

func (m *InMemoryPhoneStore) revokeLocked(p *inMemoryPhone, now time.Time) (RevokedInactivePhone, bool) {
	if p == nil || p.removed || !p.approved {
		return RevokedInactivePhone{}, false
	}
	eval := EvaluateInactivity(p.id, p.name, p.lastSeenAt, p.pairedAt, now)
	if !eval.Expired {
		return RevokedInactivePhone{}, false
	}
	p.removed = true
	p.revokedReason = "phone_inactive_90d"
	p.sessionActive = false
	p.sessionDigest = nil
	return RevokedInactivePhone{
		AccountID:    p.accountID,
		PhoneID:      p.id,
		DeviceName:   p.name,
		InactiveDays: eval.InactiveDays,
		RevokedAt:    now.UTC(),
	}, true
}

// RevokeIfStillInactive atomically re-checks inactivity and revokes the phone
// and its session once.
func (m *InMemoryPhoneStore) RevokeIfStillInactive(_ context.Context, phoneID string, now time.Time) (RevokedInactivePhone, bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	ev, ok := m.revokeLocked(m.phones[phoneID], now)
	return ev, ok, nil
}

// RevokeByKeyIfInactive atomically checks inactivity by static public key and
// revokes the phone and its session once if >= 90 days inactive.
func (m *InMemoryPhoneStore) RevokeByKeyIfInactive(_ context.Context, publicKey []byte, now time.Time) (RevokedInactivePhone, bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	id, ok := m.byKey[string(publicKey)]
	if !ok {
		return RevokedInactivePhone{}, false, nil
	}
	ev, revoked := m.revokeLocked(m.phones[id], now)
	return ev, revoked, nil
}

// Remove manually revokes a phone and invalidates its session.
func (m *InMemoryPhoneStore) Remove(phoneID string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	p, ok := m.phones[phoneID]
	if !ok || p.removed {
		return false
	}
	p.removed = true
	p.revokedReason = "phone_removed"
	p.sessionActive = false
	p.sessionDigest = nil
	return true
}

// Resume enforces the 90-day inactivity cutoff on connect auth and refreshes
// lastSeenAt when active.
func (m *InMemoryPhoneStore) Resume(_ context.Context, publicKey []byte) (mobilegateway.Phone, error) {
	m.mu.Lock()
	id, ok := m.byKey[string(publicKey)]
	if !ok {
		m.mu.Unlock()
		return mobilegateway.Phone{}, mobilegateway.ErrUnknownPhone
	}
	p := m.phones[id]
	if p.removed {
		m.mu.Unlock()
		return mobilegateway.Phone{}, mobilegateway.ErrPhoneRevoked
	}
	now := m.now().UTC()
	if ev, revoked := m.revokeLocked(p, now); revoked {
		hook := m.onEvent
		m.mu.Unlock()
		if hook != nil {
			hook(ev)
		}
		return mobilegateway.Phone{}, mobilegateway.ErrPhoneRevoked
	}
	p.lastSeenAt = now
	digest := append([]byte(nil), p.sessionDigest...)
	m.mu.Unlock()
	return mobilegateway.Phone{ID: p.id, SessionDigest: digest}, nil
}

// Pair satisfies mobilegateway.Phones for test harnesses.
func (m *InMemoryPhoneStore) Pair(_ context.Context, _ mobilegateway.PairRequest) (mobilegateway.Phone, error) {
	return mobilegateway.Phone{}, mobilegateway.ErrInviteInvalid
}

// State returns whether a phone is removed, its revocation reason, session
// validity, and lastSeenAt for test assertions.
func (m *InMemoryPhoneStore) State(phoneID string) (removed bool, reason string, sessionActive bool, lastSeenAt time.Time) {
	m.mu.Lock()
	defer m.mu.Unlock()
	p, ok := m.phones[phoneID]
	if !ok {
		return false, "", false, time.Time{}
	}
	return p.removed, p.revokedReason, p.sessionActive, p.lastSeenAt
}
