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
	"github.com/oldwinter/linger/mobile/internal/state"
)

type pendingHelperCreateAttempt struct {
	tenantID     string
	name         string
	kind         helpers.Kind
	createdAgent api.TenantAgent
	agentID      string
	directRoomID string
	goalCreated  bool
	reminderDone bool
	sourceDone   bool
	updatedAt    time.Time
}

func (r *Runtime) lookupCreateAttempt(key, tenantID, name string, kind helpers.Kind) *pendingHelperCreateAttempt {
	if key == "" {
		return nil
	}
	r.mu.RLock()
	defer r.mu.RUnlock()
	att := r.createAttempts[key]
	if att == nil {
		return nil
	}
	if att.tenantID != tenantID || att.name != name || att.kind != kind {
		return nil
	}
	cp := *att
	return &cp
}

func (r *Runtime) saveCreateAttempt(key string, att pendingHelperCreateAttempt) {
	if key == "" {
		return
	}
	att.updatedAt = time.Now().UTC()
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.createAttempts == nil {
		r.createAttempts = make(map[string]*pendingHelperCreateAttempt, 8)
	}
	if len(r.createAttempts) >= 64 {
		var oldestKey string
		var oldestTime time.Time
		for k, v := range r.createAttempts {
			if oldestKey == "" || v.updatedAt.Before(oldestTime) {
				oldestKey = k
				oldestTime = v.updatedAt
			}
		}
		if oldestKey != "" {
			delete(r.createAttempts, oldestKey)
		}
	}
	cp := att
	r.createAttempts[key] = &cp
}

// HelperDetailDTO is returned by helpers.detail.
type HelperDetailDTO struct {
	Helper          helpers.Helper            `json:"helper"`
	Messages        []api.Message             `json:"messages"`
	RecoveredDrafts []helpers.RecoveredDraft  `json:"recovered_drafts"`
	RecentHandoffs  []api.HelperHandoff       `json:"recent_handoffs,omitempty"`
	ActorAvatars    map[string]ResolvedAvatar `json:"actor_avatars"`
	Offline         bool                      `json:"offline"`
}

// HelperSearchResultDTO is returned by helpers.search, separating active and
// read-only archived matches cleanly.
type HelperSearchResultDTO struct {
	Query        string                    `json:"query"`
	Active       []helpers.Helper          `json:"active"`
	Archived     []helpers.Helper          `json:"archived"`
	ActorAvatars map[string]ResolvedAvatar `json:"actor_avatars"`
	Offline      bool                      `json:"offline"`
}

// HelperMutationDTO is returned after creating, updating, archiving, restoring,
// or modifying a helper.
type HelperMutationDTO struct {
	Helper       helpers.Helper            `json:"helper"`
	Helpers      []helpers.Helper          `json:"helpers"`
	ActorAvatars map[string]ResolvedAvatar `json:"actor_avatars"`
}

func (r *Runtime) buildHelpersScope(snap state.Snapshot) HelpersScopeDTO {
	var hostID string
	if snap.ActiveHost != nil {
		hostID = snap.ActiveHost.ID
	}
	return HelpersScopeDTO{
		Helpers:         nonNilSlice(snap.Helpers),
		RecoveredDrafts: nonNilSlice(snap.HelperRecoveredDrafts),
		ActorAvatars:    BuildActorAvatarMap(snap.Agents, snap.Actors, snap.Rooms, nil),
		Offline:         isHelpersSnapshotOffline(snap),
		HostID:          hostID,
		TenantID:        snap.TenantID,
	}
}

