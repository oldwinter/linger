package crew

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/workitem"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

// Service orchestrates private Another Me crew diagnosis, dry-run simulation,
// human-confirmed apply/undo, proactive checks, runtime routing, and review comparisons.
type Service struct {
	pool            *pgxpool.Pool
	workItems       *workitem.Service
	diagnoser       Diagnoser
	logger          *slog.Logger
	now             func() time.Time
	customClock     bool
	lifecycleMu     sync.Mutex
	lifecycleCtx    context.Context
	lifecycleCancel context.CancelFunc
	jobsMu          sync.Mutex
	closed          bool
	diagnosisJobs   map[diagnosisOwnerKey]*diagnosisJobRecord
	jobsWG          sync.WaitGroup
	jobRetentionTTL time.Duration
	jobHardTimeout  time.Duration
	maxActiveJobs   int
	pruneTimer      *time.Timer
	detachSyncJobs  bool
}

// New builds a Crew Service backed by PostgreSQL, Work Items, and a Diagnoser.
func New(pool *pgxpool.Pool, workItems *workitem.Service, diagnoser Diagnoser, logger *slog.Logger) *Service {
	if logger == nil {
		logger = slog.Default()
	}
	lifecycleCtx, lifecycleCancel := context.WithCancel(context.Background())
	return &Service{
		pool:            pool,
		workItems:       workItems,
		diagnoser:       diagnoser,
		logger:          logger,
		now:             time.Now,
		lifecycleCtx:    lifecycleCtx,
		lifecycleCancel: lifecycleCancel,
		diagnosisJobs:   make(map[diagnosisOwnerKey]*diagnosisJobRecord),
		jobRetentionTTL: defaultDiagnosisJobRetentionTTL,
		jobHardTimeout:  defaultDiagnosisJobHardTimeout,
		maxActiveJobs:   defaultMaxActiveDiagnosisJobs,
	}
}

// SetParentContext binds background diagnosis jobs to the host server's shutdown context.
func (s *Service) SetParentContext(parent context.Context) {
	if s == nil || parent == nil {
		return
	}
	s.lifecycleMu.Lock()
	oldCancel := s.lifecycleCancel
	s.lifecycleCtx, s.lifecycleCancel = context.WithCancel(parent)
	s.lifecycleMu.Unlock()
	if oldCancel != nil {
		oldCancel()
	}
}

// EnableDetachedSyncDiagnosis decouples synchronous DiagnoseForOwner calls from
// individual HTTP disconnects so closing a dialog never wastes in-flight model work.
func (s *Service) EnableDetachedSyncDiagnosis() {
	if s != nil {
		s.detachSyncJobs = true
	}
}

// SetDiagnosisJobTTL overrides how long terminal diagnosis job snapshots stay readable in memory.
func (s *Service) SetDiagnosisJobTTL(ttl time.Duration) {
	if s != nil && ttl > 0 {
		s.jobsMu.Lock()
		s.jobRetentionTTL = ttl
		s.jobsMu.Unlock()
	}
}

// SetDiagnosisJobTimeout overrides the hard execution timeout for tracked diagnosis jobs.
func (s *Service) SetDiagnosisJobTimeout(timeout time.Duration) {
	if s != nil && timeout > 0 {
		s.jobsMu.Lock()
		s.jobHardTimeout = timeout
		s.jobsMu.Unlock()
	}
}

// SetMaxActiveDiagnosisJobs overrides the maximum number of concurrent running diagnosis jobs.
func (s *Service) SetMaxActiveDiagnosisJobs(limit int) {
	if s != nil && limit > 0 {
		s.jobsMu.Lock()
		s.maxActiveJobs = limit
		s.jobsMu.Unlock()
	}
}

func (s *Service) baseLifecycleContext() context.Context {
	if s == nil {
		return context.Background()
	}
	s.lifecycleMu.Lock()
	ctx := s.lifecycleCtx
	s.lifecycleMu.Unlock()
	if ctx == nil {
		return context.Background()
	}
	return ctx
}

// Close cancels any in-flight background crew diagnosis jobs and waits for them to exit.
func (s *Service) Close() {
	if s == nil {
		return
	}
	s.jobsMu.Lock()
	if s.closed {
		s.jobsMu.Unlock()
		s.jobsWG.Wait()
		return
	}
	s.closed = true
	if s.pruneTimer != nil {
		s.pruneTimer.Stop()
		s.pruneTimer = nil
	}
	var cancels []context.CancelFunc
	for _, rec := range s.diagnosisJobs {
		if rec != nil && rec.job.Status == httpapi.CrewDiagnosisJobStatusRunning && rec.cancel != nil {
			cancels = append(cancels, rec.cancel)
		}
	}
	s.jobsMu.Unlock()

	s.lifecycleMu.Lock()
	cancel := s.lifecycleCancel
	s.lifecycleMu.Unlock()
	if cancel != nil {
		cancel()
	}
	for _, cancelFn := range cancels {
		cancelFn()
	}
	s.jobsWG.Wait()
}

