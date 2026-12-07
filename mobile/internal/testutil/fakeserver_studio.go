package testutil

import (
	"net/http"
	"strings"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
)

// StudioServerState holds simulated #03 2.0 Live Studio snapshot and overnight
// timelapse responses served by FakeServer.
type StudioServerState struct {
	Snapshot                 api.LiveStudioSnapshotResponse
	Timelapse                api.LiveStudioTimelapseResponse
	FailSnapshotStatus       int
	FailTimelapseStatus      int
	RecordedSnapshotRequests int
	RecordedTimelapseQueries []string
}

func defaultStudioState() *StudioServerState {
	base := time.Date(2026, 12, 6, 6, 30, 0, 0, time.UTC)
	winStart := time.Date(2026, 12, 5, 23, 0, 0, 0, time.UTC)
	updated := base.Add(-15 * time.Second)
	handoffAt := base.Add(-40 * time.Second)
	handoffReplyAt := base.Add(-95 * time.Second)
	protoSyncAt := base.Add(-4 * time.Minute)
	protoOpsAt := base.Add(-8 * time.Minute)
	savings := 4.85

	return &StudioServerState{
		Snapshot: api.LiveStudioSnapshotResponse{
			GeneratedAt:    base,
			StudioLighting: api.StudioLightingDay,
			Agents: []api.LiveStudioAgentEntry{
				{
					ActorID:       "act_agent_1",
					DisplayName:   "Scout",
					AvatarKey:     "figure:fox:356B70",
					Role:          "Research & Triage",
					State:         api.StudioAgentStateWorking,
					ActivityLabel: "Verifying mobile golden frames",
					RoomID:        "room_general",
					WorkItemID:    "wi_1",
					UpdatedAt:     &updated,
				},
				{
					ActorID:       "act_agent_2",
					DisplayName:   "Builder",
					AvatarKey:     "figure:panther:3B6969",
					Role:          "Release Engineer",
					State:         api.StudioAgentStateNeedsYou,
					ActivityLabel: "Waiting for permission to run go test",
					RoomID:        "room_general",
					DecisionID:    "dec_1",
					UpdatedAt:     &updated,
				},
				{
					ActorID:       "act_agent_3",
					DisplayName:   "Loom",
					AvatarKey:     "figure:axolotl:4B6188",
					Role:          "Wiki Curator",
					State:         api.StudioAgentStateLookAround,
					ActivityLabel: "Sweeping room notes for open tasks",
					RoomID:        "room_ops",
					UpdatedAt:     &updated,
				},
				{
					ActorID:       "act_agent_4",
					DisplayName:   "Pip",
					AvatarKey:     "figure:hermit_crab:BA8C3E",
					Role:          "Memory Keeper",
					State:         api.StudioAgentStateWorking,
					ActivityLabel: "Compacting long session context",
					RoomID:        "room_general",
					Compacting:    true,
					UpdatedAt:     &updated,
				},
				{
					ActorID:       "act_agent_5",
					DisplayName:   "Flint",
					AvatarKey:     "figure:narwhal:317277",
					Role:          "CI Watcher",
					State:         api.StudioAgentStateError,
					ActivityLabel: "Retrying integration test flake",
					RoomID:        "room_ops",
					ErrorStreak:   3,
					UpdatedAt:     &updated,
				},
				{
					ActorID:       "act_agent_6",
					DisplayName:   "Moss",
					AvatarKey:     "figure:frog:4A644E",
					Role:          "Patch Reviewer",
					State:         api.StudioAgentStateDone,
					ActivityLabel: "Wrapped up PR #476 review",
					RoomID:        "room_ops",
					UpdatedAt:     &updated,
				},
			},
			HandoffEdges: []api.LiveStudioHandoffEdge{
				{
					FromActorID: "act_agent_1",
					ToActorID:   "act_agent_2",
					RoomID:      "room_general",
					Label:       "Handed off test fixture diff",
					Kind:        api.LiveStudioHandoffEdgeKindRecentHandoff,
					OccurredAt:  &handoffAt,
				},
				{
					FromActorID: "act_agent_2",
					ToActorID:   "act_agent_1",
					RoomID:      "room_general",
					Label:       "Returned build verification status",
					Kind:        api.LiveStudioHandoffEdgeKindRecentHandoff,
					OccurredAt:  &handoffReplyAt,
				},
				{
					FromActorID: "act_agent_1",
					ToActorID:   "act_agent_4",
					RoomID:      "room_general",
					Label:       "Sync compacted context summary",
					Kind:        api.LiveStudioHandoffEdgeKindProtocol,
					OccurredAt:  &protoSyncAt,
				},
				{
					FromActorID: "act_agent_3",
					ToActorID:   "act_agent_6",
					RoomID:      "room_ops",
					Label:       "Sent release checklist",
					Kind:        api.LiveStudioHandoffEdgeKindProtocol,
					OccurredAt:  &protoOpsAt,
				},
			},
		},
		Timelapse: api.LiveStudioTimelapseResponse{
			WindowStart: winStart,
			WindowEnd:   base,
			Redacted:    true,
			Summary: api.LiveStudioTimelapseSummary{
				ActiveDurationSec:  19440,
				CompletedWorkItems: 7,
				MergedPRs:          3,
				LookAroundSweeps:   5,
				QuotaWaits:         1,
				LocalSavingsUSD:    &savings,
			},
			Events: []api.LiveStudioTimelapseEvent{
				{
					ID:            "tl_1",
					OccurredAt:    winStart.Add(15 * time.Minute),
					ActorID:       "act_agent_1",
					DisplayName:   "Scout",
					AvatarKey:     "figure:fox:356B70",
					EventKind:     api.LiveStudioTimelapseEventKindWorking,
					Label:         "Scout started verifying PR #476 mobile canvas layouts",
					RedactedLabel: "Scout started an overnight engineering pass",
				},
				{
					ID:            "tl_2",
					OccurredAt:    winStart.Add(35 * time.Minute),
					ActorID:       "act_agent_3",
					DisplayName:   "Loom",
					AvatarKey:     "figure:axolotl:4B6188",
					EventKind:     api.LiveStudioTimelapseEventKindLookAround,
					Label:         "Loom scanned Product Launch for stale blockers",
					RedactedLabel: "Loom swept active threads for follow-ups",
				},
				{
					ID:            "tl_3",
					OccurredAt:    winStart.Add(75 * time.Minute),
					ActorID:       "act_agent_1",
					DisplayName:   "Scout",
					AvatarKey:     "figure:fox:356B70",
					EventKind:     api.LiveStudioTimelapseEventKindHandoff,
					Label:         "Scout passed golden snapshot specs to Builder",
					RedactedLabel: "Scout handed a work package to Builder",
					TargetActorID: "act_agent_2",
				},
				{
					ID:            "tl_4",
					OccurredAt:    winStart.Add(110 * time.Minute),
					ActorID:       "act_agent_2",
					DisplayName:   "Builder",
					AvatarKey:     "figure:panther:3B6969",
					EventKind:     api.LiveStudioTimelapseEventKindWorking,
					Label:         "Builder implemented the 2.5D painter diorama",
					RedactedLabel: "Builder picked up the handed-off build task",
				},
				{
					ID:            "tl_5",
					OccurredAt:    winStart.Add(155 * time.Minute),
					ActorID:       "act_agent_4",
					DisplayName:   "Pip",
					AvatarKey:     "figure:hermit_crab:BA8C3E",
					EventKind:     api.LiveStudioTimelapseEventKindCompacting,
					Label:         "Pip compacted 420k tokens of release history",
					RedactedLabel: "Pip compacted workspace session memory",
				},
				{
					ID:            "tl_6",
					OccurredAt:    winStart.Add(210 * time.Minute),
					ActorID:       "act_agent_5",
					DisplayName:   "Flint",
					AvatarKey:     "figure:narwhal:317277",
					EventKind:     api.LiveStudioTimelapseEventKindError,
					Label:         "Flint hit a flaky socket path test and retried",
					RedactedLabel: "Flint hit a build snag and started recovery",
				},
				{
					ID:            "tl_7",
					OccurredAt:    winStart.Add(260 * time.Minute),
					ActorID:       "act_agent_5",
					DisplayName:   "Flint",
					AvatarKey:     "figure:narwhal:317277",
					EventKind:     api.LiveStudioTimelapseEventKindWaitingQuota,
					Label:         "Flint paused briefly for provider rate window",
					RedactedLabel: "Crew dimmed lamps while waiting for quota reset",
				},
				{
					ID:            "tl_8",
					OccurredAt:    winStart.Add(315 * time.Minute),
					ActorID:       "act_agent_2",
					DisplayName:   "Builder",
					AvatarKey:     "figure:panther:3B6969",
					EventKind:     api.LiveStudioTimelapseEventKindNeedsYou,
					Label:         "Builder queued release sign-off for your review",
					RedactedLabel: "Builder raised a card for morning sign-off",
				},
				{
					ID:            "tl_9",
					OccurredAt:    winStart.Add(360 * time.Minute),
					ActorID:       "act_agent_3",
					DisplayName:   "Loom",
					AvatarKey:     "figure:axolotl:4B6188",
					EventKind:     api.LiveStudioTimelapseEventKindHandoff,
					Label:         "Loom handed final release notes to Moss",
					RedactedLabel: "Loom handed a summary over to Moss",
					TargetActorID: "act_agent_6",
				},
				{
					ID:            "tl_10",
					OccurredAt:    winStart.Add(425 * time.Minute),
					ActorID:       "act_agent_6",
					DisplayName:   "Moss",
					AvatarKey:     "figure:frog:4A644E",
					EventKind:     api.LiveStudioTimelapseEventKindDone,
					Label:         "Moss wrapped up PR #476 checks before dawn",
					RedactedLabel: "Moss wrapped up a queued milestone before dawn",
				},
			},
		},
	}
}

