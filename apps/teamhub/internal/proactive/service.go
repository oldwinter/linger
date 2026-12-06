package proactive

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// Owner is the one Human every call is scoped to.
type Owner struct {
	TenantID, ActorID string
}

// GuidelineSource returns a Human's current reminder guideline.
type GuidelineSource func(context.Context, Owner) (Guideline, error)

// Service judges proactive events, rules, windows, and herdr-core terminal alerts.
type Service struct {
	mu                          sync.RWMutex
	pool                        *pgxpool.Pool
	judge                       EventJudge
	guideline                   GuidelineSource
	reminders                   *reminder.Service
	blockedTerminalPushEnqueuer BlockedTerminalPushEnqueuer
	now                         func() time.Time
}

// New returns the proactive Service. judge scores outside events; without one,
// events fail and are retried, while conversation windows still work.
func New(pool *pgxpool.Pool, judge EventJudge, guideline GuidelineSource) *Service {
	if guideline == nil {
		guideline = StoredGuideline(pool)
	}
	return &Service{pool: pool, judge: judge, guideline: guideline, now: time.Now}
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
		guideline:                   s.guideline,
		reminders:                   s.reminders,
		blockedTerminalPushEnqueuer: s.blockedTerminalPushEnqueuer,
		now:                         s.now,
	}
	s.mu.RUnlock()
	clocked.SetClock(now)
	return clocked
}

// Outcome is what one candidate came to.
type Outcome struct {
	Candidate          Candidate                        `json:"candidate"`
	MessageID          string                           `json:"message_id,omitempty"`
	Skipped            string                           `json:"skipped,omitempty"`
	RoutedTasks        []SubscriptionDeliveryOutcome    `json:"routed_tasks,omitempty"`
	TriggeredOnceWaits []reminder.OnceWaitTriggerResult `json:"triggered_once_waits,omitempty"`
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
// never outputs, however soon after a wake they come.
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
