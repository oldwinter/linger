package crew

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"sort"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

// groupSnapshot captures one crew group's exact state for conflict-safe undo.
type groupSnapshot struct {
	Exists         bool     `json:"exists"`
	ID             string   `json:"id,omitempty"`
	GroupKey       string   `json:"group_key"`
	Name           string   `json:"name,omitempty"`
	TemplateKind   string   `json:"template_kind,omitempty"`
	PurposeSlot    string   `json:"purpose_slot,omitempty"`
	FocusArea      string   `json:"focus_area,omitempty"`
	MemberActorIDs []string `json:"member_actor_ids,omitempty"`
}

// scenarioRoleSnapshot captures one scenario role's exact state for conflict-safe undo.
type scenarioRoleSnapshot struct {
	ActorID          string  `json:"actor_id"`
	RoleKind         string  `json:"role_kind"`
	Responsibility   string  `json:"responsibility"`
	HandoffToActorID *string `json:"handoff_to_actor_id,omitempty"`
	HandoffMode      string  `json:"handoff_mode"`
	Ordinal          int     `json:"ordinal"`
}

// scenarioSnapshot captures one crew scenario's exact state for conflict-safe undo.
type scenarioSnapshot struct {
	Exists            bool                   `json:"exists"`
	ID                string                 `json:"id,omitempty"`
	ScenarioKey       string                 `json:"scenario_key"`
	Name              string                 `json:"name,omitempty"`
	TemplateKind      string                 `json:"template_kind,omitempty"`
	FocusArea         string                 `json:"focus_area,omitempty"`
	GroupID           *string                `json:"group_id,omitempty"`
	EntryAgentActorID string                 `json:"entry_agent_actor_id,omitempty"`
	ActiveRevisionID  *string                `json:"active_revision_id,omitempty"`
	Roles             []scenarioRoleSnapshot `json:"roles,omitempty"`
}

// revisionSnapshot captures ONLY entities touched by one applied Crew revision.
type revisionSnapshot struct {
	Groups    map[string]groupSnapshot    `json:"groups"`
	Scenarios map[string]scenarioSnapshot `json:"scenarios"`
}

// ApplyResult carries the committed apply response plus whether it was an idempotent replay.
type ApplyResult struct {
	Response httpapi.CrewApplyResponse
	Replay   bool
}

// UndoResult carries the committed undo response plus whether it was an idempotent replay.
type UndoResult struct {
	Response httpapi.CrewUndoResponse
	Replay   bool
}

