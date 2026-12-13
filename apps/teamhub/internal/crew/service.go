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
	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/workitem"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type ownerDiagOrderState struct {
	nextSeq         uint64
	maxCommittedSeq uint64
	recentByID      map[string]uint64
}

// Service orchestrates private Another Me crew diagnosis, dry-run simulation,
// human-confirmed apply/undo, proactive checks, runtime routing, and review comparisons.
type Service struct {
	pool           *pgxpool.Pool
	workItems      *workitem.Service
	diagnoser      Diagnoser
	logger         *slog.Logger
	now            func() time.Time
	diagOrderMu    sync.Mutex
	diagOrderState map[string]*ownerDiagOrderState
}

// New builds a Crew Service backed by PostgreSQL, Work Items, and a Diagnoser.
func New(pool *pgxpool.Pool, workItems *workitem.Service, diagnoser Diagnoser, logger *slog.Logger) *Service {
	if logger == nil {
		logger = slog.Default()
	}
	return &Service{
		pool:           pool,
		workItems:      workItems,
		diagnoser:      diagnoser,
		logger:         logger,
		now:            time.Now,
		diagOrderState: make(map[string]*ownerDiagOrderState),
	}
}

func diagOrderKey(tenantID, ownerActorID string) string {
	return tenantID + "\x00" + ownerActorID
}

func (s *Service) beginManualDiagnosis(tenantID, ownerActorID string) uint64 {
	s.diagOrderMu.Lock()
	defer s.diagOrderMu.Unlock()
	if s.diagOrderState == nil {
		s.diagOrderState = make(map[string]*ownerDiagOrderState)
	}
	key := diagOrderKey(tenantID, ownerActorID)
	st := s.diagOrderState[key]
	if st == nil {
		st = &ownerDiagOrderState{recentByID: make(map[string]uint64)}
		s.diagOrderState[key] = st
	}
	st.nextSeq++
	return st.nextSeq
}

func (s *Service) checkManualDiagnosisOrdering(tenantID, ownerActorID string, reqSeq uint64, baselineIDs map[string]struct{}, liveSugs []store.CrewSuggestion) error {
	s.diagOrderMu.Lock()
	defer s.diagOrderMu.Unlock()
	st := s.diagOrderState[diagOrderKey(tenantID, ownerActorID)]
	if st != nil && st.maxCommittedSeq > reqSeq {
		return wrapConflict(ErrSuggestionStale, "a newer diagnosis completed while this diagnosis was running; rerun diagnosis")
	}
	for _, row := range liveSugs {
		if row.Origin == string(httpapi.CrewSuggestionOriginProactive) {
			continue
		}
		if _, seenAtStart := baselineIDs[row.ID]; seenAtStart {
			continue
		}
		// Allow superseding an older in-process request that started earlier and committed while we ran,
		// but reject if a newer or external diagnosis committed while this request was in flight.
		if st != nil {
			if committedSeq, ok := st.recentByID[row.ID]; ok && committedSeq < reqSeq {
				continue
			}
		}
		return wrapConflict(ErrSuggestionStale, "a newer diagnosis completed while this diagnosis was running; rerun diagnosis")
	}
	return nil
}

func (s *Service) trackInFlightManualSuggestion(tenantID, ownerActorID string, reqSeq uint64, suggestionID string) {
	s.diagOrderMu.Lock()
	defer s.diagOrderMu.Unlock()
	if s.diagOrderState == nil {
		s.diagOrderState = make(map[string]*ownerDiagOrderState)
	}
	key := diagOrderKey(tenantID, ownerActorID)
	st := s.diagOrderState[key]
	if st == nil {
		st = &ownerDiagOrderState{recentByID: make(map[string]uint64)}
		s.diagOrderState[key] = st
	}
	st.recentByID[suggestionID] = reqSeq
}

func (s *Service) clearInFlightManualSuggestion(tenantID, ownerActorID, suggestionID string) {
	s.diagOrderMu.Lock()
	defer s.diagOrderMu.Unlock()
	if st := s.diagOrderState[diagOrderKey(tenantID, ownerActorID)]; st != nil {
		delete(st.recentByID, suggestionID)
	}
}

func (s *Service) recordCommittedManualDiagnosis(tenantID, ownerActorID string, reqSeq uint64, suggestionID string) {
	s.diagOrderMu.Lock()
	defer s.diagOrderMu.Unlock()
	if s.diagOrderState == nil {
		s.diagOrderState = make(map[string]*ownerDiagOrderState)
	}
	key := diagOrderKey(tenantID, ownerActorID)
	st := s.diagOrderState[key]
	if st == nil {
		st = &ownerDiagOrderState{recentByID: make(map[string]uint64)}
		s.diagOrderState[key] = st
	}
	if reqSeq > st.maxCommittedSeq {
		st.maxCommittedSeq = reqSeq
	}
	st.recentByID[suggestionID] = reqSeq
	if len(st.recentByID) > 32 {
		var oldestID string
		var oldestSeq uint64
		for id, seq := range st.recentByID {
			if oldestID == "" || seq < oldestSeq {
				oldestID = id
				oldestSeq = seq
			}
		}
		delete(st.recentByID, oldestID)
	}
}

