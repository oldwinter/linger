package state

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/helpers"
)

// HelperBackend is the pluggable contract seam for authoritative TeamHub Helper
// APIs. When nil (older servers or before contract integration), AppStore
// projects real Agent/Room/WorkItem/Routine/Document state cleanly without
// inventing a second local persistence store.
type HelperBackend interface {
	ListHelpers(ctx context.Context, client *api.Client, tenantID string) ([]helpers.Helper, bool, error)
}

type messageOutboxPayload struct {
	api.CreateMessageRequest
	TenantID                  string        `json:"tenant_id,omitempty"`
	HelperID                  string        `json:"helper_id,omitempty"`
	DirectPeerID              string        `json:"direct_peer_id,omitempty"`
	InlineQuotes              []InlineQuote `json:"inline_quotes,omitempty"`
	TargetRevalidationCode    string        `json:"target_revalidation_code,omitempty"`
	StoreGeneratedClientMsgID bool          `json:"store_generated_client_msg_id,omitempty"`
	AttemptedIdempotencyKey   string        `json:"attempted_idempotency_key,omitempty"`
	AttemptedPayloadSHA256    string        `json:"attempted_payload_sha256,omitempty"`
	CommittedOnServer         bool          `json:"committed_on_server,omitempty"`
}

// Notify triggers a UI repaint callback when child screen controllers mutate state.
func (s *AppStore) Notify() {
	s.notify()
}

func (s *AppStore) emitNavigate(tab int, path string) {
	if s.onNavigate != nil {
		s.onNavigate(tab, path)
	}
}

func (s *AppStore) resetHelpersStateLocked() {
	s.helpers = nil
	s.allHelperAgents = nil
	s.helperRecoveredDrafts = nil
	s.helperRestoreInFlight = map[string]bool{}
}

