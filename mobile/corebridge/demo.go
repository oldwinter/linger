package corebridge

import (
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/discovery"
	"github.com/oldwinter/linger/mobile/internal/realtime"
	"github.com/oldwinter/linger/mobile/internal/state"
)

const (
	demoHostID   = "host_studio_mac"
	demoTenantID = "ten_demo"
)

type demoState struct {
	mu               sync.RWMutex
	host             config.HostProfile
	discoveredList   []discovery.DiscoveredHost
	agentList        []api.TenantAgent
	actorList        []api.Actor
	rooms            []api.RoomListItem
	messages         map[string][]api.Message
	drafts           map[string]string
	draftMeta        map[string]state.RoomDraftMeta
	retracted        map[string]map[string]bool
	workingRoomIDs   map[string]bool
	pendingDecisions []PendingDecisionDTO
	blockedTerminals []api.NeedsYouInboxHerdrTerminalItem
	computers        []api.LocalComputer
	pulse            *personalPulseDemoState
	voiceVocabulary  *voiceVocabularyDemoState
	nextSeq          int64
}

func strPtr(s string) *string        { return &s }
func i64Ptr(v int64) *int64          { return &v }
func timePtr(t time.Time) *time.Time { return &t }

func newDemoState() *demoState {
	now := time.Now().UTC().Truncate(time.Minute)
	human := api.ActorRef{ID: "act_alex", TenantID: demoTenantID, Kind: "human", DisplayName: "Alex"}
	scout := api.ActorRef{ID: "act_scout", TenantID: demoTenantID, Kind: "agent", DisplayName: "Scout"}
	modeler := api.ActorRef{ID: "act_modeler", TenantID: demoTenantID, Kind: "agent", DisplayName: "Deal Modeler"}
	analyst := api.ActorRef{ID: "act_analyst", TenantID: demoTenantID, Kind: "agent", DisplayName: "Research Analyst"}
	ops := api.ActorRef{ID: "act_ops", TenantID: demoTenantID, Kind: "agent", DisplayName: "Release Ops"}
	notes := api.ActorRef{ID: "act_crane", TenantID: demoTenantID, Kind: "agent", DisplayName: "Notes Clerk"}
	design := api.ActorRef{ID: "act_axolotl", TenantID: demoTenantID, Kind: "agent", DisplayName: "Design Critic"}

	makeAgent := func(ref api.ActorRef, avatarKey, desc string) api.TenantAgent {
		return api.TenantAgent{
			Actor: api.Actor{
				ID:          ref.ID,
				TenantID:    ref.TenantID,
				Kind:        "agent",
				DisplayName: ref.DisplayName,
				CreatedAt:   now.Add(-48 * time.Hour),
			},
			AgentManagementID: "mgmt_" + ref.ID,
			AgentType:         "specialist",
			AvatarKey:         strPtr(avatarKey),
			Description:       desc,
			CreatedBy:         human,
			CreatedAt:         now.Add(-48 * time.Hour),
			UpdatedAt:         now,
		}
	}

	agents := []api.TenantAgent{
		makeAgent(scout, "figure:note_18:DC785B", "Alex's Another Me and triage coordinator"),
		makeAgent(modeler, "figure:note_04:698470", "Pricing and scenario modeling specialist"),
		makeAgent(analyst, "figure:note_03:2B476F", "Market synthesis and benchmark analyst"),
		makeAgent(ops, "figure:beat_27:698470", "Build, CI, and Android release automation"),
		makeAgent(notes, "figure:note_14:393A44", "Research notes and wiki librarian"),
		makeAgent(design, "figure:beat_03:2B476F", "Visual craft and typography reviewer"),
	}

	actors := []api.Actor{
		{ID: human.ID, TenantID: demoTenantID, Kind: "human", DisplayName: human.DisplayName, CreatedAt: now.Add(-72 * time.Hour)},
	}
	for _, ag := range agents {
		actors = append(actors, ag.Actor)
	}

	runtimePermPayload := json.RawMessage(`{"command":"go test -race ./...","cwd":"mobile","diff":"--- a/internal/state/store.go\n+++ b/internal/state/store.go\n@@ -124,2 +124,6 @@\n+  OnNavigate func(tab int, path string)\n+  OnHapticsChanged func(enabled bool)\n"}`)

	approvalCard := api.DecisionRequestedMessageCard{
		CardType:   "decision_requested",
		DecisionID: "dec_tests",
		Kind:       "runtime_permission",
		Status:     "pending",
		Title:      "Run mobile unit tests",
		Intent:     "Verify Wave 1 corebridge race tests before bundling Android .so",
		Version:    1,
		Requester: api.MessageCardActorRef{
			ID:          scout.ID,
			Kind:        scout.Kind,
			DisplayName: scout.DisplayName,
		},
		DecisionOwner: api.MessageCardActorRef{
			ID:          human.ID,
			Kind:        human.Kind,
			DisplayName: human.DisplayName,
		},
		RuntimePermission: runtimePermPayload,
	}

	m1 := api.Message{
		ID:          "msg_acme_1",
		TenantID:    demoTenantID,
		RoomID:      "room_acme",
		RoomSeq:     i64Ptr(1),
		Author:      modeler,
		MessageKind: "conversation",
		RawMessage:  "Pricing rollout sheet is reconciled. Q4 starter tier holds +4.2% gross margin after Android build distribution.",
		CreatedAt:   now.Add(-14 * time.Minute),
	}
	m2 := api.Message{
		ID:          "msg_acme_2",
		TenantID:    demoTenantID,
		RoomID:      "room_acme",
		RoomSeq:     i64Ptr(2),
		Author:      analyst,
		MessageKind: "conversation",
		RawMessage:  "Confirmed zero GMS requirement when reusing CameraX + ZXing core for offline QR pairing.",
		CreatedAt:   now.Add(-9 * time.Minute),
	}
	m3 := api.Message{
		ID:          "msg_acme_3",
		TenantID:    demoTenantID,
		RoomID:      "room_acme",
		RoomSeq:     i64Ptr(3),
		Author:      human,
		MessageKind: "conversation",
		RawMessage:  "@Scout run the decoupled corebridge race suite and report binary size delta.",
		Segments: []api.MessageSegment{
			{Type: "mention", Content: "@Scout", Actor: &scout},
			{Type: "text", Content: " run the decoupled corebridge race suite and report binary size delta."},
		},
		CreatedAt: now.Add(-6 * time.Minute),
	}
	m4 := api.Message{
		ID:          "msg_acme_4",
		TenantID:    demoTenantID,
		RoomID:      "room_acme",
		RoomSeq:     i64Ptr(4),
		Author:      scout,
		MessageKind: "decision_requested",
		RawMessage:  "Requesting permission to run mobile unit tests with -race.",
		Card:        &approvalCard,
		CardTitle:   strPtr(approvalCard.Title),
		CardKind:    strPtr(approvalCard.Kind),
		CreatedAt:   now.Add(-2 * time.Minute),
	}

	mScout1 := api.Message{
		ID:          "msg_scout_1",
		TenantID:    demoTenantID,
		RoomID:      "room_scout",
		RoomSeq:     i64Ptr(1),
		Author:      human,
		MessageKind: "conversation",
		RawMessage:  "Morning Scout - what needs my attention before the Android build cut?",
		CreatedAt:   now.Add(-12 * time.Minute),
	}
	mScout2 := api.Message{
		ID:          "msg_scout_2",
		TenantID:    demoTenantID,
		RoomID:      "room_scout",
		RoomSeq:     i64Ptr(2),
		Author:      scout,
		MessageKind: "conversation",
		RawMessage:  "Two items in Live: one runtime permission card in Acme Launch and one keystore prompt on Studio Mac.",
		CreatedAt:   now.Add(-8 * time.Minute),
	}
	mScout3 := api.Message{
		ID:          "msg_scout_3",
		TenantID:    demoTenantID,
		RoomID:      "room_scout",
		RoomSeq:     i64Ptr(3),
		Author:      scout,
		MessageKind: "conversation",
		RawMessage:  "Indexing local cache changes and standing by for live voice briefing.",
		CreatedAt:   now.Add(-4 * time.Minute),
	}

	mRel1 := api.Message{
		ID:          "msg_rel_1",
		TenantID:    demoTenantID,
		RoomID:      "room_release",
		RoomSeq:     i64Ptr(1),
		Author:      ops,
		MessageKind: "conversation",
		RawMessage:  "Cut candidate tag v0.4.0-rc2 and verified 16 KB ELF page alignment on arm64-v8a.",
		CreatedAt:   now.Add(-46 * time.Minute),
	}
	mRel2 := api.Message{
		ID:          "msg_rel_2",
		TenantID:    demoTenantID,
		RoomID:      "room_release",
		RoomSeq:     i64Ptr(2),
		Author:      modeler,
		MessageKind: "conversation",
		RawMessage:  "Release artifact stays at 8.3 MB stripped, well inside our 12 MB mobile budget.",
		CreatedAt:   now.Add(-35 * time.Minute),
	}
	mRel3 := api.Message{
		ID:          "msg_rel_3",
		TenantID:    demoTenantID,
		RoomID:      "room_release",
		RoomSeq:     i64Ptr(3),
		Author:      ops,
		MessageKind: "conversation",
		RawMessage:  "arm64-v8a build matrix synced to API 36 / NDK r27c.",
		CreatedAt:   now.Add(-28 * time.Minute),
	}

	mDes1 := api.Message{
		ID:          "msg_des_1",
		TenantID:    demoTenantID,
		RoomID:      "room_design",
		RoomSeq:     i64Ptr(1),
		Author:      design,
		MessageKind: "conversation",
		RawMessage:  "Checked warm-paper contrast on Pixel 9 Pro; 0.5dp hairlines hold cleanly in both light and dark modes.",
		CreatedAt:   now.Add(-82 * time.Minute),
	}
	mDes2 := api.Message{
		ID:          "msg_des_2",
		TenantID:    demoTenantID,
		RoomID:      "room_design",
		RoomSeq:     i64Ptr(2),
		Author:      human,
		MessageKind: "conversation",
		RawMessage:  "Looks sharp. Keep the inline composer borderless and preserve tabular numerals on timestamps.",
		CreatedAt:   now.Add(-70 * time.Minute),
	}
	mDes3 := api.Message{
		ID:          "msg_des_3",
		TenantID:    demoTenantID,
		RoomID:      "room_design",
		RoomSeq:     i64Ptr(3),
		Author:      design,
		MessageKind: "conversation",
		RawMessage:  "Town Paper flush hairlines look clean at 390dp.",
		CreatedAt:   now.Add(-60 * time.Minute),
	}

	mNot1 := api.Message{
		ID:          "msg_not_1",
		TenantID:    demoTenantID,
		RoomID:      "room_notes",
		RoomSeq:     i64Ptr(1),
		Author:      notes,
		MessageKind: "conversation",
		RawMessage:  "Indexed 148 mobile architecture notes and tagged all SQLite cache benchmarks.",
		CreatedAt:   now.Add(-5*time.Hour - 24*time.Minute),
	}
	mNot2 := api.Message{
		ID:          "msg_not_2",
		TenantID:    demoTenantID,
		RoomID:      "room_notes",
		RoomSeq:     i64Ptr(2),
		Author:      human,
		MessageKind: "conversation",
		RawMessage:  "Please archive the FTS5 vs RRF recall comparison under Library.",
		CreatedAt:   now.Add(-5*time.Hour - 10*time.Minute),
	}
	mNot3 := api.Message{
		ID:          "msg_not_3",
		TenantID:    demoTenantID,
		RoomID:      "room_notes",
		RoomSeq:     i64Ptr(3),
		Author:      notes,
		MessageKind: "conversation",
		RawMessage:  "Archived SQLite FTS5 hybrid RRF benchmark notes.",
		CreatedAt:   now.Add(-5 * time.Hour),
	}

	rooms := []api.RoomListItem{
		{
			ID:                 "room_acme",
			TenantID:           demoTenantID,
			Kind:               "group",
			Name:               "Acme Launch",
			Description:        strPtr("Android native release coordination"),
			CreatedBy:          human,
			MemberPreview:      []api.ActorRef{scout, modeler, analyst, ops},
			LatestMessage:      &api.LatestMessageSummary{ID: m4.ID, RoomSeq: 4, RawMessage: "Waiting approval: Run mobile unit tests", MessageKind: "decision_requested", Author: scout, CreatedAt: m4.CreatedAt},
			LatestRoomSeq:      4,
			ReadThroughRoomSeq: 2,
			UnreadMessageCount: 2,
			PinnedAt:           timePtr(now.Add(-1 * time.Hour)),
			CreatedAt:          now.Add(-24 * time.Hour),
			UpdatedAt:          m4.CreatedAt,
		},
		{
			ID:                 "room_scout",
			TenantID:           demoTenantID,
			Kind:               "direct",
			Name:               "Scout",
			CreatedBy:          human,
			DirectPeer:         &scout,
			MemberPreview:      []api.ActorRef{scout},
			LatestMessage:      &api.LatestMessageSummary{ID: mScout3.ID, RoomSeq: 3, RawMessage: mScout3.RawMessage, MessageKind: "conversation", Author: scout, CreatedAt: mScout3.CreatedAt},
			LatestRoomSeq:      3,
			ReadThroughRoomSeq: 3,
			UnreadMessageCount: 0,
			PinnedAt:           timePtr(now.Add(-2 * time.Hour)),
			CreatedAt:          now.Add(-48 * time.Hour),
			UpdatedAt:          mScout3.CreatedAt,
		},
		{
			ID:                 "room_release",
			TenantID:           demoTenantID,
			Kind:               "group",
			Name:               "Release Ops",
			Description:        strPtr("Android builds, signing, and CI checks"),
			CreatedBy:          human,
			MemberPreview:      []api.ActorRef{ops, modeler},
			LatestMessage:      &api.LatestMessageSummary{ID: mRel3.ID, RoomSeq: 3, RawMessage: mRel3.RawMessage, MessageKind: "conversation", Author: ops, CreatedAt: mRel3.CreatedAt},
			LatestRoomSeq:      3,
			ReadThroughRoomSeq: 2,
			UnreadMessageCount: 1,
			CreatedAt:          now.Add(-36 * time.Hour),
			UpdatedAt:          mRel3.CreatedAt,
		},
		{
			ID:                 "room_design",
			TenantID:           demoTenantID,
			Kind:               "direct",
			Name:               "Design Review",
			CreatedBy:          human,
			DirectPeer:         &design,
			MemberPreview:      []api.ActorRef{design},
			LatestMessage:      &api.LatestMessageSummary{ID: mDes3.ID, RoomSeq: 3, RawMessage: mDes3.RawMessage, MessageKind: "conversation", Author: design, CreatedAt: mDes3.CreatedAt},
			LatestRoomSeq:      3,
			ReadThroughRoomSeq: 3,
			UnreadMessageCount: 0,
			CreatedAt:          now.Add(-48 * time.Hour),
			UpdatedAt:          mDes3.CreatedAt,
		},
		{
			ID:                 "room_notes",
			TenantID:           demoTenantID,
			Kind:               "direct",
			Name:               "Research Notes",
			CreatedBy:          human,
			DirectPeer:         &notes,
			MemberPreview:      []api.ActorRef{notes},
			LatestMessage:      &api.LatestMessageSummary{ID: mNot3.ID, RoomSeq: 3, RawMessage: mNot3.RawMessage, MessageKind: "conversation", Author: notes, CreatedAt: mNot3.CreatedAt},
			LatestRoomSeq:      3,
			ReadThroughRoomSeq: 3,
			UnreadMessageCount: 0,
			CreatedAt:          now.Add(-72 * time.Hour),
			UpdatedAt:          mNot3.CreatedAt,
		},
	}

	host := config.HostProfile{
		ID:              demoHostID,
		Name:            "Studio Mac",
		Mode:            config.HostModeCompanion,
		PrimaryURL:      "https://192.168.1.42:48210",
		TLS:             true,
		TLSFingerprint:  "DEMO-7A4C-9E21-5F08",
		DesktopVersion:  "0.3.2",
		TenantID:        demoTenantID,
		AddedAt:         now.Add(-72 * time.Hour),
		LastConnectedAt: now,
		LastRTTMs:       12,
	}

	term := api.NeedsYouInboxHerdrTerminalItem{
		ID:             "term_demo_1",
		ComputerID:     "comp_studio_mac",
		ComputerName:   "Studio Mac",
		ComputerOnline: true,
		Address:        "local/codex-mobile",
		Machine:        strPtr("darwin-arm64"),
		Turn:           api.FlexTurn("waiting_input"),
		StatusMs:       now.Add(-3 * time.Minute).UnixMilli(),
		App:            strPtr("codex"),
		Name:           strPtr("android-bridge"),
		Cwd:            strPtr("~/orca/workspaces/linger/whelk/mobile"),
		Title:          strPtr("Confirm APK signing keystore path? [y/N]"),
		RoomID:         strPtr("room_acme"),
		RoomName:       strPtr("Acme Launch"),
		BlockKind:      strPtr("input_required"),
		BlockReason:    strPtr("Waiting for keystore confirmation"),
		Tail:           strPtr("$ ./scripts/build-android-core.sh arm64-v8a\n  -> liblingercore.so (8.3 MB)\nConfirm APK signing keystore path? [y/N]"),
		UpdatedAt:      now.Add(-3 * time.Minute),
	}

	return &demoState{
		host: host,
		discoveredList: []discovery.DiscoveredHost{
			{
				InstanceName:    "Studio Mac._linger._tcp.local.",
				HostID:          demoHostID,
				Name:            "Studio Mac",
				Host:            "192.168.1.42",
				Port:            48210,
				ProtocolVersion: 1,
				TLS:             true,
				TLSFingerprint:  host.TLSFingerprint,
				PairingOpen:     true,
				LastSeen:        now,
			},
		},
		agentList: agents,
		actorList: actors,
		rooms:     rooms,
		messages: map[string][]api.Message{
			"room_acme":    {m1, m2, m3, m4},
			"room_scout":   {mScout1, mScout2, mScout3},
			"room_release": {mRel1, mRel2, mRel3},
			"room_design":  {mDes1, mDes2, mDes3},
			"room_notes":   {mNot1, mNot2, mNot3},
		},
		drafts:         map[string]string{},
		draftMeta:      map[string]state.RoomDraftMeta{},
		retracted:      map[string]map[string]bool{},
		workingRoomIDs: map[string]bool{"room_scout": true},
		pendingDecisions: []PendingDecisionDTO{
			{
				RoomID:    "room_acme",
				RoomName:  "Acme Launch",
				RoomKind:  "group",
				MessageID: m4.ID,
				Card:      approvalCard,
				CreatedAt: m4.CreatedAt,
			},
		},
		blockedTerminals: []api.NeedsYouInboxHerdrTerminalItem{term},
		computers: []api.LocalComputer{
			{
				ComputerID:      "comp_macbook_a1b2c3d4",
				DisplayName:     "MacBook Pro",
				Status:          "online",
				Platform:        strPtr("darwin"),
				DaemonVersion:   strPtr("0.1.9"),
				UpgradeRequired: false,
				LastSeenAt:      timePtr(now),
				Runtimes:        []api.LocalComputerRuntime{},
				WorkspaceGrants: []api.LocalComputerWorkspaceGrant{},
			},
			{
				ComputerID:      "comp_macbook_e5f60718",
				DisplayName:     "MacBook Pro",
				Status:          "offline",
				Platform:        strPtr("darwin"),
				DaemonVersion:   strPtr("0.1.9"),
				UpgradeRequired: false,
				LastSeenAt:      timePtr(now.Add(-2 * time.Hour)),
				Runtimes:        []api.LocalComputerRuntime{},
				WorkspaceGrants: []api.LocalComputerWorkspaceGrant{},
			},
		},
		nextSeq: 10,
	}
}

