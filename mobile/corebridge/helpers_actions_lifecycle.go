package corebridge

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/helpers"
	"github.com/oldwinter/linger/mobile/internal/state"
)

type pendingGoalHandoffAttempt struct {
	helperID         string
	goalID           string
	workItemID       string
	targetAgentID    string
	wantedIDs        []string
	selectedItems    []helpers.HandoffCandidateItem
	hoPrev           api.HelperHandoffPreview
	useLegacyHandoff bool
	legacyTargetRoom string
	goalCompleted    bool
	resolved         api.WorkItem
	updatedAt        time.Time
}

func (r *Runtime) lookupHandoffAttempt(key, helperID, goalID, targetAgentID string, wantedIDs []string) *pendingGoalHandoffAttempt {
	if key == "" {
		return nil
	}
	r.mu.RLock()
	defer r.mu.RUnlock()
	att := r.handoffAttempts[key]
	if att == nil {
		return nil
	}
	if att.helperID != helperID || att.goalID != goalID || att.targetAgentID != targetAgentID || !slices.Equal(att.wantedIDs, wantedIDs) {
		return nil
	}
	cp := *att
	return &cp
}

func (r *Runtime) saveHandoffAttempt(key string, att pendingGoalHandoffAttempt) {
	if key == "" {
		return
	}
	att.updatedAt = time.Now().UTC()
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.handoffAttempts == nil {
		r.handoffAttempts = make(map[string]*pendingGoalHandoffAttempt, 8)
	}
	if len(r.handoffAttempts) >= 64 {
		var oldestKey string
		var oldestTime time.Time
		for k, v := range r.handoffAttempts {
			if oldestKey == "" || v.updatedAt.Before(oldestTime) {
				oldestKey = k
				oldestTime = v.updatedAt
			}
		}
		if oldestKey != "" {
			delete(r.handoffAttempts, oldestKey)
		}
	}
	cp := att
	r.handoffAttempts[key] = &cp
}

func (r *Runtime) handleHelpersGoalCreate(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		HelperID       string   `json:"helper_id"`
		Title          string   `json:"title"`
		DoneCriteria   string   `json:"done_criteria,omitempty"`
		ReusedLessons  []string `json:"reused_lessons,omitempty"`
		IdempotencyKey string   `json:"idempotency_key,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	hid := strings.TrimSpace(p.HelperID)
	title := strings.TrimSpace(p.Title)
	if hid == "" || title == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: helper_id and title are required")
	}
	client, tenantID, err := r.requireHelpersClient(ctx)
	if err != nil {
		return nil, "NOT_CONNECTED", err
	}
	snap := r.store.Snapshot()
	h, ok := findHelperInSnapshot(snap, hid)
	if !ok {
		return nil, "NOT_FOUND", fmt.Errorf("corebridge: helper %q not found", hid)
	}
	if h.IsArchived() {
		return nil, "HELPER_ARCHIVED", helpers.ErrHelperArchived
	}

	var descParts []string
	if dc := strings.TrimSpace(p.DoneCriteria); dc != "" {
		descParts = append(descParts, dc)
	}
	if len(p.ReusedLessons) > 0 {
		clean := make([]string, 0, len(p.ReusedLessons))
		for _, l := range p.ReusedLessons {
			if t := strings.TrimSpace(l); t != "" {
				clean = append(clean, "- "+t)
			}
		}
		if len(clean) > 0 {
			descParts = append(descParts, "Confirmed lessons:\n"+strings.Join(clean, "\n"))
		}
	}
	pri := "medium"
	wiIn := api.WorkItemCreateInput{
		Kind:             "issue",
		Title:            title,
		Priority:         &pri,
		AssigneeActorIDs: []string{h.AgentID},
	}
	if len(descParts) > 0 {
		desc := strings.Join(descParts, "\n\n")
		wiIn.Description = &desc
	}
	if h.RoomID != "" {
		wiIn.OriginRoomID = &h.RoomID
	}
	idemKey := strings.TrimSpace(p.IdempotencyKey)
	if idemKey == "" {
		idemKey = newDocIdempotencyKey("hlpgoal_")
	}
	created, err := client.CreateWorkItemIdempotent(ctx, tenantID, wiIn, idemKey)
	if err != nil {
		return nil, classifyHelperAPIError(err), err
	}
	_ = r.store.RefreshActiveHost(ctx)
	r.coalescer.MarkDirty("helpers", "work")
	return map[string]any{
		"work_item": created,
		"helpers":   nonNilSlice(r.store.Helpers()),
	}, "", nil
}

func (r *Runtime) handleHelpersGoalCompletePreview(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		HelperID string `json:"helper_id"`
		GoalID   string `json:"goal_id"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	hid := strings.TrimSpace(p.HelperID)
	gid := strings.TrimSpace(p.GoalID)
	if hid == "" || gid == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: helper_id and goal_id are required")
	}
	snap := r.store.Snapshot()
	h, ok := findHelperInSnapshot(snap, hid)
	if !ok {
		return nil, "NOT_FOUND", fmt.Errorf("corebridge: helper %q not found", hid)
	}
	var targetGoal *helpers.Goal
	for i := range h.Goals {
		if h.Goals[i].ID == gid || h.Goals[i].WorkItemID == gid {
			cp := h.Goals[i]
			targetGoal = &cp
			break
		}
	}
	if targetGoal == nil {
		return nil, "NOT_FOUND", fmt.Errorf("corebridge: goal %q not found", gid)
	}

	preview, code, pErr := r.buildGoalCompletionPreview(ctx, snap, h, *targetGoal)
	if pErr != nil {
		return nil, code, pErr
	}
	return preview, "", nil
}

