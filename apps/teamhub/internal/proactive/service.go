package proactive

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"log/slog"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/taskdelegation"
)

// Owner is the one Human every call is scoped to.
type Owner struct {
	TenantID, ActorID string
}

// AllowsOwnerAction checks the represented Human boundary after action authorization.
// External conversations can resolve an owner but cannot exercise their mandates.
func AllowsOwnerAction(auth agentauth.Authorization) bool {
	return auth.Principal != nil && auth.UserArtifactOwnerActorID != "" && !auth.ExternalAttribution.ExternalNonOwner
}

// GuidelineSource returns a Human's current reminder guideline.
type GuidelineSource func(context.Context, Owner) (Guideline, error)

// SubsessionPreferenceReader reads per-Account sub-session notification
// preferences so proactive herdr-core completion/error wakes stay consistent
// with mobile push and desktop/web notification gates.
type SubsessionPreferenceReader interface {
	SubsessionCompletionNotificationsEnabled(accountID string) bool
}

// Service judges proactive events, rules, windows, and herdr-core terminal alerts.
type Service struct {
	mu                          sync.RWMutex
	pool                        *pgxpool.Pool
	judge                       EventJudge
	triage                      EventTriage
	guideline                   GuidelineSource
	reminders                   *reminder.Service
	tracking                    *reminder.TrackingService
	notificationPrefs           SubsessionPreferenceReader
	logger                      *slog.Logger
	blockedTerminalPushEnqueuer BlockedTerminalPushEnqueuer
	maxRunningTasks             int64
	now                         func() time.Time
}

// New returns the proactive Service. judge scores outside events; without one,
// events fail and are retried, while conversation windows still work.
func New(pool *pgxpool.Pool, judge EventJudge, guideline GuidelineSource) *Service {
	if guideline == nil {
		guideline = StoredGuideline(pool)
	}
	return &Service{
		pool:            pool,
		judge:           judge,
		guideline:       guideline,
		maxRunningTasks: taskdelegation.DefaultMaxRunningTasks,
		now:             time.Now,
	}
}

// SetMaxRunningTasks configures the per-Agent cap on concurrent delegated Tasks
// enforced when proactive mandates or subscriptions start or resume a Task.
// Non-positive values restore taskdelegation.DefaultMaxRunningTasks.
func (s *Service) SetMaxRunningTasks(limit int) {
	if s == nil {
		return
	}
	effective := int64(taskdelegation.DefaultMaxRunningTasks)
	if limit > 0 {
		effective = int64(limit)
	}
	s.mu.Lock()
	s.maxRunningTasks = effective
	s.mu.Unlock()
}

// MaxRunningTasks returns the effective per-Agent cap on concurrent delegated Tasks.
func (s *Service) MaxRunningTasks() int {
	return int(s.maxRunningTasksLimit())
}

func (s *Service) maxRunningTasksLimit() int64 {
	if s == nil {
		return taskdelegation.DefaultMaxRunningTasks
	}
	s.mu.RLock()
	limit := s.maxRunningTasks
	s.mu.RUnlock()
	if limit <= 0 {
		return taskdelegation.DefaultMaxRunningTasks
	}
	return limit
}

// SetNotificationPreferences connects the per-Account notification preferences
// store used to suppress ordinary completions/errors from agent-spawned
// background sub-sessions while always letting blocked/approval events through.
func (s *Service) SetNotificationPreferences(prefs SubsessionPreferenceReader) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.notificationPrefs = prefs
	s.mu.Unlock()
}

func (s *Service) subsessionNotificationPrefs() SubsessionPreferenceReader {
	if s == nil {
		return nil
	}
	s.mu.RLock()
	prefs := s.notificationPrefs
	s.mu.RUnlock()
	return prefs
}

// SetEventTriage connects the cheap Stage-1 structured JSON triage gate
// executed ahead of waking AnotherMe's Direct Room session.
func (s *Service) SetEventTriage(triage EventTriage) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.triage = triage
	s.mu.Unlock()
}

func (s *Service) eventTriage() EventTriage {
	if s == nil {
		return nil
	}
	s.mu.RLock()
	triage := s.triage
	s.mu.RUnlock()
	return triage
}

// SetTrackingService connects TrackingService so Stage-1 triage "track"
// decisions record lightweight tracking items directly without waking AnotherMe.
func (s *Service) SetTrackingService(tracking *reminder.TrackingService) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.tracking = tracking
	s.mu.Unlock()
}

func (s *Service) trackingService() *reminder.TrackingService {
	if s == nil {
		return nil
	}
	s.mu.RLock()
	tracking := s.tracking
	pool := s.pool
	s.mu.RUnlock()
	if tracking != nil {
		return tracking
	}
	if pool != nil {
		return reminder.NewTrackingService(pool)
	}
	return nil
}

// SetLogger attaches a structured logger for Stage-1 triage and coalescing telemetry.
func (s *Service) SetLogger(logger *slog.Logger) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.logger = logger
	s.mu.Unlock()
}

func (s *Service) log() *slog.Logger {
	if s == nil {
		return slog.Default()
	}
	s.mu.RLock()
	logger := s.logger
	s.mu.RUnlock()
	if logger == nil {
		return slog.Default()
	}
	return logger
}

