package typedcard

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/riverqueue/river"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/jobs"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

var (
	ErrNotFound             = errors.New("typed card source not found")
	ErrForbidden            = errors.New("typed card decision forbidden")
	ErrInvalid              = errors.New("typed card command invalid")
	ErrConflict             = errors.New("typed card state conflict")
	ErrRunStopped           = errors.New("source run was stopped")
	ErrIdempotencyConflict  = errors.New("typed card idempotency key reused")
	ErrRuntimeModelRequired = errors.New("typed card runtime model required")
	// ErrDecisionCleanupDeferred wraps a post-commit staged-resource cleanup
	// failure after the decision itself has already durably committed and
	// handed off. Periodic sweeps and explicit RunDecision retries reclaim the
	// remaining objects without re-running the executor or re-notifying Tasks.
	ErrDecisionCleanupDeferred = errors.New("decision post-commit resource cleanup deferred")
	// ErrAssigneeNotMember is the ErrInvalid a caller can name: the card's
	// assignee is not a human member of its Room.
	ErrAssigneeNotMember = fmt.Errorf("%w: assignee is not a human Room member", ErrInvalid)
)

// CreateResult is a card command's response and the card it names.
type CreateResult struct {
	Status       int
	Body         []byte
	Replay       bool
	MessageID    string
	DecisionID   string
	ExpiresAt    *time.Time
	DecisionView json.RawMessage
}

type Service struct {
	pool *pgxpool.Pool
	// txBeginner overrides pool.Begin in unit tests; nil in production.
	txBeginner func(context.Context) (pgx.Tx, error)
	// jobInserter overrides jobs.InsertTx in unit tests; nil in production.
	jobInserter func(context.Context, pgx.Tx, river.JobArgs, *river.InsertOpts) error

	// mu guards all runtime-installed hook fields below so startup wiring or
	// test reconfiguration cannot race with concurrent requests and workers.
	mu             sync.RWMutex
	connections    ConnectionAuthorizer
	browserSkipper BrowserConnectionSkipper
	// onboardingHandoff and onboardingConnections tell AnotherMe what its
	// setup cards collected; the app installs them.
	onboardingHandoff         OnboardingHandoffWriter
	onboardingConnections     OnboardingConnections
	onboardingWebSearchNeeded OnboardingWebSearchNeeded
	// executors run approved decisions by kind; the app registers them.
	executors map[string]DecisionExecutor
	// cleanups release staged resources when a decision ends without taking effect
	// (denied, expired, or terminal failed).
	cleanups map[string]DecisionCleanupHook
	// pendingCleanups holds retryable post-commit cleanups that encountered a
	// transient lock timeout or storage error until the next RunDecision or
	// maintenance sweep succeeds.
	pendingCleanups map[string]pendingDecisionCleanup
	// failureReconcilers run inside finishDecision's locked transaction before a
	// failed transition commits so an already-committed domain side effect
	// promotes the decision to succeeded instead of recording a stale failure.
	failureReconcilers map[string]DecisionFailureReconciler
	// cleanupTimeout optionally overrides decisionCleanupTimeout in unit tests.
	cleanupTimeout time.Duration
	// herdrDeliverer types herdr answer cards' answers; the app installs it.
	herdrDeliverer HerdrDeliverer
	// herdrCoreDeliverer delivers herdr-core answer cards' text or keys; the app installs it.
	herdrCoreDeliverer HerdrCoreDeliverer
	// backgroundApprovalTTL configures the expiry window for background/automation approval cards.
	backgroundApprovalTTL time.Duration
	// connectorWriteDraftEditor rewrites editable outbound connector_write drafts on approval.
	connectorWriteDraftEditor ConnectorWriteDraftEditor
	// decisionSettledHooks react post-commit after a Human decides a Typed Card.
	decisionSettledHooks []DecisionSettledHook
	// noticeDeliverer delivers delegated Task notices produced by background
	// recovery and reconciliation sweeps (the app installs deliverDecisionNotice).
	noticeDeliverer DecisionNoticeHook
	// activeRuns tracks in-process RunDecision calls so background sweeps never
	// race a concurrent non-River local execution.
	activeRuns map[string]int
	// lastSweepStamp ensures monotonic UTC round-robin timestamps across rapid
	// consecutive sweeps.
	lastSweepStamp string
}

