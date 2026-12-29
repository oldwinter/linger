package agentruntimestate

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"log/slog"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// Service owns the durable Agent Runtime state in PostgreSQL: Contexts,
// inputs, Local Runs, Sessions, and Local Computers.
type Service struct {
	pool                     *pgxpool.Pool
	memoryTidyDB             store.DBTX
	lifecycleMu              sync.Mutex
	lifecycleCtx             context.Context
	lifecycleCancel          context.CancelFunc
	closing                  bool
	inFlight                 int
	closeOnce                sync.Once
	closeDone                chan struct{}
	asyncWG                  sync.WaitGroup
	hooksMu                  sync.RWMutex
	onlineHooks              []LocalComputerOnlineHook
	offlineHooks             []LocalComputerOfflineHook
	workSettledHooks         []AgentLocalWorkSettledHook
	reconcileHooks           []AgentWorkReconcileHook
	interruptedHooks         []RunsInterruptedHook
	externalDeliveryEnqueuer RoutineExternalDeliveryEnqueuer
}

// RoutineExternalDeliveryEnqueuer enqueues an asynchronous external delivery
// job for a succeeded Routine Run inside the FinishLocalRun transaction.
type RoutineExternalDeliveryEnqueuer func(ctx context.Context, tx pgx.Tx, tenantID, routineID, routineRunID string) error

// SetRoutineExternalDeliveryEnqueuer registers the transactional callback that
// schedules external results_to delivery jobs when a Routine Run succeeds.
func (s *Service) SetRoutineExternalDeliveryEnqueuer(fn RoutineExternalDeliveryEnqueuer) {
	if s == nil {
		return
	}
	s.hooksMu.Lock()
	s.externalDeliveryEnqueuer = fn
	s.hooksMu.Unlock()
}

func (s *Service) getExternalDeliveryEnqueuer() RoutineExternalDeliveryEnqueuer {
	if s == nil {
		return nil
	}
	s.hooksMu.RLock()
	fn := s.externalDeliveryEnqueuer
	s.hooksMu.RUnlock()
	return fn
}

var (
	workSettledRegistryMu       sync.RWMutex
	workSettledRegistryServices []*Service
	workSettledAsyncMu          sync.Mutex
	workSettledAsyncCount       int
	workSettledAsyncDone        chan struct{}
)

const postCommitWorkSettledTimeout = 5 * time.Second

func incGlobalWorkSettledAsync() {
	workSettledAsyncMu.Lock()
	if workSettledAsyncCount == 0 {
		workSettledAsyncDone = make(chan struct{})
	}
	workSettledAsyncCount++
	workSettledAsyncMu.Unlock()
}

func decGlobalWorkSettledAsync() {
	workSettledAsyncMu.Lock()
	workSettledAsyncCount--
	if workSettledAsyncCount == 0 && workSettledAsyncDone != nil {
		close(workSettledAsyncDone)
		workSettledAsyncDone = nil
	}
	workSettledAsyncMu.Unlock()
}

// WaitForAsyncWorkSettledNotifications waits until any background post-commit
// work-settled notifications dispatched after abnormal local run termination
// have finished (primarily for deterministic testing).
func WaitForAsyncWorkSettledNotifications() {
	for {
		workSettledAsyncMu.Lock()
		done := workSettledAsyncDone
		workSettledAsyncMu.Unlock()
		if done == nil {
			return
		}
		<-done
	}
}

func (s *Service) ensureLifecycleLocked() {
	if s.lifecycleCtx == nil {
		s.lifecycleCtx, s.lifecycleCancel = context.WithCancel(context.Background())
	}
	if s.closeDone == nil {
		s.closeDone = make(chan struct{})
	}
}

func (s *Service) tryStartAsyncWorkSettled() (context.Context, bool) {
	if s == nil {
		return nil, false
	}
	s.lifecycleMu.Lock()
	defer s.lifecycleMu.Unlock()
	if s.closing || !s.hasWorkSettledHooks() {
		return nil, false
	}
	s.ensureLifecycleLocked()
	s.inFlight++
	s.asyncWG.Add(1)
	incGlobalWorkSettledAsync()
	return s.lifecycleCtx, true
}