func (r *Runtime) buildGoalCompletionPreview(
	ctx context.Context,
	snap state.Snapshot,
	h helpers.Helper,
	targetGoal helpers.Goal,
) (helpers.CompletionHandoffPreview, string, error) {
	preview := helpers.BuildCompletionHandoff(h, targetGoal, snap.Helpers, nil)
	// Use the authoritative server handoff preview whenever supported by TeamHub,
	// forcing Selected=false on every candidate to preserve strict opt-in semantics.
	if client, tenantID := r.optionalHelpersClient(ctx, snap); client != nil {
		wiID := targetGoal.WorkItemID
		if wiID == "" {
			wiID = targetGoal.ID
		}
		hoPrev, err := client.PreviewHelperHandoff(ctx, tenantID, h.AgentID, api.HelperHandoffPreviewRequest{
			Mode:       "to_new_helper",
			WorkItemID: &wiID,
		})
		if err == nil {
			serverItems := make([]helpers.HandoffCandidateItem, 0, len(hoPrev.CandidateItems))
			for _, cand := range hoPrev.CandidateItems {
				serverItems = append(serverItems, helpers.HandoffCandidateItem{
					ID:         cand.CandidateID,
					Title:      cand.Title,
					Detail:     cand.Content,
					SourceKind: cand.SourceKind,
					SourceRef:  cand.SourceRef,
					Selected:   false, // Always unchecked by default!
				})
			}
			preview.Items = serverItems
			preview.PreviewSource = "server"
			preview.PreviewToken = helpers.ComputeCompletionPreviewToken(targetGoal.ID, serverItems)
			return preview, "", nil
		}
		if !api.IsHelperEndpointNotSupported(err) {
			return helpers.CompletionHandoffPreview{}, classifyHelperAPIError(err), err
		}
	}
	return preview, "", nil
}