func (r *Runtime) dispatchHelpersAction(
	ctx context.Context,
	actionType string,
	payload json.RawMessage,
) (any, string, bool, error) {
	switch actionType {
	case "helpers.list":
		data, code, err := r.handleHelpersList(ctx, payload)
		return data, code, true, err
	case "helpers.detail":
		data, code, err := r.handleHelpersDetail(ctx, payload)
		return data, code, true, err
	case "helpers.recommend":
		data, code, err := r.handleHelpersRecommend(payload)
		return data, code, true, err
	case "helpers.fromConversation.plan":
		data, code, err := r.handleHelpersFromConversationPlan(ctx, payload)
		return data, code, true, err
	case "helpers.fromConversation.commit":
		data, code, err := r.handleHelpersFromConversationCommit(ctx, payload)
		return data, code, true, err
	case "helpers.create":
		data, code, err := r.handleHelpersCreate(ctx, payload)
		return data, code, true, err
	case "helpers.update":
		data, code, err := r.handleHelpersUpdate(ctx, payload)
		return data, code, true, err
	case "helpers.goal.create":
		data, code, err := r.handleHelpersGoalCreate(ctx, payload)
		return data, code, true, err
	case "helpers.goal.completePreview":
		data, code, err := r.handleHelpersGoalCompletePreview(ctx, payload)
		return data, code, true, err
	case "helpers.goal.complete":
		data, code, err := r.handleHelpersGoalComplete(ctx, payload)
		return data, code, true, err
	case "helpers.reminder.configure":
		data, code, err := r.handleHelpersReminderConfigure(ctx, payload)
		return data, code, true, err
	case "helpers.source.add":
		data, code, err := r.handleHelpersSourceAdd(ctx, payload)
		return data, code, true, err
	case "helpers.source.delete":
		data, code, err := r.handleHelpersSourceDelete(ctx, payload)
		return data, code, true, err
	case "helpers.archive.preview":
		data, code, err := r.handleHelpersArchivePreview(ctx, payload)
		return data, code, true, err
	case "helpers.archive":
		data, code, err := r.handleHelpersArchive(ctx, payload)
		return data, code, true, err
	case "helpers.restore":
		data, code, err := r.handleHelpersRestore(ctx, payload)
		return data, code, true, err
	case "helpers.removeFromCollaboration":
		data, code, err := r.handleHelpersRemoveFromCollaboration(ctx, payload)
		return data, code, true, err
	case "helpers.delete":
		data, code, err := r.handleHelpersDelete(ctx, payload)
		return data, code, true, err
	case "helpers.search":
		data, code, err := r.handleHelpersSearch(ctx, payload)
		return data, code, true, err
	case "helpers.sendMessage":
		data, code, err := r.handleHelpersSendMessage(ctx, payload)
		return data, code, true, err
	case "helpers.draft.dismiss":
		data, code, err := r.handleHelpersDraftDismiss(ctx, payload)
		return data, code, true, err
	default:
		return nil, "", false, nil
	}
}

func (r *Runtime) handleHelpersList(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		Refresh         bool  `json:"refresh,omitempty"`
		IncludeArchived *bool `json:"include_archived,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	if p.Refresh && r.store.Client() != nil && !r.hasDemo() {
		if err := r.store.RefreshActiveHost(ctx); err != nil {
			snap := r.store.Snapshot()
			if len(snap.Helpers) == 0 {
				return nil, "", err
			}
		}
	}
	snap := r.store.Snapshot()
	dto := r.buildHelpersScope(snap)
	if p.IncludeArchived != nil && !*p.IncludeArchived {
		active := make([]helpers.Helper, 0, len(dto.Helpers))
		for _, h := range dto.Helpers {
			if !h.IsArchived() {
				active = append(active, h)
			}
		}
		dto.Helpers = active
	}
	return dto, "", nil
}

func (r *Runtime) handleHelpersDetail(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		HelperID string `json:"helper_id"`
		Refresh  bool   `json:"refresh,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	hid := strings.TrimSpace(p.HelperID)
	if hid == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: helper_id is required")
	}
	if p.Refresh && r.store.Client() != nil && !r.hasDemo() {
		_ = r.store.RefreshActiveHost(ctx)
	}
	snap := r.store.Snapshot()
	h, ok := findHelperInSnapshot(snap, hid)
	if !ok {
		return nil, "NOT_FOUND", fmt.Errorf("corebridge: helper %q not found", hid)
	}

	var recentHandoffs []api.HelperHandoff
	if client, tenantID := r.optionalHelpersClient(snap); client != nil {
		if ov, err := client.GetHelperOverview(ctx, tenantID, h.AgentID); err == nil {
			h = mergeOverviewIntoHelper(h, ov)
			recentHandoffs = nonNilSlice(ov.RecentHandoffs)
		}
	}

	var msgs []api.Message
	if h.RoomID != "" {
		if client := r.store.Client(); client != nil && !r.hasDemo() {
			_ = r.store.LoadRoomMessages(ctx, h.RoomID, false)
			if len(h.Sources) == 0 {
				if page, err := client.ListRoomDocuments(ctx, h.RoomID, docsRoomLimit, ""); err == nil && len(page.Items) > 0 {
					sources := make([]helpers.SourceNote, 0, len(page.Items))
					for _, doc := range page.Items {
						sources = append(sources, helpers.SourceNote{
							ID:           doc.ID,
							DocumentID:   doc.ID,
							Title:        doc.Title,
							Content:      doc.Title,
							Citation:     doc.Title,
							OriginRoomID: h.RoomID,
							UpdatedAt:    doc.UpdatedAt,
						})
					}
					h.Sources = sources
					h.SourceCount = len(sources)
				}
			}
		}
		msgs, _ = r.store.RoomMessages(h.RoomID)
	}
	drafts := make([]helpers.RecoveredDraft, 0)
	for _, dr := range snap.HelperRecoveredDrafts {
		if dr.HelperID == h.ID || (h.RoomID != "" && dr.RoomID == h.RoomID) {
			drafts = append(drafts, dr)
		}
	}
	return HelperDetailDTO{
		Helper:          h,
		Messages:        nonNilSlice(msgs),
		RecoveredDrafts: drafts,
		RecentHandoffs:  recentHandoffs,
		ActorAvatars:    BuildActorAvatarMap(snap.Agents, snap.Actors, snap.Rooms, msgs),
		Offline:         isHelpersSnapshotOffline(snap),
	}, "", nil
}