// DecisionSettledEvent describes a Human decision committed on a Typed Card.
type DecisionSettledEvent struct {
	TenantID           string
	DecisionID         string
	Kind               string
	RoomID             string
	RequestedByActorID string
	DeciderActorID     string
	AlterEgoTaskID     string
	Decision           string
	Status             string
}

// DecisionSettledHook reacts post-commit after a Human decides a Typed Card.
type DecisionSettledHook func(ctx context.Context, event DecisionSettledEvent) error

// DecisionCleanupOutcome classifies what a post-commit cleanup hook did for one
// terminal non-succeeded decision.
type DecisionCleanupOutcome string

const (
	// DecisionCleanupOutcomeSkipped reports that nothing was deleted or promoted
	// (for example already cleaned, still live-referenced, or fail-closed skip).
	DecisionCleanupOutcomeSkipped DecisionCleanupOutcome = "skipped"
	// DecisionCleanupOutcomeCleaned reports that unreferenced staged objects were
	// deleted for a terminal non-succeeded decision.
	DecisionCleanupOutcomeCleaned DecisionCleanupOutcome = "cleaned"
	// DecisionCleanupOutcomeReconciled reports that a terminal failed decision was
	// promoted to succeeded after finding a committed publication replay.
	DecisionCleanupOutcomeReconciled DecisionCleanupOutcome = "reconciled"
)

// DecisionCleanupHook releases staged resources after a decision terminates
// without taking effect (explicit denial, expiry, or terminal failed execution).
// tenantID is the authoritative tenant column from the committed decision row.
// Returning a non-nil error marks the cleanup retryable (for example after lock
// contention, fencing-cap deferral, or storage timeouts); already-deleted
// objects and intentional fail-closed skips return nil.
type DecisionCleanupHook func(ctx context.Context, tenantID, decisionID, status string, request json.RawMessage) (DecisionCleanupOutcome, error)

type pendingDecisionCleanup struct {
	kind       string
	tenantID   string
	decisionID string
	status     string
	request    json.RawMessage
}

const maxPendingDecisionCleanups = 1024

// DecisionFailureReconciler inspects domain state inside finishDecision's
// locked transaction (while holding decisions FOR UPDATE) before a terminal
// failed status commits. Returning (result, true, nil) with result.Status ==
// "succeeded" promotes the decision to succeeded and prevents stale failures.
type DecisionFailureReconciler func(ctx context.Context, tx pgx.Tx, claim ClaimedDecision) (DecisionResult, bool, error)

// DecisionNoticeHook delivers a delegated Task's decision outcome notice
// produced after background reconciliation or stalled-execution recovery.
type DecisionNoticeHook func(ctx context.Context, notice DecisionNotice) error

// RegisterDecisionNoticeDeliverer installs the callback that delivers delegated
// Task notices produced during maintenance sweeps.
func (s *Service) RegisterDecisionNoticeDeliverer(hook DecisionNoticeHook) {
	if s == nil || hook == nil {
		return
	}
	s.mu.Lock()
	s.noticeDeliverer = hook
	s.mu.Unlock()
}

func (s *Service) deliverDecisionNotice(ctx context.Context, notice DecisionNotice) error {
	if s == nil || notice.AlterEgoTaskID == "" || notice.Text == "" {
		return nil
	}
	s.mu.RLock()
	hook := s.noticeDeliverer
	s.mu.RUnlock()
	if hook == nil {
		return nil
	}
	return hook(ctx, notice)
}

func (s *Service) beginActiveDecisionRun(decisionID string) func() {
	if s == nil || decisionID == "" {
		return func() {}
	}
	s.mu.Lock()
	if s.activeRuns == nil {
		s.activeRuns = make(map[string]int)
	}
	s.activeRuns[decisionID]++
	s.mu.Unlock()
	return func() {
		s.mu.Lock()
		if s.activeRuns[decisionID] <= 1 {
			delete(s.activeRuns, decisionID)
		} else {
			s.activeRuns[decisionID]--
		}
		s.mu.Unlock()
	}
}

func (s *Service) isDecisionRunActive(decisionID string) bool {
	if s == nil || decisionID == "" {
		return false
	}
	s.mu.RLock()
	active := s.activeRuns[decisionID] > 0
	s.mu.RUnlock()
	return active
}