func (f *FakeServer) ensureStudioStateLocked() *StudioServerState {
	if f.studioState == nil {
		f.studioState = defaultStudioState()
	}
	return f.studioState
}

// ConfigureStudio mutates FakeServer's Live Studio snapshot and timelapse fixtures safely.
func (f *FakeServer) ConfigureStudio(fn func(st *StudioServerState)) {
	f.mu.Lock()
	defer f.mu.Unlock()
	st := f.ensureStudioStateLocked()
	fn(st)
}

// SnapshotStudioRequests returns the number of GET /studio/snapshot calls recorded.
func (f *FakeServer) SnapshotStudioRequests() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.studioState == nil {
		return 0
	}
	return f.studioState.RecordedSnapshotRequests
}

// SnapshotStudioTimelapseQueries returns a copy of recorded raw query strings on GET /studio/timelapse.
func (f *FakeServer) SnapshotStudioTimelapseQueries() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.studioState == nil {
		return nil
	}
	return append([]string(nil), f.studioState.RecordedTimelapseQueries...)
}

func (f *FakeServer) serveStudioRoute(w http.ResponseWriter, r *http.Request) bool {
	if r.Method != http.MethodGet {
		return false
	}
	path := r.URL.Path
	if strings.HasPrefix(path, "/v0/tenants/") && strings.HasSuffix(path, "/studio/snapshot") {
		tenantID := extractMiddleSegment(path, "/v0/tenants/", "/studio/snapshot")
		if tenantID != "" {
			f.handleGetStudioSnapshot(w, tenantID)
			return true
		}
	}
	if strings.HasPrefix(path, "/v0/tenants/") && strings.HasSuffix(path, "/studio/timelapse") {
		tenantID := extractMiddleSegment(path, "/v0/tenants/", "/studio/timelapse")
		if tenantID != "" {
			f.handleGetStudioTimelapse(w, r, tenantID)
			return true
		}
	}
	return false
}