func (d *demoState) hosts() []config.HostProfile {
	d.mu.RLock()
	defer d.mu.RUnlock()
	return []config.HostProfile{d.host}
}

func (d *demoState) discovered() []discovery.DiscoveredHost {
	d.mu.RLock()
	defer d.mu.RUnlock()
	return slices.Clone(d.discoveredList)
}

func (d *demoState) agents() []api.TenantAgent {
	d.mu.RLock()
	defer d.mu.RUnlock()
	return slices.Clone(d.agentList)
}

func (d *demoState) actors() []api.Actor {
	d.mu.RLock()
	defer d.mu.RUnlock()
	return slices.Clone(d.actorList)
}

func (d *demoState) fillCore(dto *CoreScopeDTO) {
	d.mu.RLock()
	defer d.mu.RUnlock()
	h := d.host
	dto.ActiveHost = &h
	dto.Phase = state.PhaseConnected
	dto.SSEState = realtime.StateConnected
	dto.Online = true
	dto.RTTMs = 12
	dto.ActiveVia = "lan"
	dto.ActiveRouteTier = "lan"
	dto.ActiveEndpoint = d.host.PrimaryURL
	dto.SPKIPinned = true
	demoDiag := demoRouteDiagnostics()
	dto.RouteDiagnostics = &demoDiag
	dto.TenantID = demoTenantID
	dto.NeedsYouAvailable = true
	dto.PendingDecisionCnt = len(d.pendingDecisions)
	dto.BlockedTerminalCnt = len(d.blockedTerminals)
	dto.NeedsYouCounts = api.NeedsYouInboxCounts{
		NeedsYou: len(d.pendingDecisions) + len(d.blockedTerminals),
	}
	var unread int64
	for _, rm := range d.rooms {
		unread += rm.UnreadMessageCount
	}
	dto.UnreadRoomTotal = unread
}