// AgentConfigurationRevision returns the latest known configuration revision
// for agentID across both active and archived helper agents (defaulting to 1).
func (s *AppStore) AgentConfigurationRevision(agentID string) int64 {
	id := strings.TrimSpace(agentID)
	if id == "" {
		return 1
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	for _, ag := range s.allHelperAgents {
		if ag.Actor.ID == id && ag.ConfigurationRevision > 0 {
			return ag.ConfigurationRevision
		}
	}
	for _, ag := range s.agents {
		if ag.Actor.ID == id && ag.ConfigurationRevision > 0 {
			return ag.ConfigurationRevision
		}
	}
	return 1
}

// Helpers returns a defensive copy of the current host's helper projections.
func (s *AppStore) Helpers() []helpers.Helper {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.biometricLocked || s.phase == PhaseExpired {
		return nil
	}
	return cloneHelpers(s.helpers)
}

// ReconcileHelperReceipt merges an authoritative server-created helper receipt
// into the active host's in-memory helper projection when a post-create refresh
// fails or returns an incomplete snapshot. Strictly guarded by client identity
// and tenantID so a stale receipt can never leak across hosts or tenants.
func (s *AppStore) ReconcileHelperReceipt(client *api.Client, tenantID string, h helpers.Helper) bool {
	return s.ReconcileWorkspaceReceipt(context.Background(), client, tenantID, h)
}

func (s *AppStore) ReconcileWorkspaceReceipt(ctx context.Context, client *api.Client, tenantID string, h helpers.Helper) bool {
	hid := strings.TrimSpace(h.ID)
	tid := strings.TrimSpace(tenantID)
	if client == nil || hid == "" || tid == "" {
		return false
	}
	reconciled := h
	reconciled.Goals = append([]helpers.Goal(nil), h.Goals...)
	reconciled.PendingDecisions = append([]helpers.PendingDecision(nil), h.PendingDecisions...)
	reconciled.Reminders = append([]helpers.Reminder(nil), h.Reminders...)
	reconciled.Sources = append([]helpers.SourceNote(nil), h.Sources...)
	reconciled.CollaborationRooms = append([]helpers.CollaborationRoom(nil), h.CollaborationRooms...)
	reconciled.RecoveredDrafts = append([]helpers.RecoveredDraft(nil), h.RecoveredDrafts...)

	s.mu.Lock()
	if sessionFor(ctx, s.outboxSessionLocked()).Client != client || s.tenantID != tid {
		s.mu.Unlock()
		return false
	}
	// Advance refresh sequence so any older in-flight RefreshActiveHost started
	// before this reconciliation cannot overwrite the authoritative receipt.
	s.refreshSeq++
	s.appliedRefreshSeq = s.refreshSeq
	updated := false
	next := make([]helpers.Helper, 0, len(s.helpers)+1)
	for _, cur := range s.helpers {
		if cur.ID == hid || (reconciled.AgentID != "" && cur.AgentID == reconciled.AgentID) {
			next = append(next, reconciled)
			updated = true
		} else {
			next = append(next, cur)
		}
	}
	if !updated {
		next = append(next, reconciled)
	}
	sort.Slice(next, func(i, j int) bool {
		if next[i].IsArchived() != next[j].IsArchived() {
			return !next[i].IsArchived()
		}
		if !next[i].UpdatedAt.Equal(next[j].UpdatedAt) {
			return next[i].UpdatedAt.After(next[j].UpdatedAt)
		}
		return next[i].Name < next[j].Name
	})
	s.helpers = next
	s.attachRecoveredDraftsLocked()
	s.mu.Unlock()
	s.notify()
	return true
}

// HelperRecoveredDrafts returns quarantined offline drafts for the active host.
func (s *AppStore) HelperRecoveredDrafts() []helpers.RecoveredDraft {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.biometricLocked || s.phase == PhaseExpired {
		return nil
	}
	return append([]helpers.RecoveredDraft(nil), s.helperRecoveredDrafts...)
}

// SetHelperBackend registers an authoritative TeamHub Helper backend adapter.
func (s *AppStore) SetHelperBackend(backend HelperBackend) {
	s.mu.Lock()
	s.helperBackend = backend
	s.mu.Unlock()
}

// BeginHelperRestore acquires a single-flight guard for restoring helperID so
// rapid retries or reconnect loops never trigger duplicate restore executions.
func (s *AppStore) BeginHelperRestore(helperID string) bool {
	id := strings.TrimSpace(helperID)
	if id == "" {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.helperRestoreInFlight == nil {
		s.helperRestoreInFlight = map[string]bool{}
	}
	if s.helperRestoreInFlight[id] {
		return false
	}
	s.helperRestoreInFlight[id] = true
	return true
}

// EndHelperRestore releases the single-flight restore guard for helperID.
func (s *AppStore) EndHelperRestore(helperID string) {
	id := strings.TrimSpace(helperID)
	if id == "" {
		return
	}
	s.mu.Lock()
	delete(s.helperRestoreInFlight, id)
	s.mu.Unlock()
}

// DismissHelperRecoveredDraft removes a quarantined draft from SQLite and memory.
func (s *AppStore) DismissHelperRecoveredDraft(ctx context.Context, draftID string) error {
	id := strings.TrimSpace(draftID)
	if id == "" {
		return nil
	}
	s.mu.Lock()
	cs := sessionFor(ctx, s.outboxSessionLocked()).Cache
	if cs != s.cacheStore || s.biometricLocked {
		s.mu.Unlock()
		return context.Canceled
	}
	tid := s.tenantID
	kept := make([]helpers.RecoveredDraft, 0, len(s.helperRecoveredDrafts))
	for _, dr := range s.helperRecoveredDrafts {
		if dr.ID != id {
			kept = append(kept, dr)
		}
	}
	s.helperRecoveredDrafts = kept
	s.attachRecoveredDraftsLocked()
	s.mu.Unlock()
	if cs != nil && tid != "" {
		if err := cs.DismissRecoveredDraft(ctx, tid, id); err != nil {
			return err
		}
	}
	s.notify()
	return nil
}

// QuarantineArchivedOutboxDraft saves an offline message that was blocked by a
// remote archive so it can be displayed for manual copy/review and is never
// re-sent automatically on reconnect or restore.
func (s *AppStore) QuarantineArchivedOutboxDraft(ctx context.Context, tenantID, helperID, roomID, idempotencyKey, text, reasonCode string) {
	s.quarantineDraft(ctx, s.SessionFor(ctx), tenantID, helperID, roomID, idempotencyKey, text, reasonCode)
}
func (s *AppStore) quarantineDraft(ctx context.Context, session OutboxSession, tenantID, helperID, roomID, idempotencyKey, text, reasonCode string) bool {
	if !s.quarantineDraftNoNotify(ctx, session, tenantID, helperID, roomID, idempotencyKey, text, reasonCode) {
		return false
	}
	s.notify()
	return true
}

func (s *AppStore) quarantineDraftNoNotify(ctx context.Context, session OutboxSession, tenantID, helperID, roomID, idempotencyKey, text, reasonCode string) bool {
	trimmedText := strings.TrimSpace(text)
	if trimmedText == "" {
		return false
	}
	tid := strings.TrimSpace(tenantID)
	if tid == "" {
		s.mu.RLock()
		tid = s.tenantID
		s.mu.RUnlock()
	}
	ikey := strings.TrimSpace(idempotencyKey)
	if ikey == "" {
		ikey = fmt.Sprintf("rec_%d", time.Now().UnixNano())
	}
	draft := helpers.RecoveredDraft{
		ID:             "rec_" + ikey,
		TenantID:       tid,
		HelperID:       strings.TrimSpace(helperID),
		RoomID:         strings.TrimSpace(roomID),
		IdempotencyKey: ikey,
		Text:           trimmedText,
		ReasonCode:     strings.TrimSpace(reasonCode),
		CreatedAt:      time.Now().UTC(),
	}
	if draft.ReasonCode == "" {
		draft.ReasonCode = "helper_archived"
	}

	s.mu.Lock()
	if s.workspaceGen != session.Generation || s.biometricLocked || s.tenantID != tid {
		s.mu.Unlock()
		return false
	}
	cs := session.Cache
	if draft.HelperID == "" && draft.RoomID != "" {
		for _, h := range s.helpers {
			if h.RoomID == draft.RoomID {
				draft.HelperID = h.ID
				break
			}
		}
	}
	exists := false
	for _, existing := range s.helperRecoveredDrafts {
		if existing.ID == draft.ID || (existing.IdempotencyKey != "" && existing.IdempotencyKey == draft.IdempotencyKey) {
			exists = true
			break
		}
	}
	if !exists {
		s.helperRecoveredDrafts = append([]helpers.RecoveredDraft{draft}, s.helperRecoveredDrafts...)
	}
	s.attachRecoveredDraftsLocked()
	s.mu.Unlock()

	if cs != nil && tid != "" {
		if err := cs.SaveRecoveredDraft(ctx, draft); err != nil {
			return false
		}
	}
	return true
}

// isRoomOrHelperArchivedLocked reports whether roomID or helperID is archived
// in the store's latest synchronized snapshot.
func (s *AppStore) isRoomOrHelperArchivedLocked(roomID, helperID string) bool {
	rid := strings.TrimSpace(roomID)
	hid := strings.TrimSpace(helperID)
	if rid != "" {
		for _, rm := range s.rooms {
			if rm.ID == rid {
				if rm.ArchivedAt != nil {
					return true
				}
				if rm.DirectPeerArchived != nil && *rm.DirectPeerArchived {
					return true
				}
				if rm.Kind == "direct" && rm.DirectPeerActive != nil && !*rm.DirectPeerActive {
					return true
				}
			}
		}
	}
	for _, h := range s.helpers {
		if !h.IsArchived() {
			continue
		}
		if (hid != "" && (h.ID == hid || h.AgentID == hid)) || (rid != "" && h.RoomID == rid) {
			return true
		}
	}
	return false
}

func (s *AppStore) isRoomOrHelperArchived(roomID, helperID string) bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.isRoomOrHelperArchivedLocked(roomID, helperID)
}

func (s *AppStore) findHelperIDForRoomLocked(roomID string) string {
	rid := strings.TrimSpace(roomID)
	if rid == "" {
		return ""
	}
	for _, h := range s.helpers {
		if h.RoomID == rid {
			return h.ID
		}
	}
	return ""
}

func (s *AppStore) attachRecoveredDraftsLocked() {
	if len(s.helpers) == 0 {
		return
	}
	for i := range s.helpers {
		h := &s.helpers[i]
		matched := make([]helpers.RecoveredDraft, 0)
		for _, dr := range s.helperRecoveredDrafts {
			if (dr.HelperID != "" && dr.HelperID == h.ID) || (dr.RoomID != "" && dr.RoomID == h.RoomID) {
				matched = append(matched, dr)
			}
		}
		h.RecoveredDrafts = matched
	}
}

// rebuildHelpersFromStateLocked derives live Helper projections from real
// TeamHub Agents, Rooms, WorkItems, Routines, Decisions, Runs, and Documents.
func (s *AppStore) rebuildHelpersFromStateLocked() []helpers.Helper {
	sourceAgents := s.allHelperAgents
	if len(sourceAgents) == 0 {
		sourceAgents = s.agents
	}
	out := ProjectHelpersFromRaw(
		s.tenantID,
		sourceAgents,
		s.rooms,
		s.workItems,
		s.routines,
		s.documents,
		s.activeRuns,
		s.runningTasksByRoom,
		s.pendingDecisions,
		s.helperRecoveredDrafts,
	)
	s.helpers = out
	return cloneHelpers(out)
}

// ProjectHelpersFromRaw maps real TeamHub domain records into novice-facing
// Helper projections without fabricating examples or synthetic persistence.
func ProjectHelpersFromRaw(
	tenantID string,
	agents []api.TenantAgent,
	rooms []api.RoomListItem,
	workItems []api.WorkItem,
	routines []api.Routine,
	documents []api.Document,
	activeRuns []api.RoomRunStatus,
	runningTasksByRoom map[string][]api.TenantRunningTask,
	pendingDecisions []PendingDecisionItem,
	recoveredDrafts []helpers.RecoveredDraft,
) []helpers.Helper {
	if len(agents) == 0 {
		return []helpers.Helper{}
	}

	directByAgent := make(map[string]api.RoomListItem, len(rooms))
	collabByAgent := make(map[string][]helpers.CollaborationRoom)
	for _, rm := range rooms {
		if rm.Kind == "direct" && rm.DirectPeer != nil && rm.DirectPeer.ID != "" {
			prev, exists := directByAgent[rm.DirectPeer.ID]
			if !exists || rm.UpdatedAt.After(prev.UpdatedAt) {
				directByAgent[rm.DirectPeer.ID] = rm
			}
			continue
		}
		if rm.Kind == "thread" {
			continue
		}
		for _, m := range rm.MemberPreview {
			if m.ID == "" || !strings.EqualFold(m.Kind, "agent") {
				continue
			}
			collabByAgent[m.ID] = append(collabByAgent[m.ID], helpers.CollaborationRoom{
				RoomID:      rm.ID,
				RoomName:    rm.Name,
				RoomKind:    rm.Kind,
				CanRemove:   rm.ArchivedAt == nil,
				IsPrimaryDM: false,
			})
		}
	}

	activeRunsByRoom := make(map[string]int)
	activeRunsByAgent := make(map[string]int)
	for _, run := range activeRuns {
		if run.Status == "active" && !run.Replied {
			if run.RoomID != "" {
				activeRunsByRoom[run.RoomID]++
			}
			if run.Agent.ID != "" {
				activeRunsByAgent[run.Agent.ID]++
			}
		}
	}

	out := make([]helpers.Helper, 0, len(agents))
	for _, ag := range agents {
		aid := strings.TrimSpace(ag.Actor.ID)
		if aid == "" {
			continue
		}
		// Another Me is the user's personal twin, not an archivable/manageable helper.
		if agType := strings.ToLower(strings.TrimSpace(ag.AgentType)); agType == "anotherme" || agType == "another_me" {
			continue
		}
		dm, hasDM := directByAgent[aid]
		roomID := ""
		if ag.DirectRoomID != nil && strings.TrimSpace(*ag.DirectRoomID) != "" {
			roomID = strings.TrimSpace(*ag.DirectRoomID)
		}
		var archivedAt *time.Time
		if ag.ArchivedAt != nil {
			cp := *ag.ArchivedAt
			archivedAt = &cp
		} else if strings.EqualFold(strings.TrimSpace(ag.Status), "archived") {
			ts := ag.UpdatedAt
			if ts.IsZero() {
				ts = time.Now().UTC()
			}
			archivedAt = &ts
		}
		updatedAt := ag.UpdatedAt
		latestSummary := strings.TrimSpace(ag.Description)
		if hasDM {
			if roomID == "" {
				roomID = dm.ID
			}
			if archivedAt == nil {
				if dm.ArchivedAt != nil {
					cp := *dm.ArchivedAt
					archivedAt = &cp
				} else if dm.DirectPeerArchived != nil && *dm.DirectPeerArchived {
					ts := dm.UpdatedAt
					if ts.IsZero() {
						ts = time.Now().UTC()
					}
					archivedAt = &ts
				}
			}
			if dm.UpdatedAt.After(updatedAt) {
				updatedAt = dm.UpdatedAt
			}
			if dm.LatestMessage != nil && strings.TrimSpace(dm.LatestMessage.RawMessage) != "" {
				latestSummary = strings.TrimSpace(dm.LatestMessage.RawMessage)
			}
		}

		// Collect routines attached to this helper's room or explicitly mentioning this agent.
		hReminders := make([]helpers.Reminder, 0)
		activeReminders := 0
		for _, rt := range routines {
			mentionsAgent := rt.MentionActorID != nil && *rt.MentionActorID == aid
			inHelperRoom := roomID != "" && rt.RoomID == roomID
			if !mentionsAgent && !inHelperRoom {
				continue
			}
			enabled := rt.Enabled && archivedAt == nil
			if enabled {
				activeReminders++
			}
			hReminders = append(hReminders, helpers.Reminder{
				ID:              rt.ID,
				RoutineID:       rt.ID,
				RoomID:          rt.RoomID,
				Name:            rt.Name,
				ScheduleSummary: summarizeRoutineCadence(rt),
				Instruction:     rt.Instruction,
				Enabled:         enabled,
				Revision:        rt.Revision,
				NextRunAt:       rt.NextRunAt,
				PausedByArchive: archivedAt != nil && !enabled,
			})
		}

		// Collect pending decisions in this helper's direct room or requested by this agent.
		hDecisions := make([]helpers.PendingDecision, 0)
		for _, pd := range pendingDecisions {
			sameRoom := roomID != "" && pd.RoomID == roomID
			sameAgent := pd.Card.Requester.ID == aid
			if !sameRoom && !sameAgent {
				continue
			}
			hDecisions = append(hDecisions, helpers.PendingDecision{
				DecisionID: pd.Card.DecisionID,
				RoomID:     pd.RoomID,
				MessageID:  pd.MessageID,
				Kind:       pd.Card.Kind,
				Title:      pd.Card.Title,
				Summary:    pd.Card.Intent,
				Version:    pd.Card.Version,
				CreatedAt:  pd.CreatedAt,
			})
		}

		// Collect goals from real work items assigned to or created by this agent, or in its room.
		hGoals := make([]helpers.Goal, 0)
		activeGoals := 0
		runningGoals := 0
		for _, wi := range workItems {
			assigned := false
			for _, asgn := range wi.Assignees {
				if asgn.Actor.ID == aid {
					assigned = true
					break
				}
			}
			inRoom := roomID != "" && ((wi.OriginRoomID != nil && *wi.OriginRoomID == roomID) || (wi.WorkRoomID != nil && *wi.WorkRoomID == roomID))
			if !assigned && wi.CreatedBy.ID != aid && !inRoom {
				continue
			}
			status := mapWorkItemToGoalStatus(wi, len(hDecisions) > 0)
			parallelRunning := 0
			if status == "running" {
				parallelRunning = 1
			}
			if wi.WorkRoomID != nil {
				if cnt := len(runningTasksByRoom[*wi.WorkRoomID]); cnt > parallelRunning {
					parallelRunning = cnt
				}
			}
			if status == "running" || parallelRunning > 0 {
				runningGoals++
			}
			if status != "completed" {
				activeGoals++
			}
			var pendingDecID string
			if status == "waiting_decision" && len(hDecisions) > 0 {
				pendingDecID = hDecisions[0].DecisionID
			}
			hGoals = append(hGoals, helpers.Goal{
				ID:                wi.ID,
				WorkItemID:        wi.ID,
				Title:             wi.Title,
				Description:       wi.Description,
				DoneCriteria:      wi.Description,
				Status:            status,
				ParallelRunning:   parallelRunning,
				ParallelTotal:     max(parallelRunning, 1),
				PendingDecisionID: pendingDecID,
				Summary:           wi.Description,
				UpdatedAt:         wi.UpdatedAt,
			})
		}

		// Reference source notes are populated from explicit room/helper document
		// links once loaded; never attach unrelated tenant documents across
		// permission boundaries.
		_ = documents
		hSources := make([]helpers.SourceNote, 0)

		// Compute running count across goals, active room runs, and running tasks.
		runningCount := runningGoals
		if roomID != "" {
			if rc := activeRunsByRoom[roomID]; rc > runningCount {
				runningCount = rc
			}
			if tc := len(runningTasksByRoom[roomID]); tc > runningCount {
				runningCount = tc
			}
		}
		if ac := activeRunsByAgent[aid]; ac > runningCount {
			runningCount = ac
		}

		// Prefer authoritative TeamHub helper_purpose; fall back to local inference
		// for unconfigured legacy general Agents.
		kind := helpers.KindGoal
		if ag.HelperPurpose != nil {
			if parsed, ok := helpers.NormalizeKind(*ag.HelperPurpose); ok {
				kind = parsed
			}
		} else {
			switch {
			case len(hReminders) > 0:
				kind = helpers.KindOngoing
			case helpers.GuessKind(ag.Description+" "+ag.Instructions) == helpers.KindReference:
				kind = helpers.KindReference
			case helpers.GuessKind(ag.Description+" "+ag.Instructions) == helpers.KindOngoing:
				kind = helpers.KindOngoing
			default:
				kind = helpers.KindGoal
			}
		}
		ruleText := ""
		if ag.HelperRule != nil {
			ruleText = strings.TrimSpace(*ag.HelperRule)
		}

		// Collect collaboration rooms (excluding primary DM).
		collabs := make([]helpers.CollaborationRoom, 0, len(collabByAgent[aid])+1)
		if hasDM {
			collabs = append(collabs, helpers.CollaborationRoom{
				RoomID:      dm.ID,
				RoomName:    dm.Name,
				RoomKind:    dm.Kind,
				CanRemove:   false,
				IsPrimaryDM: true,
			})
		}
		collabs = append(collabs, collabByAgent[aid]...)

		// Match recovered offline drafts for this helper/room.
		drafts := make([]helpers.RecoveredDraft, 0)
		for _, dr := range recoveredDrafts {
			if dr.HelperID == aid || (roomID != "" && dr.RoomID == roomID) {
				drafts = append(drafts, dr)
			}
		}

		avatarKey := ""
		if ag.AvatarKey != nil {
			avatarKey = *ag.AvatarKey
		}
		avatarURL := ""
		if ag.AvatarImageURL != nil {
			avatarURL = *ag.AvatarImageURL
		}

		out = append(out, helpers.Helper{
			ID:                   aid,
			TenantID:             tenantID,
			AgentID:              aid,
			RoomID:               roomID,
			Name:                 ag.Actor.DisplayName,
			Kind:                 kind,
			Description:          strings.TrimSpace(ag.Description),
			Rule:                 ruleText,
			AvatarKey:            avatarKey,
			AvatarImageURL:       avatarURL,
			ArchivedAt:           archivedAt,
			ReadOnly:             archivedAt != nil,
			ActiveGoalCount:      activeGoals,
			RunningCount:         runningCount,
			PendingDecisionCount: len(hDecisions),
			ActiveReminderCount:  activeReminders,
			SourceCount:          len(hSources),
			LatestSummary:        latestSummary,
			UpdatedAt:            updatedAt,
			Goals:                hGoals,
			PendingDecisions:     hDecisions,
			Reminders:            hReminders,
			Sources:              hSources,
			CollaborationRooms:   collabs,
			RecoveredDrafts:      drafts,
			CanDelete:            ag.AgentType != "another_me",
		})
	}

	sort.Slice(out, func(i, j int) bool {
		if out[i].IsArchived() != out[j].IsArchived() {
			return !out[i].IsArchived()
		}
		if !out[i].UpdatedAt.Equal(out[j].UpdatedAt) {
			return out[i].UpdatedAt.After(out[j].UpdatedAt)
		}
		return out[i].Name < out[j].Name
	})
	return out
}

// MapWorkItemToGoal maps an authoritative TeamHub WorkItem into a Helper Goal.
func MapWorkItemToGoal(wi api.WorkItem, hasPendingDecision bool) helpers.Goal {
	status := mapWorkItemToGoalStatus(wi, hasPendingDecision)
	parallelRunning := 0
	if status == "running" {
		parallelRunning = 1
	}
	return helpers.Goal{
		ID:              wi.ID,
		WorkItemID:      wi.ID,
		Title:           wi.Title,
		Description:     wi.Description,
		DoneCriteria:    wi.Description,
		Status:          status,
		ParallelRunning: parallelRunning,
		ParallelTotal:   max(parallelRunning, 1),
		Summary:         wi.Description,
		UpdatedAt:       wi.UpdatedAt,
	}
}

func mapWorkItemToGoalStatus(wi api.WorkItem, hasPendingDecision bool) string {
	stateLower := strings.ToLower(strings.TrimSpace(wi.State))
	switch {
	case wi.ArchivedAt != nil || stateLower == "resolved" || stateLower == "done" || stateLower == "completed":
		return "completed"
	case stateLower == "waiting" || (wi.TaskExecution != nil && strings.EqualFold(wi.TaskExecution.Status, "waiting_for_approval")):
		return "waiting_decision"
	case stateLower == "in_progress" || (wi.TaskExecution != nil && strings.EqualFold(wi.TaskExecution.Status, "running")):
		return "running"
	case hasPendingDecision:
		return "waiting_decision"
	default:
		return "active"
	}
}

func summarizeRoutineCadence(rt api.Routine) string {
	if rt.WatchPR != nil && strings.TrimSpace(rt.WatchPR.PRSubject) != "" {
		return fmt.Sprintf("PR %s (%d/%d)", strings.TrimSpace(rt.WatchPR.PRSubject), rt.WatchPR.Attempt, rt.WatchPR.MaxAttempts)
	}
	if len(rt.Listener) > 0 && string(rt.Listener) != "null" {
		var l struct {
			App string `json:"app"`
		}
		if json.Unmarshal(rt.Listener, &l) == nil && strings.TrimSpace(l.App) != "" {
			return "App: " + strings.TrimSpace(l.App)
		}
		return "App listener"
	}
	if len(rt.Cadence) == 0 {
		return strings.TrimSpace(rt.Name)
	}
	var cad struct {
		Kind            string     `json:"kind"`
		Hour            *int       `json:"hour"`
		Minute          *int       `json:"minute"`
		Weekdays        []string   `json:"weekdays"`
		IntervalHours   *int       `json:"interval_hours"`
		IntervalMinutes *int       `json:"interval_minutes"`
		RunAt           *time.Time `json:"run_at"`
		CronExpression  string     `json:"cron_expression"`
		WaitEventSource string     `json:"wait_event_source"`
		WaitEventKey    string     `json:"wait_event_key"`
	}
	if json.Unmarshal(rt.Cadence, &cad) != nil {
		return strings.TrimSpace(rt.Name)
	}
	hh, mm := 9, 0
	if cad.Hour != nil {
		hh = *cad.Hour
	}
	if cad.Minute != nil {
		mm = *cad.Minute
	}
	switch strings.ToLower(strings.TrimSpace(cad.Kind)) {
	case "daily":
		return fmt.Sprintf("Daily %02d:%02d", hh, mm)
	case "weekly":
		if len(cad.Weekdays) > 0 {
			return fmt.Sprintf("Weekly (%s) %02d:%02d", strings.Join(cad.Weekdays, ", "), hh, mm)
		}
		return fmt.Sprintf("Weekly %02d:%02d", hh, mm)
	case "every_n_hours":
		if cad.IntervalHours != nil && *cad.IntervalHours > 0 {
			return fmt.Sprintf("Every %dh", *cad.IntervalHours)
		}
	case "every_n_minutes":
		if cad.IntervalMinutes != nil && *cad.IntervalMinutes > 0 {
			return fmt.Sprintf("Every %dm", *cad.IntervalMinutes)
		}
	case "once":
		if cad.RunAt != nil && !cad.RunAt.IsZero() {
			return cad.RunAt.UTC().Format("2006-01-02 15:04 UTC")
		}
	case "cron":
		if strings.TrimSpace(cad.CronExpression) != "" {
			return strings.TrimSpace(cad.CronExpression)
		}
	case "once_wait":
		src := strings.TrimSpace(cad.WaitEventSource)
		key := strings.TrimSpace(cad.WaitEventKey)
		if src != "" && key != "" {
			return fmt.Sprintf("Wait %s: %s", src, key)
		}
		if key != "" {
			return "Wait: " + key
		}
		return "Wait for event"
	}
	return strings.TrimSpace(rt.Name)
}

func cloneHelpers(in []helpers.Helper) []helpers.Helper {
	if len(in) == 0 {
		return []helpers.Helper{}
	}
	out := make([]helpers.Helper, len(in))
	copy(out, in)
	return out
}

func isOfflineOrTransientSendErr(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return true
	}
	var apiErr *api.APIError
	if errors.As(err, &apiErr) {
		return apiErr.StatusCode >= 500 || apiErr.StatusCode == 408 || apiErr.StatusCode == 429
	}
	return false
}