func (f *FakeServer) handleGetStudioSnapshot(w http.ResponseWriter, tenantID string) {
	f.mu.Lock()
	st := f.ensureStudioStateLocked()
	expectedTenant := f.TenantID
	failCode := st.FailSnapshotStatus
	st.RecordedSnapshotRequests++
	snap := st.Snapshot
	snap.Agents = append([]api.LiveStudioAgentEntry(nil), st.Snapshot.Agents...)
	snap.HandoffEdges = append([]api.LiveStudioHandoffEdge(nil), st.Snapshot.HandoffEdges...)
	f.mu.Unlock()

	if expectedTenant != "" && tenantID != expectedTenant {
		writeJSONError(w, http.StatusNotFound, "NOT_FOUND", "tenant not found")
		return
	}
	if failCode > 0 {
		writeJSONError(w, failCode, "STUDIO_ERROR", "simulated studio snapshot error")
		return
	}
	writeJSON(w, http.StatusOK, snap)
}

func (f *FakeServer) handleGetStudioTimelapse(w http.ResponseWriter, r *http.Request, tenantID string) {
	q := r.URL.Query()
	redact := true
	if raw := strings.TrimSpace(q.Get("redact")); raw != "" {
		switch strings.ToLower(raw) {
		case "true", "1":
			redact = true
		case "false", "0":
			redact = false
		default:
			writeJSONError(w, http.StatusBadRequest, "INVALID_REQUEST", "invalid redact boolean")
			return
		}
	}

	f.mu.Lock()
	st := f.ensureStudioStateLocked()
	expectedTenant := f.TenantID
	failCode := st.FailTimelapseStatus
	st.RecordedTimelapseQueries = append(st.RecordedTimelapseQueries, r.URL.RawQuery)
	resp := st.Timelapse
	resp.Redacted = redact
	resp.Events = make([]api.LiveStudioTimelapseEvent, len(st.Timelapse.Events))
	copy(resp.Events, st.Timelapse.Events)
	if redact {
		for i := range resp.Events {
			if strings.TrimSpace(resp.Events[i].RedactedLabel) != "" {
				resp.Events[i].Label = resp.Events[i].RedactedLabel
			}
		}
	}
	f.mu.Unlock()

	if expectedTenant != "" && tenantID != expectedTenant {
		writeJSONError(w, http.StatusNotFound, "NOT_FOUND", "tenant not found")
		return
	}
	if failCode > 0 {
		code := "NOT_FOUND"
		if failCode != http.StatusNotFound {
			code = "STUDIO_ERROR"
		}
		writeJSONError(w, failCode, code, "simulated studio timelapse error")
		return
	}
	writeJSON(w, http.StatusOK, resp)
}