// SetClock overrides the service clock for deterministic testing.
func (s *Service) SetClock(fn func() time.Time) {
	if fn != nil {
		s.now = fn
	}
}

func (s *Service) clockNow() time.Time {
	if s != nil && s.now != nil {
		return s.now().UTC()
	}
	return time.Now().UTC()
}

// GetOverviewForOwner returns the authoritative private crew overview for (tenantID, ownerActorID).
func (s *Service) GetOverviewForOwner(ctx context.Context, tenantID, ownerActorID string) (httpapi.CrewOverview, error) {
	queries := store.New(s.pool)
	if err := queries.EnsureCrewOwnerState(ctx, store.EnsureCrewOwnerStateParams{
		TenantID: tenantID, OwnerActorID: ownerActorID,
	}); err != nil {
		return httpapi.CrewOverview{}, err
	}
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
	sugRows, err := queries.ListCrewSuggestionsByOwner(ctx, store.ListCrewSuggestionsByOwnerParams{
		TenantID: tenantID, OwnerActorID: ownerActorID,
	})
	if err != nil {
		return httpapi.CrewOverview{}, err
	}
	var activeSuggestion *httpapi.CrewSuggestion
	recentSuggestions := make([]httpapi.CrewSuggestion, 0, len(sugRows))
	for _, row := range sugRows {
		sug, decErr := decodeSuggestionRow(row, ownerState.StateVersion, helperMap, now)
		if decErr != nil {
			continue
		}
		markSuggestionStaleFromScenarios(&sug, groups, scenarios, helperMap)
		if activeSuggestion == nil && sug.Status == httpapi.CrewSuggestionStatusProposed {
			cp := sug
			activeSuggestion = &cp
		}
		recentSuggestions = append(recentSuggestions, sug)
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
	lens := httpapi.CrewTemplateLensAuto
	if req.TemplateLens != nil {
		if !validTemplateLens(*req.TemplateLens) {
			return httpapi.CrewDiagnoseResponse{}, ErrInvalid
		}
		lens = *req.TemplateLens
	}
	windowDays := DefaultWindowDays
	if req.WindowDays != nil {
		if *req.WindowDays < MinWindowDays || *req.WindowDays > MaxWindowDays {
			return httpapi.CrewDiagnoseResponse{}, ErrInvalid
		}
		windowDays = *req.WindowDays
	}
	focusAreas, err := normalizeFocusAreas(req.FocusAreas)
	if err != nil {
		return httpapi.CrewDiagnoseResponse{}, err
	}
	focusPrompt := ""
	if req.FocusPrompt != nil {
		focusPrompt = strings.TrimSpace(*req.FocusPrompt)
		if len([]rune(focusPrompt)) > 400 {
			return httpapi.CrewDiagnoseResponse{}, ErrInvalid
		}
	}
	if s.diagnoser == nil {
		return httpapi.CrewDiagnoseResponse{}, ErrModelUnconfigured
	}

	queries := store.New(s.pool)
	if err := queries.EnsureCrewOwnerState(ctx, store.EnsureCrewOwnerStateParams{
		TenantID: tenantID, OwnerActorID: ownerActorID,
	}); err != nil {
		return httpapi.CrewDiagnoseResponse{}, err
	}
	ownerState, err := getOwnerState(ctx, queries, tenantID, ownerActorID)
	if err != nil {
		return httpapi.CrewDiagnoseResponse{}, err
	}
	reqSeq := s.beginManualDiagnosis(tenantID, ownerActorID)
	baselineRows, err := listOwnerSuggestions(ctx, queries, tenantID, ownerActorID)
	if err != nil {
		return httpapi.CrewDiagnoseResponse{}, err
	}
	baselineSugIDs := make(map[string]struct{}, len(baselineRows))
	for _, row := range baselineRows {
		if row.Origin != string(httpapi.CrewSuggestionOriginProactive) {
			baselineSugIDs[row.ID] = struct{}{}
		}
	}
	groups, scenarios, err := loadCrewState(ctx, queries, tenantID, ownerActorID)
	if err != nil {
		return httpapi.CrewDiagnoseResponse{}, err
	}

	now := s.clockNow()
	evidence, err := ExtractEvidence(ctx, queries, tenantID, ownerActorID, windowDays, now)
	if err != nil {
		return httpapi.CrewDiagnoseResponse{}, err
	}

	diagInput := DiagnosisInput{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		TemplateLens: lens,
		FocusAreas:   focusAreas,
		FocusPrompt:  focusPrompt,
		StateVersion: ownerState.StateVersion,
		Groups:       groups,
		Scenarios:    scenarios,
		Preferences:  projectPreferences(ownerState),
		Evidence:     evidence,
	}
	draft, err := s.diagnoser.Diagnose(ctx, diagInput)
	if err != nil {
		return httpapi.CrewDiagnoseResponse{}, err
	}

	// Re-validate even for custom test Diagnosers so safety invariants cannot be bypassed.
	if err := validateDiagnosisDraft(&draft, diagInput); err != nil {
		return httpapi.CrewDiagnoseResponse{}, err
	}

	now = s.clockNow()
	sugID := idgen.New("csug")
	expiresAt := now.Add(DefaultSuggestionTTLHours * time.Hour)
	payloadJSON, err := encodeSuggestionPayload(draft, evidence.Items)
	if err != nil {
		return httpapi.CrewDiagnoseResponse{}, err
	}

	sugRow, liveAllHelpers, err := s.persistValidatedSuggestionTx(ctx, store.InsertCrewSuggestionParams{
		ID:                  sugID,
		TenantID:            tenantID,
		OwnerActorID:        ownerActorID,
		Origin:              string(origin),
		Status:              string(httpapi.CrewSuggestionStatusProposed),
		Verdict:             string(draft.Verdict),
		TemplateLens:        string(lens),
		RecommendedTemplate: string(draft.RecommendedTemplate),
		FocusAreas:          focusAreaStrings(focusAreas),
		MatterKey:           draft.MatterKey,
		EvidenceFingerprint: evidence.EvidenceFingerprint,
		BaseCrewVersion:     ownerState.StateVersion,
		ModelUsed:           draft.ModelUsed,
		PayloadJson:         payloadJSON,
		ExpiresAt:           pgtype.Timestamptz{Time: expiresAt, Valid: true},
	}, ownerState.StateVersion, reqSeq, baselineSugIDs, focusAreas, draft)
	if err != nil {
		return httpapi.CrewDiagnoseResponse{}, err
	}

	model, err := decodeSuggestionRow(sugRow, ownerState.StateVersion, liveAllHelpers, now)
	if err != nil {
		return httpapi.CrewDiagnoseResponse{}, err
	}
	resp := httpapi.CrewDiagnoseResponse{
		Suggestion:       model,
		CrewStateVersion: ownerState.StateVersion,
	}
	if draft.ModelUsed != "" {
		m := draft.ModelUsed
		resp.ModelUsed = &m
	}
	return resp, nil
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
	reqSeq uint64,
	baselineSugIDs map[string]struct{},
	focusAreas []httpapi.CrewLifeWheelArea,
	draft DiagnosisDraft,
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
	liveSugs, err := listOwnerSuggestions(ctx, txQueries, params.TenantID, params.OwnerActorID)
	if err != nil {
		return store.CrewSuggestion{}, nil, err
	}
	if err := s.checkManualDiagnosisOrdering(params.TenantID, params.OwnerActorID, reqSeq, baselineSugIDs, liveSugs); err != nil {
		return store.CrewSuggestion{}, nil, err
	}
	liveAllHelpers, err := revalidateDraftOperationsInTx(ctx, txQueries, params.TenantID, params.OwnerActorID, focusAreas, draft)
	if err != nil {
		return store.CrewSuggestion{}, nil, err
	}
	sugRow, err := insertAndSupersedeSuggestionInTx(ctx, txQueries, params)
	if err != nil {
		return store.CrewSuggestion{}, nil, err
	}
	// Register (suggestionID -> reqSeq) before releasing the PostgreSQL owner lock on commit
	// so any waiter unblocked by tx.Commit immediately observes this request's sequence number.
	s.trackInFlightManualSuggestion(params.TenantID, params.OwnerActorID, reqSeq, sugRow.ID)
	if err := tx.Commit(ctx); err != nil {
		s.clearInFlightManualSuggestion(params.TenantID, params.OwnerActorID, sugRow.ID)
		return store.CrewSuggestion{}, nil, err
	}
	s.recordCommittedManualDiagnosis(params.TenantID, params.OwnerActorID, reqSeq, sugRow.ID)
	return sugRow, liveAllHelpers, nil
}

// DryRunForOwner rehearses a sample request against current vs previewed selected operations
// strictly in memory without creating tasks, sending messages, or waking agents.
func (s *Service) DryRunForOwner(
	ctx context.Context,
	tenantID, ownerActorID string,
	req httpapi.CrewDryRunRequest,
) (httpapi.CrewDryRunResponse, error) {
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
		targetScenarioKey = strings.TrimSpace(*req.ScenarioKey)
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
