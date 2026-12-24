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
	hostKey        string
	tenantID       string
	sourceHelperID string
	name           string
	kind           helpers.Kind
	createdAgent   api.TenantAgent
	agentID        string
	directRoomID   string
	createdGoal    *api.WorkItem
	goalCreated    bool
	reminderDone   bool
	sourceDone     bool
	updatedAt      time.Time
}

func helperCreateHostKey(snap state.Snapshot, client *api.Client) string {
	if snap.WorkspaceScope != "" {
		return snap.WorkspaceScope
	}
	var hostID, baseURL string
	if snap.ActiveHost != nil {
		hostID = strings.TrimSpace(snap.ActiveHost.ID)
	}
	if client != nil {
		baseURL = strings.TrimSpace(client.BaseURL())
	}
	return hostID + "|" + baseURL
}

func (r *Runtime) lookupCreateAttempt(key, hostKey, tenantID, sourceHelperID, name string, kind helpers.Kind) *pendingHelperCreateAttempt {
	if key == "" {
		return nil
	}
	r.mu.RLock()
	defer r.mu.RUnlock()
	att := r.createAttempts[key]
	if att == nil {
		return nil
	}
	if att.hostKey != hostKey || att.tenantID != tenantID || att.sourceHelperID != sourceHelperID || att.name != name || att.kind != kind {
		return nil
	}
	cp := *att
	if att.createdGoal != nil {
		wiCopy := *att.createdGoal
		cp.createdGoal = &wiCopy
	}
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
	if att.createdGoal != nil {
		wiCopy := *att.createdGoal
		cp.createdGoal = &wiCopy
	}
	r.createAttempts[key] = &cp
}

type helperCreateReceipt struct {
	client       *api.Client
	hostKey      string
	tenantID     string
	fallbackName string
	fallbackKind helpers.Kind
	fallbackDesc string
	fallbackRule string
	agent        api.TenantAgent
	directRoomID string
	createdGoal  *api.WorkItem
}

func helperHasGoal(h helpers.Helper, goalID string) bool {
	gid := strings.TrimSpace(goalID)
	if gid == "" {
		return false
	}
	for _, g := range h.Goals {
		if g.ID == gid || g.WorkItemID == gid {
			return true
		}
	}
	return false
}

func (r *Runtime) isSameHelperHostTenant(ctx context.Context, snap state.Snapshot, client *api.Client, hostKey, tenantID string) bool {
	if client == nil || r.store.SessionFor(ctx).Client != client {
		return false
	}
	if helperCreateHostKey(snap, client) != hostKey {
		return false
	}
	return snap.TenantID == "" || snap.TenantID == tenantID
}