func (d *demoState) roomsScope(org config.RoomSidebarOrganization) RoomsScopeDTO {
	d.mu.RLock()
	defer d.mu.RUnlock()
	working := make(map[string]bool, len(d.workingRoomIDs))
	for k, v := range d.workingRoomIDs {
		working[k] = v
	}
	return RoomsScopeDTO{
		Rooms:            slices.Clone(d.rooms),
		Organization:     org,
		WorkingRoomIDs:   working,
		PendingDecisions: slices.Clone(d.pendingDecisions),
		ActorAvatars:     BuildActorAvatarMap(d.agentList, d.actorList, d.rooms, nil),
	}
}

func (d *demoState) roomDetailScope(roomID string) RoomDetailScopeDTO {
	d.mu.RLock()
	defer d.mu.RUnlock()
	var rmCopy *api.RoomListItem
	for i := range d.rooms {
		if d.rooms[i].ID == roomID {
			cp := d.rooms[i]
			rmCopy = &cp
			break
		}
	}
	msgs := slices.Clone(d.messages[roomID])
	if msgs == nil {
		msgs = []api.Message{}
	}
	var roomSlice []api.RoomListItem
	if rmCopy != nil {
		roomSlice = []api.RoomListItem{*rmCopy}
	}
	var retractedIDs []string
	for id := range d.retracted[roomID] {
		retractedIDs = append(retractedIDs, id)
	}
	slices.Sort(retractedIDs)
	return RoomDetailScopeDTO{
		RoomID:                roomID,
		Room:                  rmCopy,
		Messages:              msgs,
		HasMore:               false,
		Draft:                 d.drafts[roomID],
		DraftReplyToID:        d.draftMeta[roomID].ReplyToID,
		DraftTargetComputerID: d.draftMeta[roomID].TargetComputerID,
		RetractedMessageIDs:   retractedIDs,
		ActorAvatars:          BuildActorAvatarMap(d.agentList, d.actorList, roomSlice, msgs),
	}
}

