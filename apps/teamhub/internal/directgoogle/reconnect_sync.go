package directgoogle

import (
	"context"
	"errors"
	"log/slog"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
)

// FirstGoogleDirectComputerVersion is the minimum Local Computer Daemon
// release version that understands execute:google_direct RPCs and reports
// secret-free token health telemetry. Mirrors Node Services'
// FIRST_GOOGLE_DIRECT_COMPUTER_VERSION.
const FirstGoogleDirectComputerVersion = "0.76.0"

const (
	defaultReconnectProbeTimeout   = 10 * time.Second
	defaultReconnectSettleDelay    = 150 * time.Millisecond
	defaultReconnectSuccessWindow  = 2 * time.Minute
	defaultReconnectFailureWindow  = 15 * time.Second
	defaultReconnectMaxConcurrency = 8
)

var daemonSemverPattern = regexp.MustCompile(`^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$`)

// SupportsDaemonVersion reports whether a Local Computer Daemon version meets
// the google_direct capability floor (>= 0.76.0). Source builds report "dev"
// and follow the current wire contract.
func SupportsDaemonVersion(version string) bool {
	trimmed := strings.TrimSpace(version)
	if trimmed == "dev" {
		return true
	}
	observed, ok := parseSemverTriple(trimmed)
	if !ok {
		return false
	}
	required, ok := parseSemverTriple(FirstGoogleDirectComputerVersion)
	if !ok {
		return false
	}
	for i := 0; i < 3; i++ {
		if observed[i] != required[i] {
			return observed[i] > required[i]
		}
	}
	return true
}

func parseSemverTriple(version string) ([3]int, bool) {
	matches := daemonSemverPattern.FindStringSubmatch(version)
	if len(matches) != 4 {
		return [3]int{}, false
	}
	major, err := strconv.Atoi(matches[1])
	if err != nil || major < 0 {
		return [3]int{}, false
	}
	minor, err := strconv.Atoi(matches[2])
	if err != nil || minor < 0 {
		return [3]int{}, false
	}
	patch, err := strconv.Atoi(matches[3])
	if err != nil || patch < 0 {
		return [3]int{}, false
	}
	return [3]int{major, minor, patch}, true
}

// ReconnectProbeTarget holds the resolved owner account and Daemon version for
// an online Local Computer whose owner has Direct Google OAuth configured.
type ReconnectProbeTarget struct {
	AccountID     string
	DaemonVersion string
}

// ResolveReconnectProbeTargetInTx checks inside the enclosing runtime-state
// transaction whether computerID is an online Local Computer whose owner has
// Direct Google OAuth configured in direct_oauth mode. Returns (zero, false, nil)
// when no probe is warranted.
func ResolveReconnectProbeTargetInTx(
	ctx context.Context,
	tx pgx.Tx,
	tenantID, ownerActorID, computerID string,
) (ReconnectProbeTarget, bool, error) {
	if tx == nil || strings.TrimSpace(tenantID) == "" ||
		strings.TrimSpace(ownerActorID) == "" || strings.TrimSpace(computerID) == "" {
		return ReconnectProbeTarget{}, false, nil
	}
	var target ReconnectProbeTarget
	err := tx.QueryRow(ctx, `
		SELECT a.account_id, COALESCE(lc.daemon_version, '')
		FROM public.local_computers lc
		JOIN public.actors a
		  ON a.tenant_id = lc.owner_tenant_id
		 AND a.id = lc.owner_actor_id
		 AND a.kind = 'human'
		JOIN public.google_direct_oauth_configs g
		  ON g.tenant_id = lc.owner_tenant_id
		 AND g.account_id = a.account_id
		 AND g.auth_mode = 'direct_oauth'
		 AND g.client_id <> ''
		WHERE lc.computer_id = $1
		  AND lc.owner_tenant_id = $2
		  AND lc.owner_actor_id = $3
		  AND lc.status = 'online'
		  AND lc.removed_at IS NULL
		LIMIT 1
	`, computerID, tenantID, ownerActorID).Scan(&target.AccountID, &target.DaemonVersion)
	if errors.Is(err, pgx.ErrNoRows) {
		return ReconnectProbeTarget{}, false, nil
	}
	if err != nil {
		return ReconnectProbeTarget{}, false, err
	}
	return target, true, nil
}

// TokenHealthProbeFunc probes one online Local Computer Daemon and persists its
// observed Direct Google OAuth token health into TeamHub.
type TokenHealthProbeFunc func(ctx context.Context, tenantID, accountID, computerID string) (TokenHealthSnapshot, error)

