// Package reminder owns a Human's proactive follow-up: Routines and app
// listeners that fire on a schedule or event, the connection grant checks
// behind queued app data, the quiet-wake queue that delivers wakes to
// AnotherMe, and the tracking items Routines follow.
package reminder

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomevent"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

// RoutineRunSettledHook reacts after a Room Routine run commits a terminal
// status transition.
type RoutineRunSettledHook func(ctx context.Context, tenantID, routineID, status string) error

// RoutinePauseChecker reports whether a Room Routine owned by ownerAccountID
// in (tenantID, roomID, agentActorID) is halted by a paused enclosing Project
// Context Zone owned by the same account.
type RoutinePauseChecker func(ctx context.Context, tenantID, ownerAccountID, roomID, agentActorID string) (paused bool, reason string)

type Service struct {
	pool                *pgxpool.Pool
	instanceID          string
	mu                  sync.RWMutex
	now                 func() time.Time
	feishuMail          FeishuMailFeed
	precheck            PrecheckRunner
	quotaGuard          QuotaGuardEvaluator
	quotaTaskResumer    QuotaTaskResumer
	runCanceler         RunCanceler
	externalDeliverer   ExternalDeliveryDispatcher
	activityLedger      *networkactivity.Ledger
	paused              func() bool
	routinePauseChecker RoutinePauseChecker
	runSettledHooks     []RoutineRunSettledHook

	cancelMu                 sync.Mutex
	inFlightCancelTokens     map[string]struct{}
	inFlightLocalRunCancels  map[string]string
	cancelClaimLeaseTTLValue time.Duration
	beforeFinalizeCancelHook func(ctx context.Context) error
}

func New(pool *pgxpool.Pool) *Service {
	return &Service{
		pool:                    pool,
		instanceID:              ids.New("rsvc"),
		now:                     time.Now,
		inFlightCancelTokens:    make(map[string]struct{}),
		inFlightLocalRunCancels: make(map[string]string),
	}
}

// OnRoutineRunSettled subscribes a post-commit hook invoked when a Room Routine
// run commits a terminal status.
func (s *Service) OnRoutineRunSettled(hook RoutineRunSettledHook) {
	if s == nil || hook == nil {
		return
	}
	s.mu.Lock()
	s.runSettledHooks = append(s.runSettledHooks, hook)
	s.mu.Unlock()
}

func (s *Service) notifyRoutineRunSettled(ctx context.Context, tenantID, routineID, status string) {
	if s == nil || tenantID == "" || routineID == "" {
		return
	}
	s.mu.RLock()
	hooks := append([]RoutineRunSettledHook(nil), s.runSettledHooks...)
	s.mu.RUnlock()
	for _, hook := range hooks {
		if err := hook(ctx, tenantID, routineID, status); err != nil {
			slog.WarnContext(ctx, "reminder.routine_run_settled_hook_failed",
				"tenant_id", tenantID,
				"routine_id", routineID,
				"status", status,
				"error", err,
			)
		}
	}
}

// SetPaused configures an optional runtime pause predicate (for example when
// the user turns off the routines-proactive Core Module locally) so scheduled
// occurrences do not fire while keeping all database records untouched.
func (s *Service) SetPaused(fn func() bool) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.paused = fn
	s.mu.Unlock()
}

func (s *Service) isPaused() bool {
	if s == nil {
		return false
	}
	s.mu.RLock()
	fn := s.paused
	s.mu.RUnlock()
	return fn != nil && fn()
}

// SetRoutinePauseChecker configures an optional room/agent-scoped pause
// predicate (used by Ops Canvas Project Context Zones) so scheduled and
// event-driven routines inside a paused zone cleanly skip without waking agents.
func (s *Service) SetRoutinePauseChecker(fn RoutinePauseChecker) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.routinePauseChecker = fn
	s.mu.Unlock()
}

func (s *Service) isRoutinePausedByZone(ctx context.Context, tenantID, ownerAccountID, roomID, agentActorID string) (bool, string) {
	if s == nil {
		return false, ""
	}
	s.mu.RLock()
	fn := s.routinePauseChecker
	s.mu.RUnlock()
	if fn == nil {
		return false, ""
	}
	return fn(ctx, tenantID, ownerAccountID, roomID, agentActorID)
}

// HasRoutinePauseChecker reports whether a RoutinePauseChecker is configured.
func (s *Service) HasRoutinePauseChecker() bool {
	if s == nil {
		return false
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.routinePauseChecker != nil
}

// resolveRoutineOwnerAccountID resolves the authoritative Human owner account ID
// for a Room Routine (via EventOwnerActorID, CreatedByActorID human/sponsor, or
// template agent sponsor). Returns "" when no human owner account exists so
// human-owned Project Context Zones never match unowned routines.
func resolveRoutineOwnerAccountID(ctx context.Context, queries *store.Queries, record store.RoomReminder) string {
	if queries == nil || strings.TrimSpace(record.TenantID) == "" {
		return ""
	}
	ownerActorID, err := resolveExistingEventOwnedRoutineOwnerTx(ctx, queries, record.TenantID, record)
	if err != nil || strings.TrimSpace(ownerActorID) == "" {
		return ""
	}
	owner, err := queries.GetActor(ctx, store.GetActorParams{
		ID:       ownerActorID,
		TenantID: record.TenantID,
	})
	if err != nil || owner.Kind != "human" || !owner.AccountID.Valid {
		return ""
	}
	return strings.TrimSpace(owner.AccountID.String)
}

// SetPrecheckRunner configures the controlled precheck hook invoked before a
// scheduled Routine with precheck_command wakes an Agent.
func (s *Service) SetPrecheckRunner(runner PrecheckRunner) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.precheck = runner
	s.mu.Unlock()
}

func (s *Service) getPrecheck() PrecheckRunner {
	if s == nil {
		return nil
	}
	s.mu.RLock()
	runner := s.precheck
	s.mu.RUnlock()
	return runner
}

// SetQuotaGuard configures the lock-free high-quota guard evaluated before a
// scheduled Routine wakes an Agent.
func (s *Service) SetQuotaGuard(guard QuotaGuardEvaluator) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.quotaGuard = guard
	s.mu.Unlock()
}

func (s *Service) getQuotaGuard() QuotaGuardEvaluator {
	if s == nil {
		return nil
	}
	s.mu.RLock()
	guard := s.quotaGuard
	s.mu.RUnlock()
	return guard
}

func (s *Service) getFeishuMail() FeishuMailFeed {
	if s == nil {
		return nil
	}
	s.mu.RLock()
	feed := s.feishuMail
	s.mu.RUnlock()
	return feed
}

func (s *Service) getQuotaTaskResumer() QuotaTaskResumer {
	if s == nil {
		return nil
	}
	s.mu.RLock()
	resumer := s.quotaTaskResumer
	s.mu.RUnlock()
	return resumer
}

// SetRunCanceler configures the optional hook that requests live cancellation
// of an active Agent Local Run when a running Routine execution is canceled.
func (s *Service) SetRunCanceler(canceler RunCanceler) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.runCanceler = canceler
	s.mu.Unlock()
}

func (s *Service) getRunCanceler() RunCanceler {
	if s == nil {
		return nil
	}
	s.mu.RLock()
	canceler := s.runCanceler
	s.mu.RUnlock()
	return canceler
}

// SetClock overrides the clock used by Service for deterministic testing.
func (s *Service) SetClock(now func() time.Time) {
	if s == nil {
		return
	}
	s.mu.Lock()
	if now == nil {
		s.now = time.Now
	} else {
		s.now = now
	}
	s.mu.Unlock()
}

func (s *Service) currentTime() time.Time {
	if s != nil {
		s.mu.RLock()
		nowFn := s.now
		s.mu.RUnlock()
		if nowFn != nil {
			return nowFn().UTC()
		}
	}
	return time.Now().UTC()
}