func (d *demoState) liveScope() LiveScopeDTO {
	d.mu.RLock()
	defer d.mu.RUnlock()
	return LiveScopeDTO{
		ActiveRuns:        []api.RoomRunStatus{},
		RunningTasks:      []api.TenantRunningTask{},
		PendingDecisions:  slices.Clone(d.pendingDecisions),
		BlockedTerminals:  slices.Clone(d.blockedTerminals),
		Computers:         slices.Clone(d.computers),
		ActorAvatars:      BuildActorAvatarMap(d.agentList, d.actorList, d.rooms, nil),
		NeedsYouAvailable: true,
		NeedsYouCounts: api.NeedsYouInboxCounts{
			NeedsYou: len(d.pendingDecisions) + len(d.blockedTerminals),
		},
	}
}

func (d *demoState) setDraft(roomID, text string) {
	d.mu.Lock()
	if text == "" {
		delete(d.drafts, roomID)
		if meta, ok := d.draftMeta[roomID]; ok {
			meta.InlineQuotes = nil
			if meta.ReplyToID == "" && meta.TargetComputerID == "" {
				delete(d.draftMeta, roomID)
			} else {
				d.draftMeta[roomID] = meta
			}
		}
	} else {
		d.drafts[roomID] = text
		if meta, ok := d.draftMeta[roomID]; ok && len(meta.InlineQuotes) > 0 {
			meta.InlineQuotes = state.FilterActiveInlineQuotes(text, meta.InlineQuotes)
			if meta.ReplyToID == "" && len(meta.InlineQuotes) == 0 && meta.TargetComputerID == "" {
				delete(d.draftMeta, roomID)
			} else {
				d.draftMeta[roomID] = meta
			}
		}
	}
	d.mu.Unlock()
}