// SetClock overrides the service clock for deterministic testing.
func (s *Service) SetClock(fn func() time.Time) {
	if fn != nil {
		s.now = fn
		s.customClock = true
	}
}

func (s *Service) clockNow() time.Time {
	if s != nil && s.now != nil {
		return s.now().UTC()
	}
	return time.Now().UTC()
}

// snapshotNow returns the authoritative wall-clock timestamp aligned to a committed
// sequence allocation. In production it uses PostgreSQL's clock_timestamp() returned
// atomically by AllocateCrewDiagnosisToken so concurrent hosts share one cluster wall
// clock without letting a post-restore monotonic updated_at expire valid evidence.
// When a test installs a deterministic clock via SetClock, it reads that clock after
// allocation so test clock semantics remain exact.
func (s *Service) snapshotNow(dbNow pgtype.Timestamptz) time.Time {
	if s != nil && s.customClock && s.now != nil {
		return s.now().UTC()
	}
	if dbNow.Valid {
		return dbNow.Time.UTC()
	}
	return s.clockNow()
}

// GetOverviewForOwner returns the authoritative private crew overview for (tenantID, ownerActorID).
func (s *Service) GetOverviewForOwner(ctx context.Context, tenantID, ownerActorID string) (httpapi.CrewOverview, error) {
	queries := store.New(s.pool)
	if err := queries.EnsureCrewOwnerState(ctx, store.EnsureCrewOwnerStateParams{
		TenantID: tenantID, OwnerActorID: ownerActorID,
	}); err != nil {
		return httpapi.CrewOverview{}, err
	}
	// Snapshot the in-memory diagnosis job BEFORE reading PostgreSQL suggestions so a
	// job that commits mid-request can never appear as completed(S2) alongside an older
	// active_suggestion(S1) read earlier.
	diagnosisJob := s.currentDiagnosisJob(tenantID, ownerActorID)

	ownerState, err := getOwnerState(ctx, queries, tenantID, ownerActorID)
	if err != nil {
		return httpapi.CrewOverview{}, err
	}
	helperRows, _, err := loadOwnerHelpers(ctx, queries, tenantID, ownerActorID)
	if err != nil {
		return httpapi.CrewOverview{}, err
	}
	groups, scenarios, err := loadCrewState(ctx, queries, tenantID, ownerActorID)
	if err != nil {
		return httpapi.CrewOverview{}, err
	}

	groupIDsByHelper := make(map[string][]string)
	for _, g := range groups {
		for _, mid := range g.MemberActorIds {
			groupIDsByHelper[mid] = append(groupIDsByHelper[mid], g.Id)
		}
	}
	scenarioIDsByHelper := make(map[string][]string)
	for _, sc := range scenarios {
		seen := map[string]struct{}{}
		if sc.EntryAgentActorId != "" {
			scenarioIDsByHelper[sc.EntryAgentActorId] = append(scenarioIDsByHelper[sc.EntryAgentActorId], sc.Id)
			seen[sc.EntryAgentActorId] = struct{}{}
		}
		for _, r := range sc.Roles {
			if _, ok := seen[r.ActorId]; !ok {
				scenarioIDsByHelper[r.ActorId] = append(scenarioIDsByHelper[r.ActorId], sc.Id)
				seen[r.ActorId] = struct{}{}
			}
		}
	}

	helperMap := make(map[string]HelperRecord, len(helperRows))
	helpers := make([]httpapi.CrewHelperSummary, 0, len(helperRows))
	for _, row := range helperRows {
		helperMap[row.ActorID] = HelperRecord{
			ActorID: row.ActorID, DisplayName: row.DisplayName, Description: row.Description, Status: row.Status, AvatarKey: row.AvatarKey.String,
		}
		status := httpapi.CrewHelperStatusActive
		eligible := true
		if row.Status == "archived" {
			status = httpapi.CrewHelperStatusArchived
			eligible = false
		}
		gIDs := groupIDsByHelper[row.ActorID]
		if gIDs == nil {
			gIDs = []string{}
		}
		sIDs := scenarioIDsByHelper[row.ActorID]
		if sIDs == nil {
			sIDs = []string{}
		}
		item := httpapi.CrewHelperSummary{
			ActorId:         row.ActorID,
			DisplayName:     row.DisplayName,
			Description:     row.Description,
			Status:          status,
			EligibleForCrew: eligible,
			GroupIds:        gIDs,
			ScenarioIds:     sIDs,
		}
		if row.AvatarKey.Valid && row.AvatarKey.String != "" {
			ak := row.AvatarKey.String
			item.AvatarKey = &ak
		}
		helpers = append(helpers, item)
	}

	now := s.clockNow()
	loadSuggestions := func(stateVersion int64) (*httpapi.CrewSuggestion, []httpapi.CrewSuggestion, error) {
		sugRows, listErr := queries.ListCrewSuggestionsByOwner(ctx, store.ListCrewSuggestionsByOwnerParams{
			TenantID: tenantID, OwnerActorID: ownerActorID,
		})
		if listErr != nil {
			return nil, nil, listErr
		}
		var active *httpapi.CrewSuggestion
		recent := make([]httpapi.CrewSuggestion, 0, len(sugRows))
		for _, row := range sugRows {
			sug, decErr := decodeSuggestionRow(row, stateVersion, helperMap, now)
			if decErr != nil {
				continue
			}
			markSuggestionStaleFromScenarios(&sug, groups, scenarios, helperMap)
			if active == nil && sug.Status == httpapi.CrewSuggestionStatusProposed {
				cp := sug
				active = &cp
			}
			recent = append(recent, sug)
		}
		return active, recent, nil
	}
	activeSuggestion, recentSuggestions, err := loadSuggestions(ownerState.StateVersion)
	if err != nil {
		return httpapi.CrewOverview{}, err
	}
	if diagnosisJob != nil &&
		diagnosisJob.Status == httpapi.CrewDiagnosisJobStatusCompleted &&
		diagnosisJob.SuggestionId != nil &&
		*diagnosisJob.SuggestionId != "" {
		targetID := *diagnosisJob.SuggestionId
		found := activeSuggestion != nil && activeSuggestion.Id == targetID
		if !found {
			for _, sug := range recentSuggestions {
				if sug.Id == targetID {
					found = true
					break
				}
			}
		}
		if !found {
			if freshOwner, stateErr := getOwnerState(ctx, queries, tenantID, ownerActorID); stateErr == nil {
				ownerState = freshOwner
			}
			if freshActive, freshRecent, reloadErr := loadSuggestions(ownerState.StateVersion); reloadErr == nil {
				activeSuggestion = freshActive
				recentSuggestions = freshRecent
			}
		}
	}

	revRows, err := queries.ListCrewRevisionsByOwner(ctx, store.ListCrewRevisionsByOwnerParams{
		TenantID: tenantID, OwnerActorID: ownerActorID,
	})
	if err != nil {
		return httpapi.CrewOverview{}, err
	}
	recentRevisions := make([]httpapi.CrewRevisionSummary, 0, len(revRows))
	for _, row := range revRows {
		proj, projErr := s.projectRevisionSummary(ctx, queries, tenantID, ownerActorID, row, ownerState.StateVersion)
		if projErr != nil {
			return httpapi.CrewOverview{}, projErr
		}
		recentRevisions = append(recentRevisions, proj)
	}

	availability := s.resolveAvailability(ctx, queries, tenantID, ownerActorID)
	var anotherMeRoomID *string
	chat, chatErr := queries.GetAnotherMeChat(ctx, store.GetAnotherMeChatParams{
		TenantID: tenantID, HumanActorID: ownerActorID,
	})
	if chatErr != nil && !errors.Is(chatErr, pgx.ErrNoRows) {
		return httpapi.CrewOverview{}, chatErr
	}
	if chatErr == nil && chat.RoomID.Valid && chat.RoomID.String != "" {
		rid := chat.RoomID.String
		anotherMeRoomID = &rid
	}

	return httpapi.CrewOverview{
		CrewStateVersion:  ownerState.StateVersion,
		Availability:      availability,
		Preferences:       projectPreferences(ownerState),
		Templates:         BuiltinTemplates(),
		Helpers:           helpers,
		Groups:            groups,
		Scenarios:         scenarios,
		ActiveSuggestion:  activeSuggestion,
		RecentSuggestions: recentSuggestions,
		RecentRevisions:   recentRevisions,
		AnotherMeRoomId:   anotherMeRoomID,
		DiagnosisJob:      diagnosisJob,
	}, nil
}