func (s *Service) HumanRoomAuthority(ctx context.Context, accountID, roomID string) (Authority, error) {
	record, err := store.New(s.pool).ResolveReminderHumanRoomAuthority(ctx, store.ResolveReminderHumanRoomAuthorityParams{
		AccountID: accountID, RoomID: roomID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return Authority{}, ErrNotFound
	}
	if err != nil {
		return Authority{}, err
	}
	return Authority{TenantID: record.TenantID, RoomID: roomID, ActorID: record.ActorID, Archived: record.RoomArchived}, nil
}

// RoomIDForHumanRoutine returns the Room ID owning routineID for a Human caller.
func (s *Service) RoomIDForHumanRoutine(ctx context.Context, accountID, routineID string) (string, error) {
	return HumanCaller(accountID).routineRoom(ctx, store.New(s.pool), strings.TrimSpace(routineID))
}

// AgentRoomAuthority admits an Agent to the Routines of the Room it acts in.
func (s *Service) AgentRoomAuthority(ctx context.Context, actorID, agentManagementID, roomID string) (Authority, error) {
	record, err := store.New(s.pool).ResolveReminderAgentRoomAuthority(ctx, store.ResolveReminderAgentRoomAuthorityParams{
		ActorID: actorID, AgentManagementID: agentManagementID, RoomID: roomID,
	})
	if err != nil {
		return Authority{}, notFound(err)
	}
	return Authority{TenantID: record.TenantID, RoomID: roomID, ActorID: record.ActorID, Archived: record.RoomArchived}, nil
}

func (s *Service) List(ctx context.Context, authority Authority, cursor string, limit int32) (Page, error) {
	queries := store.New(s.pool)
	page, err := s.listRoomReminders(ctx, queries, authority.TenantID, authority.RoomID, cursor, limit)
	if err != nil {
		return Page{}, err
	}
	if !authority.ExternalNonOwner {
		if ownerID := resolveAdvisorOwnerActorID(ctx, queries, authority.TenantID, authority.ActorID); ownerID != "" {
			s.enrichRemindersWithUpgradeAdvice(ctx, queries, authority.TenantID, ownerID, page.Items)
		}
	}
	return page, nil
}

// Get returns one Routine living in authority.RoomID.
func (s *Service) Get(ctx context.Context, authority Authority, routineID string) (Reminder, error) {
	routineID = strings.TrimSpace(routineID)
	if !isValidRoutineID(routineID) {
		return Reminder{}, ErrInvalid
	}
	queries := store.New(s.pool)
	record, err := queries.GetRoomReminder(ctx, store.GetRoomReminderParams{
		ID: routineID, TenantID: authority.TenantID, RoomID: authority.RoomID,
	})
	if err != nil {
		return Reminder{}, notFound(err)
	}
	value := reminderFromRecord(record)
	if !authority.ExternalNonOwner {
		s.enrichSingleReminderWithUpgradeAdvice(ctx, queries, authority.TenantID, authority.ActorID, &value)
	}
	return value, nil
}

// HumanActorIDForTenant resolves the Human Actor ID for accountID in tenantID.
func (s *Service) HumanActorIDForTenant(ctx context.Context, accountID, tenantID string) (string, error) {
	id, err := store.New(s.pool).GetHumanActorIDByAccountInTenant(ctx, store.GetHumanActorIDByAccountInTenantParams{
		TenantID:  tenantID,
		AccountID: accountID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil
	}
	return id, err
}

// ListForTenantHuman returns Routines across every non-deleted Room in tenantID
// where accountID currently participates as a Human member.
func (s *Service) ListForTenantHuman(ctx context.Context, accountID, tenantID string, filter TenantListFilter) (Page, error) {
	limit := clampListLimit(filter.Limit)
	params := store.ListTenantRemindersForHumanParams{
		AccountID: accountID,
		TenantID:  tenantID,
		ListLimit: limit + 1,
	}
	if filter.RoomID != nil {
		roomID := strings.TrimSpace(*filter.RoomID)
		if !isValidRoutineID(roomID) {
			return Page{}, ErrInvalid
		}
		params.RoomID = pgtype.Text{String: roomID, Valid: true}
	}
	if filter.Enabled != nil {
		params.Enabled = pgtype.Bool{Bool: *filter.Enabled, Valid: true}
	}
	if filter.Cursor != "" {
		createdAt, id, err := decodeCursor(filter.Cursor)
		if err != nil {
			return Page{}, err
		}
		params.CursorCreatedAt = pgtype.Timestamptz{Time: createdAt.UTC(), Valid: true}
		params.CursorID = pgtype.Text{String: id, Valid: true}
	}
	queries := store.New(s.pool)
	records, err := queries.ListTenantRemindersForHuman(ctx, params)
	if err != nil {
		return Page{}, err
	}
	page := pageFromRecords(records, limit)
	if len(page.Items) > 0 {
		if actor, actorErr := queries.GetHumanActor(ctx, store.GetHumanActorParams{
			TenantID:  tenantID,
			AccountID: pgtype.Text{String: accountID, Valid: true},
		}); actorErr == nil {
			s.enrichRemindersWithUpgradeAdvice(ctx, queries, tenantID, actor.ID, page.Items)
		}
	}
	return page, nil
}

func (s *Service) listRoomReminders(ctx context.Context, queries *store.Queries, tenantID, roomID, cursor string, limit int32) (Page, error) {
	limit = clampListLimit(limit)
	params := store.ListRoomRemindersParams{
		RoomID: roomID, TenantID: tenantID, ListLimit: limit + 1,
	}
	if cursor != "" {
		createdAt, id, err := decodeCursor(cursor)
		if err != nil {
			return Page{}, err
		}
		params.CursorCreatedAt = pgtype.Timestamptz{Time: createdAt.UTC(), Valid: true}
		params.CursorID = pgtype.Text{String: id, Valid: true}
	}
	records, err := queries.ListRoomReminders(ctx, params)
	if err != nil {
		return Page{}, err
	}
	return pageFromRecords(records, limit), nil
}

func clampListLimit(limit int32) int32 {
	if limit <= 0 {
		return defaultListLimit
	}
	if limit > maxListLimit {
		return maxListLimit
	}
	return limit
}

func pageFromRecords(records []store.RoomReminder, limit int32) Page {
	page := Page{Items: make([]Reminder, 0, len(records))}
	for _, record := range records {
		if int32(len(page.Items)) == limit {
			page.HasMore = true
			last := page.Items[len(page.Items)-1]
			page.NextCursor = encodeCursor(last.CreatedAt, last.ID)
			break
		}
		page.Items = append(page.Items, reminderFromRecord(record))
	}
	return page
}

// Create adds a Routine to a Room. A Tracking Item link must name an item of
// the Human the calling AnotherMe represents, so only Agents can make one.
func (s *Service) Create(ctx context.Context, caller Caller, roomID, key string, requestHash []byte, input CreateInput) (Result, error) {
	normalized, err := s.normalizeCreateInput(input)
	if err != nil {
		return Result{}, err
	}
	room := func(*store.Queries) (string, error) { return roomID, nil }
	return s.write(ctx, caller, "createRoutine:"+roomID, key, requestHash, room, func(ctx context.Context, tx pgx.Tx, queries *store.Queries, authority Authority) (Result, error) {
		if authority.Archived {
			return Result{}, ErrRoomArchived
		}
		var eventOwnerActorID string
		if normalized.cadence.Kind == "event_listener" {
			if err := guardEventListenerAgentMutationTx(ctx, queries, authority); err != nil {
				return Result{}, err
			}
			var ownerErr error
			eventOwnerActorID, ownerErr = resolveEventListenerOwnerTx(ctx, queries, authority)
			if ownerErr != nil {
				return Result{}, ownerErr
			}
		} else if normalized.cadence.Kind == "once_wait" && !strings.EqualFold(normalized.cadence.WaitEventSource, "quota_reset") {
			var ownerErr error
			eventOwnerActorID, ownerErr = resolveRequiredEventOwnerTx(ctx, queries, authority)
			if ownerErr != nil {
				return Result{}, ownerErr
			}
		}
		if err := requireTemplateAgentActive(ctx, queries, store.RoomReminder{
			TenantID:       authority.TenantID,
			RoomID:         roomID,
			MentionActorID: optionalText(input.MentionActorID),
		}); err != nil {
			return Result{}, err
		}
		if err := lockMention(ctx, queries, roomID, input.MentionActorID); err != nil {
			return Result{}, err
		}
		if err := validateRunsInRoomTx(ctx, queries, roomID, normalized.runsInMode); err != nil {
			return Result{}, err
		}
		var mentionActorID string
		if input.MentionActorID != nil {
			mentionActorID = strings.TrimSpace(*input.MentionActorID)
		}
		resultsToOwnerActorID, resultsToBindingSnapshot, err := authorizeExternalResultsToTx(ctx, queries, authority, mentionActorID, normalized.resultsToMode, normalized.resultsToTarget, "")
		if err != nil {
			return Result{}, err
		}
		if err := validateReminderWorkItemTx(ctx, queries, authority.TenantID, authority.ActorID, normalized.workItemID); err != nil {
			return Result{}, err
		}
		if err := checkLimits(ctx, queries, authority, nil, normalized.cadence.Kind, normalized.enabled); err != nil {
			return Result{}, err
		}
		if normalized.trackingID.Valid {
			if _, err := queries.GetAgentOwnedTrackingItem(ctx, store.GetAgentOwnedTrackingItemParams{
				ID: normalized.trackingID.String, AgentActorID: authority.ActorID,
			}); err != nil {
				return Result{}, notFound(err)
			}
		}
		next, err := upcomingRun(normalized.cadence, normalized.enabled, s.currentTime())
		if err != nil {
			return Result{}, err
		}
		record, err := queries.CreateRoomReminder(ctx, store.CreateRoomReminderParams{
			ID: ids.New("routine"), TenantID: authority.TenantID, RoomID: roomID,
			CreatedByActorID: authority.ActorID, Name: normalized.name, Instruction: normalized.instruction, MentionActorID: optionalText(input.MentionActorID),
			CadenceKind: optionalText(&normalized.cadence.Kind), Timezone: routineTimezone(normalized.cadence), Hour: optionalInt4(normalized.cadence.Hour),
			Minute: optionalInt4(normalized.cadence.Minute), Weekdays: normalized.cadence.Weekdays,
			IntervalMinutes: optionalInt4(normalized.cadence.IntervalMinutes), RunAt: optionalTimestamptz(normalized.cadence.RunAt),
			CronExpression:    optionalNonEmptyText(normalized.cadence.CronExpression),
			Rrule:             optionalNonEmptyText(normalized.cadence.RRule),
			RruleDtstart:      optionalTimestamptz(normalized.cadence.RRuleDTStart),
			RruleFireCount:    0,
			ModelOverride:     optionalText(normalized.modelOverride),
			PrecheckCommand:   optionalText(normalized.precheckCommand),
			WaitEventSource:   optionalNonEmptyText(normalized.cadence.WaitEventSource),
			WaitEventKey:      optionalNonEmptyText(normalized.cadence.WaitEventKey),
			WaitEventKinds:    normalized.cadence.WaitEventKinds,
			EventRules:        marshalEventRulesOrNil(normalized.cadence.EventRules),
			EventOwnerActorID: optionalNonEmptyText(eventOwnerActorID),
			Enabled:           normalized.enabled,
			NextRunAt:         optionalTimestamptz(next),
			TrackingItemID:    normalized.trackingID, TrackingPurpose: normalized.trackingPurpose,
			WorkItemID:               optionalText(normalized.workItemID),
			ReasoningEffortOverride:  optionalText(normalized.reasoningEffortOverride),
			MissedRunGraceMinutes:    optionalInt4(normalized.missedRunGraceMinutes),
			RunsInMode:               normalized.runsInMode,
			ResultsToMode:            normalized.resultsToMode,
			ResultsToTarget:          optionalText(normalized.resultsToTarget),
			ResultsToOwnerActorID:    optionalNonEmptyText(resultsToOwnerActorID),
			ResultsToBindingSnapshot: resultsToBindingSnapshot,
			QuietWhenUnchanged:       normalized.quietWhenUnchanged,
			FailLoudOnMissingSource:  normalized.failLoudOnMissingSource,
		})
		if err != nil {
			return Result{}, err
		}
		if err := scheduleTx(ctx, tx, record.ID, next); err != nil {
			return Result{}, err
		}
		res, err := changed(ctx, queries, authority, record, "created", http.StatusCreated)
		if err == nil && !authority.ExternalNonOwner {
			s.enrichSingleReminderWithUpgradeAdvice(ctx, queries, authority.TenantID, authority.ActorID, &res.Value)
		}
		return res, err
	})
}

// Update patches a Routine. The row is locked before its revision is
// compared, so a concurrent fire's schedule is never written back stale.
// ExpectedRevision 0 takes the current revision, as Agents pause and resume.
func (s *Service) Update(ctx context.Context, caller Caller, routineID, key string, requestHash []byte, input UpdateInput) (Result, error) {
	normalized, err := s.normalizeUpdateInput(input)
	if err != nil {
		return Result{}, err
	}
	return s.routineWrite(ctx, caller, "updateRoutine:"+routineID, routineID, key, requestHash, func(ctx context.Context, tx pgx.Tx, queries *store.Queries, authority Authority, current store.RoomReminder) (Result, error) {
		return s.applyUpdateTx(ctx, tx, queries, authority, current, input, normalized)
	})
}

func (s *Service) applyUpdateTx(
	ctx context.Context,
	tx pgx.Tx,
	queries *store.Queries,
	authority Authority,
	current store.RoomReminder,
	input UpdateInput,
	normalized normalizedUpdateInput,
) (Result, error) {
	if authority.Archived {
		return Result{}, ErrRoomArchived
	}
	if err := guardInternalQuotaResetMutationTx(ctx, queries, authority, current); err != nil {
		return Result{}, err
	}
	if current.CadenceKind.String == "event_listener" || (input.Cadence != nil && normalized.cadence.Kind == "event_listener") {
		if err := guardEventListenerAgentMutationTx(ctx, queries, authority); err != nil {
			return Result{}, err
		}
	}
	if current.CadenceKind.String == "event_listener" {
		if err := authorizeEventListenerOwnerTx(ctx, queries, authority, current); err != nil {
			return Result{}, err
		}
	} else if input.Cadence != nil && normalized.cadence.Kind == "event_listener" {
		callerOwnerID, ownerErr := resolveEventListenerOwnerTx(ctx, queries, authority)
		if ownerErr != nil {
			return Result{}, ownerErr
		}
		if err := verifyEventListenerCreatorMatchesOwnerTx(ctx, queries, authority.TenantID, current.CreatedByActorID, callerOwnerID); err != nil {
			return Result{}, err
		}
	}
	existingOnceWaitOwnerID := ""
	if isOwnedOnceWaitRoutine(current) {
		var ownerErr error
		existingOnceWaitOwnerID, ownerErr = authorizeOwnedOnceWaitOwnerTx(ctx, queries, authority, current)
		if ownerErr != nil {
			return Result{}, ownerErr
		}
	}
	if input.Cadence != nil && normalized.cadence.Kind != current.CadenceKind.String {
		if err := authorizeCadenceKindChangeTx(ctx, queries, authority, current); err != nil {
			return Result{}, err
		}
	}
	if input.Cadence != nil && isOwnedOnceWaitCadence(normalized.cadence) && !isOwnedOnceWaitRoutine(current) {
		callerOwnerID, ownerErr := resolveRequiredEventOwnerTx(ctx, queries, authority)
		if ownerErr != nil {
			return Result{}, ownerErr
		}
		if err := verifyEventCreatorMatchesOwnerTx(ctx, queries, authority.TenantID, current.CreatedByActorID, callerOwnerID); err != nil {
			return Result{}, err
		}
	}
	if input.ExpectedRevision != 0 && current.Revision != input.ExpectedRevision {
		return Result{}, ErrConflict
	}
	listener := len(current.Trigger) > 0
	if listener && (input.Name != nil || input.Instruction != nil || input.Cadence != nil || input.MentionActorID != nil || input.ModelOverride != nil || input.ReasoningEffortOverride != nil || input.PrecheckCommand != nil || input.WorkItemID != nil || input.MissedRunGraceMinutes != nil || input.RunsInMode != nil || input.ResultsToMode != nil || input.ResultsToTarget != nil || input.QuietWhenUnchanged != nil || input.FailLoudOnMissingSource != nil) {
		return Result{}, ErrAppListener
	}
	if existingState, isWatchPR := ParseWatchPRState(current.Instruction); isWatchPR && input.Cadence != nil {
		if normalized.cadence.Kind != "once_wait" || normalized.cadence.WaitEventSource != "github" {
			return Result{}, fmt.Errorf("%w: watch-pr routines cannot switch cadence; stop the watch-pr and create a new routine instead", ErrWatchPRInvalid)
		}
		stateSubject, subjErr := NormalizePRSubject(existingState.PRSubject)
		if subjErr != nil {
			return Result{}, fmt.Errorf("%w: watch-pr state has invalid PR subject", ErrWatchPRInvalid)
		}
		if normalized.cadence.WaitEventKey != stateSubject {
			return Result{}, fmt.Errorf("%w: watch-pr routines cannot change target PR wait key; stop the watch-pr and create a new routine instead", ErrWatchPRInvalid)
		}
	}
	protectedAuthorized := false
	if touchesProtectedRoutineFieldsForRecord(current, input, normalized) {
		if err := authorizeProtectedRoutineUpdateTx(ctx, queries, authority, current); err != nil {
			return Result{}, err
		}
		protectedAuthorized = true
	}
	value := reminderFromRecord(current)
	if input.Name != nil {
		value.Name = normalized.name
	}
	if input.Instruction != nil {
		value.Instruction = normalized.instruction
	}
	now := s.currentTime()
	if input.Cadence != nil {
		updatedCadence := normalized.cadence
		if updatedCadence.Kind == "rrule" {
			// Preserve dtstart and fire count when the canonical rule, timezone,
			// and (if explicitly provided) dtstart are unchanged; otherwise keep
			// the explicit dtstart or resolve DefaultDTStart from now and reset
			// rrule_fire_count. Re-validate all remaining firing points after now
			// against the effective anchor and remaining COUNT.
			sameRuleAndTZ := current.CadenceKind.String == "rrule" &&
				current.Rrule.Valid && current.Rrule.String == updatedCadence.RRule &&
				current.Timezone == updatedCadence.Timezone &&
				current.RruleDtstart.Valid
			explicitDTStart := input.Cadence.RRuleDTStart != nil
			if sameRuleAndTZ && (!explicitDTStart || (updatedCadence.RRuleDTStart != nil && current.RruleDtstart.Time.UTC().Equal(updatedCadence.RRuleDTStart.UTC()))) {
				dt := current.RruleDtstart.Time.UTC()
				updatedCadence.RRuleDTStart = &dt
				updatedCadence.RRuleFireCount = int(current.RruleFireCount)
			} else {
				if updatedCadence.RRuleDTStart == nil {
					dt := resolveDefaultRRuleDTStart(updatedCadence.RRule, updatedCadence.Timezone, now)
					updatedCadence.RRuleDTStart = &dt
				}
				updatedCadence.RRuleFireCount = 0
			}
			if err := validateRRuleCadenceAt(updatedCadence, now); err != nil {
				return Result{}, err
			}
		} else {
			updatedCadence.RRuleDTStart = nil
			updatedCadence.RRuleFireCount = 0
		}
		value.Cadence = updatedCadence
	}
	if input.ModelOverride != nil {
		value.ModelOverride = normalized.modelOverride
	}
	if input.ReasoningEffortOverride != nil {
		value.ReasoningEffortOverride = normalized.reasoningEffortOverride
	}
	if input.PrecheckCommand != nil {
		value.PrecheckCommand = normalized.precheckCommand
	}
	if !listener && value.Cadence.Kind == "event_listener" && value.PrecheckCommand != nil {
		return Result{}, fmt.Errorf("%w: precheck_command is not supported for event_listener routines", ErrPrecheckInvalid)
	}
	if input.WorkItemID != nil {
		value.WorkItemID = normalized.workItemID
		if err := validateReminderWorkItemTx(ctx, queries, authority.TenantID, authority.ActorID, value.WorkItemID); err != nil {
			return Result{}, err
		}
	}
	if existingState, isWatchPR := ParseWatchPRState(current.Instruction); isWatchPR && (input.Instruction != nil || input.WorkItemID != nil) {
		nextState := existingState
		if value.WorkItemID != nil {
			nextState.WorkItemID = *value.WorkItemID
		} else {
			nextState.WorkItemID = ""
		}
		var visibleInstruction string
		if input.Instruction != nil {
			visibleInstruction = normalized.instruction
		} else {
			currentVisible := strings.TrimSpace(StripWatchPRState(current.Instruction))
			if currentVisible == strings.TrimSpace(DefaultWatchPRInstruction(existingState)) {
				visibleInstruction = DefaultWatchPRInstruction(nextState)
			} else {
				visibleInstruction = currentVisible
			}
		}
		encoded, encErr := EncodeWatchPRInstruction(visibleInstruction, nextState)
		if encErr != nil {
			return Result{}, encErr
		}
		value.Instruction = encoded
	}
	if !protectedAuthorized && value.Instruction != current.Instruction {
		if err := authorizeProtectedRoutineUpdateTx(ctx, queries, authority, current); err != nil {
			return Result{}, err
		}
	}
	if input.MissedRunGraceMinutes != nil {
		value.MissedRunGraceMinutes = normalized.missedRunGraceMinutes
	}
	if input.RunsInMode != nil {
		value.RunsInMode = normalized.runsInMode
	}
	if input.ResultsToMode != nil {
		value.ResultsToMode = normalized.resultsToMode
		if !IsExternalResultsToMode(value.ResultsToMode) && input.ResultsToTarget == nil {
			value.ResultsToTarget = nil
			value.ResultsToOwnerActorID = ""
			value.ResultsToBindingSnapshot = nil
		}
	}
	if input.ResultsToTarget != nil {
		value.ResultsToTarget = normalized.resultsToTarget
	}
	if input.QuietWhenUnchanged != nil {
		value.QuietWhenUnchanged = *input.QuietWhenUnchanged
	}
	if input.FailLoudOnMissingSource != nil {
		value.FailLoudOnMissingSource = *input.FailLoudOnMissingSource
	}
	if input.Enabled != nil {
		value.Enabled = *input.Enabled
	}
	// An unchanged mention is not rechecked: a fire drops one that left.
	if input.MentionActorID != nil {
		value.MentionActorID = *input.MentionActorID
		if err := lockMention(ctx, queries, authority.RoomID, value.MentionActorID); err != nil {
			return Result{}, err
		}
	}
	if !listener {
		hasMention := value.MentionActorID != nil && strings.TrimSpace(*value.MentionActorID) != ""
		if err := ValidateOrchestrationCombination(value.RunsInMode, value.ResultsToMode, hasMention); err != nil {
			return Result{}, err
		}
		if input.RunsInMode != nil {
			if err := validateRunsInRoomTx(ctx, queries, authority.RoomID, value.RunsInMode); err != nil {
				return Result{}, err
			}
		}
		if input.ResultsToMode != nil || input.ResultsToTarget != nil || (input.MentionActorID != nil && IsExternalResultsToMode(value.ResultsToMode)) {
			normMode, normTarget, normErr := NormalizeResultsToSpec(value.ResultsToMode, value.ResultsToTarget)
			if normErr != nil {
				return Result{}, normErr
			}
			value.ResultsToMode = normMode
			value.ResultsToTarget = normTarget
			if IsExternalResultsToMode(value.ResultsToMode) {
				var mentionID string
				if value.MentionActorID != nil {
					mentionID = strings.TrimSpace(*value.MentionActorID)
				}
				ownerID, bindingSnap, authErr := authorizeExternalResultsToTx(ctx, queries, authority, mentionID, value.ResultsToMode, value.ResultsToTarget, current.ResultsToOwnerActorID.String)
				if authErr != nil {
					return Result{}, authErr
				}
				value.ResultsToOwnerActorID = ownerID
				value.ResultsToBindingSnapshot = bindingSnap
			} else {
				value.ResultsToOwnerActorID = ""
				value.ResultsToBindingSnapshot = nil
			}
		}
	}
	if current.TrackingItemID.Valid {
		if err := validateTrackingGoal(current.TrackingPurpose.String, value.PrecheckCommand, value.Cadence.Kind, value.ResultsToMode); err != nil {
			return Result{}, err
		}
	}
	if value.Enabled {
		if err := requireTemplateAgentActive(ctx, queries, current); err != nil {
			return Result{}, err
		}
	}
	if err := checkLimits(ctx, queries, authority, &current, value.Cadence.Kind, value.Enabled); err != nil {
		return Result{}, err
	}
	next := value.NextRunAt
	var err error
	if listener || !value.Enabled || value.Cadence.Kind == "event_listener" {
		next = nil
	} else if input.Cadence != nil || input.Enabled != nil || next == nil {
		if next, err = upcomingRun(value.Cadence, true, now); err != nil {
			return Result{}, err
		}
	}
	var eventOwnerActorID string
	if !listener && value.Cadence.Kind == "event_listener" {
		if current.CadenceKind.String == "event_listener" && current.EventOwnerActorID.Valid && strings.TrimSpace(current.EventOwnerActorID.String) != "" {
			eventOwnerActorID = current.EventOwnerActorID.String
		} else {
			var ownerErr error
			eventOwnerActorID, ownerErr = resolveEventListenerOwnerTx(ctx, queries, authority)
			if ownerErr != nil {
				return Result{}, ownerErr
			}
			if err := verifyEventListenerCreatorMatchesOwnerTx(ctx, queries, authority.TenantID, current.CreatedByActorID, eventOwnerActorID); err != nil {
				return Result{}, err
			}
		}
	} else if !listener && isOwnedOnceWaitCadence(value.Cadence) {
		callerOwnerID, ownerErr := resolveRequiredEventOwnerTx(ctx, queries, authority)
		if ownerErr != nil {
			return Result{}, ownerErr
		}
		if existingOnceWaitOwnerID != "" {
			if existingOnceWaitOwnerID != callerOwnerID {
				return Result{}, fmt.Errorf("%w: only the routine owner or their sponsored Agent can manage this once_wait routine", ErrForbidden)
			}
			eventOwnerActorID = existingOnceWaitOwnerID
		} else {
			if err := verifyEventCreatorMatchesOwnerTx(ctx, queries, authority.TenantID, current.CreatedByActorID, callerOwnerID); err != nil {
				return Result{}, err
			}
			eventOwnerActorID = callerOwnerID
		}
	}
	record, err := queries.UpdateRoomReminder(ctx, reminderUpdateParams(current, value, eventOwnerActorID, next, input.Cadence != nil))
	if errors.Is(err, pgx.ErrNoRows) {
		return Result{}, ErrConflict
	}
	if err != nil {
		return Result{}, err
	}
	if !current.Enabled && value.Enabled {
		// Older manual fires could overwrite the suspension markers.
		if err := retireUndispatchedTx(ctx, queries, current, now); err != nil {
			return Result{}, err
		}
	}
	if err := scheduleTx(ctx, tx, record.ID, next); err != nil {
		return Result{}, err
	}
	if listener && value.Enabled && input.Enabled != nil {
		if err := resumeListenerBindingsTx(ctx, tx, queries, authority.TenantID, record.ID); err != nil {
			return Result{}, err
		}
	}
	res, err := changed(ctx, queries, authority, record, "updated", http.StatusOK)
	if err == nil && !authority.ExternalNonOwner {
		s.enrichSingleReminderWithUpgradeAdvice(ctx, queries, authority.TenantID, authority.ActorID, &res.Value)
	}
	return res, err
}

func reminderUpdateParams(current store.RoomReminder, value Reminder, eventOwnerActorID string, next *time.Time, cadenceChanged bool) store.UpdateRoomReminderParams {
	return store.UpdateRoomReminderParams{
		CadenceChanged: cadenceChanged,
		Name:           value.Name, Instruction: value.Instruction, MentionActorID: optionalText(value.MentionActorID),
		CadenceKind: optionalText(&value.Cadence.Kind), Timezone: value.Cadence.Timezone,
		Hour: optionalInt4(value.Cadence.Hour), Minute: optionalInt4(value.Cadence.Minute),
		Weekdays: value.Cadence.Weekdays, IntervalMinutes: optionalInt4(value.Cadence.IntervalMinutes), RunAt: optionalTimestamptz(value.Cadence.RunAt),
		CronExpression:           optionalNonEmptyText(value.Cadence.CronExpression),
		Rrule:                    optionalNonEmptyText(value.Cadence.RRule),
		RruleDtstart:             optionalTimestamptz(value.Cadence.RRuleDTStart),
		RruleFireCount:           int32(value.Cadence.RRuleFireCount),
		ModelOverride:            optionalText(value.ModelOverride),
		PrecheckCommand:          optionalText(value.PrecheckCommand),
		WaitEventSource:          optionalNonEmptyText(value.Cadence.WaitEventSource),
		WaitEventKey:             optionalNonEmptyText(value.Cadence.WaitEventKey),
		WaitEventKinds:           value.Cadence.WaitEventKinds,
		EventRules:               marshalEventRulesOrNil(value.Cadence.EventRules),
		EventOwnerActorID:        optionalNonEmptyText(eventOwnerActorID),
		WorkItemID:               optionalText(value.WorkItemID),
		ReasoningEffortOverride:  optionalText(value.ReasoningEffortOverride),
		MissedRunGraceMinutes:    optionalInt4(value.MissedRunGraceMinutes),
		RunsInMode:               value.RunsInMode,
		ResultsToMode:            value.ResultsToMode,
		ResultsToTarget:          optionalText(value.ResultsToTarget),
		ResultsToOwnerActorID:    optionalNonEmptyText(value.ResultsToOwnerActorID),
		ResultsToBindingSnapshot: value.ResultsToBindingSnapshot,
		QuietWhenUnchanged:       value.QuietWhenUnchanged,
		FailLoudOnMissingSource:  value.FailLoudOnMissingSource,
		Enabled:                  value.Enabled, NextRunAt: optionalTimestamptz(next),
		ID: current.ID, TenantID: current.TenantID, RoomID: current.RoomID,
		ExpectedRevision: current.Revision,
	}
}

func resolveDefaultRRuleDTStart(rawRRule, rawTimezone string, now time.Time) time.Time {
	base := now.UTC().Truncate(time.Second)
	parsed, err := ParseRRule(rawRRule)
	if err != nil {
		return base
	}
	tz := strings.TrimSpace(rawTimezone)
	if tz == "" {
		tz = "UTC"
	}
	loc, err := time.LoadLocation(tz)
	if err != nil {
		loc = time.UTC
	}
	return parsed.DefaultDTStart(base, loc)
}

// Delete removes a Routine. expectedRevision 0 takes the current revision.
func (s *Service) Delete(ctx context.Context, caller Caller, routineID, key string, requestHash []byte, expectedRevision int64) (Result, error) {
	if expectedRevision < 0 {
		return Result{}, ErrInvalid
	}
	return s.routineWrite(ctx, caller, "deleteRoutine:"+routineID, routineID, key, requestHash, func(ctx context.Context, _ pgx.Tx, queries *store.Queries, authority Authority, current store.RoomReminder) (Result, error) {
		return s.applyDeleteTx(ctx, queries, authority, current, expectedRevision)
	})
}

func (s *Service) applyDeleteTx(
	ctx context.Context,
	queries *store.Queries,
	authority Authority,
	current store.RoomReminder,
	expectedRevision int64,
) (Result, error) {
	if err := guardInternalQuotaResetMutationTx(ctx, queries, authority, current); err != nil {
		return Result{}, err
	}
	if current.CadenceKind.String == "event_listener" {
		if err := guardEventListenerAgentMutationTx(ctx, queries, authority); err != nil {
			return Result{}, err
		}
		if err := authorizeEventListenerOwnerTx(ctx, queries, authority, current); err != nil {
			return Result{}, err
		}
	}
	if isOwnedOnceWaitRoutine(current) {
		if _, err := authorizeOwnedOnceWaitOwnerTx(ctx, queries, authority, current); err != nil {
			return Result{}, err
		}
	}
	if expectedRevision != 0 && current.Revision != expectedRevision {
		return Result{}, ErrConflict
	}
	if len(current.Trigger) > 0 {
		return Result{}, ErrAppListener
	}
	if err := queries.LockRoomPendingWakes(ctx, authority.RoomID); err != nil {
		return Result{}, err
	}
	if _, err := queries.DeleteUndeliveredWakesForRoutine(ctx, store.DeleteUndeliveredWakesForRoutineParams{
		TenantID:  authority.TenantID,
		RoomID:    authority.RoomID,
		RoutineID: current.ID,
	}); err != nil {
		return Result{}, err
	}
	deleted, err := queries.DeleteRoomReminder(ctx, store.DeleteRoomReminderParams{
		ID: current.ID, TenantID: authority.TenantID, RoomID: authority.RoomID, ExpectedRevision: current.Revision,
	})
	if err != nil {
		return Result{}, notFound(err)
	}
	return changed(ctx, queries, authority, deleted, "deleted", http.StatusNoContent)
}

// RunNow fires a Routine once at once, outside its schedule.
func (s *Service) RunNow(ctx context.Context, caller Caller, routineID, key string, requestHash []byte) (Result, error) {
	return s.routineWrite(ctx, caller, "runRoutine:"+routineID, routineID, key, requestHash, func(ctx context.Context, tx pgx.Tx, queries *store.Queries, authority Authority, record store.RoomReminder) (Result, error) {
		if authority.Archived {
			return Result{}, ErrRoomArchived
		}
		return s.applyRunNowTx(ctx, tx, queries, authority, record)
	})
}

func (s *Service) applyRunNowTx(ctx context.Context, tx pgx.Tx, queries *store.Queries, authority Authority, record store.RoomReminder) (Result, error) {
	if err := guardInternalQuotaResetMutationTx(ctx, queries, authority, record); err != nil {
		return Result{}, err
	}
	if record.CadenceKind.String == "event_listener" {
		if err := guardEventListenerAgentMutationTx(ctx, queries, authority); err != nil {
			return Result{}, err
		}
		if err := authorizeEventListenerOwnerTx(ctx, queries, authority, record); err != nil {
			return Result{}, err
		}
	}
	if isOwnedOnceWaitRoutine(record) {
		if _, err := authorizeOwnedOnceWaitOwnerTx(ctx, queries, authority, record); err != nil {
			return Result{}, err
		}
	}
	if len(record.Trigger) > 0 {
		return Result{}, ErrAppListener
	}
	if suspendedForAccess(record) {
		reason, err := executionBlock(ctx, queries, record)
		if err != nil {
			return Result{}, err
		}
		if reason != "" {
			return Result{}, ErrForbidden
		}
	}
	if err := requireTemplateAgentActive(ctx, queries, record); err != nil {
		return Result{}, err
	}
	if record.TrackingItemID.Valid {
		if _, ok := parseTrackingGoal(record.TrackingPurpose.String); ok {
			// Manual firing bypasses prechecks. Resume the schedule instead.
			return Result{}, ErrPrecheckInvalid
		}
		closed, err := queries.IsTrackingItemClosed(ctx, record.TrackingItemID.String)
		if err != nil {
			return Result{}, err
		}
		if closed {
			return Result{}, ErrNotFound
		}
	}

	now := s.currentTime()
	if suspendedForAccess(record) {
		if err := retireUndispatchedTx(ctx, queries, record, now); err != nil {
			return Result{}, err
		}
	}
	issue, err := checkBoundSourceHealthTx(ctx, queries, record)
	if err != nil {
		return Result{}, err
	}
	if issue != nil {
		if _, err := recordMissingSourceTx(ctx, queries, &record, issue, RunTriggerManual, now); err != nil {
			return Result{}, err
		}
		return Result{Value: reminderFromRecord(record), Status: http.StatusOK}, nil
	}
	runRecord, err := recordRoutineRunTx(ctx, queries, routineRunInsert{
		Record:      record,
		TriggerKind: RunTriggerManual,
		Status:      RunStatusRunning,
		StartedAt:   now,
	})
	if err != nil {
		return Result{}, err
	}
	// RunNow intentionally bypasses missed_run_grace_minutes and fires immediately.
	delivery, err := deliverReminderDetailed(ctx, tx, queries, record, false, "", false, deliveryAuthority{}, runRecord.ID)
	if err != nil {
		return Result{}, err
	}
	fireDetail := "triggered manually"
	if delivery.FallbackNote != "" {
		fireDetail = formatFireDetail(fireDetail + "; " + delivery.FallbackNote)
	}
	if err := recordManualFireOutcomeTx(ctx, queries, record.ID, now, fireDetail); err != nil {
		return Result{}, err
	}
	finalRunStatus, err := finalizeRoutineRunDeliveryTx(ctx, queries, runRecord, delivery, now, delivery.FallbackNote)
	if err != nil {
		return Result{}, err
	}
	record.LastFireStatus = pgtype.Text{String: "fired", Valid: true}
	record.LastFireAt = requiredTimestamptz(now)
	record.LastFireDetail = fireDetail
	res := Result{Value: reminderFromRecord(record), Status: http.StatusOK}
	if finalRunStatus != RunStatusRunning {
		res.settledTenantID = record.TenantID
		res.settledRoutineID = record.ID
		res.settledRunStatus = finalRunStatus
	}
	return res, nil
}

// DeleteTrackingItemRoutinesTx deletes the Routines serving Tracking Items
// about to be deleted, cancelling any undelivered pending wakes and recording
// each deletion in its Room.
func DeleteTrackingItemRoutinesTx(ctx context.Context, tx pgx.Tx, tenantID string, trackingItemIDs []string) error {
	if len(trackingItemIDs) == 0 {
		return nil
	}
	queries := store.New(tx)
	locked, err := queries.LockTrackingItemRoomRemindersForDelete(ctx, store.LockTrackingItemRoomRemindersForDeleteParams{
		TenantID: tenantID, TrackingItemIds: trackingItemIDs,
	})
	if err != nil {
		return err
	}
	if len(locked) == 0 {
		return nil
	}
	routineIDs := make([]string, 0, len(locked))
	for _, row := range locked {
		routineIDs = append(routineIDs, row.ID)
	}
	if err := cancelRoutineWakesTx(ctx, queries, routineIDs); err != nil {
		return err
	}
	deleted, err := queries.DeleteTrackingItemRoomReminders(ctx, store.DeleteTrackingItemRoomRemindersParams{
		TenantID: tenantID, TrackingItemIds: trackingItemIDs,
	})
	if err != nil {
		return err
	}
	return recordDeletedTx(ctx, queries, deleted)
}

func cancelRoutineWakesTx(ctx context.Context, queries *store.Queries, routineIDs []string) error {
	if len(routineIDs) == 0 {
		return nil
	}
	roomIDs, err := queries.ListUndeliveredWakeRoomIDsForRoutines(ctx, routineIDs)
	if err != nil || len(roomIDs) == 0 {
		return err
	}
	for _, roomID := range roomIDs {
		if err := queries.LockRoomPendingWakes(ctx, roomID); err != nil {
			return err
		}
	}
	_, err = queries.DeleteUndeliveredWakesForRoutines(ctx, routineIDs)
	return err
}

type writeFunc func(ctx context.Context, tx pgx.Tx, queries *store.Queries, authority Authority) (Result, error)

// write runs one Routine command for caller in the Room room resolves. An
// Agent's write holds its replay lock and returns a stored replay once its
// authority is rechecked; otherwise apply runs and an Agent's result is
// stored.
func (s *Service) write(ctx context.Context, caller Caller, operation, key string, requestHash []byte, room func(*store.Queries) (string, error), apply writeFunc) (Result, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return Result{}, err
	}
	defer tx.Rollback(ctx)
	queries := store.New(tx)
	replayKey := caller.replayKey(operation, key)
	if err := idempotency.Lock(ctx, tx, replayKey); err != nil {
		return Result{}, err
	}
	stored, replayed, err := idempotency.Lookup(ctx, tx, replayKey, requestHash)
	if errors.Is(err, idempotency.ErrConflict) {
		return Result{}, ErrIdempotencyConflict
	}
	if err != nil {
		return Result{}, err
	}
	roomID, err := room(queries)
	if err != nil {
		return Result{}, err
	}
	authority, err := caller.authorize(ctx, tx, queries, roomID)
	if err != nil {
		return Result{}, err
	}
	if replayed {
		return replayOf(stored, tx.Commit(ctx))
	}
	result, err := apply(ctx, tx, queries, authority)
	if err != nil {
		return Result{}, err
	}
	body, err := json.Marshal(result.Value)
	if err != nil {
		return Result{}, err
	}
	if err := idempotency.Save(ctx, tx, replayKey, requestHash, idempotency.Record{
		ResourceID: result.Value.ID, Status: result.Status, Body: body,
	}); err != nil {
		return Result{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return Result{}, err
	}
	if result.settledRunStatus != "" {
		s.notifyRoutineRunSettled(ctx, result.settledTenantID, result.settledRoutineID, result.settledRunStatus)
	}
	return result, nil
}

// routineWrite is write for a command on one Routine, which apply gets locked.
func (s *Service) routineWrite(ctx context.Context, caller Caller, operation, routineID, key string, requestHash []byte,
	apply func(ctx context.Context, tx pgx.Tx, queries *store.Queries, authority Authority, current store.RoomReminder) (Result, error),
) (Result, error) {
	if !isValidRoutineID(strings.TrimSpace(routineID)) {
		return Result{}, ErrInvalid
	}
	room := func(queries *store.Queries) (string, error) { return caller.routineRoom(ctx, queries, routineID) }
	return s.write(ctx, caller, operation, key, requestHash, room, func(ctx context.Context, tx pgx.Tx, queries *store.Queries, authority Authority) (Result, error) {
		current, err := queries.LockRoomReminder(ctx, store.LockRoomReminderParams{
			ID: routineID, TenantID: authority.TenantID, RoomID: authority.RoomID,
		})
		if err != nil {
			return Result{}, notFound(err)
		}
		return apply(ctx, tx, queries, authority, current)
	})
}

func replayOf(record idempotency.Record, commitErr error) (Result, error) {
	if commitErr != nil {
		return Result{}, commitErr
	}
	var value Reminder
	if err := json.Unmarshal(record.Body, &value); err != nil {
		return Result{}, err
	}
	return Result{Value: value, Status: record.Status, Replay: true}, nil
}

// changed records a Routine change in its Room.
func changed(ctx context.Context, queries *store.Queries, authority Authority, record store.RoomReminder, kind string, status int) (Result, error) {
	value := reminderFromRecord(record)
	if _, err := appendChanged(ctx, queries, authority, value.ID, kind, value.Revision); err != nil {
		return Result{}, err
	}
	return Result{Value: value, Status: status}, nil
}

// upcomingRun is the first occurrence of an enabled Routine from now.
func upcomingRun(cadence Cadence, enabled bool, now time.Time) (*time.Time, error) {
	if !enabled || cadence.Kind == "event_listener" {
		return nil, nil
	}
	next, err := nextRunAt(cadence, now.UTC())
	if err != nil {
		return nil, err
	}
	return &next, nil
}

func optionalNonEmptyText(value string) pgtype.Text {
	if value == "" {
		return pgtype.Text{}
	}
	return pgtype.Text{String: value, Valid: true}
}

func scheduleTx(ctx context.Context, tx pgx.Tx, routineID string, next *time.Time) error {
	if next == nil {
		return nil
	}
	return enqueueFireTx(ctx, tx, routineID, *next)
}

func isInternalQuotaResetRoutine(current store.RoomReminder) bool {
	return current.WaitEventSource.Valid &&
		strings.EqualFold(strings.TrimSpace(current.WaitEventSource.String), QuotaWaitEventSource)
}

func authorizeInternalQuotaResetMutation(current store.RoomReminder, callerIsAgent bool) error {
	if !isInternalQuotaResetRoutine(current) {
		return nil
	}
	if callerIsAgent {
		return ErrSystemManaged
	}
	return nil
}

func checkMutableRoutineForAuthorityTx(
	ctx context.Context,
	queries *store.Queries,
	authority Authority,
	record store.RoomReminder,
) error {
	if authority.Archived {
		return ErrRoomArchived
	}
	if record.CadenceKind.String == "event_listener" {
		if err := guardEventListenerAgentMutationTx(ctx, queries, authority); err != nil {
			return err
		}
		if err := authorizeEventListenerOwnerTx(ctx, queries, authority, record); err != nil {
			return err
		}
	}
	if isOwnedOnceWaitRoutine(record) {
		if _, err := authorizeOwnedOnceWaitOwnerTx(ctx, queries, authority, record); err != nil {
			return err
		}
	}
	return guardInternalQuotaResetMutationTx(ctx, queries, authority, record)
}

func resolveEventListenerOwnerTx(
	ctx context.Context,
	queries *store.Queries,
	authority Authority,
) (string, error) {
	caller, err := queries.GetActor(ctx, store.GetActorParams{
		ID: authority.ActorID, TenantID: authority.TenantID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return "", ErrForbidden
	}
	if err != nil {
		return "", err
	}
	switch caller.Kind {
	case "human":
		member, memErr := queries.IsActiveRoomMember(ctx, store.IsActiveRoomMemberParams{
			RoomID: authority.RoomID, TenantID: authority.TenantID, ActorID: caller.ID,
		})
		if memErr != nil {
			return "", memErr
		}
		if !member {
			return "", ErrForbidden
		}
		return caller.ID, nil
	case "agent":
		sponsorID, spErr := resolveActiveAgentSponsorHumanTx(ctx, queries, authority.TenantID, caller.ID, "calling Agent has no active Human Sponsor", "")
		if spErr != nil {
			return "", spErr
		}
		member, memErr := queries.IsActiveRoomMember(ctx, store.IsActiveRoomMemberParams{
			RoomID: authority.RoomID, TenantID: authority.TenantID, ActorID: sponsorID,
		})
		if memErr != nil {
			return "", memErr
		}
		if !member {
			return "", fmt.Errorf("%w: your Sponsor must be an active member of this Room to manage a persistent event listener", ErrForbidden)
		}
		return sponsorID, nil
	default:
		return "", ErrForbidden
	}
}

func guardEventListenerAgentMutationTx(
	ctx context.Context,
	queries *store.Queries,
	authority Authority,
) error {
	if authority.Principal == nil {
		return nil
	}
	if authority.IsTaskContext || authority.ExternalNonOwner {
		return fmt.Errorf("%w: persistent event listeners are forbidden in Task or external non-Owner contexts", ErrForbidden)
	}
	if authority.RoomID != "" {
		linked, err := hasAuthorityNonOwnerExternalLinkTx(ctx, queries, authority)
		if err != nil {
			return err
		}
		if linked {
			return fmt.Errorf("%w: persistent event listeners are forbidden in an external non-Owner context", ErrForbidden)
		}
	}
	return nil
}

// guardInternalQuotaResetMutationTx rejects Agent mutations (update, pause,
// enable, delete, run) against system-managed quota_reset once_wait Routines
// while keeping them readable in list/show responses.
func guardInternalQuotaResetMutationTx(
	ctx context.Context,
	queries *store.Queries,
	authority Authority,
	current store.RoomReminder,
) error {
	if !isInternalQuotaResetRoutine(current) {
		return nil
	}
	callerIsAgent := authority.Principal != nil
	if !callerIsAgent && queries != nil {
		if caller, err := queries.GetActor(ctx, store.GetActorParams{
			ID: authority.ActorID, TenantID: authority.TenantID,
		}); err == nil {
			if caller.Kind == "agent" {
				callerIsAgent = true
			}
		} else if !errors.Is(err, pgx.ErrNoRows) {
			return err
		}
	}
	return authorizeInternalQuotaResetMutation(current, callerIsAgent)
}

func touchesProtectedRoutineFields(input UpdateInput) bool {
	return input.Instruction != nil || input.PrecheckCommand != nil || input.MentionActorID != nil || input.RunsInMode != nil || input.ResultsToMode != nil || input.QuietWhenUnchanged != nil || input.FailLoudOnMissingSource != nil
}

func touchesProtectedRoutineFieldsForRecord(current store.RoomReminder, input UpdateInput, normalized normalizedUpdateInput) bool {
	if touchesProtectedRoutineFields(input) {
		return true
	}
	if input.Cadence != nil && (current.CadenceKind.String == "event_listener" || normalized.cadence.Kind == "event_listener" ||
		isOwnedOnceWaitRoutine(current) || isOwnedOnceWaitCadence(normalized.cadence) ||
		normalized.cadence.Kind != current.CadenceKind.String) {
		return true
	}
	if input.ResultsToMode != nil || input.ResultsToTarget != nil {
		if IsExternalResultsToMode(current.ResultsToMode) || IsExternalResultsToMode(normalized.resultsToMode) || normalized.resultsToTarget != nil {
			return true
		}
	}
	if input.WorkItemID != nil {
		if _, isWatchPR := ParseWatchPRState(current.Instruction); isWatchPR {
			return true
		}
	}
	return false
}

type routineUpdateActorContext struct {
	callerActorID   string
	callerKind      string
	callerIsAgent   bool
	creatorKind     string
	templateSponsor string
}

// authorizeProtectedRoutineUpdateTx prevents privilege escalation where an Agent
// or non-Sponsor Room member rewrites the instruction, precheck command, or
// target mention of a high-trust Routine (a Human/Sponsor-created Routine or a
// product-provisioned template Routine that grants can_authorize="true" during
// runtime permission review).
func authorizeProtectedRoutineUpdateTx(
	ctx context.Context,
	queries *store.Queries,
	authority Authority,
	current store.RoomReminder,
) error {
	actorCtx := routineUpdateActorContext{
		callerActorID: authority.ActorID,
		callerIsAgent: authority.Principal != nil,
	}
	if caller, err := queries.GetActor(ctx, store.GetActorParams{
		ID: authority.ActorID, TenantID: authority.TenantID,
	}); err == nil {
		actorCtx.callerKind = caller.Kind
		if caller.Kind == "agent" {
			actorCtx.callerIsAgent = true
		}
	} else if !errors.Is(err, pgx.ErrNoRows) {
		return err
	}
	if creator, err := queries.GetActor(ctx, store.GetActorParams{
		ID: current.CreatedByActorID, TenantID: authority.TenantID,
	}); err == nil {
		actorCtx.creatorKind = creator.Kind
	} else if !errors.Is(err, pgx.ErrNoRows) {
		return err
	}
	if current.TemplateRoutineKey.Valid && current.TemplateAgentActorID.Valid {
		if reg, err := queries.GetAgentRegistration(ctx, store.GetAgentRegistrationParams{
			ActorID: current.TemplateAgentActorID.String, TenantID: authority.TenantID,
		}); err == nil {
			actorCtx.templateSponsor = store.EffectiveRegistrationOwner(reg.UserArtifactOwnerActorID, reg.RepresentedHumanActorID, reg.CreatedByActorID)
		} else if !errors.Is(err, pgx.ErrNoRows) {
			return err
		}
	}
	return authorizeProtectedRoutineFields(current, actorCtx)
}

func authorizeProtectedRoutineFields(current store.RoomReminder, actorCtx routineUpdateActorContext) error {
	if current.TemplateRoutineKey.Valid {
		if actorCtx.callerIsAgent || actorCtx.callerKind != "human" {
			return ErrForbidden
		}
		if actorCtx.templateSponsor != "" {
			if actorCtx.callerActorID != actorCtx.templateSponsor {
				return ErrForbidden
			}
			return nil
		}
		if actorCtx.creatorKind != "human" || actorCtx.callerActorID != current.CreatedByActorID {
			return ErrForbidden
		}
		return nil
	}
	if actorCtx.creatorKind == "human" {
		if actorCtx.callerIsAgent || actorCtx.callerKind != "human" || actorCtx.callerActorID != current.CreatedByActorID {
			return ErrForbidden
		}
		return nil
	}
	if actorCtx.creatorKind == "agent" {
		// Non-template Agent-created Routines never gain can_authorize="true" in
		// permissionreview, so Agents and Humans may continue managing them.
		return nil
	}
	// Fail closed when the Routine creator actor cannot be resolved.
	if actorCtx.callerIsAgent || actorCtx.callerKind != "human" || actorCtx.callerActorID != current.CreatedByActorID {
		return ErrForbidden
	}
	return nil
}

func lockMention(ctx context.Context, queries *store.Queries, roomID string, mentionActorID *string) error {
	if mentionActorID == nil || strings.TrimSpace(*mentionActorID) == "" {
		return nil
	}
	targets, err := queries.ListRoomMentionTargets(ctx, store.ListRoomMentionTargetsParams{
		RoomID: roomID, ActorIds: []string{*mentionActorID},
	})
	if err != nil {
		return err
	}
	if len(targets) != 1 || targets[0].Kind != "agent" {
		return ErrMentionInvalid
	}
	return nil
}

func appendChanged(ctx context.Context, queries *store.Queries, authority Authority, reminderID, changeKind string, revision int64) (int64, error) {
	return appendChangedWithName(ctx, queries, authority, reminderID, changeKind, revision, "")
}

func appendChangedWithName(ctx context.Context, queries *store.Queries, authority Authority, reminderID, changeKind string, revision int64, name string) (int64, error) {
	payload := map[string]any{
		"kind": "routine.changed", "routine_id": reminderID,
		"change_kind": changeKind, "revision": revision,
	}
	if name != "" {
		payload["routine_name"] = name
	}
	return roomevent.Append(ctx, queries, roomevent.Input{
		TenantID: authority.TenantID, RoomID: authority.RoomID, EventType: "routine.changed",
		ActorID: authority.ActorID, ResourceID: reminderID,
		Payload: payload,
	})
}

// checkLimits bounds a Room's Routines when a write makes one count: a
// recurring Routine counts while it exists and a one-shot one until it fires.
func checkLimits(ctx context.Context, queries *store.Queries, authority Authority, before *store.RoomReminder, kind string, enabled bool) error {
	counts := func(kind string, enabled bool) bool { return (kind != "once" && kind != "once_wait") || enabled }
	if counts(kind, enabled) && (before == nil || !counts(before.CadenceKind.String, before.Enabled)) {
		count, err := queries.CountRoomReminders(ctx, store.CountRoomRemindersParams{
			RoomID: authority.RoomID, TenantID: authority.TenantID,
		})
		if err != nil {
			return err
		}
		if count >= maxRemindersPerRoom {
			return ErrLimitReached
		}
	}
	return nil
}