func (r *Runtime) handleHelpersGoalComplete(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		HelperID              string   `json:"helper_id"`
		GoalID                string   `json:"goal_id"`
		ResolutionSummary     string   `json:"resolution_summary,omitempty"`
		Force                 bool     `json:"force,omitempty"`
		ForceReason           string   `json:"force_reason,omitempty"`
		HandoffTargetHelperID string   `json:"handoff_target_helper_id,omitempty"`
		SelectedItemIDs       []string `json:"selected_item_ids,omitempty"`
		PreviewToken          string   `json:"preview_token,omitempty"`
		ExpectedHandoffCount  *int     `json:"expected_handoff_count,omitempty"`
		IdempotencyKey        string   `json:"idempotency_key,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	hid := strings.TrimSpace(p.HelperID)
	gid := strings.TrimSpace(p.GoalID)
	if hid == "" || gid == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: helper_id and goal_id are required")
	}
	client, tenantID, err := r.requireHelpersClient(ctx)
	if err != nil {
		return nil, "NOT_CONNECTED", err
	}
	snap := r.store.Snapshot()
	h, ok := findHelperInSnapshot(snap, hid)
	if !ok {
		return nil, "NOT_FOUND", fmt.Errorf("corebridge: helper %q not found", hid)
	}
	if h.IsArchived() {
		return nil, "HELPER_ARCHIVED", helpers.ErrHelperArchived
	}

	var targetGoal *helpers.Goal
	for i := range h.Goals {
		if h.Goals[i].ID == gid || h.Goals[i].WorkItemID == gid {
			cp := h.Goals[i]
			targetGoal = &cp
			break
		}
	}
	if targetGoal == nil {
		return nil, "NOT_FOUND", fmt.Errorf("corebridge: goal %q not found", gid)
	}

	// Deduplicate non-blank requested candidate IDs and detect count mismatch up front.
	wantedIDs := make([]string, 0, len(p.SelectedItemIDs))
	wantedSeen := make(map[string]bool, len(p.SelectedItemIDs))
	for _, rawID := range p.SelectedItemIDs {
		if trimmed := strings.TrimSpace(rawID); trimmed != "" && !wantedSeen[trimmed] {
			wantedSeen[trimmed] = true
			wantedIDs = append(wantedIDs, trimmed)
		}
	}
	if p.ExpectedHandoffCount != nil && *p.ExpectedHandoffCount != len(wantedIDs) {
		return nil, "HANDOFF_COUNT_MISMATCH", helpers.ErrHandoffCountMismatch
	}
	intentionalNoHandoff := len(wantedIDs) == 0

	workItemID := targetGoal.WorkItemID
	if workItemID == "" {
		workItemID = targetGoal.ID
	}

	baseKey := strings.TrimSpace(p.IdempotencyKey)
	if baseKey == "" {
		baseKey = newDocIdempotencyKey("hlpdone_")
	}
	attemptKey := r.store.SessionFor(ctx).Scope + "|" + baseKey
	completeKey := baseKey + ":complete"
	handoffKey := baseKey + ":handoff"

	var (
		selectedItems    []helpers.HandoffCandidateItem
		targetHelper     *helpers.HandoffTarget
		hoPrev           api.HelperHandoffPreview
		useLegacyHandoff bool
		legacyTargetRoom string
		resumedAttempt   *pendingGoalHandoffAttempt
	)
	if !intentionalNoHandoff {
		// If retrying or replaying an already-validated attempt with the same idempotency_key
		// (e.g., after CompleteHelperGoal succeeded and added a summary deliverable that shifts
		// server candidate indices), reuse the exact validated preflight payload so retry never
		// fails spuriously or delivers a shifted item.
		if prevAtt := r.lookupHandoffAttempt(attemptKey, h.ID, targetGoal.ID, strings.TrimSpace(p.HandoffTargetHelperID), wantedIDs); prevAtt != nil {
			resumedAttempt = prevAtt
			selectedItems = prevAtt.selectedItems
			targetHelper = &helpers.HandoffTarget{HelperID: prevAtt.targetAgentID, Permitted: true}
			hoPrev = prevAtt.hoPrev
			useLegacyHandoff = prevAtt.useLegacyHandoff
			legacyTargetRoom = prevAtt.legacyTargetRoom
		} else {
			preview, pCode, pErr := r.buildGoalCompletionPreview(ctx, snap, h, *targetGoal)
			if pErr != nil {
				return nil, pCode, pErr
			}
			if tok := strings.TrimSpace(p.PreviewToken); tok != "" && preview.PreviewToken != "" && tok != preview.PreviewToken {
				return nil, "HANDOFF_PREVIEW_STALE", helpers.ErrHandoffPreviewStale
			}
			var vErr error
			selectedItems, targetHelper, vErr = helpers.ValidateHandoffSelection(preview, wantedIDs, p.HandoffTargetHelperID)
			if vErr != nil {
				code := "INVALID_PAYLOAD"
				switch {
				case errors.Is(vErr, helpers.ErrHandoffTargetNotPermitted):
					code = "HANDOFF_TARGET_NOT_ALLOWED"
				case errors.Is(vErr, helpers.ErrHandoffPreviewStale):
					code = "HANDOFF_PREVIEW_STALE"
				case errors.Is(vErr, helpers.ErrHandoffCountMismatch):
					code = "HANDOFF_COUNT_MISMATCH"
				}
				return nil, code, vErr
			}
			if len(selectedItems) != len(wantedIDs) || targetHelper == nil {
				return nil, "HANDOFF_PREVIEW_STALE", helpers.ErrHandoffPreviewStale
			}

			handoffItems := make([]api.HelperHandoffItemInput, 0, len(selectedItems))
			for _, it := range selectedItems {
				handoffItems = append(handoffItems, api.HelperHandoffItemInput{
					Title:      it.Title,
					Content:    it.Detail,
					SourceKind: normalizeHandoffSourceKind(it.SourceKind),
					SourceRef:  strings.TrimSpace(it.SourceRef),
				})
			}
			targetAgentID := targetHelper.HelperID
			// Preflight the exact selected items and target permission BEFORE completing the goal.
			var prevErr error
			hoPrev, prevErr = client.PreviewHelperHandoff(ctx, tenantID, h.AgentID, api.HelperHandoffPreviewRequest{
				Mode:               "to_existing_helper",
				TargetAgentActorID: &targetAgentID,
				WorkItemID:         &workItemID,
				SelectedItems:      handoffItems,
			})
			if prevErr == nil {
				if len(hoPrev.ConfirmedItems) != len(selectedItems) || strings.TrimSpace(hoPrev.PayloadSHA256) == "" {
					return nil, "HANDOFF_COUNT_MISMATCH", fmt.Errorf(
						"corebridge: server handoff preview confirmed %d of %d selected item(s)",
						len(hoPrev.ConfirmedItems), len(selectedItems),
					)
				}
			} else if api.IsHelperEndpointNotSupported(prevErr) {
				targetFull, found := findHelperInSnapshot(snap, targetHelper.HelperID)
				if !found || targetFull.IsArchived() || targetFull.RoomID == "" {
					return nil, "HANDOFF_TARGET_NOT_ALLOWED", helpers.ErrHandoffTargetNotPermitted
				}
				useLegacyHandoff = true
				legacyTargetRoom = targetFull.RoomID
			} else {
				return nil, classifyHelperAPIError(prevErr), prevErr
			}
		}
	}

	expectedVersion := int64(1)
	var existingWorkItem api.WorkItem
	for _, wi := range snap.WorkItems {
		if wi.ID == workItemID {
			existingWorkItem = wi
			if wi.Version > 0 {
				expectedVersion = wi.Version
			}
			break
		}
	}

	var summaryPtr *string
	if s := strings.TrimSpace(p.ResolutionSummary); s != "" {
		summaryPtr = &s
	}
	var forceReasonPtr *string
	if fr := strings.TrimSpace(p.ForceReason); fr != "" {
		forceReasonPtr = &fr
	}

	// Step 1: Complete goal (skipped if already completed on a retry after partial handoff failure).
	resolved := existingWorkItem
	alreadyCompleted := targetGoal.IsCompleted() || (resumedAttempt != nil && resumedAttempt.goalCompleted)
	if resumedAttempt != nil && resumedAttempt.resolved.ID != "" {
		resolved = resumedAttempt.resolved
	}
	if !alreadyCompleted {
		compResp, compErr := client.CompleteHelperGoal(ctx, tenantID, h.AgentID, workItemID, api.HelperGoalCompleteRequest{
			ExpectedVersion: expectedVersion,
			Summary:         summaryPtr,
			Force:           p.Force,
			ForceReason:     forceReasonPtr,
		}, completeKey)
		if compErr == nil {
			resolved = compResp.WorkItem
		} else if api.IsHelperEndpointNotSupported(compErr) {
			resText := "completed"
			if summaryPtr != nil {
				resText = *summaryPtr
			}
			resolved, compErr = client.TransitionWorkItemIdempotent(ctx, workItemID, "resolved", &resText, expectedVersion, completeKey)
			if compErr != nil {
				return nil, classifyHelperAPIError(compErr), compErr
			}
		} else {
			return nil, classifyHelperAPIError(compErr), compErr
		}
	}

	// Persist validated preflight attempt keyed by baseKey once goal completion succeeds
	// so partial-failure retries and duplicate replays reuse the exact confirmed payload.
	if !intentionalNoHandoff && targetHelper != nil {
		r.saveHandoffAttempt(attemptKey, pendingGoalHandoffAttempt{
			helperID:         h.ID,
			goalID:           targetGoal.ID,
			workItemID:       workItemID,
			targetAgentID:    targetHelper.HelperID,
			wantedIDs:        append([]string(nil), wantedIDs...),
			selectedItems:    append([]helpers.HandoffCandidateItem(nil), selectedItems...),
			hoPrev:           hoPrev,
			useLegacyHandoff: useLegacyHandoff,
			legacyTargetRoom: legacyTargetRoom,
			goalCompleted:    true,
			resolved:         resolved,
		})
	}

	// Intentional 0-selection: complete goal cleanly without handoff.
	if intentionalNoHandoff {
		_ = r.store.RefreshActiveHost(ctx)
		r.coalescer.MarkDirty("helpers", "work", "rooms")
		return map[string]any{
			"work_item":              resolved,
			"goal_completed":         true,
			"handoff_status":         "skipped_by_user",
			"handed_off_count":       0,
			"expected_handoff_count": 0,
			"idempotency_key":        baseKey,
			"helpers":                nonNilSlice(r.store.Helpers()),
		}, "", nil
	}

	// Step 2: Deliver ONLY explicitly selected items to the permitted active target (idempotent retry safe).
	handedOffCount := 0
	handoffID := ""
	if !useLegacyHandoff {
		targetAgentID := targetHelper.HelperID
		commitResp, cErr := client.CommitHelperHandoff(ctx, tenantID, h.AgentID, api.HelperHandoffCommitRequest{
			Mode:                   "to_existing_helper",
			ConfirmedPayloadSHA256: hoPrev.PayloadSHA256,
			ConfirmedItems:         hoPrev.ConfirmedItems,
			WorkItemID:             &workItemID,
			TargetAgentActorID:     &targetAgentID,
		}, handoffKey)
		if cErr != nil {
			_ = r.store.RefreshActiveHost(ctx)
			r.coalescer.MarkDirty("helpers", "work", "rooms")
			return map[string]any{
				"work_item":              resolved,
				"goal_completed":         true,
				"retryable":              true,
				"handoff_status":         "failed",
				"handed_off_count":       0,
				"expected_handoff_count": len(selectedItems),
				"idempotency_key":        baseKey,
				"underlying_code":        classifyHelperAPIError(cErr),
			}, "GOAL_COMPLETED_HANDOFF_FAILED", fmt.Errorf("corebridge: goal completed, but handoff failed: %w", cErr)
		}
		handoffID = strings.TrimSpace(commitResp.Handoff.ID)
		handedOffCount = len(commitResp.Handoff.Items)
		createdCount := len(commitResp.CreatedKnowledgeSources)
		if handedOffCount != len(selectedItems) || (createdCount > 0 && createdCount != len(selectedItems)) {
			_ = r.store.RefreshActiveHost(ctx)
			r.coalescer.MarkDirty("helpers", "work", "rooms")
			return map[string]any{
				"work_item":              resolved,
				"goal_completed":         true,
				"handoff_status":         "count_mismatch",
				"handoff_id":             handoffID,
				"handed_off_count":       handedOffCount,
				"expected_handoff_count": len(selectedItems),
				"idempotency_key":        baseKey,
			}, "HANDOFF_COUNT_MISMATCH", fmt.Errorf(
				"corebridge: goal completed, but handoff delivered %d of %d selected item(s)",
				handedOffCount, len(selectedItems),
			)
		}
	} else {
		var lines []string
		lines = append(lines, fmt.Sprintf("Handoff from %s (%s):", h.Name, targetGoal.Title))
		for _, it := range selectedItems {
			lines = append(lines, fmt.Sprintf("- %s: %s", it.Title, it.Detail))
		}
		if _, mErr := client.CreateMessage(ctx, legacyTargetRoom, api.CreateMessageRequest{
			RawMessage: strings.Join(lines, "\n"),
		}, handoffKey); mErr != nil {
			_ = r.store.RefreshActiveHost(ctx)
			r.coalescer.MarkDirty("helpers", "work", "rooms")
			return map[string]any{
				"work_item":              resolved,
				"goal_completed":         true,
				"retryable":              true,
				"handoff_status":         "failed",
				"handed_off_count":       0,
				"expected_handoff_count": len(selectedItems),
				"idempotency_key":        baseKey,
				"underlying_code":        classifyHelperAPIError(mErr),
			}, "GOAL_COMPLETED_HANDOFF_FAILED", fmt.Errorf("corebridge: goal completed, but handoff failed: %w", mErr)
		}
		handedOffCount = len(selectedItems)
	}

	_ = r.store.RefreshActiveHost(ctx)
	r.coalescer.MarkDirty("helpers", "work", "rooms")
	return map[string]any{
		"work_item":              resolved,
		"goal_completed":         true,
		"handoff_status":         "committed",
		"handoff_id":             handoffID,
		"handed_off_count":       handedOffCount,
		"expected_handoff_count": len(selectedItems),
		"idempotency_key":        baseKey,
		"helpers":                nonNilSlice(r.store.Helpers()),
	}, "", nil
}

func (r *Runtime) handleHelpersReminderConfigure(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		HelperID        string   `json:"helper_id"`
		RoutineID       string   `json:"routine_id,omitempty"`
		Enabled         bool     `json:"enabled"`
		Confirmed       bool     `json:"confirmed"`
		CadenceKind     string   `json:"cadence_kind,omitempty"`
		Hour            int      `json:"hour,omitempty"`
		Minute          int      `json:"minute,omitempty"`
		Weekdays        []string `json:"weekdays,omitempty"`
		IntervalHours   *int     `json:"interval_hours,omitempty"`
		IntervalMinutes *int     `json:"interval_minutes,omitempty"`
		RunAt           string   `json:"run_at,omitempty"`
		Timezone        string   `json:"timezone,omitempty"`
		Instruction     string   `json:"instruction,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	hid := strings.TrimSpace(p.HelperID)
	if hid == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: helper_id is required")
	}
	client, _, err := r.requireHelpersClient(ctx)
	if err != nil {
		return nil, "NOT_CONNECTED", err
	}
	snap := r.store.Snapshot()
	h, ok := findHelperInSnapshot(snap, hid)
	if !ok {
		return nil, "NOT_FOUND", fmt.Errorf("corebridge: helper %q not found", hid)
	}
	if h.IsArchived() {
		return nil, "HELPER_ARCHIVED", helpers.ErrHelperArchived
	}
	if p.Enabled {
		if h.Kind != helpers.KindOngoing {
			return nil, "INVALID_KIND", errors.New("corebridge: reminders are only supported for ongoing helpers")
		}
		if !p.Confirmed {
			return nil, "CONFIRMATION_REQUIRED", errors.New("corebridge: enabling reminders requires explicit confirmation")
		}
	}

	routineID := strings.TrimSpace(p.RoutineID)
	var existing *helpers.Reminder
	for i := range h.Reminders {
		if routineID == "" || h.Reminders[i].RoutineID == routineID {
			cp := h.Reminders[i]
			existing = &cp
			break
		}
	}

	cadenceIn := helperRoutineCadenceInput{
		Kind:            p.CadenceKind,
		Hour:            p.Hour,
		Minute:          p.Minute,
		Weekdays:        p.Weekdays,
		IntervalHours:   p.IntervalHours,
		IntervalMinutes: p.IntervalMinutes,
		RunAt:           p.RunAt,
		Timezone:        p.Timezone,
	}
	hasCadenceUpdate := strings.TrimSpace(p.CadenceKind) != "" ||
		len(p.Weekdays) > 0 ||
		p.IntervalHours != nil ||
		p.IntervalMinutes != nil ||
		strings.TrimSpace(p.RunAt) != ""

	// Validate cadence strictly BEFORE any room-open or routine API calls.
	var validatedCadence *api.RoutineCadence
	if existing == nil || hasCadenceUpdate {
		cad, cadErr := buildRoutineCadence(cadenceIn)
		if cadErr != nil {
			return nil, "INVALID_PAYLOAD", cadErr
		}
		validatedCadence = &cad
	}

	var saved api.Routine
	if existing != nil {
		rev := existing.Revision
		if rev < 1 {
			rev = 1
		}
		upd := api.RoutineUpdateInput{
			ExpectedRevision: rev,
			Enabled:          &p.Enabled,
			Cadence:          validatedCadence,
		}
		if instr := strings.TrimSpace(p.Instruction); instr != "" {
			upd.Instruction = &instr
		}
		saved, err = client.UpdateRoutineTyped(ctx, existing.RoutineID, upd)
		if err != nil {
			return nil, classifyHelperAPIError(err), err
		}
	} else {
		roomID := h.RoomID
		if roomID == "" {
			rm, rmErr := client.OpenDirectRoom(ctx, snap.TenantID, h.AgentID)
			if rmErr != nil {
				return nil, classifyHelperAPIError(rmErr), rmErr
			}
			roomID = rm.ID
		}
		instr := strings.TrimSpace(p.Instruction)
		if instr == "" {
			instr = h.Rule
		}
		if instr == "" {
			instr = h.Name
		}
		saved, err = client.CreateRoomRoutineTyped(ctx, roomID, api.RoutineCreateInput{
			Name:           h.Name,
			Instruction:    instr,
			Cadence:        *validatedCadence,
			Enabled:        &p.Enabled,
			MentionActorID: &h.AgentID,
		})
		if err != nil {
			return nil, classifyHelperAPIError(err), err
		}
	}

	_ = r.store.RefreshActiveHost(ctx)
	r.coalescer.MarkDirty("helpers", "work")
	return map[string]any{
		"routine": saved,
		"helpers": nonNilSlice(r.store.Helpers()),
	}, "", nil
}