// DiagnoseForOwner extracts real private evidence and invokes Another Me's model
// to produce a verified proposal, no-change verdict, or single clarifying question.
func (s *Service) DiagnoseForOwner(
	ctx context.Context,
	tenantID, ownerActorID string,
	origin httpapi.CrewSuggestionOrigin,
	req httpapi.CrewDiagnoseRequest,
) (httpapi.CrewDiagnoseResponse, error) {
	parsed, err := parseDiagnoseRequest(req)
	if err != nil {
		return httpapi.CrewDiagnoseResponse{}, err
	}
	if s.diagnoser == nil {
		return httpapi.CrewDiagnoseResponse{}, ErrModelUnconfigured
	}
	if s.detachSyncJobs {
		return s.waitForDetachedDiagnosisJob(ctx, tenantID, ownerActorID, origin, parsed)
	}
	return s.executeDiagnosisPipeline(ctx, tenantID, ownerActorID, origin, parsed, nil)
}

// revalidateDraftOperationsInTx reloads the latest helpers and crew state inside an owner-locked
// transaction and rejects drafts invalidated by mid-flight helper archival or state drift.
func revalidateDraftOperationsInTx(
	ctx context.Context,
	txQueries *store.Queries,
	tenantID, ownerActorID string,
	focusAreas []httpapi.CrewLifeWheelArea,
	draft DiagnosisDraft,
) (map[string]HelperRecord, error) {
	_, liveAllHelpers, err := loadOwnerHelpers(ctx, txQueries, tenantID, ownerActorID)
	if err != nil {
		return nil, err
	}
	if draft.Verdict != httpapi.CrewVerdictPropose || len(draft.Operations) == 0 {
		return liveAllHelpers, nil
	}
	liveGroups, liveScenarios, err := loadCrewState(ctx, txQueries, tenantID, ownerActorID)
	if err != nil {
		return nil, err
	}
	sug := httpapi.CrewSuggestion{Operations: draft.Operations}
	if len(focusAreas) > 0 {
		areas := append([]httpapi.CrewLifeWheelArea{}, focusAreas...)
		sug.FocusAreas = &areas
	}
	allIDs := make([]string, 0, len(draft.Operations))
	for _, op := range draft.Operations {
		allIDs = append(allIDs, op.OperationId)
	}
	resolved, err := ResolveSelectedOperations(sug, allIDs, nil, liveAllHelpers)
	if err != nil {
		if errors.Is(err, ErrHelperArchived) || errors.Is(err, ErrHelperUnavailable) {
			return nil, err
		}
		return nil, wrapConflict(ErrSuggestionStale, err.Error())
	}
	if err := validateSelectedOperationDependencies(sug, resolved, liveGroups, liveScenarios); err != nil {
		return nil, wrapConflict(ErrSuggestionStale, err.Error())
	}
	if len(focusAreas) > 0 {
		if err := ensureOperationsRespectFocusAreas(resolved, focusAreas, liveGroups, liveScenarios); err != nil {
			return nil, wrapConflict(ErrSuggestionStale, err.Error())
		}
	}
	_, simScenarios := SimulateCrewState(liveGroups, liveScenarios, resolved, liveAllHelpers)
	if err := validateTouchedScenariosActive(resolved, simScenarios, liveAllHelpers); err != nil {
		return nil, err
	}
	// Acquire stable-order FOR SHARE row locks on all referenced helper registrations until TX commit
	// so concurrent archival cannot invalidate the proposal between validation and INSERT.
	if err := lockAndVerifyHelpersInTx(ctx, txQueries, tenantID, ownerActorID, resolved, simScenarios); err != nil {
		return nil, err
	}
	return liveAllHelpers, nil
}