func (r *Runtime) handleHelpersRecommend(payload json.RawMessage) (any, string, error) {
	var p struct {
		Input        string `json:"input"`
		KindOverride string `json:"kind_override,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	var overridePtr *helpers.Kind
	if override := strings.TrimSpace(p.KindOverride); override != "" {
		kind, valid := helpers.NormalizeKind(override)
		if !valid {
			return nil, "INVALID_PAYLOAD", fmt.Errorf("corebridge: unsupported helper kind %q", override)
		}
		overridePtr = &kind
	}
	snap := r.store.Snapshot()
	return helpers.Recommend(p.Input, snap.Helpers, overridePtr), "", nil
}

func (r *Runtime) handleHelpersFromConversationPlan(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		Intent           string   `json:"intent"`
		PreferredPurpose string   `json:"preferred_purpose,omitempty"`
		SourceRoomID     string   `json:"source_room_id,omitempty"`
		SourceMessageIDs []string `json:"source_message_ids,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	intent := strings.TrimSpace(p.Intent)
	if intent == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: intent is required")
	}

	var overridePtr *helpers.Kind
	var wirePurpose *string
	if pref := strings.TrimSpace(p.PreferredPurpose); pref != "" {
		k, ok := helpers.NormalizeKind(pref)
		if !ok {
			return nil, "INVALID_PAYLOAD", fmt.Errorf("corebridge: unsupported helper kind %q", pref)
		}
		overridePtr = &k
		wp := k.WirePurpose()
		wirePurpose = &wp
	}

	snap := r.store.Snapshot()
	localRec := helpers.Recommend(intent, snap.Helpers, overridePtr)

	if client, _ := r.optionalHelpersClient(snap); client != nil {
		req := api.HelperIntakePlanRequest{
			Intent:           intent,
			PreferredPurpose: wirePurpose,
			SourceMessageIDs: p.SourceMessageIDs,
		}
		if rid := strings.TrimSpace(p.SourceRoomID); rid != "" {
			req.SourceRoomID = &rid
		}
		if plan, err := client.PlanHelperIntake(ctx, snap.TenantID, req); err == nil {
			if k, ok := helpers.NormalizeKind(plan.SelectedPurpose); ok && overridePtr == nil {
				localRec.RecommendedKind = k
				localRec.FollowUpKey = helpers.FollowUpPromptKey(k)
			}
			if len(plan.SimilarHelpers) > 0 && localRec.Match == nil {
				top := plan.SimilarHelpers[0]
				mk := helpers.KindGoal
				if top.Helper.HelperPurpose != nil {
					if parsed, ok := helpers.NormalizeKind(*top.Helper.HelperPurpose); ok {
						mk = parsed
					}
				}
				localRec.Match = &helpers.MatchCandidate{
					HelperID: top.Helper.ActorID,
					Name:     top.Helper.Name,
					Kind:     mk,
					Score:    0.9,
					Reason:   top.MatchReason,
				}
			}
			return map[string]any{
				"recommendation":            localRec,
				"conversation_extracts":     nonNilSlice(plan.ConversationExtracts),
				"similar_helpers":           nonNilSlice(plan.SimilarHelpers),
				"default_runtime_available": plan.DefaultRuntimeAvailable,
				"consent_required":          plan.ConsentRequired,
			}, "", nil
		}
	}

	return map[string]any{
		"recommendation":            localRec,
		"conversation_extracts":     []api.HelperConversationExtract{},
		"similar_helpers":           []api.HelperSimilarMatch{},
		"default_runtime_available": resolveDefaultHelperRuntime(ctx, nil, snap.TenantID, snap, "", "") != nil,
		"consent_required":          true,
	}, "", nil
}