func (r *Runtime) handleHelpersSourceAdd(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		HelperID        string `json:"helper_id"`
		SourceKind      string `json:"source_kind,omitempty"` // "note" | "document" | "wiki_page"
		Title           string `json:"title,omitempty"`
		Content         string `json:"content,omitempty"`
		DocumentID      string `json:"document_id,omitempty"`
		WikiPageKey     string `json:"wiki_page_key,omitempty"`
		Citation        string `json:"citation,omitempty"`
		OriginRoomID    string `json:"origin_room_id,omitempty"`
		OriginMessageID string `json:"origin_message_id,omitempty"`
		IdempotencyKey  string `json:"idempotency_key,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	hid := strings.TrimSpace(p.HelperID)
	sourceKind := strings.ToLower(strings.TrimSpace(p.SourceKind))
	if sourceKind == "" {
		sourceKind = "note"
	}
	content := strings.TrimSpace(p.Content)
	if hid == "" || (sourceKind == "note" && content == "") {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: helper_id and content are required")
	}
	client, tenantID, err := r.requireHelpersClient(ctx)
	if err != nil {
		return nil, "NOT_CONNECTED", err
	}
	snap := r.store.Snapshot()
	h, ok := findHelperInSnapshot(snap, hid)
	if !ok {
		return nil, "NOT_FOUND", fmt.Errorf("corebridge: helper %q not found", hid)
	}
	if h.IsArchived() {
		return nil, "HELPER_ARCHIVED", helpers.ErrHelperArchived
	}

	title := strings.TrimSpace(p.Title)
	if title == "" {
		title = h.Name + " Note"
	}

	req := api.HelperKnowledgeSourceCreateRequest{
		SourceKind:      sourceKind,
		Title:           title,
		Content:         content,
		ProvenanceLabel: strings.TrimSpace(p.Citation),
	}
	if docID := strings.TrimSpace(p.DocumentID); docID != "" {
		req.DocumentID = &docID
	}
	if wk := strings.TrimSpace(p.WikiPageKey); wk != "" {
		req.WikiPageKey = &wk
	}

	ks, err := client.CreateHelperKnowledgeSource(ctx, tenantID, h.AgentID, req, strings.TrimSpace(p.IdempotencyKey))
	if err == nil {
		_ = r.store.RefreshActiveHost(ctx)
		r.coalescer.MarkDirty("helpers", "library")
		docID := ""
		if ks.DocumentID != nil {
			docID = *ks.DocumentID
		}
		return map[string]any{
			"source": helpers.SourceNote{
				ID:              ks.ID,
				DocumentID:      docID,
				Title:           ks.Title,
				Content:         ks.Content,
				Citation:        ks.ProvenanceLabel,
				OriginRoomID:    strings.TrimSpace(p.OriginRoomID),
				OriginMessageID: strings.TrimSpace(p.OriginMessageID),
				UpdatedAt:       ks.UpdatedAt,
			},
		}, "", nil
	}
	if !api.IsHelperEndpointNotSupported(err) {
		return nil, classifyHelperAPIError(err), err
	}

	doc, uErr := uploadHelperNoteDocument(ctx, client, tenantID, title, content, strings.TrimSpace(p.Citation), strings.TrimSpace(p.IdempotencyKey))
	if uErr != nil {
		return nil, classifyHelperAPIError(uErr), uErr
	}
	_ = r.store.RefreshActiveHost(ctx)
	r.coalescer.MarkDirty("helpers", "library")
	return map[string]any{
		"document": doc,
		"source": helpers.SourceNote{
			ID:              doc.ID,
			DocumentID:      doc.ID,
			Title:           doc.Title,
			Content:         content,
			Citation:        strings.TrimSpace(p.Citation),
			OriginRoomID:    strings.TrimSpace(p.OriginRoomID),
			OriginMessageID: strings.TrimSpace(p.OriginMessageID),
			UpdatedAt:       doc.UpdatedAt,
		},
	}, "", nil
}

func (r *Runtime) handleHelpersSourceDelete(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		HelperID string `json:"helper_id"`
		SourceID string `json:"source_id"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	hid := strings.TrimSpace(p.HelperID)
	sid := strings.TrimSpace(p.SourceID)
	if hid == "" || sid == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: helper_id and source_id are required")
	}
	client, tenantID, err := r.requireHelpersClient(ctx)
	if err != nil {
		return nil, "NOT_CONNECTED", err
	}
	snap := r.store.Snapshot()
	h, ok := findHelperInSnapshot(snap, hid)
	if !ok {
		return nil, "NOT_FOUND", fmt.Errorf("corebridge: helper %q not found", hid)
	}
	if h.IsArchived() {
		return nil, "HELPER_ARCHIVED", helpers.ErrHelperArchived
	}
	if err := client.DeleteHelperKnowledgeSource(ctx, tenantID, h.AgentID, sid); err != nil {
		return nil, classifyHelperAPIError(err), err
	}
	_ = r.store.RefreshActiveHost(ctx)
	r.coalescer.MarkDirty("helpers")
	return map[string]any{"deleted": true, "source_id": sid}, "", nil
}

