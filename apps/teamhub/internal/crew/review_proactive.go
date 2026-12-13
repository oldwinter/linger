package crew

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	internalapi "github.com/simplexai-labs/linger/contracts-go/teamhubinternal"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

// GetRevisionReview computes exact before/after comparable task metrics and recorded feedback for a revision.
func (s *Service) GetRevisionReview(ctx context.Context, tenantID, ownerActorID, revisionID string) (httpapi.CrewRevisionReview, error) {
	queries := store.New(s.pool)
	owned := scopeOwner(queries, tenantID, ownerActorID)
	revRow, err := owned.revision(ctx, revisionID)
	if errors.Is(err, pgx.ErrNoRows) {
		return httpapi.CrewRevisionReview{}, ErrRevisionNotFound
	}
	if err != nil {
		return httpapi.CrewRevisionReview{}, err
	}
	return s.computeRevisionReview(ctx, queries, tenantID, ownerActorID, revRow)
}

// SubmitRevisionFeedback persists explicit user feedback and updates preferences/suppressions
// so subsequent Another Me diagnoses reflect the user's stated preference.
func (s *Service) SubmitRevisionFeedback(
	ctx context.Context,
	tenantID, ownerActorID, revisionID string,
	req httpapi.CrewFeedbackRequest,
) (httpapi.CrewFeedbackResponse, error) {
	switch req.Outcome {
	case httpapi.CrewFeedbackKeepHelpful, httpapi.CrewFeedbackTweakNeeded, httpapi.CrewFeedbackRevertPreferred:
	default:
		return httpapi.CrewFeedbackResponse{}, ErrInvalid
	}
	note := ""
	if req.Note != nil {
		if hasDisallowedControlOrInvalidUTF8(*req.Note, true) {
			return httpapi.CrewFeedbackResponse{}, ErrInvalid
		}
		note = clipRunes(*req.Note, 400)
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return httpapi.CrewFeedbackResponse{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	queries := store.New(tx)

	if err := queries.EnsureCrewOwnerState(ctx, store.EnsureCrewOwnerStateParams{
		TenantID: tenantID, OwnerActorID: ownerActorID,
	}); err != nil {
		return httpapi.CrewFeedbackResponse{}, err
	}
	ownerState, err := lockOwnerState(ctx, queries, tenantID, ownerActorID)
	if err != nil {
		return httpapi.CrewFeedbackResponse{}, err
	}
	owned := scopeOwner(queries, tenantID, ownerActorID)
	revRow, err := owned.revision(ctx, revisionID)
	if errors.Is(err, pgx.ErrNoRows) {
		return httpapi.CrewFeedbackResponse{}, ErrRevisionNotFound
	}
	if err != nil {
		return httpapi.CrewFeedbackResponse{}, err
	}

	fbRow, err := queries.InsertCrewFeedback(ctx, store.InsertCrewFeedbackParams{
		ID:           idgen.New("cfb"),
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		RevisionID:   revisionID,
		Outcome:      string(req.Outcome),
		Note:         note,
	})
	if err != nil {
		return httpapi.CrewFeedbackResponse{}, err
	}

	// Update owner preferences to steer future diagnoses based on explicit feedback.
	preferred := nonNilStrings(ownerState.PreferredTemplates)
	declined := nonNilStrings(ownerState.DeclinedMatterKeys)
	if req.Outcome == httpapi.CrewFeedbackKeepHelpful {
		tpl := httpapi.CrewTemplateKind(revRow.TemplateKind)
		if validTemplateKind(tpl) && !slices.Contains(preferred, string(tpl)) {
			preferred = appendUniqueBounded(preferred, string(tpl), MaxPreferredTemplates)
		}
	} else if req.Outcome == httpapi.CrewFeedbackRevertPreferred {
		for _, sk := range revRow.ScenarioKeys {
			patternKey := fmt.Sprintf("pattern:%s:%s", revRow.TemplateKind, sk)
			declined = appendUniqueBounded(declined, patternKey, 50)
		}
		if revRow.SuggestionID.Valid {
			sug, sErr := owned.suggestion(ctx, revRow.SuggestionID.String)
			if sErr != nil && !errors.Is(sErr, pgx.ErrNoRows) {
				return httpapi.CrewFeedbackResponse{}, sErr
			}
			if sErr == nil {
				declined = appendUniqueBounded(declined, sug.MatterKey, 50)
				if err := queries.UpsertCrewSuppression(ctx, store.UpsertCrewSuppressionParams{
					TenantID:            tenantID,
					OwnerActorID:        ownerActorID,
					MatterKey:           sug.MatterKey,
					Scope:               "permanent",
					EvidenceFingerprint: sug.EvidenceFingerprint,
					Reason:              "user preferred original division of labor",
				}); err != nil {
					return httpapi.CrewFeedbackResponse{}, err
				}
			}
		}
	}
	ownerState, err = owned.updatePrefs(
		ctx,
		ownerState.ProactiveEnabled,
		ownerState.SnoozedUntil,
		preferred,
		declined,
	)
	if err != nil {
		return httpapi.CrewFeedbackResponse{}, err
	}
	review, err := s.computeRevisionReview(ctx, queries, tenantID, ownerActorID, revRow)
	if err != nil {
		return httpapi.CrewFeedbackResponse{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return httpapi.CrewFeedbackResponse{}, err
	}

	fbModel := httpapi.CrewFeedbackRecord{
		Id:         fbRow.ID,
		RevisionId: fbRow.RevisionID,
		Outcome:    httpapi.CrewFeedbackOutcome(fbRow.Outcome),
		CreatedAt:  fbRow.CreatedAt.Time.UTC(),
	}
	if fbRow.Note != "" {
		n := fbRow.Note
		fbModel.Note = &n
	}
	return httpapi.CrewFeedbackResponse{
		Feedback:    fbModel,
		Preferences: projectPreferences(ownerState),
		Review:      review,
	}, nil
}

// CheckProactiveCrew evaluates whether new structured usage evidence warrants one low-interruption
// proactive crew suggestion for the owner's Another Me Direct Room.
// It short-circuits at zero LLM cost whenever disabled, snoozed, unchanged, or below threshold.
func (s *Service) CheckProactiveCrew(ctx context.Context, agentManagementID, roomID string) (internalapi.ProactiveCrewCheckResponse, error) {
	queries := store.New(s.pool)
	roomParams := store.GetAnotherMeRoomForAgentParams{
		AgentManagementID: agentManagementID,
		RoomID:            roomID,
	}
	room, err := queries.GetAnotherMeRoomForAgent(ctx, roomParams)
	if errors.Is(err, pgx.ErrNoRows) {
		return internalapi.ProactiveCrewCheckResponse{}, ErrNotFound
	}
	if err != nil {
		return internalapi.ProactiveCrewCheckResponse{}, err
	}
	tenantID := room.TenantID
	ownerActorID := room.HumanActorID

	if err := queries.EnsureCrewOwnerState(ctx, store.EnsureCrewOwnerStateParams{
		TenantID: tenantID, OwnerActorID: ownerActorID,
	}); err != nil {
		return internalapi.ProactiveCrewCheckResponse{}, err
	}

	// Atomically allocate a monotonic per-owner snapshot token and capture owner state,
	// snapshot wall-clock time, evidence, open proposals, and crew state inside one short
	// transaction committed BEFORE model invocation. Computing now from AllocateCrewDiagnosisToken's
	// DB wall clock after row-lock acquisition aligns evidence windows with token order across
	// concurrent hosts without letting a future sequence timestamp expire valid evidence, while
	// short-circuits roll back with zero writes and inference always runs outside DB transactions.
	snapTx, err := s.pool.Begin(ctx)
	if err != nil {
		return internalapi.ProactiveCrewCheckResponse{}, err
	}
	defer func() { _ = snapTx.Rollback(ctx) }()
	snapQueries := store.New(snapTx)

	proToken, err := snapQueries.AllocateCrewDiagnosisToken(ctx, store.AllocateCrewDiagnosisTokenParams{
		TenantID: tenantID, OwnerActorID: ownerActorID,
	})
	if err != nil {
		return internalapi.ProactiveCrewCheckResponse{}, err
	}
	now := s.snapshotNow(proToken.DbNow)
	ownerState := ownerStateFromAllocatedToken(proToken)
	if !ownerState.ProactiveEnabled {
		return internalapi.ProactiveCrewCheckResponse{Action: internalapi.ProactiveCrewCheckDisabled}, nil
	}
	if ownerState.SnoozedUntil.Valid && now.Before(ownerState.SnoozedUntil.Time) {
		return internalapi.ProactiveCrewCheckResponse{Action: internalapi.ProactiveCrewCheckSnoozed}, nil
	}

	owned := scopeOwner(snapQueries, tenantID, ownerActorID)
	evidence, err := owned.evidence(ctx, now)
	if err != nil {
		return internalapi.ProactiveCrewCheckResponse{}, err
	}
	if len(evidence.Items) == 0 || len(evidence.ActiveHelpers) == 0 {
		return internalapi.ProactiveCrewCheckResponse{Action: internalapi.ProactiveCrewCheckInsufficientEvidence}, nil
	}
	if ownerState.LastEvaluatedEvidenceFingerprint == evidence.EvidenceFingerprint {
		return internalapi.ProactiveCrewCheckResponse{Action: internalapi.ProactiveCrewCheckUnchanged}, nil
	}
	// Do not nag if an unexpired proposed suggestion already exists.
	existingSugs, err := snapQueries.ListCrewSuggestionsByOwner(ctx, store.ListCrewSuggestionsByOwnerParams{
		TenantID: tenantID, OwnerActorID: ownerActorID,
	})
	if err != nil {
		return internalapi.ProactiveCrewCheckResponse{}, err
	}
	for _, existing := range existingSugs {
		if existing.Status == string(httpapi.CrewSuggestionStatusProposed) && now.Before(existing.ExpiresAt.Time) {
			return internalapi.ProactiveCrewCheckResponse{Action: internalapi.ProactiveCrewCheckUnchanged}, nil
		}
	}
	if s.diagnoser == nil {
		reason := "CREW_MODEL_UNCONFIGURED"
		return internalapi.ProactiveCrewCheckResponse{Action: internalapi.ProactiveCrewCheckUnavailable, ReasonCode: &reason}, nil
	}
	groups, scenarios, err := loadCrewState(ctx, snapQueries, tenantID, ownerActorID)
	if err != nil {
		return internalapi.ProactiveCrewCheckResponse{}, err
	}
	if err := snapTx.Commit(ctx); err != nil {
		return internalapi.ProactiveCrewCheckResponse{}, err
	}
	diagInput := DiagnosisInput{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		TemplateLens: httpapi.CrewTemplateLensAuto,
		StateVersion: ownerState.StateVersion,
		Groups:       groups,
		Scenarios:    scenarios,
		Preferences:  projectPreferences(ownerState),
		Evidence:     evidence,
	}
	draft, err := s.diagnoser.Diagnose(ctx, diagInput)
	if err != nil {
		reason := availabilityErrorCode(err)
		return internalapi.ProactiveCrewCheckResponse{Action: internalapi.ProactiveCrewCheckUnavailable, ReasonCode: &reason}, nil
	}
	if err := validateDiagnosisDraft(&draft, diagInput); err != nil {
		reason := availabilityErrorCode(err)
		return internalapi.ProactiveCrewCheckResponse{Action: internalapi.ProactiveCrewCheckUnavailable, ReasonCode: &reason}, nil
	}

	now = s.clockNow()
	payloadJSON, err := encodeSuggestionPayload(draft, evidence.Items, 0)
	if err != nil {
		return internalapi.ProactiveCrewCheckResponse{}, err
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return internalapi.ProactiveCrewCheckResponse{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	txQueries := store.New(tx)

	// Re-lock owner state after the model call so late/raced proactive runs never persist,
	// supersede newer proposals, record stale fingerprints, or emit false alerts.
	liveOwner, err := lockOwnerState(ctx, txQueries, tenantID, ownerActorID)
	if err != nil {
		return internalapi.ProactiveCrewCheckResponse{}, err
	}
	if !liveOwner.ProactiveEnabled {
		return internalapi.ProactiveCrewCheckResponse{Action: internalapi.ProactiveCrewCheckDisabled}, nil
	}
	if liveOwner.SnoozedUntil.Valid && now.Before(liveOwner.SnoozedUntil.Time) {
		return internalapi.ProactiveCrewCheckResponse{Action: internalapi.ProactiveCrewCheckSnoozed}, nil
	}
	if liveOwner.StateVersion != ownerState.StateVersion {
		reason := "CREW_SUGGESTION_STALE"
		return internalapi.ProactiveCrewCheckResponse{Action: internalapi.ProactiveCrewCheckUnchanged, ReasonCode: &reason}, nil
	}
	if liveOwner.LastProactiveCheckedAt.Valid && !proToken.AllocatedAt.Time.After(liveOwner.LastProactiveCheckedAt.Time) {
		reason := "CREW_SUGGESTION_STALE"
		return internalapi.ProactiveCrewCheckResponse{Action: internalapi.ProactiveCrewCheckUnchanged, ReasonCode: &reason}, nil
	}
	liveSugs, err := listOwnerSuggestions(ctx, txQueries, tenantID, ownerActorID)
	if err != nil {
		return internalapi.ProactiveCrewCheckResponse{}, err
	}
	for _, existing := range liveSugs {
		if existing.Status == string(httpapi.CrewSuggestionStatusProposed) && now.Before(existing.ExpiresAt.Time) {
			return internalapi.ProactiveCrewCheckResponse{Action: internalapi.ProactiveCrewCheckUnchanged}, nil
		}
	}
	if _, err := revalidateDraftOperationsInTx(ctx, txQueries, tenantID, ownerActorID, nil, draft); err != nil {
		if errors.Is(err, ErrHelperArchived) || errors.Is(err, ErrHelperUnavailable) || errors.Is(err, ErrSuggestionStale) {
			reason := availabilityErrorCode(err)
			return internalapi.ProactiveCrewCheckResponse{Action: internalapi.ProactiveCrewCheckUnavailable, ReasonCode: &reason}, nil
		}
		return internalapi.ProactiveCrewCheckResponse{}, err
	}

	if err := txQueries.RecordCrewProactiveCheck(ctx, store.RecordCrewProactiveCheckParams{
		TenantID:            tenantID,
		OwnerActorID:        ownerActorID,
		EvidenceFingerprint: evidence.EvidenceFingerprint,
		CheckedAt:           proToken.AllocatedAt,
	}); err != nil {
		return internalapi.ProactiveCrewCheckResponse{}, err
	}

	if draft.Verdict != httpapi.CrewVerdictPropose {
		if err := tx.Commit(ctx); err != nil {
			return internalapi.ProactiveCrewCheckResponse{}, err
		}
		return internalapi.ProactiveCrewCheckResponse{Action: internalapi.ProactiveCrewCheckNoChangeNeeded}, nil
	}

	// Deduplicate against snoozed or permanently dismissed suppressions for this matter.
	sup, supErr := txQueries.GetCrewSuppression(ctx, store.GetCrewSuppressionParams{
		TenantID: tenantID, OwnerActorID: ownerActorID, MatterKey: draft.MatterKey,
	})
	if supErr != nil && !errors.Is(supErr, pgx.ErrNoRows) {
		return internalapi.ProactiveCrewCheckResponse{}, supErr
	}
	if supErr == nil {
		if sup.Scope == "permanent" {
			if err := tx.Commit(ctx); err != nil {
				return internalapi.ProactiveCrewCheckResponse{}, err
			}
			return internalapi.ProactiveCrewCheckResponse{Action: internalapi.ProactiveCrewCheckSuppressed}, nil
		}
		if sup.Scope == "snooze" && sup.UntilAt.Valid && now.Before(sup.UntilAt.Time) {
			if err := tx.Commit(ctx); err != nil {
				return internalapi.ProactiveCrewCheckResponse{}, err
			}
			return internalapi.ProactiveCrewCheckResponse{Action: internalapi.ProactiveCrewCheckSnoozed}, nil
		}
	}

	sugID := idgen.New("csug")
	expiresAt := now.Add(DefaultSuggestionTTLHours * time.Hour)
	if _, err := insertAndSupersedeSuggestionInTx(ctx, txQueries, store.InsertCrewSuggestionParams{
		ID:                  sugID,
		TenantID:            tenantID,
		OwnerActorID:        ownerActorID,
		Origin:              string(httpapi.CrewSuggestionOriginProactive),
		Status:              string(httpapi.CrewSuggestionStatusProposed),
		Verdict:             string(draft.Verdict),
		TemplateLens:        string(httpapi.CrewTemplateLensAuto),
		RecommendedTemplate: string(draft.RecommendedTemplate),
		FocusAreas:          []string{},
		MatterKey:           draft.MatterKey,
		EvidenceFingerprint: evidence.EvidenceFingerprint,
		BaseCrewVersion:     ownerState.StateVersion,
		ModelUsed:           draft.ModelUsed,
		PayloadJson:         payloadJSON,
		ExpiresAt:           pgtype.Timestamptz{Time: expiresAt, Valid: true},
	}); err != nil {
		return internalapi.ProactiveCrewCheckResponse{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return internalapi.ProactiveCrewCheckResponse{}, err
	}
	return internalapi.ProactiveCrewCheckResponse{
		Action:       internalapi.ProactiveCrewCheckProposed,
		SuggestionId: &sugID,
	}, nil
}

func (s *Service) resolveAvailability(ctx context.Context, queries *store.Queries, tenantID, ownerActorID string) httpapi.CrewAvailability {
	if s.diagnoser == nil {
		code := "CREW_MODEL_UNCONFIGURED"
		return httpapi.CrewAvailability{Status: httpapi.CrewAvailabilityUnconfigured, ReasonCode: &code}
	}
	// If a non-ModelDiagnoser test diagnoser is injected, report ready unless placement shows otherwise.
	if _, isLiveModel := s.diagnoser.(*ModelDiagnoser); !isLiveModel {
		label := "configured"
		return httpapi.CrewAvailability{Status: httpapi.CrewAvailabilityReady, ModelLabel: &label}
	}
	placement, err := queries.GetOwnerAnotherMePlacement(ctx, store.GetOwnerAnotherMePlacementParams{
		TenantID: tenantID, OwnerActorID: ownerActorID,
	})
	if errors.Is(err, pgx.ErrNoRows) || !placement.ComputerID.Valid || placement.ComputerRemovedAt.Valid {
		code := "CREW_MODEL_UNCONFIGURED"
		return httpapi.CrewAvailability{Status: httpapi.CrewAvailabilityUnconfigured, ReasonCode: &code}
	}
	if err != nil {
		code := "CREW_RUNTIME_UNAVAILABLE"
		return httpapi.CrewAvailability{Status: httpapi.CrewAvailabilityUnconfigured, ReasonCode: &code}
	}
	if placement.ComputerStatus != "online" {
		code := "CREW_COMPUTER_OFFLINE"
		return httpapi.CrewAvailability{Status: httpapi.CrewAvailabilityOffline, ReasonCode: &code}
	}
	label := strings.TrimSpace(placement.RuntimeModel)
	if label == "" && placement.LocalRuntimeType.Valid {
		label = placement.LocalRuntimeType.String
	}
	avail := httpapi.CrewAvailability{Status: httpapi.CrewAvailabilityReady}
	if label != "" {
		avail.ModelLabel = &label
	}
	return avail
}

func availabilityErrorCode(err error) string {
	switch {
	case errors.Is(err, ErrModelUnconfigured):
		return "CREW_MODEL_UNCONFIGURED"
	case errors.Is(err, ErrComputerOffline):
		return "CREW_COMPUTER_OFFLINE"
	case errors.Is(err, ErrInvalidModelOutput):
		return "CREW_DIAGNOSIS_INVALID_OUTPUT"
	case errors.Is(err, ErrHelperArchived):
		return "CREW_HELPER_ARCHIVED"
	case errors.Is(err, ErrHelperUnavailable):
		return "CREW_HELPER_UNAVAILABLE"
	case errors.Is(err, ErrSuggestionStale):
		return "CREW_SUGGESTION_STALE"
	default:
		return "CREW_RUNTIME_UNAVAILABLE"
	}
}

func (s *Service) computeRevisionReview(
	ctx context.Context,
	queries *store.Queries,
	tenantID, ownerActorID string,
	revRow store.CrewRevision,
) (httpapi.CrewRevisionReview, error) {
	var before httpapi.CrewWindowMetrics
	if len(revRow.BaselineMetricsJson) > 0 {
		_ = json.Unmarshal(revRow.BaselineMetricsJson, &before)
	}
	if before.WindowDays < 1 {
		before.WindowDays = DefaultWindowDays
	}

	appliedAt := revRow.AppliedAt.Time.UTC()
	scenarioKeys := nonNilStrings(revRow.ScenarioKeys)
	until := revRow.UndoneAt
	if len(scenarioKeys) > 0 {
		nextAt, nextErr := queries.GetNextCrewRevisionAppliedAtForScenarios(ctx, store.GetNextCrewRevisionAppliedAtForScenariosParams{
			TenantID:     tenantID,
			OwnerActorID: ownerActorID,
			RevisionID:   revRow.ID,
			Since:        pgtype.Timestamptz{Time: appliedAt, Valid: true},
			ScenarioKeys: scenarioKeys,
		})
		if nextErr != nil {
			return httpapi.CrewRevisionReview{}, nextErr
		}
		if nextAt.Valid && (!until.Valid || nextAt.Time.Before(until.Time)) {
			until = nextAt
		}
	}
	obsRows, err := queries.ListCrewTaskObservationsByRevision(ctx, store.ListCrewTaskObservationsByRevisionParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		RevisionID:   revRow.ID,
		ScenarioKeys: scenarioKeys,
		Since:        pgtype.Timestamptz{Time: appliedAt, Valid: true},
		Until:        until,
	})
	if err != nil {
		return httpapi.CrewRevisionReview{}, err
	}
	daysElapsed := max(1, int(s.clockNow().Sub(appliedAt).Hours()/24)+1)
	after := httpapi.CrewWindowMetrics{
		WindowDays: daysElapsed,
		Since:      &appliedAt,
	}
	for _, obs := range obsRows {
		if obs.Status == "running" {
			continue
		}
		after.ComparableTaskCount++
		if obs.ManualHandoffNeeded {
			after.ManualHandoffCount++
		}
		if obs.Reassigned {
			after.ReassignmentCount++
		}
		after.RepeatReminderCount += int(obs.RepeatReminderCount)
	}

	fbRows, err := queries.ListCrewFeedbackByRevision(ctx, store.ListCrewFeedbackByRevisionParams{
		TenantID: tenantID, OwnerActorID: ownerActorID, RevisionID: revRow.ID,
	})
	if err != nil {
		return httpapi.CrewRevisionReview{}, err
	}
	feedback := make([]httpapi.CrewFeedbackRecord, 0, len(fbRows))
	for _, fb := range fbRows {
		item := httpapi.CrewFeedbackRecord{
			Id:         fb.ID,
			RevisionId: fb.RevisionID,
			Outcome:    httpapi.CrewFeedbackOutcome(fb.Outcome),
			CreatedAt:  fb.CreatedAt.Time.UTC(),
		}
		if fb.Note != "" {
			n := fb.Note
			item.Note = &n
		}
		feedback = append(feedback, item)
	}

	readiness := httpapi.CrewReviewInsufficientData
	if after.ComparableTaskCount >= MinimumReviewComparableTasks {
		readiness = httpapi.CrewReviewReady
	}
	return httpapi.CrewRevisionReview{
		RevisionId:             revRow.ID,
		Readiness:              readiness,
		MinimumComparableTasks: MinimumReviewComparableTasks,
		Before:                 before,
		After:                  after,
		Feedback:               feedback,
	}, nil
}

func (s *Service) projectRevisionSummary(
	ctx context.Context,
	queries *store.Queries,
	tenantID, ownerActorID string,
	revRow store.CrewRevision,
	_ int64,
) (httpapi.CrewRevisionSummary, error) {
	review, err := s.computeRevisionReview(ctx, queries, tenantID, ownerActorID, revRow)
	if err != nil {
		return httpapi.CrewRevisionSummary{}, err
	}
	undoable := !revRow.UndoneAt.Valid
	var blockedReason *string
	if revRow.UndoneAt.Valid {
		r := "already_undone"
		blockedReason = &r
	} else {
		var beforeSnap, afterSnap revisionSnapshot
		if json.Unmarshal(revRow.BeforeSnapshotJson, &beforeSnap) == nil &&
			json.Unmarshal(revRow.AfterSnapshotJson, &afterSnap) == nil {
			check, cErr := detectUndoConflictTx(ctx, queries, tenantID, ownerActorID, beforeSnap, afterSnap)
			if cErr != nil {
				return httpapi.CrewRevisionSummary{}, cErr
			}
			if check.ConflictDetail != "" {
				undoable = false
				r := check.BlockedReason
				if r == "" {
					r = "later_changes_conflict"
				}
				blockedReason = &r
			}
		}
	}
	model := httpapi.CrewRevisionSummary{
		Id:                  revRow.ID,
		BaseCrewVersion:     revRow.BaseCrewVersion,
		AppliedCrewVersion:  revRow.AppliedCrewVersion,
		TemplateKind:        httpapi.CrewEffectiveTemplateKind(revRow.TemplateKind),
		AppliedOperationIds: nonNilStrings(revRow.AppliedOperationIds),
		Summary:             revRow.Summary,
		Undoable:            undoable,
		UndoBlockedReason:   blockedReason,
		AppliedAt:           revRow.AppliedAt.Time.UTC(),
		Review:              review,
	}
	if revRow.SuggestionID.Valid {
		sid := revRow.SuggestionID.String
		model.SuggestionId = &sid
	}
	if revRow.WarmNote != "" {
		wn := revRow.WarmNote
		model.WarmNote = &wn
	}
	if revRow.UndoneAt.Valid {
		ut := revRow.UndoneAt.Time.UTC()
		model.UndoneAt = &ut
	}
	return model, nil
}
