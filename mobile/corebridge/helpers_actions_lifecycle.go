package corebridge

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/helpers"
)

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
	client, tenantID, err := r.requireHelpersClient()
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
	wiIn := api.WorkItemCreateInput{
		Kind:             "task",
		Title:            title,
		AssigneeActorIDs: []string{h.AgentID},
	}
	if len(descParts) > 0 {
		desc := strings.Join(descParts, "\n\n")
		wiIn.Description = &desc
	}
	if h.RoomID != "" {
		wiIn.OriginRoomID = &h.RoomID
	}
	created, err := client.CreateWorkItemIdempotent(ctx, tenantID, wiIn, strings.TrimSpace(p.IdempotencyKey))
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

	preview := helpers.BuildCompletionHandoff(h, *targetGoal, snap.Helpers, nil)

	// Enrich candidates from authoritative server handoff preview when available,
	// while strictly enforcing Selected=false by default on every candidate item.
	if client, tenantID := r.optionalHelpersClient(snap); client != nil {
		wiID := targetGoal.WorkItemID
		if wiID == "" {
			wiID = targetGoal.ID
		}
		if hoPrev, err := client.PreviewHelperHandoff(ctx, tenantID, h.AgentID, api.HelperHandoffPreviewRequest{
			Mode:       "to_new_helper",
			WorkItemID: &wiID,
		}); err == nil && len(hoPrev.CandidateItems) > 0 {
			serverItems := make([]helpers.HandoffCandidateItem, 0, len(hoPrev.CandidateItems))
			for _, cand := range hoPrev.CandidateItems {
				serverItems = append(serverItems, helpers.HandoffCandidateItem{
					ID:         cand.CandidateID,
					Title:      cand.Title,
					Detail:     cand.Content,
					SourceKind: cand.SourceKind,
					Selected:   false, // Always unchecked by default!
				})
			}
			preview.Items = serverItems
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
	client, tenantID, err := r.requireHelpersClient()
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

	preview := helpers.BuildCompletionHandoff(h, *targetGoal, snap.Helpers, nil)
	selectedItems, targetHelper, vErr := helpers.ValidateHandoffSelection(preview, p.SelectedItemIDs, p.HandoffTargetHelperID)
	if vErr != nil {
		code := "INVALID_PAYLOAD"
		if errors.Is(vErr, helpers.ErrHandoffTargetNotPermitted) {
			code = "HANDOFF_TARGET_NOT_ALLOWED"
		}
		return nil, code, vErr
	}

	expectedVersion := int64(1)
	workItemID := targetGoal.WorkItemID
	if workItemID == "" {
		workItemID = targetGoal.ID
	}
	for _, wi := range snap.WorkItems {
		if wi.ID == workItemID && wi.Version > 0 {
			expectedVersion = wi.Version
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

	var resolved api.WorkItem
	compResp, err := client.CompleteHelperGoal(ctx, tenantID, h.AgentID, workItemID, api.HelperGoalCompleteRequest{
		ExpectedVersion: expectedVersion,
		Summary:         summaryPtr,
		Force:           p.Force,
		ForceReason:     forceReasonPtr,
	}, strings.TrimSpace(p.IdempotencyKey))
	if err == nil {
		resolved = compResp.WorkItem
	} else if api.IsHelperEndpointNotSupported(err) {
		resText := "completed"
		if summaryPtr != nil {
			resText = *summaryPtr
		}
		resolved, err = client.TransitionWorkItemIdempotent(ctx, workItemID, "resolved", &resText, expectedVersion, strings.TrimSpace(p.IdempotencyKey))
		if err != nil {
			return nil, classifyHelperAPIError(err), err
		}
	} else {
		return nil, classifyHelperAPIError(err), err
	}

	// Deliver ONLY explicitly selected handoff entries to the permitted active target.
	handedOffCount := 0
	if len(selectedItems) > 0 && targetHelper != nil {
		handoffItems := make([]api.HelperHandoffItemInput, 0, len(selectedItems))
		for _, it := range selectedItems {
			sk := it.SourceKind
			if sk == "" || sk == "lesson" || sk == "summary" || sk == "note" {
				sk = "work_item_summary"
			}
			handoffItems = append(handoffItems, api.HelperHandoffItemInput{
				Title:      it.Title,
				Content:    it.Detail,
				SourceKind: sk,
			})
		}
		targetAgentID := targetHelper.HelperID
		hoPrev, pErr := client.PreviewHelperHandoff(ctx, tenantID, h.AgentID, api.HelperHandoffPreviewRequest{
			Mode:               "to_existing_helper",
			TargetAgentActorID: &targetAgentID,
			WorkItemID:         &workItemID,
			SelectedItems:      handoffItems,
		})
		if pErr == nil {
			handoffKey := strings.TrimSpace(p.IdempotencyKey)
			if handoffKey != "" {
				handoffKey += "_handoff"
			}
			_, cErr := client.CommitHelperHandoff(ctx, tenantID, h.AgentID, api.HelperHandoffCommitRequest{
				Mode:                   "to_existing_helper",
				ConfirmedPayloadSHA256: hoPrev.PayloadSHA256,
				ConfirmedItems:         hoPrev.ConfirmedItems,
				WorkItemID:             &workItemID,
				TargetAgentActorID:     &targetAgentID,
			}, handoffKey)
			if cErr != nil {
				return nil, classifyHelperAPIError(cErr), cErr
			}
			handedOffCount = len(selectedItems)
		} else if api.IsHelperEndpointNotSupported(pErr) {
			var lines []string
			lines = append(lines, fmt.Sprintf("Handoff from %s (%s):", h.Name, targetGoal.Title))
			for _, it := range selectedItems {
				lines = append(lines, fmt.Sprintf("- %s: %s", it.Title, it.Detail))
			}
			if targetFull, found := findHelperInSnapshot(snap, targetHelper.HelperID); found && targetFull.RoomID != "" && !targetFull.IsArchived() {
				handoffKey := strings.TrimSpace(p.IdempotencyKey)
				if handoffKey != "" {
					handoffKey += "_handoff"
				}
				if _, mErr := client.CreateMessage(ctx, targetFull.RoomID, api.CreateMessageRequest{
					RawMessage: strings.Join(lines, "\n"),
				}, handoffKey); mErr != nil {
					return nil, classifyHelperAPIError(mErr), mErr
				}
				handedOffCount = len(selectedItems)
			}
		} else {
			return nil, classifyHelperAPIError(pErr), pErr
		}
	}

	_ = r.store.RefreshActiveHost(ctx)
	r.coalescer.MarkDirty("helpers", "work", "rooms")
	return map[string]any{
		"work_item":        resolved,
		"handed_off_count": handedOffCount,
		"helpers":          nonNilSlice(r.store.Helpers()),
	}, "", nil
}

func (r *Runtime) handleHelpersReminderConfigure(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		HelperID    string   `json:"helper_id"`
		RoutineID   string   `json:"routine_id,omitempty"`
		Enabled     bool     `json:"enabled"`
		Confirmed   bool     `json:"confirmed"`
		CadenceKind string   `json:"cadence_kind,omitempty"`
		Hour        int      `json:"hour,omitempty"`
		Minute      int      `json:"minute,omitempty"`
		Weekdays    []string `json:"weekdays,omitempty"`
		Timezone    string   `json:"timezone,omitempty"`
		Instruction string   `json:"instruction,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	hid := strings.TrimSpace(p.HelperID)
	if hid == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: helper_id is required")
	}
	client, _, err := r.requireHelpersClient()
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

	var saved api.Routine
	if existing != nil {
		rev := existing.Revision
		if rev < 1 {
			rev = 1
		}
		upd := api.RoutineUpdateInput{
			ExpectedRevision: rev,
			Enabled:          &p.Enabled,
		}
		if instr := strings.TrimSpace(p.Instruction); instr != "" {
			upd.Instruction = &instr
		}
		if strings.TrimSpace(p.CadenceKind) != "" {
			cad := buildRoutineCadence(p.CadenceKind, p.Hour, p.Minute, p.Weekdays, p.Timezone)
			upd.Cadence = &cad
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
			Cadence:        buildRoutineCadence(p.CadenceKind, p.Hour, p.Minute, p.Weekdays, p.Timezone),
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
	client, tenantID, err := r.requireHelpersClient()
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
	client, tenantID, err := r.requireHelpersClient()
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

	if client, tenantID := r.optionalHelpersClient(snap); client != nil {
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
	client, tenantID, err := r.requireHelpersClient()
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

	client, tenantID, err := r.requireHelpersClient()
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
	client, _, err := r.requireHelpersClient()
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
	client, tenantID, err := r.requireHelpersClient()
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
		if cs := r.store.Cache(); cs != nil {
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
	if roomID == "" {
		client, tenantID, err := r.requireHelpersClient()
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