func (r *Runtime) handleHelpersArchivePreview(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		HelperID string `json:"helper_id"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	hid := strings.TrimSpace(p.HelperID)
	if hid == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: helper_id is required")
	}
	snap := r.store.Snapshot()
	h, ok := findHelperInSnapshot(snap, hid)
	if !ok {
		return nil, "NOT_FOUND", fmt.Errorf("corebridge: helper %q not found", hid)
	}

	if client, tenantID := r.optionalHelpersClient(ctx, snap); client != nil {
		if prev, err := client.PreviewTenantAgentArchive(ctx, tenantID, h.AgentID); err == nil {
			return mapServerArchivePreviewToImpact(h, prev), "", nil
		}
	}
	return helpers.BuildArchiveImpact(h), "", nil
}

func (r *Runtime) handleHelpersArchive(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		HelperID              string `json:"helper_id"`
		Disposition           string `json:"disposition,omitempty"`
		PendingDecisionPolicy string `json:"pending_decision_policy,omitempty"`
		OpenWorkPolicy        string `json:"open_work_policy,omitempty"`
		IdempotencyKey        string `json:"idempotency_key,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	hid := strings.TrimSpace(p.HelperID)
	if hid == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: helper_id is required")
	}
	client, tenantID, err := r.requireHelpersClient(ctx)
	if err != nil {
		return nil, "NOT_CONNECTED", err
	}
	snap := r.store.Snapshot()
	h, ok := findHelperInSnapshot(snap, hid)
	if !ok {
		return nil, "NOT_FOUND", fmt.Errorf("corebridge: helper %q not found", hid)
	}
	if h.IsArchived() {
		return HelperMutationDTO{
			Helper:       h,
			Helpers:      nonNilSlice(snap.Helpers),
			ActorAvatars: BuildActorAvatarMap(snap.Agents, snap.Actors, snap.Rooms, nil),
		}, "", nil
	}

	impact := helpers.BuildArchiveImpact(h)
	disp := strings.TrimSpace(p.Disposition)
	if disp == "wait" {
		return map[string]any{
			"archived":    false,
			"disposition": disp,
			"impact":      impact,
		}, "", nil
	}
	if err := helpers.ValidateArchiveDisposition(impact, disp); err != nil {
		return nil, "RUNNING_WORK_REQUIRES_DISPOSITION", err
	}

	activeRunPolicy := "block"
	if disp == "stop_and_archive" || disp == "cancel_and_archive" {
		activeRunPolicy = "cancel_and_archive"
	}
	pendingPolicy := strings.TrimSpace(p.PendingDecisionPolicy)
	if pendingPolicy == "" {
		if impact.PendingDecisionCount > 0 && disp != "" {
			pendingPolicy = "keep_open"
		} else {
			pendingPolicy = "block"
		}
	}
	openWorkPolicy := strings.TrimSpace(p.OpenWorkPolicy)
	if openWorkPolicy == "" {
		openWorkPolicy = "keep_open"
	}

	expectedRev := r.store.AgentConfigurationRevision(h.AgentID)
	archResp, err := client.ArchiveTenantAgent(ctx, tenantID, h.AgentID, api.AgentArchiveRequest{
		ExpectedConfigurationRevision: expectedRev,
		ActiveRunPolicy:               activeRunPolicy,
		PendingDecisionPolicy:         pendingPolicy,
		OpenWorkPolicy:                openWorkPolicy,
	}, strings.TrimSpace(p.IdempotencyKey))
	if err == nil {
		_ = r.store.RefreshActiveHost(ctx)
		r.coalescer.MarkDirty("helpers", "rooms", "work", "library")
		after := r.store.Snapshot()
		updated, found := findHelperInSnapshot(after, hid)
		if !found {
			updated = h
			updated.ArchivedAt = archResp.Agent.ArchivedAt
			updated.ReadOnly = true
		}
		return HelperMutationDTO{
			Helper:       updated,
			Helpers:      nonNilSlice(after.Helpers),
			ActorAvatars: helperAvatarsForSnapshot(after),
		}, "", nil
	}
	if !api.IsHelperEndpointNotSupported(err) {
		return nil, classifyHelperAPIError(err), err
	}

	// Fallback for older servers without POST /agents/{id}/archive:
	for _, rem := range h.Reminders {
		if rem.Enabled {
			disabled := false
			rev := rem.Revision
			if rev < 1 {
				rev = 1
			}
			_, _ = client.UpdateRoutineTyped(ctx, rem.RoutineID, api.RoutineUpdateInput{
				ExpectedRevision: rev,
				Enabled:          &disabled,
			})
		}
	}
	if h.RoomID != "" {
		if _, rErr := r.store.SetRoomArchive(ctx, h.RoomID, true); rErr != nil {
			return nil, classifyHelperAPIError(rErr), rErr
		}
	}
	_ = r.store.RefreshActiveHost(ctx)
	r.coalescer.MarkDirty("helpers", "rooms", "work", "library")
	after := r.store.Snapshot()
	updated, found := findHelperInSnapshot(after, hid)
	if !found {
		now := time.Now().UTC()
		updated = h
		updated.ArchivedAt = &now
		updated.ReadOnly = true
	}
	return HelperMutationDTO{
		Helper:       updated,
		Helpers:      nonNilSlice(after.Helpers),
		ActorAvatars: helperAvatarsForSnapshot(after),
	}, "", nil
}