func insertAndSupersedeSuggestionInTx(
	ctx context.Context,
	txQueries *store.Queries,
	params store.InsertCrewSuggestionParams,
) (store.CrewSuggestion, error) {
	sugRow, err := txQueries.InsertCrewSuggestion(ctx, params)
	if err != nil {
		return store.CrewSuggestion{}, err
	}
	if err := txQueries.SupersedeOpenCrewSuggestions(ctx, store.SupersedeOpenCrewSuggestionsParams{
		TenantID: params.TenantID, OwnerActorID: params.OwnerActorID, KeepID: params.ID,
	}); err != nil {
		return store.CrewSuggestion{}, err
	}
	return sugRow, nil
}

func (s *Service) persistValidatedSuggestionTx(
	ctx context.Context,
	params store.InsertCrewSuggestionParams,
	baseStateVersion int64,
	reqSeq int64,
	baselineLegacy map[string]struct{},
	focusAreas []httpapi.CrewLifeWheelArea,
	draft DiagnosisDraft,
	beforeCommit func() error,
	onCommitResult func(committed bool, sugID string),
) (store.CrewSuggestion, map[string]HelperRecord, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return store.CrewSuggestion{}, nil, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	txQueries := store.New(tx)
	liveOwner, err := lockOwnerState(ctx, txQueries, params.TenantID, params.OwnerActorID)
	if err != nil {
		return store.CrewSuggestion{}, nil, err
	}
	if liveOwner.StateVersion != baseStateVersion {
		return store.CrewSuggestion{}, nil, wrapConflict(
			ErrSuggestionStale,
			fmt.Sprintf("crew state changed from version %d to %d during diagnosis; rerun diagnosis", baseStateVersion, liveOwner.StateVersion),
		)
	}
	maxCommittedSeq, err := txQueries.GetMaxCommittedManualDiagnosisSeq(ctx, store.GetMaxCommittedManualDiagnosisSeqParams{
		TenantID:        params.TenantID,
		OwnerActorID:    params.OwnerActorID,
		BaseCrewVersion: baseStateVersion,
	})
	if err != nil {
		return store.CrewSuggestion{}, nil, err
	}
	if reqSeq <= maxCommittedSeq {
		return store.CrewSuggestion{}, nil, wrapConflict(
			ErrSuggestionStale,
			"a newer diagnosis completed while this diagnosis was running; rerun diagnosis",
		)
	}
	liveLegacy, err := txQueries.ListLegacyManualSuggestionIDs(ctx, store.ListLegacyManualSuggestionIDsParams{
		TenantID:        params.TenantID,
		OwnerActorID:    params.OwnerActorID,
		BaseCrewVersion: baseStateVersion,
	})
	if err != nil {
		return store.CrewSuggestion{}, nil, err
	}
	for _, id := range liveLegacy {
		if _, existedAtStart := baselineLegacy[id]; !existedAtStart {
			return store.CrewSuggestion{}, nil, wrapConflict(
				ErrSuggestionStale,
				"a newer diagnosis completed while this diagnosis was running; rerun diagnosis",
			)
		}
	}
	liveAllHelpers, err := revalidateDraftOperationsInTx(ctx, txQueries, params.TenantID, params.OwnerActorID, focusAreas, draft)
	if err != nil {
		return store.CrewSuggestion{}, nil, err
	}
	sugRow, err := insertAndSupersedeSuggestionInTx(ctx, txQueries, params)
	if err != nil {
		return store.CrewSuggestion{}, nil, err
	}
	if beforeCommit != nil {
		if err := beforeCommit(); err != nil {
			return store.CrewSuggestion{}, nil, err
		}
		committed := false
		defer func() {
			if onCommitResult != nil {
				onCommitResult(committed, sugRow.ID)
			}
		}()
		if err := tx.Commit(ctx); err != nil {
			return store.CrewSuggestion{}, nil, err
		}
		committed = true
		return sugRow, liveAllHelpers, nil
	}
	if err := tx.Commit(ctx); err != nil {
		return store.CrewSuggestion{}, nil, err
	}
	return sugRow, liveAllHelpers, nil
}