// SetReminderService connects the Routine service so matching once_wait
// Routines fire immediately when an inbound external event arrives.
func (s *Service) SetReminderService(reminders *reminder.Service) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.reminders = reminders
	s.mu.Unlock()
}

func (s *Service) reminderService() *reminder.Service {
	if s == nil {
		return nil
	}
	s.mu.RLock()
	reminders := s.reminders
	s.mu.RUnlock()
	return reminders
}

// SetClock overrides the clock used by Service for calendar-day and quiet-hours
// checks. Passing nil restores time.Now.
func (s *Service) SetClock(now func() time.Time) {
	if s == nil {
		return
	}
	if now == nil {
		now = time.Now
	}
	s.mu.Lock()
	s.now = now
	s.mu.Unlock()
}

func (s *Service) clockNow() time.Time {
	if s == nil {
		return time.Now()
	}
	s.mu.RLock()
	fn := s.now
	s.mu.RUnlock()
	if fn == nil {
		return time.Now()
	}
	return fn()
}

// WithClock returns the Service judging as if now were the given time.
// Passing nil falls back to time.Now.
func (s *Service) WithClock(now func() time.Time) *Service {
	if s == nil {
		return nil
	}
	s.mu.RLock()
	clocked := &Service{
		pool:                        s.pool,
		judge:                       s.judge,
		triage:                      s.triage,
		guideline:                   s.guideline,
		reminders:                   s.reminders,
		tracking:                    s.tracking,
		notificationPrefs:           s.notificationPrefs,
		logger:                      s.logger,
		blockedTerminalPushEnqueuer: s.blockedTerminalPushEnqueuer,
		maxRunningTasks:             s.maxRunningTasks,
		now:                         s.now,
	}
	s.mu.RUnlock()
	clocked.SetClock(now)
	return clocked
}

// Outcome is what one candidate came to.
type Outcome struct {
	Candidate               Candidate                             `json:"candidate"`
	MessageID               string                                `json:"message_id,omitempty"`
	Skipped                 string                                `json:"skipped,omitempty"`
	TriageAction            TriageAction                          `json:"triage_action,omitempty"`
	TriageReason            string                                `json:"triage_reason,omitempty"`
	TriageFallback          bool                                  `json:"triage_fallback,omitempty"`
	TrackedItemID           string                                `json:"tracked_item_id,omitempty"`
	CoalescedCount          int                                   `json:"coalesced_count,omitempty"`
	RoutedTasks             []SubscriptionDeliveryOutcome         `json:"routed_tasks,omitempty"`
	TriggeredOnceWaits      []reminder.OnceWaitTriggerResult      `json:"triggered_once_waits,omitempty"`
	TriggeredEventListeners []reminder.EventListenerTriggerResult `json:"triggered_event_listeners,omitempty"`
	WatchPRSwallowed        int                                   `json:"watch_pr_swallowed,omitempty"`
}

// ErrNoDirectRoom means the Human has no ready AnotherMe direct Room.
var ErrNoDirectRoom = errors.New("AnotherMe direct Room is unavailable")

// record notes today's judgment of a source item, for dedupe; reminded marks a
// reminder wake.
func record(ctx context.Context, queries *store.Queries, owner Owner, candidate Candidate, reminded bool) error {
	suffix := make([]byte, 16)
	if _, err := rand.Read(suffix); err != nil {
		return err
	}
	_, err := queries.UpsertProactivePotentialItem(ctx, store.UpsertProactivePotentialItemParams{
		ID: "ppi_" + hex.EncodeToString(suffix), TenantID: owner.TenantID, OwnerActorID: owner.ActorID,
		Content: withDue(candidate), Source: candidate.Source, SourceKey: candidate.SourceKey, Reminded: reminded,
	})
	return err
}

// RecordWakeAnswer runs in the transaction of a Message an agent posts: when it
// is the AnotherMe of this direct Room speaking in a Run that a delivered
// proactive wake started, its first Message there answers that wake and is
// recorded, with the wake's source, for the Human's nightly learning. Messages
// of other Runs, such as a late result of something the Human asked for, are
// never outputs, however soon after a wake they come. The lookup starts from
// the Run's input Message IDs to keep Room history scans out of the transaction.
func RecordWakeAnswer(ctx context.Context, queries *store.Queries, tenantID, roomID, messageID, localRunID string, author store.Actor) error {
	if author.Kind != "agent" || localRunID == "" {
		return nil
	}
	direct, err := queries.GetAnotherMeDirectRoomAgent(ctx, store.GetAnotherMeDirectRoomAgentParams{RoomID: roomID, TenantID: tenantID})
	if errors.Is(err, pgx.ErrNoRows) || err == nil && direct.AgentActorID != author.ID {
		return nil
	}
	if err != nil {
		return err
	}
	source, err := queries.GetRunProactiveWakeSource(ctx, store.GetRunProactiveWakeSourceParams{RunID: localRunID, RoomID: roomID})
	if errors.Is(err, pgx.ErrNoRows) || err == nil && source == reminder.SourceScheduled {
		return nil
	}
	if err != nil {
		return err
	}
	return queries.CreateProactiveOutput(ctx, store.CreateProactiveOutputParams{
		MessageID: messageID, TenantID: tenantID, OwnerActorID: direct.HumanActorID, RoomID: roomID,
		Source: source, LocalRunID: localRunID,
	})
}