func (d *demoState) setDraftWithMeta(roomID, text, replyToID string, quotes []state.InlineQuote) {
	d.setDraftWithFullMeta(roomID, text, replyToID, quotes, nil)
}

func (d *demoState) setDraftWithFullMeta(roomID, text, replyToID string, quotes []state.InlineQuote, targetComputerID *string) {
	d.mu.Lock()
	effectiveTarget := strings.TrimSpace(d.draftMeta[roomID].TargetComputerID)
	if targetComputerID != nil {
		effectiveTarget = strings.TrimSpace(*targetComputerID)
	}
	meta := state.RoomDraftMeta{
		ReplyToID:        strings.TrimSpace(replyToID),
		InlineQuotes:     state.FilterActiveInlineQuotes(text, quotes),
		TargetComputerID: effectiveTarget,
	}
	if tombstones := d.retracted[roomID]; len(tombstones) > 0 {
		text, meta, _, _ = state.CleanDraftForRetracted(text, meta, tombstones)
	}
	if text == "" {
		delete(d.drafts, roomID)
	} else {
		d.drafts[roomID] = text
	}
	if meta.ReplyToID == "" && len(meta.InlineQuotes) == 0 && meta.TargetComputerID == "" {
		delete(d.draftMeta, roomID)
	} else {
		if d.draftMeta == nil {
			d.draftMeta = map[string]state.RoomDraftMeta{}
		}
		d.draftMeta[roomID] = meta
	}
	d.mu.Unlock()
}