func (s *Service) finishAsyncWorkSettled() {
	s.lifecycleMu.Lock()
	s.inFlight--
	s.lifecycleMu.Unlock()
	s.asyncWG.Done()
	decGlobalWorkSettledAsync()
}

// BeginClose unregisters s from post-commit work-settled notifications, blocks
// new async callbacks on s, and cancels in-flight async callbacks without
// waiting for them to exit.
func (s *Service) BeginClose() {
	if s == nil {
		return
	}
	s.closeOnce.Do(func() {
		s.lifecycleMu.Lock()
		s.ensureLifecycleLocked()
		s.closing = true
		cancel := s.lifecycleCancel
		hasInFlight := s.inFlight > 0
		closeDone := s.closeDone
		workSettledRegistryMu.Lock()
		workSettledRegistryServices = slices.DeleteFunc(workSettledRegistryServices, func(candidate *Service) bool {
			return candidate == s
		})
		workSettledRegistryMu.Unlock()
		s.lifecycleMu.Unlock()

		if cancel != nil {
			cancel()
		}
		if !hasInFlight {
			s.asyncWG.Wait()
			close(closeDone)
			return
		}
		go func() {
			s.asyncWG.Wait()
			close(closeDone)
		}()
	})
}

// CloseContext unregisters s, cancels in-flight post-commit work-settled
// notifications on s, and waits until they exit or ctx expires.
func (s *Service) CloseContext(ctx context.Context) error {
	if s == nil {
		return nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	s.BeginClose()
	select {
	case <-s.closeDone:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

// Close unregisters s, cancels in-flight post-commit work-settled
// notifications on s, and waits until they exit.
func (s *Service) Close() {
	_ = s.CloseContext(context.Background())
}

// AgentLocalWorkSettledHook reacts after a Local Run or steering input settles
// for an Agent, or immediately before claiming queued work while a deferred
// runtime switch is pending. It runs outside the runtime-state transaction so
// registration locks always precede Context locks.
type AgentLocalWorkSettledHook func(ctx context.Context, tenantID, agentActorID string) error

// AgentWorkReconcileHook reconciles deferred per-Agent runtime transitions
// after an Agent Service epoch reset interrupts earlier-epoch Runs.
type AgentWorkReconcileHook func(ctx context.Context) error

// RunsInterruptedHook records interruptions through the supplied queries. At
// epoch start they belong to the epoch transaction. Any in-memory changes or
// notifications must wait for the returned callback, which runs after commit.
// FinishLocalRun already committed when it invokes the hook.
type RunsInterruptedHook func(ctx context.Context, queries *store.Queries, events []InterruptedRunEvent, fromEpochStart bool) (afterCommit func(), err error)

// OnAgentLocalWorkSettled subscribes a hook invoked when an Agent's local work
// settles or before a queued Run is claimed while a deferred switch is pending.
func (s *Service) OnAgentLocalWorkSettled(hook AgentLocalWorkSettledHook) {
	if s == nil || hook == nil {
		return
	}
	s.lifecycleMu.Lock()
	defer s.lifecycleMu.Unlock()
	if s.closing {
		return
	}
	s.hooksMu.Lock()
	s.workSettledHooks = append(s.workSettledHooks, hook)
	s.hooksMu.Unlock()

	workSettledRegistryMu.Lock()
	if !slices.Contains(workSettledRegistryServices, s) {
		workSettledRegistryServices = append(workSettledRegistryServices, s)
	}
	workSettledRegistryMu.Unlock()
}

// OnAgentWorkReconcile subscribes a hook invoked after StartEpoch interrupts
// earlier-epoch Runs.
func (s *Service) OnAgentWorkReconcile(hook AgentWorkReconcileHook) {
	if s == nil || hook == nil {
		return
	}
	s.hooksMu.Lock()
	s.reconcileHooks = append(s.reconcileHooks, hook)
	s.hooksMu.Unlock()
}

// OnRunsInterrupted registers a recovery recorder for StartEpoch and FinishLocalRun.
func (s *Service) OnRunsInterrupted(hook RunsInterruptedHook) {
	if s == nil || hook == nil {
		return
	}
	s.hooksMu.Lock()
	s.interruptedHooks = append(s.interruptedHooks, hook)
	s.hooksMu.Unlock()
}

func (s *Service) runsInterruptedHooks() []RunsInterruptedHook {
	s.hooksMu.RLock()
	defer s.hooksMu.RUnlock()
	return slices.Clone(s.interruptedHooks)
}

func (s *Service) notifyRunFailed(ctx context.Context, event InterruptedRunEvent) {
	for _, hook := range s.runsInterruptedHooks() {
		after, err := hook(ctx, store.New(s.pool), []InterruptedRunEvent{event}, false)
		if err != nil {
			slog.WarnContext(ctx, "agent_runtime_state.runs_interrupted_hook_failed", "from_epoch_start", false, "run_id", event.RunID, "error", err)
			continue
		}
		if after != nil {
			after()
		}
	}
}

func (s *Service) hasWorkSettledHooks() bool {
	if s == nil {
		return false
	}
	s.hooksMu.RLock()
	defer s.hooksMu.RUnlock()
	return len(s.workSettledHooks) > 0
}

func (s *Service) notifyAgentLocalWorkSettled(ctx context.Context, tenantID, agentActorID string) {
	if s == nil || tenantID == "" || agentActorID == "" {
		return
	}
	s.hooksMu.RLock()
	hooks := append([]AgentLocalWorkSettledHook(nil), s.workSettledHooks...)
	s.hooksMu.RUnlock()
	if len(hooks) == 0 {
		return
	}
	for _, hook := range hooks {
		if ctx.Err() != nil {
			return
		}
		if err := hook(ctx, tenantID, agentActorID); err != nil {
			if ctx.Err() != nil && errors.Is(err, ctx.Err()) {
				return
			}
			slog.WarnContext(ctx, "agent_runtime_state.work_settled_hook_failed",
				"tenant_id", tenantID, "agent_actor_id", agentActorID, "error", err)
		}
	}
}

func snapshotWorkSettledServices() []*Service {
	workSettledRegistryMu.RLock()
	defer workSettledRegistryMu.RUnlock()
	if len(workSettledRegistryServices) == 0 {
		return nil
	}
	return append([]*Service(nil), workSettledRegistryServices...)
}

func pruneWorkSettledService(target *Service) {
	workSettledRegistryMu.Lock()
	defer workSettledRegistryMu.Unlock()
	workSettledRegistryServices = slices.DeleteFunc(workSettledRegistryServices, func(candidate *Service) bool {
		return candidate == target
	})
}

// scheduleAgentLocalWorkSettledAfterTx schedules a post-commit settle callback
// when an abnormal termination path (task_terminal, task_archived,
// context_deleted, room_membership_revoked) cancels running local work inside a
// caller-owned transaction for an Agent that has a pending deferred runtime
// switch. Waiting on a FOR SHARE row lock on the already-modified Context row
// guarantees the hook runs strictly after the caller's transaction commits (or
// rolls back) without polling or lock-order inversion.
func scheduleAgentLocalWorkSettledAfterTx(
	ctx context.Context,
	queries *store.Queries,
	contextKey string,
	terminated []store.TerminateAgentLocalRunsRow,
) error {
	if len(terminated) == 0 || queries == nil || strings.TrimSpace(contextKey) == "" {
		return nil
	}
	services := snapshotWorkSettledServices()
	if len(services) == 0 {
		return nil
	}
	owner, err := queries.GetAgentExecutionContext(ctx, contextKey)
	if isNoRows(err) {
		return nil
	}
	if err != nil {
		return err
	}
	if owner.TenantID == "" || owner.AgentActorID == "" {
		return nil
	}
	hasPending, err := queries.HasPendingAgentRuntimeSwitch(ctx, store.HasPendingAgentRuntimeSwitchParams{
		TenantID: owner.TenantID,
		ActorID:  owner.AgentActorID,
	})
	if err != nil || !hasPending {
		return err
	}
	dispatchAsyncWorkSettled(services, contextKey, owner.TenantID, owner.AgentActorID)
	return nil
}

func dispatchAsyncWorkSettled(services []*Service, contextKey, tenantID, actorID string) {
	for _, svc := range services {
		svcCtx, ok := svc.tryStartAsyncWorkSettled()
		if !ok {
			continue
		}
		go func(target *Service, baseCtx context.Context) {
			defer target.finishAsyncWorkSettled()
			waitCtx, cancel := context.WithTimeout(baseCtx, postCommitWorkSettledTimeout)
			defer cancel()
			if target.pool != nil {
				var exists int
				err := target.pool.QueryRow(
					waitCtx,
					`SELECT 1 FROM agent_execution_contexts WHERE context_key = $1 FOR SHARE`,
					contextKey,
				).Scan(&exists)
				if err != nil {
					if strings.Contains(err.Error(), "closed pool") {
						pruneWorkSettledService(target)
					}
					return
				}
			}
			if waitCtx.Err() != nil {
				return
			}
			target.notifyAgentLocalWorkSettled(waitCtx, tenantID, actorID)
		}(svc, svcCtx)
	}
}

func (s *Service) notifyAgentWorkReconcile(ctx context.Context) {
	if s == nil {
		return
	}
	s.hooksMu.RLock()
	hooks := append([]AgentWorkReconcileHook(nil), s.reconcileHooks...)
	s.hooksMu.RUnlock()
	if len(hooks) == 0 {
		return
	}
	for _, hook := range hooks {
		if err := hook(ctx); err != nil {
			slog.WarnContext(ctx, "agent_runtime_state.work_reconcile_hook_failed", "error", err)
		}
	}
}

// LocalComputerOnlineHook reacts to every observation of an online Local
// Computer: its hello, each heartbeat, and each change to its Runtimes or
// workspaces. A hook that has nothing left to do must return cheaply, and one
// that could not finish tries again on the next observation. A hook runs
// inside the transaction that records the observation, so its writes commit
// or roll back with it; an error aborts the observation.
type LocalComputerOnlineHook func(ctx context.Context, tx pgx.Tx, computer LocalComputer) error

// OnLocalComputerOnline subscribes a hook to observations of online Computers.
// Register hooks while wiring the application, before serving requests.
func (s *Service) OnLocalComputerOnline(hook LocalComputerOnlineHook) {
	s.onlineHooks = append(s.onlineHooks, hook)
}

// LocalComputerOfflineHook reacts after a Local Computer observation commits
// a non-online status (offline, upgrade_required, or removed). It runs outside
// the runtime-state transaction so downstream recovery state stays consistent
// with committed PostgreSQL state.
type LocalComputerOfflineHook func(ctx context.Context, computer LocalComputer) error

// OnLocalComputerOffline subscribes a hook invoked when a Computer transitions
// out of online status.
func (s *Service) OnLocalComputerOffline(hook LocalComputerOfflineHook) {
	if s == nil || hook == nil {
		return
	}
	s.hooksMu.Lock()
	s.offlineHooks = append(s.offlineHooks, hook)
	s.hooksMu.Unlock()
}

func (s *Service) notifyLocalComputerOffline(ctx context.Context, computer LocalComputer) {
	if s == nil || computer.Status == "online" || strings.TrimSpace(computer.ComputerID) == "" {
		return
	}
	s.hooksMu.RLock()
	hooks := append([]LocalComputerOfflineHook(nil), s.offlineHooks...)
	s.hooksMu.RUnlock()
	for _, hook := range hooks {
		if err := hook(ctx, computer); err != nil {
			slog.WarnContext(ctx, "agent_runtime_state.computer_offline_hook_failed",
				"computer_id", computer.ComputerID, "status", computer.Status, "error", err)
		}
	}
}

func (s *Service) runOnlineHooks(ctx context.Context, tx pgx.Tx, row store.RuntimeLocalComputer) error {
	if len(s.onlineHooks) == 0 || row.Status != "online" {
		return nil
	}
	computer, err := localComputerFromRow(row)
	if err != nil {
		return err
	}
	for _, hook := range s.onlineHooks {
		if err := hook(ctx, tx, computer); err != nil {
			return err
		}
	}
	return nil
}

// New returns a Service backed by pool.
func New(pool *pgxpool.Pool) *Service {
	lifecycleCtx, lifecycleCancel := context.WithCancel(context.Background())
	return &Service{
		pool:            pool,
		lifecycleCtx:    lifecycleCtx,
		lifecycleCancel: lifecycleCancel,
		closeDone:       make(chan struct{}),
	}
}

// executeEpochTx runs one Runtime write of the current Agent Service epoch.
// The epoch row stays locked until the write commits, so a newly started
// process waits for it and then interrupts what it claimed. An earlier epoch
// is fenced.
func executeEpochTx[T any](
	ctx context.Context,
	service *Service,
	epoch string,
	operation func(context.Context, pgx.Tx, *store.Queries) (T, error),
) (T, error) {
	var zero T
	if service == nil || service.pool == nil || !validEpoch(epoch) {
		return zero, ErrInvalid
	}
	tx, err := service.pool.Begin(ctx)
	if err != nil {
		return zero, err
	}
	defer tx.Rollback(ctx)
	queries := store.New(tx)
	if _, err := queries.LockAgentServiceEpoch(ctx, epoch); err != nil {
		if isNoRows(err) {
			return zero, ErrFenced
		}
		return zero, err
	}
	result, err := operation(ctx, tx, queries)
	if err != nil {
		return zero, err
	}
	if err := tx.Commit(ctx); err != nil {
		return zero, err
	}
	return result, nil
}

// executeTx runs one Runtime state change that no epoch owns.
func executeTx[T any](
	ctx context.Context,
	service *Service,
	operation func(context.Context, pgx.Tx, *store.Queries) (T, error),
) (T, error) {
	var zero T
	if service == nil || service.pool == nil {
		return zero, ErrInvalid
	}
	tx, err := service.pool.Begin(ctx)
	if err != nil {
		return zero, err
	}
	defer tx.Rollback(ctx)
	result, err := operation(ctx, tx, store.New(tx))
	if err != nil {
		return zero, err
	}
	if err := tx.Commit(ctx); err != nil {
		return zero, err
	}
	return result, nil
}

func validEpoch(epoch string) bool {
	return strings.TrimSpace(epoch) != "" && len(epoch) <= 256
}

func canonicalJSON(value any) ([]byte, error) {
	encoded, err := json.Marshal(value)
	if err != nil {
		return nil, err
	}
	decoder := json.NewDecoder(bytes.NewReader(encoded))
	decoder.UseNumber()
	var decoded any
	if err := decoder.Decode(&decoded); err != nil {
		return nil, err
	}
	if decoder.More() {
		return nil, ErrInvalid
	}
	return json.Marshal(decoded)
}

func hashJSON(value json.RawMessage) ([]byte, error) {
	canonical, err := canonicalJSON(value)
	if err != nil {
		return nil, ErrInvalid
	}
	digest := sha256.Sum256(canonical)
	return digest[:], nil
}

func optionalText(value string) pgtype.Text {
	return pgtype.Text{String: value, Valid: value != ""}
}

func sameOptionalText(left, right pgtype.Text) bool {
	return left.Valid == right.Valid && (!left.Valid || left.String == right.String)
}

// contextRecord is the Context columns Runtime authority reads. Every query
// that reads Contexts selects exactly these, never the Runtime Session.
type contextRecord = store.GetAgentExecutionContextRow

// requireContextAuthority checks the identity a locked Context still holds:
// a Room-bound Meta Context needs its active Room membership epoch.
func requireContextAuthority(ctx context.Context, queries *store.Queries, row contextRecord) error {
	if !row.RoomID.Valid {
		return nil
	}
	if !row.MembershipEpochID.Valid {
		return ErrFenced
	}
	authorized, err := queries.IsAgentExecutionContextRoomAuthorized(ctx, store.IsAgentExecutionContextRoomAuthorizedParams{
		TenantID: row.TenantID, RoomID: row.RoomID.String,
		AgentActorID: row.AgentActorID, MembershipEpochID: row.MembershipEpochID.String,
	})
	if err != nil {
		return err
	}
	if !authorized {
		return ErrFenced
	}
	return nil
}

func isNoRows(err error) bool {
	return errors.Is(err, pgx.ErrNoRows)
}