func (r *Runtime) handleHelpersRestore(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		HelperID       string `json:"helper_id"`
		IdempotencyKey string `json:"idempotency_key,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	hid := strings.TrimSpace(p.HelperID)
	if hid == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: helper_id is required")
	}
	if !r.store.BeginHelperRestore(hid) {
		return nil, "RESTORE_IN_PROGRESS", errors.New("corebridge: helper restore is already in progress")
	}
	defer r.store.EndHelperRestore(hid)

	client, tenantID, err := r.requireHelpersClient(ctx)
	if err != nil {
		return nil, "NOT_CONNECTED", err
	}
	snap := r.store.Snapshot()
	h, ok := findHelperInSnapshot(snap, hid)
	if !ok {
		return nil, "NOT_FOUND", fmt.Errorf("corebridge: helper %q not found", hid)
	}

	// Restore safety invariants: NEVER backfill missed runs, NEVER auto-enable reminders.
	restoreOpts := helpers.SafeRestoreOptions()
	expectedRev := r.store.AgentConfigurationRevision(h.AgentID)

	_, err = client.RestoreTenantAgent(ctx, tenantID, h.AgentID, api.AgentRestoreRequest{
		ExpectedConfigurationRevision: expectedRev,
	}, strings.TrimSpace(p.IdempotencyKey))
	if err != nil {
		if !api.IsHelperEndpointNotSupported(err) {
			return nil, classifyHelperAPIError(err), err
		}
		if !restoreOpts.AutoEnableReminders {
			for _, rem := range h.Reminders {
				if rem.Enabled {
					disabled := false
					rev := rem.Revision
					if rev < 1 {
						rev = 1
					}
					_, _ = client.UpdateRoutineTyped(ctx, rem.RoutineID, api.RoutineUpdateInput{
						ExpectedRevision: rev,
						Enabled:          &disabled,
					})
				}
			}
		}
		if h.RoomID != "" {
			if _, rErr := r.store.SetRoomArchive(ctx, h.RoomID, false); rErr != nil {
				return nil, classifyHelperAPIError(rErr), rErr
			}
		}
	}

	_ = r.store.RefreshActiveHost(ctx)
	r.coalescer.MarkDirty("helpers", "rooms", "work", "library")
	after := r.store.Snapshot()
	updated, found := findHelperInSnapshot(after, hid)
	if !found {
		updated = h
		updated.ArchivedAt = nil
		updated.ReadOnly = false
	}
	return map[string]any{
		"helper":                updated,
		"helpers":               nonNilSlice(after.Helpers),
		"backfill_missed_runs":  restoreOpts.BackfillMissedRuns,
		"auto_enable_reminders": restoreOpts.AutoEnableReminders,
		"actor_avatars":         helperAvatarsForSnapshot(after),
	}, "", nil
}

func (r *Runtime) handleHelpersRemoveFromCollaboration(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		HelperID string `json:"helper_id"`
		RoomID   string `json:"room_id"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	hid := strings.TrimSpace(p.HelperID)
	rid := strings.TrimSpace(p.RoomID)
	if hid == "" || rid == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: helper_id and room_id are required")
	}
	client, _, err := r.requireHelpersClient(ctx)
	if err != nil {
		return nil, "NOT_CONNECTED", err
	}
	snap := r.store.Snapshot()
	h, ok := findHelperInSnapshot(snap, hid)
	if !ok {
		return nil, "NOT_FOUND", fmt.Errorf("corebridge: helper %q not found", hid)
	}
	if rid == h.RoomID {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: cannot remove helper from its own primary space; archive or delete instead")
	}
	if err := client.DeleteRoomMember(ctx, rid, h.AgentID); err != nil {
		return nil, classifyHelperAPIError(err), err
	}
	_ = r.store.RefreshActiveHost(ctx)
	r.coalescer.MarkDirty("helpers", "rooms")
	return map[string]any{
		"removed":   true,
		"helper_id": h.ID,
		"room_id":   rid,
		"helpers":   nonNilSlice(r.store.Helpers()),
	}, "", nil
}