// decisionCleanupTimeout bounds detached post-commit resource cleanup so
// request cancellation or short caller request deadlines cannot strand staged
// objects while shutdown stays bounded.
const decisionCleanupTimeout = 30 * time.Second

// RegisterDecisionCleanup installs a post-commit cleanup callback for decisions
// of kind that transition to denied, expired, or terminal failed.
func (s *Service) RegisterDecisionCleanup(kind string, hook DecisionCleanupHook) {
	if s == nil || kind == "" || hook == nil {
		return
	}
	s.mu.Lock()
	if s.cleanups == nil {
		s.cleanups = make(map[string]DecisionCleanupHook)
	}
	s.cleanups[kind] = hook
	s.mu.Unlock()
}

// RegisterDecisionFailureReconciler installs a transaction-scoped reconciler
// invoked inside finishDecision while holding the decision row lock before
// committing a failed status.
func (s *Service) RegisterDecisionFailureReconciler(kind string, reconciler DecisionFailureReconciler) {
	if s == nil || kind == "" || reconciler == nil {
		return
	}
	s.mu.Lock()
	if s.failureReconcilers == nil {
		s.failureReconcilers = make(map[string]DecisionFailureReconciler)
	}
	s.failureReconcilers[kind] = reconciler
	s.mu.Unlock()
}

func (s *Service) decisionFailureReconciler(kind string) DecisionFailureReconciler {
	if s == nil || kind == "" {
		return nil
	}
	s.mu.RLock()
	reconciler := s.failureReconcilers[kind]
	s.mu.RUnlock()
	return reconciler
}

func (s *Service) effectiveDecisionCleanupTimeout() time.Duration {
	if s != nil && s.cleanupTimeout > 0 {
		return s.cleanupTimeout
	}
	return decisionCleanupTimeout
}

func (s *Service) runDecisionCleanup(ctx context.Context, kind, tenantID, decisionID, status string, request json.RawMessage) (DecisionCleanupOutcome, error) {
	if s == nil || kind == "" {
		return DecisionCleanupOutcomeSkipped, nil
	}
	s.mu.RLock()
	hook := s.cleanups[kind]
	s.mu.RUnlock()
	if hook == nil {
		return DecisionCleanupOutcomeSkipped, nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	cleanupCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), s.effectiveDecisionCleanupTimeout())
	defer cancel()
	outcome, err := hook(cleanupCtx, tenantID, decisionID, status, request)
	if decisionID != "" {
		s.mu.Lock()
		if err != nil {
			if s.pendingCleanups == nil {
				s.pendingCleanups = make(map[string]pendingDecisionCleanup)
			}
			if _, exists := s.pendingCleanups[decisionID]; exists || len(s.pendingCleanups) < maxPendingDecisionCleanups {
				s.pendingCleanups[decisionID] = pendingDecisionCleanup{
					kind:       kind,
					tenantID:   tenantID,
					decisionID: decisionID,
					status:     status,
					request:    append(json.RawMessage(nil), request...),
				}
			}
		} else if s.pendingCleanups != nil {
			delete(s.pendingCleanups, decisionID)
		}
		s.mu.Unlock()
	}
	if err != nil {
		return DecisionCleanupOutcomeSkipped, fmt.Errorf("%w: %w", ErrDecisionCleanupDeferred, err)
	}
	if outcome == "" {
		outcome = DecisionCleanupOutcomeSkipped
	}
	return outcome, nil
}

// OnDecisionSettled registers a post-commit hook invoked after a Human commits
// a decision on a Typed Card.
func (s *Service) OnDecisionSettled(hook DecisionSettledHook) {
	if s == nil || hook == nil {
		return
	}
	s.mu.Lock()
	s.decisionSettledHooks = append(s.decisionSettledHooks, hook)
	s.mu.Unlock()
}

func (s *Service) notifyDecisionSettled(ctx context.Context, event DecisionSettledEvent) {
	if s == nil {
		return
	}
	s.mu.RLock()
	hooks := append([]DecisionSettledHook(nil), s.decisionSettledHooks...)
	s.mu.RUnlock()
	for _, hook := range hooks {
		_ = hook(ctx, event)
	}
}

func New(pool *pgxpool.Pool) *Service {
	return &Service{pool: pool}
}