// DryRunForOwner rehearses a sample request against current vs previewed selected operations
// strictly in memory without creating tasks, sending messages, or waking agents.
func (s *Service) DryRunForOwner(
	ctx context.Context,
	tenantID, ownerActorID string,
	req httpapi.CrewDryRunRequest,
) (httpapi.CrewDryRunResponse, error) {
	if hasDisallowedControlOrInvalidUTF8(req.SampleRequest, true) {
		return httpapi.CrewDryRunResponse{}, ErrInvalid
	}
	sample := strings.TrimSpace(req.SampleRequest)
	if sample == "" || len([]rune(sample)) > 500 {
		return httpapi.CrewDryRunResponse{}, ErrInvalid
	}
	activeFocusAreas, err := normalizeFocusAreas(req.FocusAreas)
	if err != nil {
		return httpapi.CrewDryRunResponse{}, err
	}
	queries := store.New(s.pool)
	if err := queries.EnsureCrewOwnerState(ctx, store.EnsureCrewOwnerStateParams{
		TenantID: tenantID, OwnerActorID: ownerActorID,
	}); err != nil {
		return httpapi.CrewDryRunResponse{}, err
	}
	ownerState, err := getOwnerState(ctx, queries, tenantID, ownerActorID)
	if err != nil {
		return httpapi.CrewDryRunResponse{}, err
	}
	_, helpers, err := loadOwnerHelpers(ctx, queries, tenantID, ownerActorID)
	if err != nil {
		return httpapi.CrewDryRunResponse{}, err
	}
	currentGroups, currentScenarios, err := loadCrewState(ctx, queries, tenantID, ownerActorID)
	if err != nil {
		return httpapi.CrewDryRunResponse{}, err
	}

	targetScenarioKey := ""
	if req.ScenarioKey != nil {
		if hasDisallowedControlOrInvalidUTF8(*req.ScenarioKey, false) {
			return httpapi.CrewDryRunResponse{}, ErrInvalid
		}
		targetScenarioKey = strings.TrimSpace(*req.ScenarioKey)
		if len([]rune(targetScenarioKey)) > maxCrewKeyRunes {
			return httpapi.CrewDryRunResponse{}, ErrInvalid
		}
	}

	afterGroups := currentGroups
	afterScenarios := currentScenarios

	if req.SuggestionId != nil && strings.TrimSpace(*req.SuggestionId) != "" {
		owned := scopeOwner(queries, tenantID, ownerActorID)
		sugRow, err := owned.suggestion(ctx, strings.TrimSpace(*req.SuggestionId))
		if errors.Is(err, pgx.ErrNoRows) {
			return httpapi.CrewDryRunResponse{}, ErrSuggestionNotFound
		}
		if err != nil {
			return httpapi.CrewDryRunResponse{}, err
		}
		now := s.clockNow()
		if now.After(sugRow.ExpiresAt.Time) {
			return httpapi.CrewDryRunResponse{}, ErrSuggestionExpired
		}
		if sugRow.Status != string(httpapi.CrewSuggestionStatusProposed) && sugRow.Status != string(httpapi.CrewSuggestionStatusSnoozed) {
			return httpapi.CrewDryRunResponse{}, wrapConflict(ErrSuggestionStale, sugRow.Status)
		}
		if sugRow.BaseCrewVersion != ownerState.StateVersion {
			return httpapi.CrewDryRunResponse{}, wrapConflict(ErrSuggestionStale, fmt.Sprintf("suggestion was generated at crew version %d, current version is %d; run a fresh diagnosis", sugRow.BaseCrewVersion, ownerState.StateVersion))
		}
		sug, err := decodeSuggestionRow(sugRow, ownerState.StateVersion, helpers, now)
		if err != nil {
			return httpapi.CrewDryRunResponse{}, err
		}
		if len(activeFocusAreas) == 0 && sug.FocusAreas != nil {
			activeFocusAreas = append([]httpapi.CrewLifeWheelArea{}, *sug.FocusAreas...)
		}
		var selectedIDs []string
		if req.SelectedOperationIds != nil {
			selectedIDs = *req.SelectedOperationIds
		} else {
			for _, op := range sug.Operations {
				if len(activeFocusAreas) > 0 && (op.Payload.FocusArea == nil || !slices.Contains(activeFocusAreas, *op.Payload.FocusArea)) {
					continue
				}
				selectedIDs = append(selectedIDs, op.OperationId)
			}
		}
		if len(selectedIDs) > 0 {
			var overrides []httpapi.CrewOperationOverride
			if req.OperationOverrides != nil {
				overrides = *req.OperationOverrides
			}
			resolved, err := ResolveSelectedOperations(sug, selectedIDs, overrides, helpers)
			if err != nil {
				return httpapi.CrewDryRunResponse{}, err
			}
			if err := validateSelectedOperationDependencies(sug, resolved, currentGroups, currentScenarios); err != nil {
				return httpapi.CrewDryRunResponse{}, err
			}
			if len(activeFocusAreas) > 0 {
				if err := ensureOperationsRespectFocusAreas(resolved, activeFocusAreas, currentGroups, currentScenarios); err != nil {
					return httpapi.CrewDryRunResponse{}, err
				}
			}
			if targetScenarioKey == "" {
				for _, r := range resolved {
					if sk := derefStr(r.Operation.Payload.ScenarioKey); sk != "" {
						targetScenarioKey = sk
						break
					}
				}
			}
			afterGroups, afterScenarios = SimulateCrewState(currentGroups, currentScenarios, resolved, helpers)
			if err := validateTouchedScenariosActive(resolved, afterScenarios, helpers); err != nil {
				return httpapi.CrewDryRunResponse{}, err
			}
		}
	}

	if targetScenarioKey != "" && len(activeFocusAreas) > 0 {
		for _, sc := range currentScenarios {
			if sc.ScenarioKey == targetScenarioKey && (sc.FocusArea == nil || !slices.Contains(activeFocusAreas, *sc.FocusArea)) {
				return httpapi.CrewDryRunResponse{}, ErrInvalid
			}
		}
	}

	beforeGroups, beforeScenarios := filterCrewStateForPreview(currentGroups, currentScenarios, activeFocusAreas, targetScenarioKey)
	afterPreviewGroups, afterPreviewScenarios := filterCrewStateForPreview(afterGroups, afterScenarios, activeFocusAreas, targetScenarioKey)
	beforeRoute := BuildRoutePreview(beforeGroups, beforeScenarios, targetScenarioKey, helpers)
	afterRoute := BuildRoutePreview(afterPreviewGroups, afterPreviewScenarios, targetScenarioKey, helpers)

	resp := httpapi.CrewDryRunResponse{
		Dispatched:                  false,
		SampleRequest:               sample,
		BeforeRoute:                 beforeRoute,
		AfterRoute:                  afterRoute,
		SingleHelperDirectPreserved: true,
		UnchangedGuarantees:         DefaultUnchangedGuarantees(),
	}
	if len(activeFocusAreas) > 0 {
		areas := append([]httpapi.CrewLifeWheelArea{}, activeFocusAreas...)
		resp.FocusAreas = &areas
	}
	return resp, nil
}