func (d *demoState) setDraftTargetComputer(roomID, targetComputerID string) {
	d.mu.Lock()
	meta := d.draftMeta[roomID]
	meta.TargetComputerID = strings.TrimSpace(targetComputerID)
	if meta.ReplyToID == "" && len(meta.InlineQuotes) == 0 && meta.TargetComputerID == "" {
		delete(d.draftMeta, roomID)
	} else {
		if d.draftMeta == nil {
			d.draftMeta = map[string]state.RoomDraftMeta{}
		}
		d.draftMeta[roomID] = meta
	}
	d.mu.Unlock()
}

func (d *demoState) retractDemoMessages(roomID string, ids []string) state.RetractedMessageEvent {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.retracted == nil {
		d.retracted = map[string]map[string]bool{}
	}
	if d.retracted[roomID] == nil {
		d.retracted[roomID] = map[string]bool{}
	}
	withdrawn := make(map[string]bool, len(ids))
	cleanIDs := make([]string, 0, len(ids))
	for _, raw := range ids {
		id := strings.TrimSpace(raw)
		if id == "" || withdrawn[id] {
			continue
		}
		withdrawn[id] = true
		d.retracted[roomID][id] = true
		cleanIDs = append(cleanIDs, id)
	}
	timelineRemoved := 0
	if existing := d.messages[roomID]; len(existing) > 0 {
		kept := make([]api.Message, 0, len(existing))
		for _, m := range existing {
			if d.retracted[roomID][m.ID] {
				timelineRemoved++
				continue
			}
			kept = append(kept, m)
		}
		d.messages[roomID] = kept
	}
	for i := range d.rooms {
		if d.rooms[i].ID == roomID && d.rooms[i].LatestMessage != nil && d.retracted[roomID][d.rooms[i].LatestMessage.ID] {
			if msgs := d.messages[roomID]; len(msgs) > 0 {
				last := msgs[len(msgs)-1]
				seq := int64(0)
				if last.RoomSeq != nil {
					seq = *last.RoomSeq
				}
				d.rooms[i].LatestMessage = &api.LatestMessageSummary{
					ID:          last.ID,
					RoomSeq:     seq,
					RawMessage:  last.RawMessage,
					MessageKind: last.MessageKind,
					Author:      last.Author,
					CreatedAt:   last.CreatedAt,
				}
			} else {
				d.rooms[i].LatestMessage = nil
			}
		}
	}
	nextDraft, nextMeta, draftCleared, draftReplyCleared := state.CleanDraftForRetracted(d.drafts[roomID], d.draftMeta[roomID], d.retracted[roomID])
	if draftCleared || draftReplyCleared {
		if nextDraft == "" {
			delete(d.drafts, roomID)
		} else {
			d.drafts[roomID] = nextDraft
		}
		if nextMeta.ReplyToID == "" && len(nextMeta.InlineQuotes) == 0 {
			delete(d.draftMeta, roomID)
		} else {
			d.draftMeta[roomID] = nextMeta
		}
	}
	return state.RetractedMessageEvent{
		RoomID:               roomID,
		MessageIDs:           cleanIDs,
		DraftCleared:         draftCleared,
		DraftText:            nextDraft,
		DraftReplyToID:       nextMeta.ReplyToID,
		DraftReplyCleared:    draftReplyCleared,
		TimelineRemovedCount: timelineRemoved,
	}
}