func (r *Runtime) handleHelpersFromConversationCommit(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		Confirmed         bool     `json:"confirmed"`
		Action            string   `json:"action"` // "create_helper" | "reuse_helper"
		SourceRoomID      string   `json:"source_room_id,omitempty"`
		SourceMessageIDs  []string `json:"source_message_ids,omitempty"`
		ConfirmedSummary  string   `json:"confirmed_summary"`
		Name              string   `json:"name,omitempty"`
		Kind              string   `json:"kind,omitempty"`
		Rule              string   `json:"rule,omitempty"`
		Description       string   `json:"description,omitempty"`
		CreateInitialGoal bool     `json:"create_initial_goal,omitempty"`
		InitialGoalTitle  string   `json:"initial_goal_title,omitempty"`
		TargetHelperID    string   `json:"target_helper_id,omitempty"`
		ReuseMode         string   `json:"reuse_mode,omitempty"`
		GoalTitle         string   `json:"goal_title,omitempty"`
		NoteTitle         string   `json:"note_title,omitempty"`
		ComputerID        string   `json:"computer_id,omitempty"`
		Model             string   `json:"model,omitempty"`
		IdempotencyKey    string   `json:"idempotency_key,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	if !p.Confirmed {
		return nil, "CONSENT_REQUIRED", errors.New("corebridge: explicit user confirmation is required")
	}
	summary := strings.TrimSpace(p.ConfirmedSummary)
	if summary == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: confirmed_summary is required")
	}
	action := strings.TrimSpace(p.Action)
	if action != "create_helper" && action != "reuse_helper" {
		return nil, "INVALID_PAYLOAD", fmt.Errorf("corebridge: invalid action %q", action)
	}

	client, tenantID, err := r.requireHelpersClient()
	if err != nil {
		return nil, "NOT_CONNECTED", err
	}

	req := api.HelperFromConversationRequest{
		Confirmed:         true,
		Action:            action,
		SourceMessageIDs:  p.SourceMessageIDs,
		ConfirmedSummary:  summary,
		Name:              strings.TrimSpace(p.Name),
		HelperRule:        strings.TrimSpace(p.Rule),
		Description:       strings.TrimSpace(p.Description),
		CreateInitialGoal: p.CreateInitialGoal,
		InitialGoalTitle:  strings.TrimSpace(p.InitialGoalTitle),
		ReuseMode:         strings.TrimSpace(p.ReuseMode),
		GoalTitle:         strings.TrimSpace(p.GoalTitle),
		NoteTitle:         strings.TrimSpace(p.NoteTitle),
	}
	if rid := strings.TrimSpace(p.SourceRoomID); rid != "" {
		req.SourceRoomID = &rid
	}
	if action == "create_helper" {
		kind, ok := helpers.NormalizeKind(p.Kind)
		if !ok {
			kind = helpers.KindGoal
		}
		req.HelperPurpose = kind.WirePurpose()
		req.Runtime = resolveDefaultHelperRuntime(ctx, client, tenantID, r.store.Snapshot(), p.ComputerID, p.Model)
	} else {
		tid := strings.TrimSpace(p.TargetHelperID)
		if tid == "" {
			return nil, "INVALID_PAYLOAD", errors.New("corebridge: target_helper_id is required when reusing a helper")
		}
		snap := r.store.Snapshot()
		if h, found := findHelperInSnapshot(snap, tid); found && h.IsArchived() {
			return nil, "HELPER_ARCHIVED", helpers.ErrHelperArchived
		}
		req.TargetAgentActorID = &tid
		if req.ReuseMode == "" {
			req.ReuseMode = "add_knowledge_note"
		}
	}

	resp, err := client.CreateOrReuseHelperFromConversation(ctx, tenantID, req, strings.TrimSpace(p.IdempotencyKey))
	if err == nil {
		_ = r.store.RefreshActiveHost(ctx)
		r.coalescer.MarkDirty("helpers", "rooms", "work", "library")
		snap := r.store.Snapshot()
		h, _ := findHelperInSnapshot(snap, resp.Agent.Actor.ID)
		return map[string]any{
			"action":         resp.Action,
			"helper":         h,
			"direct_room_id": resp.DirectRoomID,
			"helpers":        nonNilSlice(snap.Helpers),
		}, "", nil
	}
	if !api.IsHelperEndpointNotSupported(err) {
		return nil, classifyHelperAPIError(err), err
	}

	// Fallback for older servers: add note or create helper via standard endpoints.
	if action == "reuse_helper" {
		title := strings.TrimSpace(p.NoteTitle)
		if title == "" {
			title = "Saved snippet"
		}
		notePayload, _ := json.Marshal(map[string]any{
			"helper_id":      strings.TrimSpace(p.TargetHelperID),
			"title":          title,
			"content":        summary,
			"origin_room_id": strings.TrimSpace(p.SourceRoomID),
		})
		return r.handleHelpersSourceAdd(ctx, notePayload)
	}
	createPayload, _ := json.Marshal(map[string]any{
		"name":                strings.TrimSpace(p.Name),
		"kind":                strings.TrimSpace(p.Kind),
		"description":         summary,
		"rule":                strings.TrimSpace(p.Rule),
		"initial_goal":        strings.TrimSpace(p.InitialGoalTitle),
		"source_note_title":   strings.TrimSpace(p.NoteTitle),
		"source_note_content": summary,
	})
	return r.handleHelpersCreate(ctx, createPayload)
}

func (r *Runtime) handleHelpersCreate(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		Name              string   `json:"name"`
		Kind              string   `json:"kind"`
		Description       string   `json:"description,omitempty"`
		InitialGoal       string   `json:"initial_goal,omitempty"`
		FollowUpAnswer    string   `json:"follow_up_answer,omitempty"`
		Rule              string   `json:"rule,omitempty"`
		EnableReminder    bool     `json:"enable_reminder,omitempty"`
		ReminderConfirmed bool     `json:"reminder_confirmed,omitempty"`
		ReminderCadence   string   `json:"reminder_cadence,omitempty"`
		ReminderHour      int      `json:"reminder_hour,omitempty"`
		ReminderMinute    int      `json:"reminder_minute,omitempty"`
		ReminderTimezone  string   `json:"reminder_timezone,omitempty"`
		SourceNoteTitle   string   `json:"source_note_title,omitempty"`
		SourceNoteContent string   `json:"source_note_content,omitempty"`
		SourceHelperID    string   `json:"source_helper_id,omitempty"`
		ReusedLessons     []string `json:"reused_lessons,omitempty"`
		AvatarKey         string   `json:"avatar_key,omitempty"`
		ComputerID        string   `json:"computer_id,omitempty"`
		Model             string   `json:"model,omitempty"`
		IdempotencyKey    string   `json:"idempotency_key,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	name := strings.TrimSpace(p.Name)
	if name == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: helper name is required")
	}
	kind, ok := helpers.NormalizeKind(p.Kind)
	if !ok {
		return nil, "INVALID_PAYLOAD", fmt.Errorf("corebridge: invalid helper kind %q", p.Kind)
	}
	if p.EnableReminder && (kind != helpers.KindOngoing || !p.ReminderConfirmed) {
		return nil, "CONFIRMATION_REQUIRED", errors.New("corebridge: ongoing reminder requires explicit user confirmation")
	}

	client, tenantID, err := r.requireHelpersClient()
	if err != nil {
		return nil, "NOT_CONNECTED", err
	}

	// If reusing confirmed lessons from an existing (active or archived) helper,
	// prefer the authoritative server preview+commit handoff API with SHA-256 verification.
	if len(p.ReusedLessons) > 0 && strings.TrimSpace(p.SourceHelperID) != "" {
		snap := r.store.Snapshot()
		if src, found := findHelperInSnapshot(snap, p.SourceHelperID); found {
			draft, dErr := helpers.BuildReuseDraft(src, p.ReusedLessons)
			if dErr != nil {
				return nil, "INVALID_PAYLOAD", dErr
			}
			items := make([]api.HelperHandoffItemInput, 0, len(draft.ConfirmedLessons))
			for i, lesson := range draft.ConfirmedLessons {
				items = append(items, api.HelperHandoffItemInput{
					Title:      fmt.Sprintf("Lesson %d", i+1),
					Content:    lesson,
					SourceKind: "custom",
				})
			}
			hoPrev, pErr := client.PreviewHelperHandoff(ctx, tenantID, src.AgentID, api.HelperHandoffPreviewRequest{
				Mode:          "to_new_helper",
				SelectedItems: items,
			})
			if pErr == nil {
				openDM := true
				goalTitle := strings.TrimSpace(p.InitialGoal)
				if kind == helpers.KindGoal && goalTitle == "" {
					goalTitle = strings.TrimSpace(p.Description)
				}
				commitResp, cErr := client.CommitHelperHandoff(ctx, tenantID, src.AgentID, api.HelperHandoffCommitRequest{
					Mode:                   "to_new_helper",
					ConfirmedPayloadSHA256: hoPrev.PayloadSHA256,
					ConfirmedItems:         hoPrev.ConfirmedItems,
					NewHelper: &api.HelperHandoffNewHelperSpec{
						Name:             name,
						Description:      strings.TrimSpace(p.Description),
						HelperPurpose:    kind.WirePurpose(),
						HelperRule:       strings.TrimSpace(p.Rule),
						Instructions:     buildHelperInstructions(kind, p.Description, p.Rule, p.FollowUpAnswer, draft.ConfirmedLessons),
						AvatarKey:        strings.TrimSpace(p.AvatarKey),
						Runtime:          resolveDefaultHelperRuntime(ctx, client, tenantID, snap, p.ComputerID, p.Model),
						InitialGoalTitle: goalTitle,
						OpenDirectRoom:   &openDM,
					},
				}, strings.TrimSpace(p.IdempotencyKey))
				if cErr == nil {
					_ = r.store.RefreshActiveHost(ctx)
					r.coalescer.MarkDirty("helpers", "rooms", "work", "library")
					after := r.store.Snapshot()
					createdID := strings.TrimSpace(commitResp.TargetAgent.Actor.ID)
					h, exists := findHelperInSnapshot(after, createdID)
					if !exists {
						dm := ""
						if commitResp.DirectRoomID != nil {
							dm = *commitResp.DirectRoomID
						}
						h = helpers.Helper{
							ID:          createdID,
							TenantID:    tenantID,
							AgentID:     createdID,
							RoomID:      dm,
							Name:        name,
							Kind:        kind,
							Description: strings.TrimSpace(p.Description),
							Rule:        strings.TrimSpace(p.Rule),
						}
					}
					return HelperMutationDTO{
						Helper:       h,
						Helpers:      nonNilSlice(after.Helpers),
						ActorAvatars: helperAvatarsForSnapshot(after),
					}, "", nil
				}
				if !api.IsHelperEndpointNotSupported(cErr) {
					return nil, classifyHelperAPIError(cErr), cErr
				}
			} else if !api.IsHelperEndpointNotSupported(pErr) {
				return nil, classifyHelperAPIError(pErr), pErr
			}
		}
	}

	baseKey := strings.TrimSpace(p.IdempotencyKey)
	if baseKey == "" {
		baseKey = newDocIdempotencyKey("hlpcreate_")
	}
	goalKey := baseKey + ":initial_goal"
	sourceKey := baseKey + ":initial_source"

	// Standard creation via CreateTenantAgent requires a valid local runtime placement
	// and model satisfying TeamHub's agent registration contract. Never silently switch
	// to cloud placement or strip helper_* fields on an arbitrary HTTP 400.
	// On partial-failure retries sharing the same idempotency_key, resume from the
	// already-created helper so retries NEVER duplicate the helper or its initial goal.
	var att pendingHelperCreateAttempt
	if prevAtt := r.lookupCreateAttempt(baseKey, tenantID, name, kind); prevAtt != nil {
		att = *prevAtt
	} else {
		rtCfg := resolveDefaultHelperRuntime(ctx, client, tenantID, r.store.Snapshot(), p.ComputerID, p.Model)
		if rtCfg == nil {
			return nil, "RUNTIME_PLACEMENT_REQUIRED", ErrRuntimePlacementRequired
		}
		instructions := buildHelperInstructions(kind, p.Description, p.Rule, p.FollowUpAnswer, p.ReusedLessons)
		body := map[string]any{
			"name":             name,
			"description":      strings.TrimSpace(p.Description),
			"instructions":     instructions,
			"runtime":          rtCfg,
			"helper_purpose":   kind.WirePurpose(),
			"open_direct_room": true,
		}
		if rule := strings.TrimSpace(p.Rule); rule != "" {
			body["helper_rule"] = rule
		}
		if avatarKey := strings.TrimSpace(p.AvatarKey); avatarKey != "" && IsValidAgentAvatarKey(avatarKey) {
			body["avatar_key"] = avatarKey
		}

		createdAgent, err := client.CreateTenantAgent(ctx, tenantID, body)
		if err != nil {
			return nil, classifyHelperAPIError(err), err
		}

		agentID := strings.TrimSpace(createdAgent.Actor.ID)
		directRoomID := ""
		if createdAgent.DirectRoomID != nil {
			directRoomID = strings.TrimSpace(*createdAgent.DirectRoomID)
		}
		if directRoomID == "" && agentID != "" {
			if rm, rmErr := client.OpenDirectRoom(ctx, tenantID, agentID); rmErr == nil && rm.ID != "" {
				directRoomID = rm.ID
			}
		}
		att = pendingHelperCreateAttempt{
			tenantID:     tenantID,
			name:         name,
			kind:         kind,
			createdAgent: createdAgent,
			agentID:      agentID,
			directRoomID: directRoomID,
		}
		r.saveCreateAttempt(baseKey, att)
	}

	createdAgent := att.createdAgent
	agentID := att.agentID
	directRoomID := att.directRoomID

	// Create initial goal using kind="issue" (TeamHub CreateForHuman rejects kind="task" with 503).
	// Never swallow errors; report partial failure cleanly and make retries idempotent via goalKey.
	goalTitle := strings.TrimSpace(p.InitialGoal)
	if kind == helpers.KindGoal && goalTitle == "" && strings.TrimSpace(p.Description) != "" {
		goalTitle = strings.TrimSpace(p.Description)
	}
	if goalTitle != "" && agentID != "" && !att.goalCreated {
		pri := "medium"
		wiIn := api.WorkItemCreateInput{
			Kind:             "issue",
			Title:            goalTitle,
			Priority:         &pri,
			AssigneeActorIDs: []string{agentID},
		}
		if fa := strings.TrimSpace(p.FollowUpAnswer); fa != "" {
			wiIn.Description = &fa
		}
		if directRoomID != "" {
			wiIn.OriginRoomID = &directRoomID
		}
		if _, wiErr := client.CreateWorkItemIdempotent(ctx, tenantID, wiIn, goalKey); wiErr != nil {
			_ = r.store.RefreshActiveHost(ctx)
			r.coalescer.MarkDirty("helpers", "rooms", "work", "library")
			return map[string]any{
				"helper_created":  true,
				"helper_id":       agentID,
				"room_id":         directRoomID,
				"goal_created":    false,
				"retryable":       true,
				"idempotency_key": baseKey,
				"underlying_code": classifyHelperAPIError(wiErr),
			}, "HELPER_CREATED_INITIAL_GOAL_FAILED", fmt.Errorf("corebridge: helper created, but creating initial goal failed: %w", wiErr)
		}
		att.goalCreated = true
		r.saveCreateAttempt(baseKey, att)
	}

	// Ongoing reminder: ONLY enabled when explicitly requested AND confirmed.
	if kind == helpers.KindOngoing && p.EnableReminder && p.ReminderConfirmed && directRoomID != "" && agentID != "" && !att.reminderDone {
		enabled := true
		cadence := buildRoutineCadence(p.ReminderCadence, p.ReminderHour, p.ReminderMinute, nil, p.ReminderTimezone)
		instr := strings.TrimSpace(p.Rule)
		if instr == "" {
			instr = strings.TrimSpace(p.FollowUpAnswer)
		}
		if instr == "" {
			instr = name
		}
		if _, remErr := client.CreateRoomRoutineTyped(ctx, directRoomID, api.RoutineCreateInput{
			Name:           name,
			Instruction:    instr,
			Cadence:        cadence,
			Enabled:        &enabled,
			MentionActorID: &agentID,
		}); remErr != nil {
			_ = r.store.RefreshActiveHost(ctx)
			r.coalescer.MarkDirty("helpers", "rooms", "work", "library")
			return map[string]any{
				"helper_created":  true,
				"helper_id":       agentID,
				"room_id":         directRoomID,
				"goal_created":    att.goalCreated,
				"retryable":       true,
				"idempotency_key": baseKey,
				"underlying_code": classifyHelperAPIError(remErr),
			}, "HELPER_CREATED_SETUP_FAILED", fmt.Errorf("corebridge: helper created, but enabling reminder failed: %w", remErr)
		}
		att.reminderDone = true
		r.saveCreateAttempt(baseKey, att)
	}

	// Reference initial material note (v1 knowledge-sources first, fallback to Document).
	if strings.TrimSpace(p.SourceNoteContent) != "" && agentID != "" && !att.sourceDone {
		noteTitle := strings.TrimSpace(p.SourceNoteTitle)
		if noteTitle == "" {
			noteTitle = name + " Notes"
		}
		if _, ksErr := client.CreateHelperKnowledgeSource(ctx, tenantID, agentID, api.HelperKnowledgeSourceCreateRequest{
			SourceKind: "note",
			Title:      noteTitle,
			Content:    strings.TrimSpace(p.SourceNoteContent),
		}, sourceKey); ksErr != nil {
			if api.IsHelperEndpointNotSupported(ksErr) {
				if _, docErr := uploadHelperNoteDocument(ctx, client, tenantID, noteTitle, p.SourceNoteContent, "", sourceKey); docErr != nil {
					_ = r.store.RefreshActiveHost(ctx)
					r.coalescer.MarkDirty("helpers", "rooms", "work", "library")
					return map[string]any{
						"helper_created":  true,
						"helper_id":       agentID,
						"room_id":         directRoomID,
						"goal_created":    att.goalCreated,
						"retryable":       true,
						"idempotency_key": baseKey,
						"underlying_code": classifyHelperAPIError(docErr),
					}, "HELPER_CREATED_SETUP_FAILED", fmt.Errorf("corebridge: helper created, but saving initial note failed: %w", docErr)
				}
			} else {
				_ = r.store.RefreshActiveHost(ctx)
				r.coalescer.MarkDirty("helpers", "rooms", "work", "library")
				return map[string]any{
					"helper_created":  true,
					"helper_id":       agentID,
					"room_id":         directRoomID,
					"goal_created":    att.goalCreated,
					"retryable":       true,
					"idempotency_key": baseKey,
					"underlying_code": classifyHelperAPIError(ksErr),
				}, "HELPER_CREATED_SETUP_FAILED", fmt.Errorf("corebridge: helper created, but saving initial note failed: %w", ksErr)
			}
		}
		att.sourceDone = true
		r.saveCreateAttempt(baseKey, att)
	}

	_ = r.store.RefreshActiveHost(ctx)
	r.coalescer.MarkDirty("helpers", "rooms", "work", "library")
	snap := r.store.Snapshot()
	h, found := findHelperInSnapshot(snap, agentID)
	if !found {
		displayName := strings.TrimSpace(createdAgent.Actor.DisplayName)
		if displayName == "" {
			displayName = name
		}
		h = helpers.Helper{
			ID:          agentID,
			TenantID:    tenantID,
			AgentID:     agentID,
			RoomID:      directRoomID,
			Name:        displayName,
			Kind:        kind,
			Description: createdAgent.Description,
			Rule:        strings.TrimSpace(p.Rule),
			UpdatedAt:   createdAgent.UpdatedAt,
		}
	}
	return HelperMutationDTO{
		Helper:       h,
		Helpers:      nonNilSlice(snap.Helpers),
		ActorAvatars: BuildActorAvatarMap(snap.Agents, snap.Actors, snap.Rooms, nil),
	}, "", nil
}

