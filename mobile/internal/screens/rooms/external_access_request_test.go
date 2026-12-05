package rooms_test

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/egoist/mygo/ui"
	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/testutil"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

func TestRoomChatRendersAndSubmitsExternalAccessRequestCard(t *testing.T) {
	t.Cleanup(func() {
		i18n.SetPreference(config.LanguageEN)
	})
	i18n.SetPreference(config.LanguageEN)

	srv, store, ctl := setupRoomsHarness(t)

	extView, _ := json.Marshal(api.ExternalAccessRequestDecisionView{
		Prompt:              "Allow Carol to ask Scout from Linear?",
		AgentActorID:        "act_agent_1",
		AgentDisplayName:    "Scout",
		Provider:            "linear",
		WorkspaceID:         "org_acme",
		WorkspaceName:       "Acme Linear",
		ExternalUserID:      "usr_carol",
		ExternalDisplayName: "Carol",
		ChannelID:           "ENG",
		ThreadID:            "ENG-404",
		MessagePreview:      "@scout please investigate ENG-404",
	})
	seq := int64(2)
	srv.MessagesByRoom["room_ops"] = []api.Message{
		{
			ID:          "msg_ops_ext_1",
			TenantID:    srv.TenantID,
			RoomID:      "room_ops",
			RoomSeq:     &seq,
			Author:      api.ActorRef{ID: "act_agent_1", TenantID: srv.TenantID, Kind: "agent", DisplayName: "Scout"},
			MessageKind: "conversation",
			RawMessage:  "Allow Carol to ask Scout from Linear?",
			Card: &api.DecisionRequestedMessageCard{
				CardType:              "decision_requested",
				DecisionID:            "dec_room_ext_1",
				Kind:                  "external_access_request",
				Status:                "pending",
				Title:                 "Allow Carol to ask Scout from Linear?",
				Version:               1,
				Requester:             api.MessageCardActorRef{ID: "act_agent_1", Kind: "agent", DisplayName: "Scout"},
				DecisionOwner:         api.MessageCardActorRef{ID: "act_human_1", Kind: "human", DisplayName: "Alex Rivera"},
				ExternalAccessRequest: extView,
			},
			CreatedAt: time.Now().UTC(),
		},
	}

	if err := store.LoadRoomMessages(context.Background(), "room_ops", false); err != nil {
		t.Fatalf("LoadRoomMessages: %v", err)
	}
	store.Routers[state.TabRooms].Replace("/rooms/room_ops")

	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		ui.Column(c).Fill().Background(c.Theme().Background).Children(func() {
			store.Routers[state.TabRooms].View(c, func(r *ui.Route) {
				ctl.Route(c, r, store.Snapshot())
			})
		})
	}, testutil.StandardMobileViewports[1])
	tt.Frame()

	for _, want := range []string{
		"Linear",
		"Acme Linear",
		"Requester: Carol (usr_carol)",
		"Target Agent: Scout",
		"@scout please investigate ENG-404",
		"Grant access",
		"Decline",
	} {
		if !tt.HasText(want) {
			t.Fatalf("expected Room Chat external_access_request card to render %q, texts=%v", want, tt.Texts())
		}
	}

	if err := tt.Click("Grant access"); err != nil {
		t.Fatalf("click Grant access in Room Chat: %v", err)
	}
	tt.Frame()
	if _, already := srv.LastDecisionReq["dec_room_ext_1"]; already {
		t.Fatal("High-Risk external_access_request MUST NOT submit on 1st Grant access tap")
	}
	if !tt.HasText("Confirm Approval") {
		t.Fatalf("expected 2-step Confirm Approval control in Room Chat, texts=%v", tt.Texts())
	}
	if err := tt.Click("Confirm Approval"); err != nil {
		t.Fatalf("click Confirm Approval in Room Chat: %v", err)
	}
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		tt.Frame()
		msgs, _ := store.RoomMessages("room_ops")
		if len(msgs) > 0 && msgs[0].Card != nil && msgs[0].Card.Status == "approved" {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	req, ok := srv.LastDecisionReq["dec_room_ext_1"]
	if !ok || req.Decision != "approve" || req.ExpectedVersion != 1 {
		t.Fatalf("expected approve decision submitted from Room Chat, got ok=%v req=%+v", ok, req)
	}
}