func (r *Runtime) handleHelpersDelete(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		HelperID    string `json:"helper_id"`
		ConfirmName string `json:"confirm_name"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	hid := strings.TrimSpace(p.HelperID)
	if hid == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: helper_id is required")
	}
	client, tenantID, err := r.requireHelpersClient(ctx)
	if err != nil {
		return nil, "NOT_CONNECTED", err
	}
	snap := r.store.Snapshot()
	h, ok := findHelperInSnapshot(snap, hid)
	if !ok {
		return nil, "NOT_FOUND", fmt.Errorf("corebridge: helper %q not found", hid)
	}
	if h.RunningCount > 0 {
		return nil, "RUNNING_WORK_BLOCKS_DELETE", helpers.ErrRunningWorkRequiresChoice
	}
	if !strings.EqualFold(strings.TrimSpace(p.ConfirmName), strings.TrimSpace(h.Name)) {
		return nil, "CONFIRMATION_REQUIRED", errors.New("corebridge: confirm_name must match helper name to delete permanently")
	}
	if err := client.DeleteTenantAgent(ctx, tenantID, h.AgentID); err != nil {
		return nil, classifyHelperAPIError(err), err
	}
	_ = r.store.RefreshActiveHost(ctx)
	r.coalescer.MarkDirty("helpers", "rooms", "work", "library")
	return map[string]any{
		"deleted":   true,
		"helper_id": h.ID,
		"helpers":   nonNilSlice(r.store.Helpers()),
	}, "", nil
}

func (r *Runtime) handleHelpersSearch(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		Query           string `json:"query"`
		IncludeArchived *bool  `json:"include_archived,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	includeArchived := true
	if p.IncludeArchived != nil {
		includeArchived = *p.IncludeArchived
	}
	query := strings.TrimSpace(p.Query)
	snap := r.store.Snapshot()

	active := make([]helpers.Helper, 0)
	archived := make([]helpers.Helper, 0)
	lowQuery := strings.ToLower(query)

	ftsMatchIDs := map[string]bool{}
	if query != "" {
		if cs := r.store.CacheFor(ctx); cs != nil {
			if hits, err := cs.Search(ctx, query, 50); err == nil {
				for _, hit := range hits {
					if hit.EntityType == "helper" {
						ftsMatchIDs[hit.EntityID] = true
					}
				}
			}
		}
	}

	for _, h := range snap.Helpers {
		if h.IsArchived() && !includeArchived {
			continue
		}
		if query != "" && !ftsMatchIDs[h.ID] && !helperMatchesQuery(h, lowQuery) {
			continue
		}
		if h.IsArchived() {
			archived = append(archived, h)
		} else {
			active = append(active, h)
		}
	}
	return HelperSearchResultDTO{
		Query:        query,
		Active:       active,
		Archived:     archived,
		ActorAvatars: BuildActorAvatarMap(snap.Agents, snap.Actors, snap.Rooms, nil),
		Offline:      isHelpersSnapshotOffline(snap),
	}, "", nil
}