func (s *Service) beginTx(ctx context.Context) (pgx.Tx, error) {
	if s.txBeginner != nil {
		return s.txBeginner(ctx)
	}
	return s.pool.Begin(ctx)
}

func (s *Service) insertJobTx(ctx context.Context, tx pgx.Tx, args river.JobArgs, opts *river.InsertOpts) error {
	if s.jobInserter != nil {
		return s.jobInserter(ctx, tx, args, opts)
	}
	return jobs.InsertTx(ctx, tx, args, opts)
}

func (s *Service) connectionAuthorizer() ConnectionAuthorizer {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.connections
}

func (s *Service) browserConnectionSkipper() BrowserConnectionSkipper {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.browserSkipper
}

func (s *Service) onboardingHandoffWriter() OnboardingHandoffWriter {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.onboardingHandoff
}

func (s *Service) onboardingConnectionsReader() OnboardingConnections {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.onboardingConnections
}

func (s *Service) decisionExecutor(kind string) (DecisionExecutor, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	executor, found := s.executors[kind]
	return executor, found
}

func (s *Service) herdrAnswerDeliverer() HerdrDeliverer {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.herdrDeliverer
}

func (s *Service) herdrCoreAnswerDeliverer() HerdrCoreDeliverer {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.herdrCoreDeliverer
}

func (s *Service) HydrateCard(ctx context.Context, messageID string) (json.RawMessage, bool, error) {
	return hydrateCard(ctx, store.New(s.pool), messageID)
}

// SnapshotCard projects the Human-visible card in the caller's consistent snapshot.
func SnapshotCard(ctx context.Context, queries *store.Queries, messageID string) (json.RawMessage, bool, error) {
	return hydrateCard(ctx, queries, messageID)
}

// hydrateCard projects one Message's card through the batch projection, so a
// single read and a Message page always dispatch the same card intents.
func hydrateCard(ctx context.Context, queries *store.Queries, messageID string) (json.RawMessage, bool, error) {
	if _, err := queries.GetMessageCard(ctx, messageID); errors.Is(err, pgx.ErrNoRows) {
		return nil, false, nil
	} else if err != nil {
		return nil, false, err
	}
	cards, err := hydrateCards(ctx, queries, []string{messageID})
	if err != nil {
		return nil, false, err
	}
	return cards[messageID], true, nil
}

func lookupReplay(
	ctx context.Context,
	db store.DBTX,
	agentActorID, operation, key string,
	requestHash []byte,
) (CreateResult, bool, error) {
	stored, found, err := idempotency.Lookup(ctx, db, idempotency.AgentKey(agentActorID, operation, key), requestHash)
	if errors.Is(err, idempotency.ErrConflict) {
		return CreateResult{}, false, ErrIdempotencyConflict
	}
	if err != nil || !found {
		return CreateResult{}, found, err
	}
	return CreateResult{Status: stored.Status, Body: stored.Body, MessageID: stored.ResourceID, Replay: true}, true, nil
}

type actor struct {
	ID          string `json:"id"`
	TenantID    string `json:"tenant_id"`
	Kind        string `json:"kind"`
	DisplayName string `json:"display_name"`
}

type cardActor struct {
	ID          string `json:"id"`
	Kind        string `json:"kind"`
	DisplayName string `json:"display_name"`
}

type messageResponse struct {
	ID                   string          `json:"id"`
	TenantID             string          `json:"tenant_id"`
	RoomID               string          `json:"room_id"`
	Author               actor           `json:"author"`
	MessageKind          string          `json:"message_kind"`
	RawMessage           string          `json:"raw_message"`
	Segments             json.RawMessage `json:"segments"`
	Attachments          []any           `json:"attachments"`
	Card                 json.RawMessage `json:"card,omitempty"`
	CardContextMessageID *string         `json:"card_context_message_id,omitempty"`
	CreatedAt            time.Time       `json:"created_at"`
}

func actorValue(value store.Actor) actor {
	return actor{ID: value.ID, TenantID: value.TenantID, Kind: value.Kind, DisplayName: value.DisplayName}
}

func cardActorValue(value store.Actor) cardActor {
	return cardActor{ID: value.ID, Kind: value.Kind, DisplayName: value.DisplayName}
}