// ActOnSuggestion snoozes, permanently dismisses, or reopens a suggestion while persisting suppression state.
func (s *Service) ActOnSuggestion(
	ctx context.Context,
	tenantID, ownerActorID, suggestionID string,
	req httpapi.CrewSuggestionActionRequest,
) (httpapi.CrewSuggestionActionResponse, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return httpapi.CrewSuggestionActionResponse{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	queries := store.New(tx)

	if err := queries.EnsureCrewOwnerState(ctx, store.EnsureCrewOwnerStateParams{
		TenantID: tenantID, OwnerActorID: ownerActorID,
	}); err != nil {
		return httpapi.CrewSuggestionActionResponse{}, err
	}
	ownerState, err := lockOwnerState(ctx, queries, tenantID, ownerActorID)
	if err != nil {
		return httpapi.CrewSuggestionActionResponse{}, err
	}
	owned := scopeOwner(queries, tenantID, ownerActorID)
	sugRow, err := owned.suggestion(ctx, suggestionID)
	if errors.Is(err, pgx.ErrNoRows) {
		return httpapi.CrewSuggestionActionResponse{}, ErrSuggestionNotFound
	}
	if err != nil {
		return httpapi.CrewSuggestionActionResponse{}, err
	}

	now := s.clockNow()
	reason := ""
	if req.Reason != nil {
		if hasDisallowedControlOrInvalidUTF8(*req.Reason, true) {
			return httpapi.CrewSuggestionActionResponse{}, ErrInvalid
		}
		reason = clipRunes(*req.Reason, 240)
	}

	var updatedSug store.CrewSuggestion
	switch req.Action {
	case httpapi.CrewSuggestionActionSnooze:
		if sugRow.Status == string(httpapi.CrewSuggestionStatusApplied) {
			return httpapi.CrewSuggestionActionResponse{}, ErrSuggestionStale
		}
		hours := DefaultSnoozeHours
		if req.SnoozeHours != nil {
			if *req.SnoozeHours < 1 || *req.SnoozeHours > 720 {
				return httpapi.CrewSuggestionActionResponse{}, ErrInvalid
			}
			hours = *req.SnoozeHours
		}
		until := now.Add(time.Duration(hours) * time.Hour)
		updatedSug, err = queries.UpdateCrewSuggestionStatus(ctx, store.UpdateCrewSuggestionStatusParams{
			ID:           suggestionID,
			TenantID:     tenantID,
			OwnerActorID: ownerActorID,
			Status:       string(httpapi.CrewSuggestionStatusSnoozed),
			SnoozedUntil: pgtype.Timestamptz{Time: until, Valid: true},
		})
		if err != nil {
			return httpapi.CrewSuggestionActionResponse{}, err
		}
		if err := queries.UpsertCrewSuppression(ctx, store.UpsertCrewSuppressionParams{
			TenantID:            tenantID,
			OwnerActorID:        ownerActorID,
			MatterKey:           sugRow.MatterKey,
			Scope:               "snooze",
			EvidenceFingerprint: sugRow.EvidenceFingerprint,
			Reason:              reason,
			UntilAt:             pgtype.Timestamptz{Time: until, Valid: true},
		}); err != nil {
			return httpapi.CrewSuggestionActionResponse{}, err
		}

	case httpapi.CrewSuggestionActionDismiss:
		if sugRow.Status == string(httpapi.CrewSuggestionStatusApplied) {
			return httpapi.CrewSuggestionActionResponse{}, ErrSuggestionStale
		}
		updatedSug, err = queries.UpdateCrewSuggestionStatus(ctx, store.UpdateCrewSuggestionStatusParams{
			ID:           suggestionID,
			TenantID:     tenantID,
			OwnerActorID: ownerActorID,
			Status:       string(httpapi.CrewSuggestionStatusDismissed),
		})
		if err != nil {
			return httpapi.CrewSuggestionActionResponse{}, err
		}
		if err := queries.UpsertCrewSuppression(ctx, store.UpsertCrewSuppressionParams{
			TenantID:            tenantID,
			OwnerActorID:        ownerActorID,
			MatterKey:           sugRow.MatterKey,
			Scope:               "permanent",
			EvidenceFingerprint: sugRow.EvidenceFingerprint,
			Reason:              reason,
		}); err != nil {
			return httpapi.CrewSuggestionActionResponse{}, err
		}
		declined := appendUniqueBounded(ownerState.DeclinedMatterKeys, sugRow.MatterKey, 50)
		proactiveEnabled := ownerState.ProactiveEnabled
		if req.SuppressScope != nil && *req.SuppressScope == httpapi.CrewSuppressScopeAllProactive {
			proactiveEnabled = false
		}
		ownerState, err = owned.updatePrefs(
			ctx,
			proactiveEnabled,
			ownerState.SnoozedUntil,
			nonNilStrings(ownerState.PreferredTemplates),
			declined,
		)
		if err != nil {
			return httpapi.CrewSuggestionActionResponse{}, err
		}

	case httpapi.CrewSuggestionActionReopen:
		if sugRow.Status != string(httpapi.CrewSuggestionStatusSnoozed) {
			return httpapi.CrewSuggestionActionResponse{}, ErrSuggestionStale
		}
		if now.After(sugRow.ExpiresAt.Time) {
			return httpapi.CrewSuggestionActionResponse{}, ErrSuggestionExpired
		}
		if sugRow.BaseCrewVersion != ownerState.StateVersion {
			return httpapi.CrewSuggestionActionResponse{}, wrapConflict(ErrSuggestionStale, fmt.Sprintf("suggestion was generated at crew version %d, current version is %d; run a fresh diagnosis", sugRow.BaseCrewVersion, ownerState.StateVersion))
		}
		updatedSug, err = queries.UpdateCrewSuggestionStatus(ctx, store.UpdateCrewSuggestionStatusParams{
			ID:           suggestionID,
			TenantID:     tenantID,
			OwnerActorID: ownerActorID,
			Status:       string(httpapi.CrewSuggestionStatusProposed),
		})
		if err != nil {
			return httpapi.CrewSuggestionActionResponse{}, err
		}
		if err := queries.DeleteCrewSuppression(ctx, store.DeleteCrewSuppressionParams{
			TenantID: tenantID, OwnerActorID: ownerActorID, MatterKey: sugRow.MatterKey,
		}); err != nil {
			return httpapi.CrewSuggestionActionResponse{}, err
		}
	default:
		return httpapi.CrewSuggestionActionResponse{}, ErrInvalid
	}

	if err := tx.Commit(ctx); err != nil {
		return httpapi.CrewSuggestionActionResponse{}, err
	}
	sugModel, err := decodeSuggestionRow(updatedSug, ownerState.StateVersion, nil, now)
	if err != nil {
		return httpapi.CrewSuggestionActionResponse{}, err
	}
	return httpapi.CrewSuggestionActionResponse{
		Suggestion:  sugModel,
		Preferences: projectPreferences(ownerState),
	}, nil
}

// UpdatePreferences updates proactive opt-in, snooze state, preferred templates, and cleared suppressions.
func (s *Service) UpdatePreferences(
	ctx context.Context,
	tenantID, ownerActorID string,
	req httpapi.CrewPreferencesUpdateRequest,
) (httpapi.CrewPreferences, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return httpapi.CrewPreferences{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	queries := store.New(tx)

	if err := queries.EnsureCrewOwnerState(ctx, store.EnsureCrewOwnerStateParams{
		TenantID: tenantID, OwnerActorID: ownerActorID,
	}); err != nil {
		return httpapi.CrewPreferences{}, err
	}
	state, err := lockOwnerState(ctx, queries, tenantID, ownerActorID)
	if err != nil {
		return httpapi.CrewPreferences{}, err
	}

	proactiveEnabled := state.ProactiveEnabled
	if req.ProactiveEnabled != nil {
		proactiveEnabled = *req.ProactiveEnabled
	}
	snoozedUntil := state.SnoozedUntil
	if req.ClearSnooze != nil && *req.ClearSnooze {
		snoozedUntil = pgtype.Timestamptz{}
	} else if req.SnoozeUntil != nil {
		snoozedUntil = pgtype.Timestamptz{Time: req.SnoozeUntil.UTC(), Valid: true}
	}
	preferred := nonNilStrings(state.PreferredTemplates)
	if req.PreferredTemplates != nil {
		if len(*req.PreferredTemplates) > MaxPreferredTemplates {
			return httpapi.CrewPreferences{}, ErrInvalid
		}
		next := make([]string, 0, len(*req.PreferredTemplates))
		for _, tpl := range *req.PreferredTemplates {
			if !validTemplateKind(tpl) {
				return httpapi.CrewPreferences{}, ErrInvalid
			}
			if !slices.Contains(next, string(tpl)) {
				next = append(next, string(tpl))
			}
		}
		preferred = next
	}
	declined := nonNilStrings(state.DeclinedMatterKeys)
	if req.ClearDeclinedMatterKeys != nil {
		toClear := make(map[string]struct{}, len(*req.ClearDeclinedMatterKeys))
		for _, key := range *req.ClearDeclinedMatterKeys {
			k := strings.TrimSpace(key)
			if k != "" {
				toClear[k] = struct{}{}
				if err := queries.DeleteCrewSuppression(ctx, store.DeleteCrewSuppressionParams{
					TenantID: tenantID, OwnerActorID: ownerActorID, MatterKey: k,
				}); err != nil {
					return httpapi.CrewPreferences{}, err
				}
			}
		}
		filtered := make([]string, 0, len(declined))
		for _, k := range declined {
			if _, drop := toClear[k]; !drop {
				filtered = append(filtered, k)
			}
		}
		declined = filtered
	}

	owned := scopeOwner(queries, tenantID, ownerActorID)
	updated, err := owned.updatePrefs(ctx, proactiveEnabled, snoozedUntil, preferred, declined)
	if err != nil {
		return httpapi.CrewPreferences{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return httpapi.CrewPreferences{}, err
	}
	return projectPreferences(updated), nil
}