// ReconnectSyncRequest identifies an online Local Computer candidate for a
// proactive Direct Google OAuth token health probe.
type ReconnectSyncRequest struct {
	TenantID      string
	AccountID     string
	ComputerID    string
	DaemonVersion string
	// Force bypasses the post-probe cooldown while still deduplicating
	// concurrent in-flight probes for the same Computer.
	Force bool
}

// ReconnectSyncOption customizes ReconnectSyncer timings and concurrency bounds.
type ReconnectSyncOption func(*ReconnectSyncer)

// WithReconnectProbeTimeout bounds how long one async reconnect probe may run.
func WithReconnectProbeTimeout(d time.Duration) ReconnectSyncOption {
	return func(s *ReconnectSyncer) {
		if d > 0 {
			s.timeout = d
		}
	}
}

// WithReconnectSettleDelay sets the delay before dispatching the probe so the
// enclosing Local Computer online transaction commits before probing.
func WithReconnectSettleDelay(d time.Duration) ReconnectSyncOption {
	return func(s *ReconnectSyncer) {
		if d >= 0 {
			s.settleDelay = d
		}
	}
}

// WithReconnectCooldowns overrides the post-success and post-failure probe
// cooldown windows.
func WithReconnectCooldowns(successWindow, failureWindow time.Duration) ReconnectSyncOption {
	return func(s *ReconnectSyncer) {
		if successWindow >= 0 {
			s.successCooldown = successWindow
		}
		if failureWindow >= 0 {
			s.failureCooldown = failureWindow
		}
	}
}

// WithReconnectClock overrides time.Now for deterministic tests.
func WithReconnectClock(now func() time.Time) ReconnectSyncOption {
	return func(s *ReconnectSyncer) {
		if now != nil {
			s.now = now
		}
	}
}

// WithReconnectMaxConcurrency bounds the number of simultaneous reconnect
// health probes across all Local Computers.
func WithReconnectMaxConcurrency(limit int) ReconnectSyncOption {
	return func(s *ReconnectSyncer) {
		if limit > 0 {
			s.sem = make(chan struct{}, limit)
		}
	}
}

type reconnectSyncRecord struct {
	at        time.Time
	succeeded bool
}

// ReconnectSyncer coordinates non-blocking, bounded-timeout, deduplicated
// Direct Google OAuth token health probes when Local Computers supporting
// google_direct (>= 0.76.0) connect or reconnect.
type ReconnectSyncer struct {
	ctx             context.Context
	cancel          context.CancelFunc
	probe           TokenHealthProbeFunc
	logger          *slog.Logger
	timeout         time.Duration
	settleDelay     time.Duration
	successCooldown time.Duration
	failureCooldown time.Duration
	now             func() time.Time
	sem             chan struct{}

	mu       sync.Mutex
	closed   bool
	inFlight map[string]bool
	lastRun  map[string]reconnectSyncRecord
	wg       sync.WaitGroup
}

// NewReconnectSyncer builds a lifecycle-managed ReconnectSyncer bound to
// parentCtx. Call Close during shutdown to cancel in-flight probes and wait for
// every goroutine to exit cleanly.
func NewReconnectSyncer(parentCtx context.Context, probe TokenHealthProbeFunc, logger *slog.Logger, opts ...ReconnectSyncOption) *ReconnectSyncer {
	if parentCtx == nil {
		parentCtx = context.Background()
	}
	if logger == nil {
		logger = slog.Default()
	}
	ctx, cancel := context.WithCancel(parentCtx)
	s := &ReconnectSyncer{
		ctx:             ctx,
		cancel:          cancel,
		probe:           probe,
		logger:          logger,
		timeout:         defaultReconnectProbeTimeout,
		settleDelay:     defaultReconnectSettleDelay,
		successCooldown: defaultReconnectSuccessWindow,
		failureCooldown: defaultReconnectFailureWindow,
		now:             time.Now,
		sem:             make(chan struct{}, defaultReconnectMaxConcurrency),
		inFlight:        map[string]bool{},
		lastRun:         map[string]reconnectSyncRecord{},
	}
	for _, opt := range opts {
		if opt != nil {
			opt(s)
		}
	}
	return s
}