func (d *demoState) sendMessage(roomID, text string) (api.Message, error) {
	trimmed := strings.TrimSpace(text)
	if strings.TrimSpace(roomID) == "" || trimmed == "" {
		return api.Message{}, errors.New("corebridge: room_id and text are required")
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	d.nextSeq++
	seq := d.nextSeq
	now := time.Now().UTC()
	human := api.ActorRef{ID: "act_alex", TenantID: demoTenantID, Kind: "human", DisplayName: "Alex"}
	msg := api.Message{
		ID:          fmt.Sprintf("msg_demo_%d", seq),
		TenantID:    demoTenantID,
		RoomID:      roomID,
		RoomSeq:     &seq,
		Author:      human,
		MessageKind: "conversation",
		RawMessage:  trimmed,
		CreatedAt:   now,
	}
	d.messages[roomID] = append(d.messages[roomID], msg)
	delete(d.drafts, roomID)
	for i := range d.rooms {
		if d.rooms[i].ID == roomID {
			d.rooms[i].LatestRoomSeq = seq
			d.rooms[i].ReadThroughRoomSeq = seq
			d.rooms[i].UnreadMessageCount = 0
			d.rooms[i].UpdatedAt = now
			d.rooms[i].LatestMessage = &api.LatestMessageSummary{
				ID:          msg.ID,
				RoomSeq:     seq,
				RawMessage:  trimmed,
				MessageKind: "conversation",
				Author:      human,
				CreatedAt:   now,
			}
			break
		}
	}
	return msg, nil
}

func (d *demoState) markRead(roomID string) {
	d.mu.Lock()
	for i := range d.rooms {
		if d.rooms[i].ID == roomID {
			d.rooms[i].ReadThroughRoomSeq = d.rooms[i].LatestRoomSeq
			d.rooms[i].UnreadMessageCount = 0
			break
		}
	}
	d.mu.Unlock()
}

func (d *demoState) markAllRead() {
	d.mu.Lock()
	for i := range d.rooms {
		d.rooms[i].ReadThroughRoomSeq = d.rooms[i].LatestRoomSeq
		d.rooms[i].UnreadMessageCount = 0
	}
	d.mu.Unlock()
}

func (d *demoState) togglePin(roomID string, pinned bool) {
	d.mu.Lock()
	now := time.Now().UTC()
	for i := range d.rooms {
		if d.rooms[i].ID == roomID {
			if pinned {
				d.rooms[i].PinnedAt = &now
			} else {
				d.rooms[i].PinnedAt = nil
			}
			break
		}
	}
	d.mu.Unlock()
}

func (d *demoState) decideCard(roomID, decisionID, decision string) (api.Message, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	outcome := strings.TrimSpace(strings.ToLower(decision))
	switch outcome {
	case "", "approve", "approved":
		outcome = "approved"
	case "deny", "denied":
		outcome = "denied"
	}
	now := time.Now().UTC()
	var updated api.Message
	found := false
	msgs := d.messages[roomID]
	for i := range msgs {
		if msgs[i].Card != nil && msgs[i].Card.DecisionID == decisionID {
			c := *msgs[i].Card
			c.Status = "decided"
			c.Outcome = &outcome
			c.DecidedAt = &now
			c.DecidedBy = &api.MessageCardActorRef{ID: "act_alex", Kind: "human", DisplayName: "Alex"}
			msgs[i].Card = &c
			updated = msgs[i]
			found = true
			break
		}
	}
	if !found {
		return api.Message{}, fmt.Errorf("corebridge: demo decision %q not found", decisionID)
	}
	dst := d.pendingDecisions[:0]
	for _, it := range d.pendingDecisions {
		if it.Card.DecisionID != decisionID {
			dst = append(dst, it)
		}
	}
	d.pendingDecisions = dst
	return updated, nil
}

func (d *demoState) replyTerminal(terminalID string) {
	d.mu.Lock()
	dst := d.blockedTerminals[:0]
	for _, it := range d.blockedTerminals {
		if it.ID != terminalID {
			dst = append(dst, it)
		}
	}
	d.blockedTerminals = dst
	d.mu.Unlock()
}