func (r *Runtime) handleHelpersSendMessage(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		HelperID string `json:"helper_id"`
		Text     string `json:"text"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	hid := strings.TrimSpace(p.HelperID)
	text := strings.TrimSpace(p.Text)
	if hid == "" || text == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: helper_id and text are required")
	}
	snap := r.store.Snapshot()
	h, ok := findHelperInSnapshot(snap, hid)
	if !ok {
		return nil, "NOT_FOUND", fmt.Errorf("corebridge: helper %q not found", hid)
	}
	if h.IsArchived() {
		return nil, "HELPER_ARCHIVED", helpers.ErrHelperArchived
	}
	roomID := h.RoomID
	if roomID == "" && !r.store.SessionFor(ctx).Online {
		if err := r.store.QueueHelperMessage(ctx, hid, h.AgentID, text); err != nil {
			return nil, "NOT_CONNECTED", err
		}
		r.coalescer.MarkDirty("helpers", "rooms")
		return map[string]any{"message": api.Message{}, "room_id": "", "queued_offline": true}, "", nil
	}
	if roomID == "" {
		client, tenantID, err := r.requireHelpersClient(ctx)
		if err != nil {
			return nil, "NOT_CONNECTED", err
		}
		rm, rmErr := client.OpenDirectRoom(ctx, tenantID, h.AgentID)
		if rmErr != nil {
			return nil, classifyHelperAPIError(rmErr), rmErr
		}
		roomID = rm.ID
	}
	msg, err := r.store.SendMessage(ctx, roomID, text, nil, nil)
	if err != nil {
		if isArch, _ := helpers.ClassifyArchivedRejection(err, false); isArch {
			return nil, "HELPER_ARCHIVED", err
		}
		return nil, classifyHelperAPIError(err), err
	}
	queuedOffline := msg.ID == ""
	r.coalescer.MarkDirty("helpers", "rooms", "room:"+roomID)
	return map[string]any{
		"message":        msg,
		"room_id":        roomID,
		"queued_offline": queuedOffline,
	}, "", nil
}

func (r *Runtime) handleHelpersDraftDismiss(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		DraftID string `json:"draft_id"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	did := strings.TrimSpace(p.DraftID)
	if did == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: draft_id is required")
	}
	if err := r.store.DismissHelperRecoveredDraft(ctx, did); err != nil {
		return nil, "", err
	}
	r.coalescer.MarkDirty("helpers")
	return map[string]any{
		"dismissed":        true,
		"recovered_drafts": nonNilSlice(r.store.HelperRecoveredDrafts()),
	}, "", nil
}