// Trigger asynchronously schedules one best-effort token health probe when the
// target Computer supports google_direct (>= 0.76.0). It returns true if a
// probe goroutine was scheduled and false if skipped due to version gating,
// deduplication, cooldown, concurrency saturation, or shutdown.
func (s *ReconnectSyncer) Trigger(req ReconnectSyncRequest) bool {
	if s == nil || s.probe == nil {
		return false
	}
	tenantID := strings.TrimSpace(req.TenantID)
	accountID := strings.TrimSpace(req.AccountID)
	computerID := strings.TrimSpace(req.ComputerID)
	if tenantID == "" || accountID == "" || computerID == "" {
		return false
	}
	if !SupportsDaemonVersion(req.DaemonVersion) {
		s.logger.Debug("direct_google.reconnect_health_skipped_version",
			"tenant_id", tenantID,
			"computer_id", computerID,
			"daemon_version", strings.TrimSpace(req.DaemonVersion),
		)
		return false
	}

	key := tenantID + "\x00" + accountID + "\x00" + computerID
	now := s.now().UTC()

	s.mu.Lock()
	if s.closed || s.ctx.Err() != nil {
		s.mu.Unlock()
		return false
	}
	s.pruneExpiredLastRunLocked(now)
	if s.inFlight[key] {
		s.mu.Unlock()
		return false
	}
	if !req.Force {
		if prev, ok := s.lastRun[key]; ok {
			window := s.failureCooldown
			if prev.succeeded {
				window = s.successCooldown
			}
			if window > 0 && now.Sub(prev.at) < window {
				s.mu.Unlock()
				return false
			}
		}
	}
	select {
	case s.sem <- struct{}{}:
	default:
		s.mu.Unlock()
		return false
	}
	s.inFlight[key] = true
	s.wg.Add(1)
	s.mu.Unlock()

	go s.runProbe(key, tenantID, accountID, computerID)
	return true
}

func (s *ReconnectSyncer) runProbe(key, tenantID, accountID, computerID string) {
	succeeded := false
	defer func() {
		finishedAt := s.now().UTC()
		s.mu.Lock()
		delete(s.inFlight, key)
		s.lastRun[key] = reconnectSyncRecord{at: finishedAt, succeeded: succeeded}
		s.pruneExpiredLastRunLocked(finishedAt)
		s.mu.Unlock()
		<-s.sem
		s.wg.Done()
	}()

	if s.settleDelay > 0 {
		timer := time.NewTimer(s.settleDelay)
		select {
		case <-timer.C:
		case <-s.ctx.Done():
			timer.Stop()
			return
		}
	}

	probeCtx, cancel := context.WithTimeout(s.ctx, s.timeout)
	defer cancel()

	snapshot, err := s.probe(probeCtx, tenantID, accountID, computerID)
	switch {
	case err == nil:
		succeeded = true
		s.logger.InfoContext(probeCtx, "direct_google.reconnect_health_synced",
			"tenant_id", tenantID,
			"computer_id", computerID,
			"connected", snapshot.Connected,
			"token_healthy", snapshot.TokenHealthy,
			"needs_reauth", snapshot.NeedsReauth,
		)
	case errors.Is(err, ErrDaemonUnsupported):
		succeeded = true
		s.logger.DebugContext(probeCtx, "direct_google.reconnect_health_unsupported",
			"tenant_id", tenantID,
			"computer_id", computerID,
		)
	case errors.Is(err, ErrTokenRevoked), errors.Is(err, ErrNotConnected), errors.Is(err, ErrNotConfigured):
		succeeded = true
		s.logger.InfoContext(probeCtx, "direct_google.reconnect_health_needs_attention",
			"tenant_id", tenantID,
			"computer_id", computerID,
			"error", err,
		)
	case errors.Is(err, ErrHostOffline), errors.Is(err, ErrBridgeUnavailable), errors.Is(err, context.Canceled):
		s.logger.DebugContext(probeCtx, "direct_google.reconnect_health_deferred",
			"tenant_id", tenantID,
			"computer_id", computerID,
			"error", err,
		)
	default:
		s.logger.WarnContext(probeCtx, "direct_google.reconnect_health_probe_failed",
			"tenant_id", tenantID,
			"computer_id", computerID,
			"error", err,
		)
	}
}

// Wait blocks until all currently scheduled probes finish.
func (s *ReconnectSyncer) Wait() {
	if s == nil {
		return
	}
	s.wg.Wait()
}

func (s *ReconnectSyncer) pruneExpiredLastRunLocked(now time.Time) {
	for k, prev := range s.lastRun {
		window := s.failureCooldown
		if prev.succeeded {
			window = s.successCooldown
		}
		if window <= 0 || now.Sub(prev.at) >= window {
			delete(s.lastRun, k)
		}
	}
}

// Close stops accepting new probes, cancels any in-flight probes, and waits
// for every goroutine to exit cleanly. Safe to call multiple times.
func (s *ReconnectSyncer) Close() {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.closed = true
	s.mu.Unlock()
	s.cancel()
	s.wg.Wait()
}