func (r *Runtime) handleHelpersUpdate(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		HelperID          string `json:"helper_id"`
		Name              string `json:"name,omitempty"`
		Description       string `json:"description,omitempty"`
		Rule              string `json:"rule,omitempty"`
		Kind              string `json:"kind,omitempty"`
		ConfirmKindChange bool   `json:"confirm_kind_change,omitempty"`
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
	cur, ok := findHelperInSnapshot(snap, hid)
	if !ok {
		return nil, "NOT_FOUND", fmt.Errorf("corebridge: helper %q not found", hid)
	}
	if cur.IsArchived() {
		return nil, "HELPER_ARCHIVED", helpers.ErrHelperArchived
	}

	nextKind := cur.Kind
	if rawKind := strings.TrimSpace(p.Kind); rawKind != "" {
		parsed, valid := helpers.NormalizeKind(rawKind)
		if !valid {
			return nil, "INVALID_PAYLOAD", fmt.Errorf("corebridge: invalid helper kind %q", rawKind)
		}
		nextKind = parsed
	}
	if nextKind != cur.Kind && cur.ActiveReminderCount > 0 && nextKind != helpers.KindOngoing {
		if !p.ConfirmKindChange {
			return nil, "CONFIRMATION_REQUIRED", errors.New("corebridge: changing helper kind pauses active reminders and requires confirmation")
		}
		for _, rem := range cur.Reminders {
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

	nextName := strings.TrimSpace(p.Name)
	if nextName == "" {
		nextName = cur.Name
	}
	nextDesc := strings.TrimSpace(p.Description)
	if p.Description == "" {
		nextDesc = cur.Description
	}
	nextRule := strings.TrimSpace(p.Rule)
	if p.Rule == "" {
		nextRule = cur.Rule
	}

	expectedRev := r.store.AgentConfigurationRevision(cur.AgentID)
	body := map[string]any{
		"expected_configuration_revision":  expectedRev,
		"name":                             nextName,
		"description":                      nextDesc,
		"instructions":                     buildHelperInstructions(nextKind, nextDesc, nextRule, "", nil),
		"helper_purpose":                   nextKind.WirePurpose(),
		"helper_rule":                      nextRule,
		"pause_routines_on_purpose_change": true,
	}
	if _, err := client.UpdateTenantAgent(ctx, tenantID, cur.AgentID, body); err != nil {
		return nil, classifyHelperAPIError(err), err
	}
	_ = r.store.RefreshActiveHost(ctx)
	r.coalescer.MarkDirty("helpers", "library", "rooms")
	after := r.store.Snapshot()
	updated, found := findHelperInSnapshot(after, hid)
	if !found {
		updated = cur
		updated.Name = nextName
		updated.Kind = nextKind
		updated.Description = nextDesc
		updated.Rule = nextRule
	}
	return HelperMutationDTO{
		Helper:       updated,
		Helpers:      nonNilSlice(after.Helpers),
		ActorAvatars: helperAvatarsForSnapshot(after),
	}, "", nil
}