// ApplySuggestion commits a human-confirmed subset of operations atomically under CAS + idempotency.
func (s *Service) ApplySuggestion(
	ctx context.Context,
	accountID, tenantID, ownerActorID, suggestionID, idempotencyKey string,
	req httpapi.CrewApplyRequest,
) (ApplyResult, error) {
	if s == nil || s.pool == nil {
		return ApplyResult{}, ErrNotFound
	}
	if req.ExpectedCrewVersion < 1 || len(req.SelectedOperationIds) == 0 || strings.TrimSpace(idempotencyKey) == "" {
		return ApplyResult{}, ErrInvalid
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return ApplyResult{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	queries := store.New(tx)

	opKey := idempotency.AccountKey(accountID, "crew:apply:"+tenantID+":"+suggestionID, idempotencyKey)
	reqHash := idempotency.HashRequest(req)
	if err := idempotency.Lock(ctx, tx, opKey); err != nil {
		return ApplyResult{}, err
	}
	rec, found, err := lookupIdem(ctx, tx, opKey, reqHash)
	if err != nil {
		return ApplyResult{}, err
	}
	if found {
		var resp httpapi.CrewApplyResponse
		if err := json.Unmarshal(rec.Body, &resp); err != nil {
			return ApplyResult{}, err
		}
		if err := tx.Commit(ctx); err != nil {
			return ApplyResult{}, err
		}
		return ApplyResult{Response: resp, Replay: true}, nil
	}

	if err := queries.EnsureCrewOwnerState(ctx, store.EnsureCrewOwnerStateParams{
		TenantID: tenantID, OwnerActorID: ownerActorID,
	}); err != nil {
		return ApplyResult{}, err
	}
	ownerState, err := lockOwnerState(ctx, queries, tenantID, ownerActorID)
	if err != nil {
		return ApplyResult{}, err
	}
	if ownerState.StateVersion != req.ExpectedCrewVersion {
		return ApplyResult{}, wrapConflict(ErrVersionConflict, fmt.Sprintf("expected version %d, current version %d", req.ExpectedCrewVersion, ownerState.StateVersion))
	}

	owned := scopeOwner(queries, tenantID, ownerActorID)
	sugRow, err := owned.suggestion(ctx, suggestionID)
	if errors.Is(err, pgx.ErrNoRows) {
		return ApplyResult{}, ErrSuggestionNotFound
	}
	if err != nil {
		return ApplyResult{}, err
	}
	now := s.clockNow()
	if now.After(sugRow.ExpiresAt.Time) {
		return ApplyResult{}, ErrSuggestionExpired
	}
	if sugRow.Verdict != string(httpapi.CrewVerdictPropose) || (sugRow.Status != string(httpapi.CrewSuggestionStatusProposed) && sugRow.Status != string(httpapi.CrewSuggestionStatusSnoozed)) {
		return ApplyResult{}, wrapConflict(ErrSuggestionStale, sugRow.Status)
	}
	if sugRow.BaseCrewVersion != ownerState.StateVersion {
		return ApplyResult{}, wrapConflict(ErrSuggestionStale, fmt.Sprintf("suggestion was generated at crew version %d, current version is %d; run a fresh diagnosis", sugRow.BaseCrewVersion, ownerState.StateVersion))
	}
	suggestion, err := decodeSuggestionRow(sugRow, ownerState.StateVersion, nil, now)
	if err != nil {
		return ApplyResult{}, err
	}

	// Re-verify live Helper ownership and active/archived status inside the transaction.
	_, helpers, err := loadOwnerHelpers(ctx, queries, tenantID, ownerActorID)
	if err != nil {
		return ApplyResult{}, err
	}
	curGroups, curScenarios, err := loadCrewState(ctx, queries, tenantID, ownerActorID)
	if err != nil {
		return ApplyResult{}, err
	}
	overrides := []httpapi.CrewOperationOverride{}
	if req.OperationOverrides != nil {
		overrides = *req.OperationOverrides
	}
	resolved, err := ResolveSelectedOperations(suggestion, req.SelectedOperationIds, overrides, helpers)
	if err != nil {
		return ApplyResult{}, err
	}
	if err := validateSelectedOperationDependencies(suggestion, resolved, curGroups, curScenarios); err != nil {
		return ApplyResult{}, err
	}
	if suggestion.FocusAreas != nil && len(*suggestion.FocusAreas) > 0 {
		if err := ensureOperationsRespectFocusAreas(resolved, *suggestion.FocusAreas, curGroups, curScenarios); err != nil {
			return ApplyResult{}, err
		}
	}
	simGroups, simScenarios := SimulateCrewState(curGroups, curScenarios, resolved, helpers)
	if err := validateTouchedScenariosActive(resolved, simScenarios, helpers); err != nil {
		return ApplyResult{}, err
	}
	if err := lockAndVerifyHelpersInTx(ctx, queries, tenantID, ownerActorID, resolved, simScenarios); err != nil {
		return ApplyResult{}, err
	}

	touchedGroupKeys, touchedScenarioKeys := collectTouchedKeys(resolved)
	beforeSnap, err := captureRevisionSnapshotTx(ctx, queries, tenantID, ownerActorID, touchedGroupKeys, touchedScenarioKeys)
	if err != nil {
		return ApplyResult{}, err
	}

	revisionID := idgen.New("crev")
	if err := executeResolvedOperationsTx(ctx, queries, tenantID, ownerActorID, revisionID, resolved); err != nil {
		return ApplyResult{}, err
	}

	afterSnap, err := captureRevisionSnapshotTx(ctx, queries, tenantID, ownerActorID, touchedGroupKeys, touchedScenarioKeys)
	if err != nil {
		return ApplyResult{}, err
	}

	bumped, err := queries.BumpCrewOwnerStateVersion(ctx, store.BumpCrewOwnerStateVersionParams{
		TenantID: tenantID, OwnerActorID: ownerActorID,
	})
	if err != nil {
		return ApplyResult{}, err
	}

	evidence, err := owned.evidence(ctx, now)
	if err != nil {
		return ApplyResult{}, err
	}
	beforeJSON, _ := json.Marshal(beforeSnap)
	afterJSON, _ := json.Marshal(afterSnap)
	baselineJSON, _ := json.Marshal(evidence.BaselineMetrics)

	appliedOpIDs := make([]string, 0, len(resolved))
	for _, r := range resolved {
		appliedOpIDs = append(appliedOpIDs, r.Operation.OperationId)
	}
	warmNote := ""
	if suggestion.WarmNote != nil {
		warmNote = *suggestion.WarmNote
	}
	effectiveHeadline, _ := buildEffectiveChangesSummary(resolved, simGroups, simScenarios, helpers)
	changeWord := "changes"
	if len(appliedOpIDs) == 1 {
		changeWord = "change"
	}
	revSummaryText := clipRunes(fmt.Sprintf("%s (%d %s applied)", effectiveHeadline, len(appliedOpIDs), changeWord), 300)
	revRow, err := queries.InsertCrewRevision(ctx, store.InsertCrewRevisionParams{
		ID:                  revisionID,
		TenantID:            tenantID,
		OwnerActorID:        ownerActorID,
		SuggestionID:        pgtype.Text{String: suggestionID, Valid: true},
		BaseCrewVersion:     ownerState.StateVersion,
		AppliedCrewVersion:  bumped.StateVersion,
		TemplateKind:        string(suggestion.RecommendedTemplate),
		AppliedOperationIds: appliedOpIDs,
		ScenarioKeys:        touchedScenarioKeys,
		Summary:             revSummaryText,
		WarmNote:            warmNote,
		BeforeSnapshotJson:  beforeJSON,
		AfterSnapshotJson:   afterJSON,
		BaselineMetricsJson: baselineJSON,
	})
	if err != nil {
		return ApplyResult{}, err
	}

	if _, err := queries.UpdateCrewSuggestionStatus(ctx, store.UpdateCrewSuggestionStatusParams{
		ID:                suggestionID,
		TenantID:          tenantID,
		OwnerActorID:      ownerActorID,
		Status:            string(httpapi.CrewSuggestionStatusApplied),
		AppliedRevisionID: pgtype.Text{String: revisionID, Valid: true},
	}); err != nil {
		return ApplyResult{}, err
	}

	groups, scenarios, err := loadCrewState(ctx, queries, tenantID, ownerActorID)
	if err != nil {
		return ApplyResult{}, err
	}
	revModel, err := s.projectRevisionSummary(ctx, queries, tenantID, ownerActorID, revRow, bumped.StateVersion)
	if err != nil {
		return ApplyResult{}, err
	}

	resp := httpapi.CrewApplyResponse{
		Revision:            revModel,
		CrewStateVersion:    bumped.StateVersion,
		AppliedOperationIds: appliedOpIDs,
		Groups:              groups,
		Scenarios:           scenarios,
		UnchangedGuarantees: DefaultUnchangedGuarantees(),
	}
	encodedResp, err := json.Marshal(resp)
	if err != nil {
		return ApplyResult{}, err
	}
	if err := idempotency.Save(ctx, tx, opKey, reqHash, idempotency.Record{
		ResourceID: revisionID, Status: http.StatusOK, Body: encodedResp,
	}); err != nil {
		return ApplyResult{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return ApplyResult{}, err
	}
	return ApplyResult{Response: resp}, nil
}

// UndoRevision restores the exact pre-apply groups and scenarios for revisionID,
// refusing with ErrUndoConflict if any touched entity was modified afterward.
func (s *Service) UndoRevision(
	ctx context.Context,
	accountID, tenantID, ownerActorID, revisionID, idempotencyKey string,
	req httpapi.CrewUndoRequest,
) (UndoResult, error) {
	if s == nil || s.pool == nil {
		return UndoResult{}, ErrNotFound
	}
	if req.ExpectedCrewVersion < 2 || strings.TrimSpace(idempotencyKey) == "" {
		return UndoResult{}, ErrInvalid
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return UndoResult{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	queries := store.New(tx)

	opKey := idempotency.AccountKey(accountID, "crew:undo:"+tenantID+":"+revisionID, idempotencyKey)
	reqHash := idempotency.HashRequest(req)
	if err := idempotency.Lock(ctx, tx, opKey); err != nil {
		return UndoResult{}, err
	}
	rec, found, err := lookupIdem(ctx, tx, opKey, reqHash)
	if err != nil {
		return UndoResult{}, err
	}
	if found {
		var resp httpapi.CrewUndoResponse
		if err := json.Unmarshal(rec.Body, &resp); err != nil {
			return UndoResult{}, err
		}
		if err := tx.Commit(ctx); err != nil {
			return UndoResult{}, err
		}
		return UndoResult{Response: resp, Replay: true}, nil
	}

	if err := queries.EnsureCrewOwnerState(ctx, store.EnsureCrewOwnerStateParams{
		TenantID: tenantID, OwnerActorID: ownerActorID,
	}); err != nil {
		return UndoResult{}, err
	}
	ownerState, err := lockOwnerState(ctx, queries, tenantID, ownerActorID)
	if err != nil {
		return UndoResult{}, err
	}
	if ownerState.StateVersion != req.ExpectedCrewVersion {
		return UndoResult{}, wrapConflict(ErrVersionConflict, fmt.Sprintf("expected version %d, current version %d", req.ExpectedCrewVersion, ownerState.StateVersion))
	}

	owned := scopeOwner(queries, tenantID, ownerActorID)
	revRow, err := owned.revision(ctx, revisionID)
	if errors.Is(err, pgx.ErrNoRows) {
		return UndoResult{}, ErrRevisionNotFound
	}
	if err != nil {
		return UndoResult{}, err
	}
	if revRow.UndoneAt.Valid {
		return UndoResult{}, ErrRevisionAlreadyUndone
	}

	var beforeSnap, afterSnap revisionSnapshot
	if err := json.Unmarshal(revRow.BeforeSnapshotJson, &beforeSnap); err != nil {
		return UndoResult{}, err
	}
	if err := json.Unmarshal(revRow.AfterSnapshotJson, &afterSnap); err != nil {
		return UndoResult{}, err
	}

	if undoCheck, err := detectUndoConflictTx(ctx, queries, tenantID, ownerActorID, beforeSnap, afterSnap); err != nil {
		return UndoResult{}, err
	} else if undoCheck.ConflictDetail != "" {
		return UndoResult{}, wrapConflict(ErrUndoConflict, undoCheck.ConflictDetail)
	}

	if err := restoreRevisionSnapshotTx(ctx, queries, tenantID, ownerActorID, beforeSnap); err != nil {
		return UndoResult{}, err
	}

	bumped, err := queries.BumpCrewOwnerStateVersion(ctx, store.BumpCrewOwnerStateVersionParams{
		TenantID: tenantID, OwnerActorID: ownerActorID,
	})
	if err != nil {
		return UndoResult{}, err
	}

	undoneRow, err := queries.MarkCrewRevisionUndone(ctx, store.MarkCrewRevisionUndoneParams{
		ID:                revisionID,
		TenantID:          tenantID,
		OwnerActorID:      ownerActorID,
		UndoneCrewVersion: bumped.StateVersion,
	})
	if err != nil {
		return UndoResult{}, err
	}

	groups, scenarios, err := loadCrewState(ctx, queries, tenantID, ownerActorID)
	if err != nil {
		return UndoResult{}, err
	}
	revModel, err := s.projectRevisionSummary(ctx, queries, tenantID, ownerActorID, undoneRow, bumped.StateVersion)
	if err != nil {
		return UndoResult{}, err
	}

	resp := httpapi.CrewUndoResponse{
		Revision:         revModel,
		CrewStateVersion: bumped.StateVersion,
		Groups:           groups,
		Scenarios:        scenarios,
	}
	encodedResp, err := json.Marshal(resp)
	if err != nil {
		return UndoResult{}, err
	}
	if err := idempotency.Save(ctx, tx, opKey, reqHash, idempotency.Record{
		ResourceID: revisionID, Status: http.StatusOK, Body: encodedResp,
	}); err != nil {
		return UndoResult{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return UndoResult{}, err
	}
	return UndoResult{Response: resp}, nil
}

func lockAndVerifyHelpersInTx(
	ctx context.Context,
	queries *store.Queries,
	tenantID, ownerActorID string,
	resolved []ResolvedOperation,
	simulatedScenarios []httpapi.CrewScenario,
) error {
	requireActive := make(map[string]struct{})
	allowArchived := make(map[string]struct{})
	touchedScenarios := collectTouchedScenarioKeySet(resolved)
	for _, r := range resolved {
		op := r.Operation
		if op.TargetActorId != nil && *op.TargetActorId != "" {
			if isRemovalOperationKind(op.Kind) {
				allowArchived[*op.TargetActorId] = struct{}{}
			} else {
				requireActive[*op.TargetActorId] = struct{}{}
			}
		}
		if op.Payload.MemberActorIds != nil {
			for _, id := range *op.Payload.MemberActorIds {
				requireActive[id] = struct{}{}
			}
		}
		if op.Payload.EntryAgentActorId != nil && *op.Payload.EntryAgentActorId != "" {
			requireActive[*op.Payload.EntryAgentActorId] = struct{}{}
		}
		if op.Payload.HandoffToActorId != nil && *op.Payload.HandoffToActorId != "" {
			requireActive[*op.Payload.HandoffToActorId] = struct{}{}
		}
	}
	for _, sc := range simulatedScenarios {
		if _, ok := touchedScenarios[sc.ScenarioKey]; !ok {
			continue
		}
		if sc.EntryAgentActorId != "" {
			requireActive[sc.EntryAgentActorId] = struct{}{}
		}
		for _, role := range sc.Roles {
			if role.ActorId != "" {
				requireActive[role.ActorId] = struct{}{}
			}
			if role.HandoffToActorId != nil && *role.HandoffToActorId != "" {
				requireActive[*role.HandoffToActorId] = struct{}{}
			}
		}
	}
	allIDs := make(map[string]struct{}, len(requireActive)+len(allowArchived))
	for id := range requireActive {
		allIDs[id] = struct{}{}
	}
	for id := range allowArchived {
		allIDs[id] = struct{}{}
	}
	ids := make([]string, 0, len(allIDs))
	for id := range allIDs {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	for _, id := range ids {
		row, err := queries.GetOwnerCrewHelperStatus(ctx, store.GetOwnerCrewHelperStatusParams{
			TenantID: tenantID, ActorID: id,
		})
		if errors.Is(err, pgx.ErrNoRows) {
			return wrapConflict(ErrHelperUnavailable, id)
		}
		if err != nil {
			return err
		}
		if row.AgentType != "general" || row.CreatedByActorID != ownerActorID {
			return wrapConflict(ErrHelperUnavailable, id)
		}
		_, mustBeActive := requireActive[id]
		if row.Status == "archived" {
			if mustBeActive {
				return wrapConflict(ErrHelperArchived, row.DisplayName)
			}
			continue
		}
		if row.Status != "active" {
			return wrapConflict(ErrHelperUnavailable, row.DisplayName)
		}
	}
	return nil
}

func collectTouchedKeys(resolved []ResolvedOperation) ([]string, []string) {
	groupKeys := make(map[string]struct{})
	scenarioKeys := collectTouchedScenarioKeySet(resolved)
	for _, r := range resolved {
		op := r.Operation
		switch op.Kind {
		case httpapi.CrewOpUpsertGroup, httpapi.CrewOpAssignGroupMember, httpapi.CrewOpRemoveGroupMember:
			if gk := derefStr(op.Payload.GroupKey); gk != "" {
				groupKeys[gk] = struct{}{}
			}
		}
	}
	gList := make([]string, 0, len(groupKeys))
	for k := range groupKeys {
		gList = append(gList, k)
	}
	sort.Strings(gList)
	sList := make([]string, 0, len(scenarioKeys))
	for k := range scenarioKeys {
		sList = append(sList, k)
	}
	sort.Strings(sList)
	return gList, sList
}

func captureRevisionSnapshotTx(
	ctx context.Context,
	queries *store.Queries,
	tenantID, ownerActorID string,
	groupKeys, scenarioKeys []string,
) (revisionSnapshot, error) {
	snap := revisionSnapshot{
		Groups:    make(map[string]groupSnapshot, len(groupKeys)),
		Scenarios: make(map[string]scenarioSnapshot, len(scenarioKeys)),
	}
	for _, gk := range groupKeys {
		gRow, err := queries.GetActiveCrewGroupByKey(ctx, store.GetActiveCrewGroupByKeyParams{
			TenantID: tenantID, OwnerActorID: ownerActorID, GroupKey: gk,
		})
		if errors.Is(err, pgx.ErrNoRows) {
			snap.Groups[gk] = groupSnapshot{Exists: false, GroupKey: gk}
			continue
		}
		if err != nil {
			return revisionSnapshot{}, err
		}
		members, err := queries.ListCrewGroupMembersByGroup(ctx, store.ListCrewGroupMembersByGroupParams{
			GroupID: gRow.ID, TenantID: tenantID, OwnerActorID: ownerActorID,
		})
		if err != nil {
			return revisionSnapshot{}, err
		}
		memberIDs := make([]string, 0, len(members))
		for _, m := range members {
			memberIDs = append(memberIDs, m.AgentActorID)
		}
		sort.Strings(memberIDs)
		snap.Groups[gk] = groupSnapshot{
			Exists:         true,
			ID:             gRow.ID,
			GroupKey:       gRow.GroupKey,
			Name:           gRow.Name,
			TemplateKind:   gRow.TemplateKind,
			PurposeSlot:    gRow.PurposeSlot,
			FocusArea:      gRow.FocusArea,
			MemberActorIDs: memberIDs,
		}
	}
	for _, sk := range scenarioKeys {
		scRow, err := queries.GetActiveCrewScenarioByKey(ctx, store.GetActiveCrewScenarioByKeyParams{
			TenantID: tenantID, OwnerActorID: ownerActorID, ScenarioKey: sk,
		})
		if errors.Is(err, pgx.ErrNoRows) {
			snap.Scenarios[sk] = scenarioSnapshot{Exists: false, ScenarioKey: sk}
			continue
		}
		if err != nil {
			return revisionSnapshot{}, err
		}
		roles, err := queries.ListCrewScenarioRolesByScenario(ctx, store.ListCrewScenarioRolesByScenarioParams{
			ScenarioID: scRow.ID, TenantID: tenantID, OwnerActorID: ownerActorID,
		})
		if err != nil {
			return revisionSnapshot{}, err
		}
		roleSnaps := make([]scenarioRoleSnapshot, 0, len(roles))
		for _, r := range roles {
			rs := scenarioRoleSnapshot{
				ActorID:        r.AgentActorID,
				RoleKind:       r.RoleKind,
				Responsibility: r.Responsibility,
				HandoffMode:    r.HandoffMode,
				Ordinal:        int(r.Ordinal),
			}
			if r.HandoffToActorID.Valid {
				v := r.HandoffToActorID.String
				rs.HandoffToActorID = &v
			}
			roleSnaps = append(roleSnaps, rs)
		}
		sort.Slice(roleSnaps, func(i, j int) bool { return roleSnaps[i].ActorID < roleSnaps[j].ActorID })
		ss := scenarioSnapshot{
			Exists:            true,
			ID:                scRow.ID,
			ScenarioKey:       scRow.ScenarioKey,
			Name:              scRow.Name,
			TemplateKind:      scRow.TemplateKind,
			FocusArea:         scRow.FocusArea,
			EntryAgentActorID: scRow.EntryAgentActorID,
			Roles:             roleSnaps,
		}
		if scRow.GroupID.Valid {
			v := scRow.GroupID.String
			ss.GroupID = &v
		}
		if scRow.ActiveRevisionID.Valid {
			v := scRow.ActiveRevisionID.String
			ss.ActiveRevisionID = &v
		}
		snap.Scenarios[sk] = ss
	}
	return snap, nil
}

func lookupActiveCrewGroupIDTx(
	ctx context.Context,
	queries *store.Queries,
	tenantID, ownerActorID, groupKey string,
) (pgtype.Text, error) {
	if groupKey == "" {
		return pgtype.Text{}, nil
	}
	gRow, err := queries.GetActiveCrewGroupByKey(ctx, store.GetActiveCrewGroupByKeyParams{
		TenantID: tenantID, OwnerActorID: ownerActorID, GroupKey: groupKey,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return pgtype.Text{}, nil
	}
	if err != nil {
		return pgtype.Text{}, err
	}
	return pgtype.Text{String: gRow.ID, Valid: true}, nil
}

func executeResolvedOperationsTx(
	ctx context.Context,
	queries *store.Queries,
	tenantID, ownerActorID, revisionID string,
	resolved []ResolvedOperation,
) error {
	for _, r := range resolved {
		op := r.Operation
		p := op.Payload
		switch op.Kind {
		case httpapi.CrewOpUpsertGroup:
			gk := derefStr(p.GroupKey)
			name := derefStr(p.GroupName)
			tpl := string(op.TemplateLens)
			if p.TemplateKind != nil && validEffectiveTemplateKind(*p.TemplateKind) {
				tpl = string(*p.TemplateKind)
			}
			slot := string(httpapi.CrewGroupSlotScenarioEntry)
			if p.PurposeSlot != nil && validPurposeSlot(*p.PurposeSlot) {
				slot = string(*p.PurposeSlot)
			}
			focusArea := focusAreaString(p.FocusArea)
			gRow, err := queries.GetActiveCrewGroupByKey(ctx, store.GetActiveCrewGroupByKeyParams{
				TenantID: tenantID, OwnerActorID: ownerActorID, GroupKey: gk,
			})
			var groupID string
			if errors.Is(err, pgx.ErrNoRows) {
				inserted, insErr := queries.InsertCrewGroup(ctx, store.InsertCrewGroupParams{
					ID: idgen.New("cgrp"), TenantID: tenantID, OwnerActorID: ownerActorID,
					GroupKey: gk, Name: name, TemplateKind: tpl, PurposeSlot: slot, FocusArea: focusArea,
				})
				if insErr != nil {
					return insErr
				}
				groupID = inserted.ID
			} else if err != nil {
				return err
			} else {
				if focusArea == "" {
					focusArea = gRow.FocusArea
				}
				updated, updErr := queries.UpdateCrewGroup(ctx, store.UpdateCrewGroupParams{
					ID: gRow.ID, TenantID: tenantID, OwnerActorID: ownerActorID,
					Name: name, TemplateKind: tpl, PurposeSlot: slot, FocusArea: focusArea,
				})
				if updErr != nil {
					return updErr
				}
				groupID = updated.ID
			}
			if p.MemberActorIds != nil {
				for _, mid := range *p.MemberActorIds {
					if err := queries.InsertCrewGroupMember(ctx, store.InsertCrewGroupMemberParams{
						GroupID: groupID, TenantID: tenantID, OwnerActorID: ownerActorID, AgentActorID: mid,
					}); err != nil {
						return err
					}
				}
			}

		case httpapi.CrewOpAssignGroupMember:
			gk := derefStr(p.GroupKey)
			actorID := derefStr(op.TargetActorId)
			gRow, err := queries.GetActiveCrewGroupByKey(ctx, store.GetActiveCrewGroupByKeyParams{
				TenantID: tenantID, OwnerActorID: ownerActorID, GroupKey: gk,
			})
			if errors.Is(err, pgx.ErrNoRows) {
				return fmt.Errorf("%w: group %q does not exist", ErrInvalid, gk)
			}
			if err != nil {
				return err
			}
			if err := queries.InsertCrewGroupMember(ctx, store.InsertCrewGroupMemberParams{
				GroupID: gRow.ID, TenantID: tenantID, OwnerActorID: ownerActorID, AgentActorID: actorID,
			}); err != nil {
				return err
			}

		case httpapi.CrewOpRemoveGroupMember:
			gk := derefStr(p.GroupKey)
			actorID := derefStr(op.TargetActorId)
			gRow, err := queries.GetActiveCrewGroupByKey(ctx, store.GetActiveCrewGroupByKeyParams{
				TenantID: tenantID, OwnerActorID: ownerActorID, GroupKey: gk,
			})
			if errors.Is(err, pgx.ErrNoRows) {
				continue
			}
			if err != nil {
				return err
			}
			if err := queries.DeleteCrewGroupMember(ctx, store.DeleteCrewGroupMemberParams{
				GroupID: gRow.ID, TenantID: tenantID, OwnerActorID: ownerActorID, AgentActorID: actorID,
			}); err != nil {
				return err
			}

		case httpapi.CrewOpUpsertScenario:
			sk := derefStr(p.ScenarioKey)
			name := derefStr(p.ScenarioName)
			tpl := string(op.TemplateLens)
			if p.TemplateKind != nil && validEffectiveTemplateKind(*p.TemplateKind) {
				tpl = string(*p.TemplateKind)
			}
			entryID := derefStr(p.EntryAgentActorId)
			groupID, err := lookupActiveCrewGroupIDTx(ctx, queries, tenantID, ownerActorID, derefStr(p.GroupKey))
			if err != nil {
				return err
			}
			focusArea := focusAreaString(p.FocusArea)
			scRow, err := queries.GetActiveCrewScenarioByKey(ctx, store.GetActiveCrewScenarioByKeyParams{
				TenantID: tenantID, OwnerActorID: ownerActorID, ScenarioKey: sk,
			})
			if errors.Is(err, pgx.ErrNoRows) {
				if _, insErr := queries.InsertCrewScenario(ctx, store.InsertCrewScenarioParams{
					ID: idgen.New("cscn"), TenantID: tenantID, OwnerActorID: ownerActorID,
					ScenarioKey: sk, Name: name, TemplateKind: tpl, FocusArea: focusArea, GroupID: groupID,
					EntryAgentActorID: entryID, ActiveRevisionID: pgtype.Text{String: revisionID, Valid: true},
				}); insErr != nil {
					return insErr
				}
			} else if err != nil {
				return err
			} else {
				if !groupID.Valid {
					groupID = scRow.GroupID
				}
				if focusArea == "" {
					focusArea = scRow.FocusArea
				}
				if _, updErr := queries.UpdateCrewScenario(ctx, store.UpdateCrewScenarioParams{
					ID: scRow.ID, TenantID: tenantID, OwnerActorID: ownerActorID,
					Name: name, TemplateKind: tpl, FocusArea: focusArea, GroupID: groupID,
					EntryAgentActorID: entryID, ActiveRevisionID: pgtype.Text{String: revisionID, Valid: true},
				}); updErr != nil {
					return updErr
				}
			}

		case httpapi.CrewOpSetScenarioRole:
			sk := derefStr(p.ScenarioKey)
			actorID := derefStr(op.TargetActorId)
			groupID, err := lookupActiveCrewGroupIDTx(ctx, queries, tenantID, ownerActorID, derefStr(p.GroupKey))
			if err != nil {
				return err
			}
			scRow, err := queries.GetActiveCrewScenarioByKey(ctx, store.GetActiveCrewScenarioByKeyParams{
				TenantID: tenantID, OwnerActorID: ownerActorID, ScenarioKey: sk,
			})
			if errors.Is(err, pgx.ErrNoRows) {
				return fmt.Errorf("%w: scenario %q does not exist", ErrInvalid, sk)
			}
			if err != nil {
				return err
			}
			scenarioID := scRow.ID
			entryID := scRow.EntryAgentActorID
			if reqEntry := derefStr(p.EntryAgentActorId); reqEntry != "" {
				entryID = reqEntry
			}
			if !groupID.Valid {
				groupID = scRow.GroupID
			}
			roleArea := scRow.FocusArea
			if reqArea := focusAreaString(p.FocusArea); reqArea != "" {
				roleArea = reqArea
			}
			if _, updErr := queries.UpdateCrewScenario(ctx, store.UpdateCrewScenarioParams{
				ID: scRow.ID, TenantID: tenantID, OwnerActorID: ownerActorID,
				Name: scRow.Name, TemplateKind: scRow.TemplateKind, FocusArea: roleArea, GroupID: groupID,
				EntryAgentActorID: entryID, ActiveRevisionID: pgtype.Text{String: revisionID, Valid: true},
			}); updErr != nil {
				return updErr
			}
			existingRoles, err := queries.ListCrewScenarioRolesByScenario(ctx, store.ListCrewScenarioRolesByScenarioParams{
				ScenarioID: scenarioID, TenantID: tenantID, OwnerActorID: ownerActorID,
			})
			if err != nil {
				return err
			}
			ordinal := int32(len(existingRoles))
			for _, er := range existingRoles {
				if er.AgentActorID == actorID {
					ordinal = er.Ordinal
					break
				}
			}
			roleKind := string(httpapi.CrewRoleSpecialist)
			if p.RoleKind != nil && validRoleKind(*p.RoleKind) {
				roleKind = string(*p.RoleKind)
			}
			handoffMode := string(httpapi.CrewHandoffAskUserFirst)
			if p.HandoffMode != nil && validHandoffMode(*p.HandoffMode) {
				handoffMode = string(*p.HandoffMode)
			}
			var handoffTo pgtype.Text
			if ht := derefStr(p.HandoffToActorId); ht != "" {
				handoffTo = pgtype.Text{String: ht, Valid: true}
			}
			if handoffTo.Valid && handoffTo.String == actorID {
				return fmt.Errorf("%w: handoff_to_actor_id must differ from target_actor_id (self-handoff is not allowed)", ErrInvalid)
			}
			if handoffMode == string(httpapi.CrewHandoffDirectReport) && (!handoffTo.Valid || handoffTo.String == "") {
				return fmt.Errorf("%w: direct_report requires a valid distinct handoff_to_actor_id", ErrInvalid)
			}
			if err := queries.UpsertCrewScenarioRole(ctx, store.UpsertCrewScenarioRoleParams{
				ScenarioID:       scenarioID,
				TenantID:         tenantID,
				OwnerActorID:     ownerActorID,
				AgentActorID:     actorID,
				RoleKind:         roleKind,
				Responsibility:   derefStr(p.Responsibility),
				HandoffToActorID: handoffTo,
				HandoffMode:      handoffMode,
				Ordinal:          ordinal,
			}); err != nil {
				return err
			}

		case httpapi.CrewOpRemoveScenarioRole:
			sk := derefStr(p.ScenarioKey)
			actorID := derefStr(op.TargetActorId)
			scRow, err := queries.GetActiveCrewScenarioByKey(ctx, store.GetActiveCrewScenarioByKeyParams{
				TenantID: tenantID, OwnerActorID: ownerActorID, ScenarioKey: sk,
			})
			if errors.Is(err, pgx.ErrNoRows) {
				return fmt.Errorf("%w: scenario %q does not exist", ErrInvalid, sk)
			}
			if err != nil {
				return err
			}
			if err := queries.DeleteCrewScenarioRole(ctx, store.DeleteCrewScenarioRoleParams{
				ScenarioID: scRow.ID, TenantID: tenantID, OwnerActorID: ownerActorID, AgentActorID: actorID,
			}); err != nil {
				return err
			}
			if err := queries.UpdateCrewScenarioActiveRevision(ctx, store.UpdateCrewScenarioActiveRevisionParams{
				ID:               scRow.ID,
				TenantID:         tenantID,
				OwnerActorID:     ownerActorID,
				ActiveRevisionID: pgtype.Text{String: revisionID, Valid: true},
			}); err != nil {
				return err
			}
		}
	}
	return nil
}

type undoCheckResult struct {
	ConflictDetail string
	BlockedReason  string
}

func detectUndoConflictTx(
	ctx context.Context,
	queries *store.Queries,
	tenantID, ownerActorID string,
	beforeSnap, expectedAfter revisionSnapshot,
) (undoCheckResult, error) {
	groupKeys := make([]string, 0, len(expectedAfter.Groups))
	for k := range expectedAfter.Groups {
		groupKeys = append(groupKeys, k)
	}
	sort.Strings(groupKeys)
	scenarioKeys := make([]string, 0, len(expectedAfter.Scenarios))
	for k := range expectedAfter.Scenarios {
		scenarioKeys = append(scenarioKeys, k)
	}
	sort.Strings(scenarioKeys)

	live, err := captureRevisionSnapshotTx(ctx, queries, tenantID, ownerActorID, groupKeys, scenarioKeys)
	if err != nil {
		return undoCheckResult{}, err
	}
	for _, gk := range groupKeys {
		want := expectedAfter.Groups[gk]
		got := live.Groups[gk]
		if !groupSnapshotsEqual(want, got) {
			return undoCheckResult{
				ConflictDetail: fmt.Sprintf("group %q was modified after this revision", gk),
				BlockedReason:  "later_changes_conflict",
			}, nil
		}
	}
	for _, sk := range scenarioKeys {
		want := expectedAfter.Scenarios[sk]
		got := live.Scenarios[sk]
		if !scenarioSnapshotsEqual(want, got) {
			return undoCheckResult{
				ConflictDetail: fmt.Sprintf("scenario %q was modified after this revision", sk),
				BlockedReason:  "later_changes_conflict",
			}, nil
		}
	}

	// Refuse to soft-delete any group still referenced by an active scenario unless this same
	// undo also deletes or detaches that scenario.
	deletedGroupIDs := make(map[string]struct{})
	restoredGroupIDs := make(map[string]struct{})
	for _, gk := range groupKeys {
		afterG := expectedAfter.Groups[gk]
		beforeG := beforeSnap.Groups[gk]
		if beforeG.Exists && beforeG.ID != "" {
			restoredGroupIDs[beforeG.ID] = struct{}{}
		}
		if !afterG.Exists || beforeG.Exists || afterG.ID == "" {
			continue
		}
		deletedGroupIDs[afterG.ID] = struct{}{}
		refScenarios, refErr := queries.ListActiveCrewScenariosByGroupID(ctx, store.ListActiveCrewScenariosByGroupIDParams{
			TenantID: tenantID, OwnerActorID: ownerActorID, GroupID: afterG.ID,
		})
		if refErr != nil {
			return undoCheckResult{}, refErr
		}
		for _, ref := range refScenarios {
			bSc, inSameRev := beforeSnap.Scenarios[ref.ScenarioKey]
			if inSameRev && (!bSc.Exists || derefStr(bSc.GroupID) != afterG.ID) {
				continue
			}
			return undoCheckResult{
				ConflictDetail: fmt.Sprintf("group %q is still referenced by active scenario %q", gk, ref.ScenarioKey),
				BlockedReason:  "later_changes_conflict",
			}, nil
		}
	}

	// Refuse to restore an active scenario pointing to a group_id that would be deleted or
	// missing after this undo (strictly matching tenant, owner, and exact group ID so a
	// newly recreated group with the same group_key cannot substitute for a deleted row).
	// Also refuse restoring any scenario with a direct_report role whose recipient is not
	// a participant (entry or named role) in the restored scenario.
	for _, sk := range scenarioKeys {
		bSc := beforeSnap.Scenarios[sk]
		if !bSc.Exists {
			continue
		}
		if targetGroupID := derefStr(bSc.GroupID); targetGroupID != "" {
			if _, deletingNow := deletedGroupIDs[targetGroupID]; deletingNow {
				return undoCheckResult{
					ConflictDetail: fmt.Sprintf("undo would restore scenario %q referencing group %q deleted by this undo", sk, targetGroupID),
					BlockedReason:  "later_changes_conflict",
				}, nil
			}
			if _, restoredNow := restoredGroupIDs[targetGroupID]; !restoredNow {
				gRow, gErr := queries.GetCrewGroupByID(ctx, store.GetCrewGroupByIDParams{
					ID: targetGroupID, TenantID: tenantID, OwnerActorID: ownerActorID,
				})
				if errors.Is(gErr, pgx.ErrNoRows) || (gErr == nil && gRow.DeletedAt.Valid) {
					return undoCheckResult{
						ConflictDetail: fmt.Sprintf("undo would restore scenario %q to removed group %q", sk, targetGroupID),
						BlockedReason:  "later_changes_conflict",
					}, nil
				}
				if gErr != nil {
					return undoCheckResult{}, gErr
				}
			}
		}
		roleActors := make(map[string]struct{}, len(bSc.Roles)+1)
		if bSc.EntryAgentActorID != "" {
			roleActors[bSc.EntryAgentActorID] = struct{}{}
		}
		for _, r := range bSc.Roles {
			if r.ActorID != "" {
				roleActors[r.ActorID] = struct{}{}
			}
		}
		for _, r := range bSc.Roles {
			ht := derefStr(r.HandoffToActorID)
			if ht != "" && ht == r.ActorID {
				return undoCheckResult{
					ConflictDetail: fmt.Sprintf("undo would leave scenario %q with self-handoff role", sk),
					BlockedReason:  "later_changes_conflict",
				}, nil
			}
			if r.HandoffMode != string(httpapi.CrewHandoffDirectReport) {
				continue
			}
			if ht == "" {
				return undoCheckResult{
					ConflictDetail: fmt.Sprintf("undo would leave scenario %q with invalid direct_report recipient", sk),
					BlockedReason:  "later_changes_conflict",
				}, nil
			}
			if _, ok := roleActors[ht]; !ok {
				return undoCheckResult{
					ConflictDetail: fmt.Sprintf("undo would leave scenario %q direct_report targeting non-participant %q", sk, ht),
					BlockedReason:  "later_changes_conflict",
				}, nil
			}
		}
	}

	// Refuse to restore archived or unavailable helper references that are not already present
	// on the same entity in the current state.
	restoredActorSet := make(map[string]struct{})
	for _, gk := range groupKeys {
		bG := beforeSnap.Groups[gk]
		if !bG.Exists {
			continue
		}
		aG := expectedAfter.Groups[gk]
		for _, mid := range bG.MemberActorIDs {
			if !aG.Exists || !slices.Contains(aG.MemberActorIDs, mid) {
				restoredActorSet[mid] = struct{}{}
			}
		}
	}
	for _, sk := range scenarioKeys {
		bSc := beforeSnap.Scenarios[sk]
		if !bSc.Exists {
			continue
		}
		aSc := expectedAfter.Scenarios[sk]
		if bSc.EntryAgentActorID != "" && (!aSc.Exists || aSc.EntryAgentActorID != bSc.EntryAgentActorID) {
			restoredActorSet[bSc.EntryAgentActorID] = struct{}{}
		}
		afterRoleActors := make(map[string]struct{}, len(aSc.Roles))
		afterHandoffs := make(map[string]struct{}, len(aSc.Roles))
		if aSc.Exists {
			for _, r := range aSc.Roles {
				afterRoleActors[r.ActorID] = struct{}{}
				if ht := derefStr(r.HandoffToActorID); ht != "" {
					afterHandoffs[ht] = struct{}{}
				}
			}
		}
		for _, r := range bSc.Roles {
			if r.ActorID != "" {
				if _, already := afterRoleActors[r.ActorID]; !already {
					restoredActorSet[r.ActorID] = struct{}{}
				}
			}
			if ht := derefStr(r.HandoffToActorID); ht != "" {
				if _, already := afterHandoffs[ht]; !already {
					restoredActorSet[ht] = struct{}{}
				}
			}
		}
	}
	if len(restoredActorSet) > 0 {
		actorIDs := make([]string, 0, len(restoredActorSet))
		for id := range restoredActorSet {
			actorIDs = append(actorIDs, id)
		}
		sort.Strings(actorIDs)
		for _, id := range actorIDs {
			row, hErr := queries.GetOwnerCrewHelperStatus(ctx, store.GetOwnerCrewHelperStatusParams{
				TenantID: tenantID, ActorID: id,
			})
			if errors.Is(hErr, pgx.ErrNoRows) {
				return undoCheckResult{
					ConflictDetail: fmt.Sprintf("undo would restore unavailable helper %q", id),
					BlockedReason:  "helper_archived",
				}, nil
			}
			if hErr != nil {
				return undoCheckResult{}, hErr
			}
			if row.AgentType != "general" || row.CreatedByActorID != ownerActorID || row.Status != "active" {
				return undoCheckResult{
					ConflictDetail: fmt.Sprintf("undo would restore archived or unavailable helper %q", row.DisplayName),
					BlockedReason:  "helper_archived",
				}, nil
			}
		}
	}

	return undoCheckResult{}, nil
}

func groupSnapshotsEqual(a, b groupSnapshot) bool {
	if a.Exists != b.Exists {
		return false
	}
	if !a.Exists {
		return true
	}
	return a.ID == b.ID &&
		a.Name == b.Name &&
		a.TemplateKind == b.TemplateKind &&
		a.PurposeSlot == b.PurposeSlot &&
		a.FocusArea == b.FocusArea &&
		slices.Equal(a.MemberActorIDs, b.MemberActorIDs)
}

func scenarioSnapshotsEqual(a, b scenarioSnapshot) bool {
	if a.Exists != b.Exists {
		return false
	}
	if !a.Exists {
		return true
	}
	if a.ID != b.ID || a.Name != b.Name || a.TemplateKind != b.TemplateKind ||
		a.FocusArea != b.FocusArea || a.EntryAgentActorID != b.EntryAgentActorID ||
		derefStr(a.GroupID) != derefStr(b.GroupID) || len(a.Roles) != len(b.Roles) {
		return false
	}
	for i := range a.Roles {
		ra, rb := a.Roles[i], b.Roles[i]
		if ra.ActorID != rb.ActorID || ra.RoleKind != rb.RoleKind ||
			ra.Responsibility != rb.Responsibility || ra.HandoffMode != rb.HandoffMode ||
			derefStr(ra.HandoffToActorID) != derefStr(rb.HandoffToActorID) {
			return false
		}
	}
	return true
}

func restoreRevisionSnapshotTx(
	ctx context.Context,
	queries *store.Queries,
	tenantID, ownerActorID string,
	before revisionSnapshot,
) error {
	// Restore groups first so restored scenarios can reference existing group IDs.
	groupKeys := make([]string, 0, len(before.Groups))
	for k := range before.Groups {
		groupKeys = append(groupKeys, k)
	}
	sort.Strings(groupKeys)
	for _, gk := range groupKeys {
		snap := before.Groups[gk]
		if !snap.Exists {
			cur, err := queries.GetActiveCrewGroupByKey(ctx, store.GetActiveCrewGroupByKeyParams{
				TenantID: tenantID, OwnerActorID: ownerActorID, GroupKey: gk,
			})
			if err != nil && !errors.Is(err, pgx.ErrNoRows) {
				return err
			}
			if err == nil {
				if err := queries.DeleteAllCrewGroupMembers(ctx, store.DeleteAllCrewGroupMembersParams{
					GroupID: cur.ID, TenantID: tenantID, OwnerActorID: ownerActorID,
				}); err != nil {
					return err
				}
				if err := queries.SoftDeleteCrewGroup(ctx, store.SoftDeleteCrewGroupParams{
					ID: cur.ID, TenantID: tenantID, OwnerActorID: ownerActorID,
				}); err != nil {
					return err
				}
			}
			continue
		}
		if _, err := queries.UpdateCrewGroup(ctx, store.UpdateCrewGroupParams{
			ID: snap.ID, TenantID: tenantID, OwnerActorID: ownerActorID,
			Name: snap.Name, TemplateKind: snap.TemplateKind, PurposeSlot: snap.PurposeSlot, FocusArea: snap.FocusArea,
		}); err != nil {
			return err
		}
		if err := queries.DeleteAllCrewGroupMembers(ctx, store.DeleteAllCrewGroupMembersParams{
			GroupID: snap.ID, TenantID: tenantID, OwnerActorID: ownerActorID,
		}); err != nil {
			return err
		}
		for _, mid := range snap.MemberActorIDs {
			if err := queries.InsertCrewGroupMember(ctx, store.InsertCrewGroupMemberParams{
				GroupID: snap.ID, TenantID: tenantID, OwnerActorID: ownerActorID, AgentActorID: mid,
			}); err != nil {
				return err
			}
		}
	}

	scenarioKeys := make([]string, 0, len(before.Scenarios))
	for k := range before.Scenarios {
		scenarioKeys = append(scenarioKeys, k)
	}
	sort.Strings(scenarioKeys)
	for _, sk := range scenarioKeys {
		snap := before.Scenarios[sk]
		if !snap.Exists {
			cur, err := queries.GetActiveCrewScenarioByKey(ctx, store.GetActiveCrewScenarioByKeyParams{
				TenantID: tenantID, OwnerActorID: ownerActorID, ScenarioKey: sk,
			})
			if err != nil && !errors.Is(err, pgx.ErrNoRows) {
				return err
			}
			if err == nil {
				if err := queries.DeleteAllCrewScenarioRoles(ctx, store.DeleteAllCrewScenarioRolesParams{
					ScenarioID: cur.ID, TenantID: tenantID, OwnerActorID: ownerActorID,
				}); err != nil {
					return err
				}
				if err := queries.SoftDeleteCrewScenario(ctx, store.SoftDeleteCrewScenarioParams{
					ID: cur.ID, TenantID: tenantID, OwnerActorID: ownerActorID,
				}); err != nil {
					return err
				}
			}
			continue
		}
		var groupID pgtype.Text
		if snap.GroupID != nil && *snap.GroupID != "" {
			groupID = pgtype.Text{String: *snap.GroupID, Valid: true}
		}
		var activeRev pgtype.Text
		if snap.ActiveRevisionID != nil && *snap.ActiveRevisionID != "" {
			activeRev = pgtype.Text{String: *snap.ActiveRevisionID, Valid: true}
		}
		if _, err := queries.UpdateCrewScenario(ctx, store.UpdateCrewScenarioParams{
			ID: snap.ID, TenantID: tenantID, OwnerActorID: ownerActorID,
			Name: snap.Name, TemplateKind: snap.TemplateKind, FocusArea: snap.FocusArea, GroupID: groupID,
			EntryAgentActorID: snap.EntryAgentActorID, ActiveRevisionID: activeRev,
		}); err != nil {
			return err
		}
		if err := queries.DeleteAllCrewScenarioRoles(ctx, store.DeleteAllCrewScenarioRolesParams{
			ScenarioID: snap.ID, TenantID: tenantID, OwnerActorID: ownerActorID,
		}); err != nil {
			return err
		}
		for _, r := range snap.Roles {
			var ht pgtype.Text
			if r.HandoffToActorID != nil && *r.HandoffToActorID != "" {
				ht = pgtype.Text{String: *r.HandoffToActorID, Valid: true}
			}
			if err := queries.UpsertCrewScenarioRole(ctx, store.UpsertCrewScenarioRoleParams{
				ScenarioID:       snap.ID,
				TenantID:         tenantID,
				OwnerActorID:     ownerActorID,
				AgentActorID:     r.ActorID,
				RoleKind:         r.RoleKind,
				Responsibility:   r.Responsibility,
				HandoffToActorID: ht,
				HandoffMode:      r.HandoffMode,
				Ordinal:          int32(r.Ordinal),
			}); err != nil {
				return err
			}
		}
	}
	return nil
}