// reconcileCreatedHelperMutation refreshes store state after a helper creation
// and preserves authoritative server receipts (created agent, direct room ID,
// and initial goal) when RefreshActiveHost fails transiently or returns a stale
// / incomplete projection. Never fabricates unreturned fields and never applies
// a receipt after the active host or tenant has changed.
func (r *Runtime) reconcileCreatedHelperMutation(ctx context.Context, rec helperCreateReceipt) (helpers.Helper, state.Snapshot) {
	agentID := strings.TrimSpace(rec.agent.Actor.ID)
	directRoomID := strings.TrimSpace(rec.directRoomID)
	if directRoomID == "" && rec.agent.DirectRoomID != nil {
		directRoomID = strings.TrimSpace(*rec.agent.DirectRoomID)
	}
	createdGoalID := ""
	if rec.createdGoal != nil {
		createdGoalID = strings.TrimSpace(rec.createdGoal.ID)
	}

	needsReceipt := func(h helpers.Helper, found bool) bool {
		if !found {
			return true
		}
		if directRoomID != "" && strings.TrimSpace(h.RoomID) == "" {
			return true
		}
		if createdGoalID != "" && !helperHasGoal(h, createdGoalID) {
			return true
		}
		return false
	}

	readCandidate := func() (helpers.Helper, bool, state.Snapshot, bool) {
		snap := r.store.Snapshot()
		same := r.isSameHelperHostTenant(ctx, snap, rec.client, rec.hostKey, rec.tenantID)
		if !same {
			return helpers.Helper{}, false, snap, false
		}
		h, found := findHelperInSnapshot(snap, agentID)
		return h, found, snap, true
	}

	refreshErr := r.store.RefreshActiveHost(ctx)
	h, found, snap, sameHostTenant := readCandidate()
	if refreshErr == nil && sameHostTenant && needsReceipt(h, found) && ctx.Err() == nil {
		// One bounded re-refresh to absorb server-side read lag before merging
		// the authoritative receipts directly.
		_ = r.store.RefreshActiveHost(ctx)
		h, found, snap, sameHostTenant = readCandidate()
	}

	if needsReceipt(h, found) {
		if !found {
			displayName := strings.TrimSpace(rec.agent.Actor.DisplayName)
			if displayName == "" {
				displayName = strings.TrimSpace(rec.fallbackName)
			}
			kind := rec.fallbackKind
			if rec.agent.HelperPurpose != nil {
				if parsed, ok := helpers.NormalizeKind(*rec.agent.HelperPurpose); ok {
					kind = parsed
				}
			}
			desc := strings.TrimSpace(rec.agent.Description)
			if desc == "" {
				desc = strings.TrimSpace(rec.fallbackDesc)
			}
			rule := strings.TrimSpace(rec.fallbackRule)
			if rec.agent.HelperRule != nil && strings.TrimSpace(*rec.agent.HelperRule) != "" {
				rule = strings.TrimSpace(*rec.agent.HelperRule)
			}
			avatarKey := ""
			if rec.agent.AvatarKey != nil {
				avatarKey = *rec.agent.AvatarKey
			}
			avatarURL := ""
			if rec.agent.AvatarImageURL != nil {
				avatarURL = *rec.agent.AvatarImageURL
			}
			h = helpers.Helper{
				ID:                 agentID,
				TenantID:           rec.tenantID,
				AgentID:            agentID,
				Name:               displayName,
				Kind:               kind,
				Description:        desc,
				Rule:               rule,
				AvatarKey:          avatarKey,
				AvatarImageURL:     avatarURL,
				UpdatedAt:          rec.agent.UpdatedAt,
				Goals:              []helpers.Goal{},
				PendingDecisions:   []helpers.PendingDecision{},
				Reminders:          []helpers.Reminder{},
				Sources:            []helpers.SourceNote{},
				CollaborationRooms: []helpers.CollaborationRoom{},
				RecoveredDrafts:    []helpers.RecoveredDraft{},
				CanDelete:          rec.agent.AgentType != "another_me",
			}
		}

		if directRoomID != "" && strings.TrimSpace(h.RoomID) == "" {
			h.RoomID = directRoomID
			hasRoom := false
			for _, cr := range h.CollaborationRooms {
				if cr.RoomID == directRoomID {
					hasRoom = true
					break
				}
			}
			if !hasRoom {
				primary := helpers.CollaborationRoom{
					RoomID:      directRoomID,
					RoomName:    h.Name,
					RoomKind:    "direct",
					CanRemove:   false,
					IsPrimaryDM: true,
				}
				nextRooms := make([]helpers.CollaborationRoom, 0, len(h.CollaborationRooms)+1)
				nextRooms = append(nextRooms, primary)
				nextRooms = append(nextRooms, h.CollaborationRooms...)
				h.CollaborationRooms = nextRooms
			}
		}

		if createdGoalID != "" && !helperHasGoal(h, createdGoalID) {
			goal := state.MapWorkItemToGoal(*rec.createdGoal, len(h.PendingDecisions) > 0)
			nextGoals := make([]helpers.Goal, 0, len(h.Goals)+1)
			nextGoals = append(nextGoals, h.Goals...)
			nextGoals = append(nextGoals, goal)
			h.Goals = nextGoals
			activeGoals := 0
			runningGoals := 0
			for _, g := range h.Goals {
				if g.Status != "completed" {
					activeGoals++
				}
				if g.Status == "running" || g.ParallelRunning > 0 {
					runningGoals++
				}
			}
			h.ActiveGoalCount = activeGoals
			if runningGoals > h.RunningCount {
				h.RunningCount = runningGoals
			}
			if !goal.UpdatedAt.IsZero() && goal.UpdatedAt.After(h.UpdatedAt) {
				h.UpdatedAt = goal.UpdatedAt
			}
		}

		if sameHostTenant && agentID != "" && r.store.ReconcileWorkspaceReceipt(ctx, rec.client, rec.tenantID, h) {
			snap = r.store.Snapshot()
			if reconciled, ok := findHelperInSnapshot(snap, agentID); ok {
				h = reconciled
			}
		}
	}

	r.coalescer.MarkDirty("helpers", "rooms", "work", "library")
	return h, snap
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
	if p.Refresh && r.store.SessionFor(ctx).Client != nil && !r.hasDemo() {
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
	if p.Refresh && r.store.SessionFor(ctx).Client != nil && !r.hasDemo() {
		_ = r.store.RefreshActiveHost(ctx)
	}
	snap := r.store.Snapshot()
	h, ok := findHelperInSnapshot(snap, hid)
	if !ok {
		return nil, "NOT_FOUND", fmt.Errorf("corebridge: helper %q not found", hid)
	}

	var recentHandoffs []api.HelperHandoff
	if client, tenantID := r.optionalHelpersClient(ctx, snap); client != nil {
		if ov, err := client.GetHelperOverview(ctx, tenantID, h.AgentID); err == nil {
			h = mergeOverviewIntoHelper(h, ov)
			recentHandoffs = nonNilSlice(ov.RecentHandoffs)
		}
	}

	var msgs []api.Message
	if h.RoomID != "" {
		if client := r.store.SessionFor(ctx).Client; client != nil && !r.hasDemo() {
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

	if client, _ := r.optionalHelpersClient(ctx, snap); client != nil {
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

	client, tenantID, err := r.requireHelpersClient(ctx)
	if err != nil {
		return nil, "NOT_CONNECTED", err
	}
	hostKey := helperCreateHostKey(r.store.Snapshot(), client)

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
		fallbackKind, _ := helpers.NormalizeKind(p.Kind)
		if fallbackKind == "" {
			fallbackKind = helpers.KindGoal
		}
		h, snap := r.reconcileCreatedHelperMutation(ctx, helperCreateReceipt{
			client:       client,
			hostKey:      hostKey,
			tenantID:     tenantID,
			fallbackName: strings.TrimSpace(p.Name),
			fallbackKind: fallbackKind,
			fallbackDesc: summary,
			fallbackRule: strings.TrimSpace(p.Rule),
			agent:        resp.Agent,
			directRoomID: resp.DirectRoomID,
			createdGoal:  resp.CreatedWorkItem,
		})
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
		Name                    string   `json:"name"`
		Kind                    string   `json:"kind"`
		Description             string   `json:"description,omitempty"`
		InitialGoal             string   `json:"initial_goal,omitempty"`
		FollowUpAnswer          string   `json:"follow_up_answer,omitempty"`
		Rule                    string   `json:"rule,omitempty"`
		EnableReminder          bool     `json:"enable_reminder,omitempty"`
		ReminderConfirmed       bool     `json:"reminder_confirmed,omitempty"`
		ReminderCadence         string   `json:"reminder_cadence,omitempty"`
		ReminderHour            int      `json:"reminder_hour,omitempty"`
		ReminderMinute          int      `json:"reminder_minute,omitempty"`
		ReminderWeekdays        []string `json:"reminder_weekdays,omitempty"`
		ReminderIntervalHours   *int     `json:"reminder_interval_hours,omitempty"`
		ReminderIntervalMinutes *int     `json:"reminder_interval_minutes,omitempty"`
		ReminderRunAt           string   `json:"reminder_run_at,omitempty"`
		ReminderTimezone        string   `json:"reminder_timezone,omitempty"`
		SourceNoteTitle         string   `json:"source_note_title,omitempty"`
		SourceNoteContent       string   `json:"source_note_content,omitempty"`
		SourceHelperID          string   `json:"source_helper_id,omitempty"`
		ReusedLessons           []string `json:"reused_lessons,omitempty"`
		AvatarKey               string   `json:"avatar_key,omitempty"`
		ComputerID              string   `json:"computer_id,omitempty"`
		Model                   string   `json:"model,omitempty"`
		IdempotencyKey          string   `json:"idempotency_key,omitempty"`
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

	// Validate reminder cadence strictly BEFORE any server-side writes so
	// incomplete/invalid interval/once schedules never leave orphan helpers.
	var validatedCadence api.RoutineCadence
	if p.EnableReminder {
		cad, cadErr := buildRoutineCadence(helperRoutineCadenceInput{
			Kind:            p.ReminderCadence,
			Hour:            p.ReminderHour,
			Minute:          p.ReminderMinute,
			Weekdays:        p.ReminderWeekdays,
			IntervalHours:   p.ReminderIntervalHours,
			IntervalMinutes: p.ReminderIntervalMinutes,
			RunAt:           p.ReminderRunAt,
			Timezone:        p.ReminderTimezone,
		})
		if cadErr != nil {
			return nil, "INVALID_PAYLOAD", cadErr
		}
		validatedCadence = cad
	}

	client, tenantID, err := r.requireHelpersClient(ctx)
	if err != nil {
		return nil, "NOT_CONNECTED", err
	}
	hostKey := helperCreateHostKey(r.store.Snapshot(), client)

	baseKey := strings.TrimSpace(p.IdempotencyKey)
	if baseKey == "" {
		baseKey = newDocIdempotencyKey("hlpcreate_")
	}
	handoffKey := baseKey + ":handoff"
	goalKey := baseKey + ":initial_goal"
	sourceKey := baseKey + ":initial_source"
	sourceHelperID := strings.TrimSpace(p.SourceHelperID)

	goalTitle := strings.TrimSpace(p.InitialGoal)
	if kind == helpers.KindGoal && goalTitle == "" && strings.TrimSpace(p.Description) != "" {
		goalTitle = strings.TrimSpace(p.Description)
	}

	// On partial-failure retries sharing the same idempotency_key (and same host/tenant),
	// resume from the already-created helper so retries NEVER duplicate the helper,
	// handoff, initial goal, reminder, or source note.
	var att pendingHelperCreateAttempt
	if prevAtt := r.lookupCreateAttempt(baseKey, hostKey, tenantID, sourceHelperID, name, kind); prevAtt != nil {
		att = *prevAtt
	} else {
		// If reusing confirmed lessons from an existing (active or archived) helper,
		// prefer the authoritative server preview+commit handoff API with SHA-256
		// verification, then fall through to confirmed reminder, source note, and
		// receipt reconciliation rather than returning early.
		if len(p.ReusedLessons) > 0 && sourceHelperID != "" {
			snap := r.store.Snapshot()
			if src, found := findHelperInSnapshot(snap, sourceHelperID); found {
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
					}, handoffKey)
					if cErr == nil {
						agentID := strings.TrimSpace(commitResp.TargetAgent.Actor.ID)
						dm := ""
						if commitResp.DirectRoomID != nil {
							dm = strings.TrimSpace(*commitResp.DirectRoomID)
						}
						if dm == "" && commitResp.TargetAgent.DirectRoomID != nil {
							dm = strings.TrimSpace(*commitResp.TargetAgent.DirectRoomID)
						}
						if dm == "" && agentID != "" {
							if rm, rmErr := client.OpenDirectRoom(ctx, tenantID, agentID); rmErr == nil && rm.ID != "" {
								dm = rm.ID
							}
						}
						var createdGoal *api.WorkItem
						if commitResp.CreatedWorkItem != nil {
							wiCopy := *commitResp.CreatedWorkItem
							createdGoal = &wiCopy
						}
						att = pendingHelperCreateAttempt{
							hostKey:        hostKey,
							tenantID:       tenantID,
							sourceHelperID: sourceHelperID,
							name:           name,
							kind:           kind,
							createdAgent:   commitResp.TargetAgent,
							agentID:        agentID,
							directRoomID:   dm,
							createdGoal:    createdGoal,
							goalCreated:    createdGoal != nil,
						}
						r.saveCreateAttempt(baseKey, att)
					} else if !api.IsHelperEndpointNotSupported(cErr) {
						return nil, classifyHelperAPIError(cErr), cErr
					}
				} else if !api.IsHelperEndpointNotSupported(pErr) {
					return nil, classifyHelperAPIError(pErr), pErr
				}
			}
		}

		// Standard creation via CreateTenantAgent requires a valid local runtime placement
		// and model satisfying TeamHub's agent registration contract. Never silently switch
		// to cloud placement or strip helper_* fields on an arbitrary HTTP 400.
		if att.agentID == "" {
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
				hostKey:        hostKey,
				tenantID:       tenantID,
				sourceHelperID: sourceHelperID,
				name:           name,
				kind:           kind,
				createdAgent:   createdAgent,
				agentID:        agentID,
				directRoomID:   directRoomID,
			}
			r.saveCreateAttempt(baseKey, att)
		}
	}

	createdAgent := att.createdAgent
	agentID := att.agentID
	directRoomID := att.directRoomID

	// Create initial goal using kind="issue" (TeamHub CreateForHuman rejects kind="task" with 503).
	// Never swallow errors; report partial failure cleanly and make retries idempotent via goalKey.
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
		createdWI, wiErr := client.CreateWorkItemIdempotent(ctx, tenantID, wiIn, goalKey)
		if wiErr != nil {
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
		wiCopy := createdWI
		att.createdGoal = &wiCopy
		att.goalCreated = true
		r.saveCreateAttempt(baseKey, att)
	}

	// Ongoing reminder: ONLY enabled when explicitly requested AND confirmed.
	if kind == helpers.KindOngoing && p.EnableReminder && p.ReminderConfirmed && agentID != "" && !att.reminderDone {
		if directRoomID == "" {
			rm, rmErr := client.OpenDirectRoom(ctx, tenantID, agentID)
			if rmErr != nil || strings.TrimSpace(rm.ID) == "" {
				_ = r.store.RefreshActiveHost(ctx)
				r.coalescer.MarkDirty("helpers", "rooms", "work", "library")
				if rmErr == nil {
					rmErr = errors.New("direct room unavailable for confirmed reminder")
				}
				return map[string]any{
					"helper_created":  true,
					"helper_id":       agentID,
					"room_id":         directRoomID,
					"goal_created":    att.goalCreated,
					"retryable":       true,
					"idempotency_key": baseKey,
					"underlying_code": classifyHelperAPIError(rmErr),
				}, "HELPER_CREATED_SETUP_FAILED", fmt.Errorf("corebridge: helper created, but opening room for reminder failed: %w", rmErr)
			}
			directRoomID = strings.TrimSpace(rm.ID)
			att.directRoomID = directRoomID
			r.saveCreateAttempt(baseKey, att)
		}
		enabled := true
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
			Cadence:        validatedCadence,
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

	h, snap := r.reconcileCreatedHelperMutation(ctx, helperCreateReceipt{
		client:       client,
		hostKey:      hostKey,
		tenantID:     tenantID,
		fallbackName: name,
		fallbackKind: kind,
		fallbackDesc: strings.TrimSpace(p.Description),
		fallbackRule: strings.TrimSpace(p.Rule),
		agent:        createdAgent,
		directRoomID: directRoomID,
		createdGoal:  att.createdGoal,
	})
	return HelperMutationDTO{
		Helper:       h,
		Helpers:      nonNilSlice(snap.Helpers),
		ActorAvatars: BuildActorAvatarMap(snap.Agents, snap.Actors, snap.Rooms, nil),
	}, "", nil
}

func (r *Runtime) handleHelpersUpdate(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		HelperID          string  `json:"helper_id"`
		Name              *string `json:"name,omitempty"`
		Description       *string `json:"description,omitempty"`
		Rule              *string `json:"rule,omitempty"`
		Kind              *string `json:"kind,omitempty"`
		ConfirmKindChange bool    `json:"confirm_kind_change,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	hid := strings.TrimSpace(p.HelperID)
	if hid == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: helper_id is required")
	}
	if p.Name == nil && p.Description == nil && p.Rule == nil && p.Kind == nil {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: at least one helper field is required for update")
	}

	client, tenantID, err := r.requireHelpersClient(ctx)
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

	expectedRev := r.store.AgentConfigurationRevision(cur.AgentID)
	// Preserve existing custom instructions and reused lessons on TeamHub by
	// never synthesizing or sending "instructions" on profile/helper edits, and
	// only including fields explicitly present in the request (distinguishing
	// omitted nil fields from explicit empty clears "").
	body := map[string]any{
		"expected_configuration_revision":  expectedRev,
		"pause_routines_on_purpose_change": true,
	}

	nextName := cur.Name
	if p.Name != nil {
		trimmed := strings.TrimSpace(*p.Name)
		if trimmed == "" {
			return nil, "INVALID_PAYLOAD", errors.New("corebridge: helper name cannot be empty")
		}
		nextName = trimmed
		body["name"] = nextName
	}

	nextDesc := cur.Description
	if p.Description != nil {
		nextDesc = strings.TrimSpace(*p.Description)
		body["description"] = nextDesc
	}

	nextRule := cur.Rule
	if p.Rule != nil {
		nextRule = strings.TrimSpace(*p.Rule)
		body["helper_rule"] = nextRule
	}

	nextKind := cur.Kind
	if p.Kind != nil {
		rawKind := strings.TrimSpace(*p.Kind)
		parsed, valid := helpers.NormalizeKind(rawKind)
		if !valid {
			return nil, "INVALID_PAYLOAD", fmt.Errorf("corebridge: invalid helper kind %q", rawKind)
		}
		nextKind = parsed
		body["helper_purpose"] = nextKind.WirePurpose()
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
